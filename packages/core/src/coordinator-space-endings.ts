import type { AudienceEnrollment, AudienceTeam } from "./coordinator-audience-derivation.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import type { SpaceTarget } from "./coordinator-space-audience-plan.js";
import type { SpaceEvidence } from "./coordinator-space-audience-read.js";
import {
	AUDIENCE_ACTOR_TYPE,
	revocationsAppliedSql,
} from "./coordinator-space-membership-write.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

/** Why a Team kept the device out when its access ended. An admin can undo both. */
const UNDOABLE = ["device_excluded", "device_not_reviewed"] as const;

export interface EndingReason {
	readonly teamId: string;
	readonly reason: (typeof UNDOABLE)[number];
}

/** Why a device can't get the Space back. Only `not_included` can still be changed. */
export type GiveBackProblem =
	/** The record isn't the one of an edit, disagrees with the membership, or a later one exists. */
	| "ended_for_good"
	/** Somebody has edited the Space's audience since. */
	| "audience_changed"
	| "space_source_changed"
	/** The device or its key was removed from the group before, also when it has rejoined. */
	| "device_removed_before"
	/** The device's person was removed from a Team of the Space. */
	| "person_removed"
	/** A Team of the Space doesn't include the device by name, as it is now. */
	| "not_included";

/** An ending that an edit stored because of a Team, and that nothing later has made permanent. */
export interface UndoableEnding {
	readonly effectId: string;
	readonly reasons: readonly EndingReason[];
	/** The epoch of the ended membership. */
	readonly epoch: number;
	/** Above everything that another device can have stored for this one. */
	readonly nextEpoch: number;
}

interface EndingRow {
	readonly deviceId: string;
	readonly effectId: string;
	readonly requestJson: string;
	/** The epoch of the ended membership. */
	readonly epoch: number;
	readonly spaceEpoch: number;
	/** The kind, subject and revision of the commit that the effect ID names. */
	readonly commitKind: string | null;
	readonly commitSubject: string | null;
	readonly commitRevision: number | null;
	/** 1 when the membership and the audit row agree with the receipt. */
	readonly recorded: number;
}

/** Leaves room for the removal of a device, which adds 1 to the epoch each time. */
const MAX_NEXT_EPOCH = Number.MAX_SAFE_INTEGER - 1_000_000;

/** What an ending's audit row has in common with its receipt. */
const AUDITED = [
	...["action", "scope_id", "device_id", "role", "status", "membership_epoch"],
	...["coordinator_id", "group_id", "manifest_hash", "created_at"],
]
	.map((column) => `a.${column} IS r.${column}`)
	.join(" AND ");

/**
 * The records of every ended membership of an enrolled device. The first join decides the cost: it
 * goes through the receipts once.
 */
export const endingReads = ({ groupId, scopeId }: SpaceTarget): readonly AuthRead[] => [
	{
		sql: `SELECT json_object('deviceId', r.device_id, 'effectId', r.effect_id,
		  'requestJson', r.request_json, 'epoch', m.membership_epoch,
		  'spaceEpoch', s.membership_epoch,
		  'commitKind', c.kind, 'commitSubject', c.subject_id, 'commitRevision', c.revision,
		  'recorded', r.outcome_applied = 1 AND r.status = 'revoked' AND ${revocationsAppliedSql}
		   AND EXISTS (SELECT 1 FROM main.coordinator_scope_membership_audit_log a
		    WHERE a.effect_id = r.effect_id AND ${AUDITED} AND a.previous_status = 'active'
		     AND a.previous_role IS r.role AND a.actor_type = '${AUDIENCE_ACTOR_TYPE}'
		     AND a.actor_id = c.signed_by_device_id)) AS row
		 FROM main.coordinator_scope_membership_effect_receipts r
		 JOIN main.coordinator_scope_memberships m
		  ON m.scope_id = r.scope_id AND m.device_id = r.device_id AND m.status = 'revoked'
		 JOIN main.coordinator_scopes s ON s.scope_id = r.scope_id
		 JOIN main.enrolled_devices e ON e.group_id = ? AND e.device_id = r.device_id
		 LEFT JOIN main.coordinator_access_commits c ON c.group_id = e.group_id
		  AND c.commit_id = substr(r.effect_id, 10, instr(substr(r.effect_id, 10), ':') - 1)
		 WHERE r.scope_id = ? AND r.action = 'revoke' AND r.membership_epoch >= m.membership_epoch
		 ORDER BY row`,
		values: [groupId, scopeId],
	},
];

interface EditRequest {
	readonly commitId: string;
	readonly reasons: readonly (readonly [kind: string, id: string, reason: string])[];
	readonly audienceRevision: number;
}

const isReason = (value: unknown): value is EditRequest["reasons"][number] =>
	Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === "string");

/**
 * The request of an ending that an edit stored, or null for any other. The text has to be exactly
 * what the coordinator writes for these values, so a repeated or an extra field doesn't pass.
 */
function editRequest({ effectId, requestJson }: EndingRow): EditRequest | null {
	let value: Partial<EditRequest> | null;
	try {
		value = JSON.parse(requestJson);
	} catch {
		return null;
	}
	const { commitId, reasons, audienceRevision } = value ?? {};
	if (typeof commitId !== "string" || !Number.isSafeInteger(audienceRevision)) return null;
	if (!Array.isArray(reasons) || !reasons.every(isReason)) return null;
	if (requestJson !== JSON.stringify({ commitId, reasons, audienceRevision })) return null;
	const [prefix, number, ...rest] = effectId.split(`:${commitId}:`);
	const named = prefix === "audience" && rest.length === 0 && /^(0|[1-9]\d*)$/u.test(number ?? "");
	return named ? { commitId, reasons, audienceRevision: Number(audienceRevision) } : null;
}

/** An audience edit names the Space, and stores the revision that it leaves. */
function isEditOf(row: EndingRow, scopeId: string, { audienceRevision }: EditRequest): boolean {
	if (row.commitKind === "team_edit") return true;
	return (
		row.commitKind === "audience_edit" &&
		row.commitSubject === scopeId &&
		row.commitRevision === audienceRevision
	);
}

function teamReasons({ reasons }: EditRequest, teamIds: ReadonlySet<string>) {
	const undoable = reasons.flatMap(([kind, teamId, stored]): EndingReason[] => {
		const reason = UNDOABLE.find((candidate) => candidate === stored);
		return kind === "team" && reason && teamIds.has(teamId) ? [{ teamId, reason }] : [];
	});
	return undoable.length > 0 && undoable.length === reasons.length ? undoable : null;
}

const teamsOf = ({ entries }: SpaceEvidence) =>
	entries.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : []));

function judge(
	space: SpaceEvidence,
	records: readonly EndingRow[],
): UndoableEnding | GiveBackProblem {
	const [row, ...others] = records;
	if (!row || others.length > 0 || row.recorded !== 1) return "ended_for_good";
	const request = editRequest(row);
	if (!request || !isEditOf(row, space.scopeId, request)) return "ended_for_good";
	if (request.audienceRevision !== space.revision) return "audience_changed";
	const reasons = teamReasons(request, new Set(teamsOf(space)));
	if (!reasons) return "ended_for_good";
	const member = space.snapshot.members.find(({ deviceId }) => deviceId === row.deviceId);
	if (!member?.sameSource) return "space_source_changed";
	const nextEpoch = Math.max(row.epoch, row.spaceEpoch) + 1;
	if (!Number.isSafeInteger(nextEpoch) || nextEpoch > MAX_NEXT_EPOCH) return "ended_for_good";
	return { effectId: row.effectId, reasons, epoch: row.epoch, nextEpoch };
}

export interface GiveBackEvidence {
	/** What an admin can still undo, or why they can't. Says nothing about who is admitted now. */
	endingOf(device: AudienceEnrollment): UndoableEnding | GiveBackProblem;
	/** The Teams that have to include the device by name first. */
	notIncludedIn(device: AudienceEnrollment): readonly string[];
}

const includes = ({ deviceChoices }: AudienceTeam, device: AudienceEnrollment) =>
	deviceChoices.some(
		(choice) =>
			choice.deviceId === device.deviceId &&
			choice.decision === "included" &&
			choice.keyFingerprint === device.keyFingerprint &&
			choice.ownershipBindingId === device.ownershipBindingId,
	);

/** Judges the endings of a Space from the rows of `endingReads`. */
export function giveBackEvidence(
	space: SpaceEvidence,
	[endingRows = []]: readonly (readonly unknown[])[],
): GiveBackEvidence {
	const records = Map.groupBy(endingRows as EndingRow[], ({ deviceId }) => deviceId);
	const teamIds = teamsOf(space);
	// The snapshot can also have a Team that an edit is about to add.
	const named = space.snapshot.teams.filter(({ teamId }) => teamIds.includes(teamId));
	const teams = new Map(named.map((team) => [team.teamId, team]));
	const people = new Set(named.flatMap((team) => team.removedIdentityIds));
	return {
		endingOf(device) {
			const { deviceId, identityId, ownerIdentityId } = device;
			if (device.removedBefore === 1) return "device_removed_before";
			if ([identityId, ownerIdentityId].some((id) => id !== null && people.has(id)))
				return "person_removed";
			return judge(space, records.get(deviceId) ?? []);
		},
		notIncludedIn: (device) =>
			teamIds
				.filter((teamId) => {
					const team = teams.get(teamId);
					return !team || !includes(team, device);
				})
				.sort(compareCodepoints),
	};
}
