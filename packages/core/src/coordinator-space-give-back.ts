import { type AudienceEnrollment, deriveSpaceMembers } from "./coordinator-audience-derivation.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { writeGuarded } from "./coordinator-auth-read-set.js";
import { type FiledProject, filedProjectsRead } from "./coordinator-filed-projects.js";
import {
	type CommitBackend,
	type CommitRefusal,
	type ReviewedEdit,
	reviewRefusal,
} from "./coordinator-space-audience-commit.js";
import {
	type AudienceRefusal,
	readSpace,
	type SpaceTarget,
	storedTeams,
} from "./coordinator-space-audience-plan.js";
import { type AudienceReadBackend, canBind } from "./coordinator-space-audience-read.js";
import {
	endingReads,
	type GiveBackProblem,
	giveBackEvidence,
	type UndoableEnding,
} from "./coordinator-space-endings.js";
import {
	auditStatement,
	type ReceiptRange,
	revocationsAppliedSql,
} from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

/** The actor type of a membership that an admin gave back. */
export const GIVE_BACK_ACTOR_TYPE = "space_give_back";
const GIVE_BACK_EVENT = "access_given_back";
export const MAX_GIVE_BACK_DEVICES = 100;

/** A device whose exclusion or missing review was undone, as the admin reviews it. */
export interface ReturnableDevice extends UndoableEnding {
	readonly deviceId: string;
	readonly identityId: string | null;
	readonly keyFingerprint: string;
	readonly ownershipBindingId: string | null;
}

export interface GiveBackPlan extends SpaceTarget {
	readonly kind: "plan";
	readonly revision: number;
	readonly devices: readonly ReturnableDevice[];
	/** Devices that the audience admits, and that still can't have the Space back. */
	readonly notReturnable: readonly {
		readonly deviceId: string;
		readonly problem: GiveBackProblem;
		/** For `not_included`, the Teams that have to include the device by name first. */
		readonly teamIds: readonly string[];
	}[];
	/** The Project records that name the Space. Its devices receive these Projects. */
	readonly projects: readonly FiledProject[];
	/** Names exactly this plan, with its Projects. */
	readonly digest: string;
}

export interface GiveBackCommit extends SpaceTarget, ReviewedEdit {
	readonly revision: number;
	/** The devices that the admin confirmed, one by one. */
	readonly deviceIds: readonly string[];
}

export type GiveBackRefusal =
	| AudienceRefusal
	| CommitRefusal
	| { readonly kind: "refused"; readonly reason: "device_not_returnable" };

export interface CommittedGiveBack extends SpaceTarget {
	readonly kind: "committed";
	readonly commitId: string;
	readonly deviceIds: readonly string[];
	readonly digest: string;
}

interface PinnedGiveBack {
	readonly plan: GiveBackPlan;
	/** How many devices have an active membership now. */
	readonly active: number;
	readonly enrollments: readonly AudienceEnrollment[];
	readonly refusedInGroup: readonly string[];
	readonly guards: readonly AuthLinkStatement[];
}

const refuse = <Reason extends GiveBackRefusal["reason"]>(reason: Reason) =>
	({ kind: "refused", reason }) as const;

async function planDigest(plan: Omit<GiveBackPlan, "digest" | "kind">): Promise<string> {
	const { groupId, scopeId, revision, devices, notReturnable, projects } = plan;
	const text = JSON.stringify([
		"space-give-back-plan-v1",
		[groupId, scopeId, revision],
		devices.map((device) => [
			[device.deviceId, device.identityId, device.keyFingerprint, device.ownershipBindingId],
			[device.effectId, device.epoch, device.nextEpoch],
			device.reasons.map(({ teamId, reason }) => [teamId, reason]),
		]),
		notReturnable.map(({ deviceId, problem, teamIds }) => [deviceId, problem, teamIds]),
		projects.map(({ projectName, revision }) => [projectName, revision]),
	]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Works out who can get the Space back: a device that the stored audience admits, and that lost
 * its access only because of a Team, which now includes it by name. Everything comes from one
 * read. A write has to run the guards in its own batch.
 */
export async function planGiveBack(
	backend: AudienceReadBackend,
	{ groupId, scopeId }: SpaceTarget,
	options: StorageLayoutOptions = {},
): Promise<PinnedGiveBack | AudienceRefusal> {
	const target = { groupId, scopeId };
	const extraReads = [filedProjectsRead(target), ...endingReads(target)];
	const reads = { teams: storedTeams(scopeId), extras: extraReads };
	const space = await readSpace(backend, target, reads, options);
	if ("kind" in space) return space;
	const { found, evidence, extras, guards } = space;
	const lists = await deriveSpaceMembers(found.snapshot, found.entries);
	if (lists.kind === "unavailable") {
		const { problem, subjectId } = lists;
		return { ...refuse("audience_evidence_incomplete"), problem, subjectId };
	}

	const [projects = [], ...endings] = extras;
	const { endingOf, notIncludedIn } = giveBackEvidence(found, endings);
	const enrolled = new Map(evidence.enrollments.map((row) => [row.deviceId, row]));
	const devices: ReturnableDevice[] = [];
	const notReturnable: GiveBackPlan["notReturnable"][number][] = [];
	for (const deviceId of [...lists.staysRemoved].sort(compareCodepoints)) {
		const device = enrolled.get(deviceId);
		const ending = device ? endingOf(device) : "ended_for_good";
		if (!device || typeof ending === "string") {
			const problem = typeof ending === "string" ? ending : "ended_for_good";
			notReturnable.push({ deviceId, problem, teamIds: [] });
			continue;
		}
		const teamIds = notIncludedIn(device);
		if (teamIds.length > 0) {
			notReturnable.push({ deviceId, problem: "not_included", teamIds });
			continue;
		}
		const { identityId, keyFingerprint, ownershipBindingId } = device;
		devices.push({ deviceId, identityId, keyFingerprint, ownershipBindingId, ...ending });
	}
	const plan = {
		...target,
		revision: found.revision,
		devices,
		notReturnable,
		projects: projects as FiledProject[],
	};
	return {
		plan: { kind: "plan", ...plan, digest: await planDigest(plan) },
		active: found.snapshot.members.filter(({ status }) => status === "active").length,
		enrollments: evidence.enrollments,
		refusedInGroup: evidence.refusedDeviceIds,
		guards,
	};
}

interface Write extends SpaceTarget {
	readonly devices: readonly ReturnableDevice[];
	readonly active: number;
	readonly digest: string;
	readonly commitId: string;
	readonly signedBy: string;
	readonly now: string;
}

const effectPrefix = (commitId: string) => `give-back:${commitId}:`;
/** `;` follows `:`, so this holds every effect ID of the commit and no other. */
const ownReceipts = (commitId: string): ReceiptRange => ({
	sql: "r.effect_id >= ? AND r.effect_id < ?",
	values: [effectPrefix(commitId), `give-back:${commitId};`],
});

/** The stored request, for item `c`: the ending that it undoes, and the plan that was reviewed. */
const REQUEST = `json_object('commitId', ?, 'undoes', json_extract(c.value, '$[1]'),
 'planDigest', ?)`;

/**
 * The only statements that make a revoked membership active again. They name the exact ended
 * membership, by its epoch.
 */
function giveBackStatements(write: Write): AuthLinkStatement[] {
	const { groupId, scopeId, commitId, digest, signedBy, now } = write;
	const own = ownReceipts(commitId);
	const items = JSON.stringify(
		write.devices.map(({ deviceId, effectId, epoch, nextEpoch }) => [
			deviceId,
			effectId,
			epoch,
			nextEpoch,
		]),
	);
	return [
		{
			sql: `INSERT INTO main.coordinator_access_commits
			 (commit_id, group_id, kind, subject_id, event, signed_by_device_id, created_at)
			 VALUES (?, ?, 'event', ?, '${GIVE_BACK_EVENT}', ?, ?)`,
			values: [commitId, groupId, scopeId, signedBy, now],
		},
		{
			sql: `INSERT INTO main.coordinator_scope_membership_effect_receipts(
			 effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
			 membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
			 signed_manifest_json, updated_at, created_at)
			 SELECT ? || c.key, 'grant', ${REQUEST}, 1, s.scope_id, m.device_id, 'member', 'active',
			  json_extract(c.value, '$[3]'), s.coordinator_id, s.group_id, s.manifest_issuer_device_id,
			  s.manifest_hash, NULL, ?, ?
			 FROM json_each(?) c JOIN main.coordinator_scopes s ON s.scope_id = ?
			 JOIN main.coordinator_scope_memberships m ON m.scope_id = s.scope_id
			  AND m.device_id = json_extract(c.value, '$[0]') AND m.status = 'revoked'
			  AND m.membership_epoch = json_extract(c.value, '$[2]')`,
			values: [effectPrefix(commitId), commitId, digest, now, now, items, scopeId],
		},
		auditStatement(own, { type: GIVE_BACK_ACTOR_TYPE, id: signedBy }),
		{
			sql: `UPDATE main.coordinator_scope_memberships AS m
			 SET role = r.role, status = r.status, membership_epoch = r.membership_epoch,
			  coordinator_id = r.coordinator_id, group_id = r.group_id,
			  manifest_issuer_device_id = r.manifest_issuer_device_id,
			  manifest_hash = r.manifest_hash, signed_manifest_json = r.signed_manifest_json,
			  updated_at = r.updated_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 WHERE ${own.sql} AND r.action = 'grant' AND m.scope_id = r.scope_id
			  AND m.device_id = r.device_id AND m.status = 'revoked'
			  AND m.membership_epoch < r.membership_epoch`,
			values: own.values,
		},
		{
			// Raises when a row was left out or holds other values, and undoes the whole write.
			sql: `SELECT CASE WHEN (SELECT count(*) FROM json_each(?) c
			 JOIN main.coordinator_scope_membership_effect_receipts r ON r.effect_id = ? || c.key
			  AND r.scope_id = ? AND r.device_id = json_extract(c.value, '$[0]')
			  AND r.action = 'grant' AND r.status = 'active' AND r.request_json = ${REQUEST}
			  AND r.membership_epoch = json_extract(c.value, '$[3]')
			 WHERE ${revocationsAppliedSql}) = json_array_length(?)
			 AND (SELECT count(*) FROM main.coordinator_scope_memberships
			  WHERE scope_id = ? AND status = 'active') = ?
			 THEN 1 ELSE json_extract('{}', 'space_give_back_incomplete') END AS complete`,
			values: [
				...[items, effectPrefix(commitId), scopeId, commitId, digest, items, scopeId],
				write.active + write.devices.length,
			],
		},
	];
}

/**
 * Gives the Space back to the devices that the admin confirmed, and to no other. It works the
 * plan out again, and refuses when anything has changed since the preview. The audience and its
 * revision stay as they are, so that one give-back doesn't prevent the next.
 */
export async function commitGiveBack(
	backend: CommitBackend,
	input: GiveBackCommit,
	options: StorageLayoutOptions = {},
): Promise<CommittedGiveBack | GiveBackRefusal> {
	const { groupId, scopeId, deviceIds } = input;
	const confirmed = new Set(deviceIds);
	if (confirmed.size !== deviceIds.length || confirmed.size === 0)
		return refuse("audience_invalid");
	if (confirmed.size > MAX_GIVE_BACK_DEVICES) return refuse("audience_too_large");
	const planned = await planGiveBack(backend, input, options);
	if ("kind" in planned) return planned;
	const { plan, active, enrollments, refusedInGroup, guards } = planned;
	if (plan.revision !== input.revision) return refuse("audience_revision_conflict");
	// An older admin device could end the access again, and later ones can be added to a group.
	const reviewed = { digest: plan.digest, needsUpgradeConfirmation: true };
	const refusal = await reviewRefusal({ plan: reviewed, enrollments, refusedInGroup }, input);
	if (refusal) return refusal;
	const devices = plan.devices.filter(({ deviceId }) => confirmed.has(deviceId));
	if (devices.length !== confirmed.size) return refuse("device_not_returnable");

	const { digest } = plan;
	const commitId = globalThis.crypto.randomUUID();
	const statements = giveBackStatements({
		groupId,
		scopeId,
		devices,
		active,
		digest,
		commitId,
		signedBy: input.signedBy.deviceId,
		now: new Date().toISOString(),
	});
	if (![...guards, ...statements].every(({ values }) => canBind(values)))
		return refuse("audience_too_large");
	const written = await writeGuarded(backend, guards, statements);
	if (written !== "committed") return refuse("audience_plan_changed");
	return { kind: "committed", groupId, scopeId, commitId, deviceIds: [...confirmed], digest };
}
