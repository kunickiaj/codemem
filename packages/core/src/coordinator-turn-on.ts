import {
	deriveSpaceMembers,
	type KeyCheck,
	keyCheck,
	onlyAbout,
} from "./coordinator-audience-derivation.js";
import type { IdSource } from "./coordinator-audience-evidence.js";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { groupAccessStorage } from "./coordinator-group-access-gate.js";
import {
	CoordinatorMembershipError,
	type CoordinatorMembershipErrorCode,
} from "./coordinator-membership-effects.js";
import { groupsRestoringDevice, restoredAccessVerdict } from "./coordinator-restored-access.js";
import { readAudiences, type SpaceEvidence } from "./coordinator-space-audience-read.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/*
 * In an adopted group, turning a device on makes the memberships it kept count again. That is
 * allowed only when every Space where the device holds a current membership still admits it, by
 * the rules of an audience edit. A Space that doesn't, or that can't be worked out, refuses the
 * whole turn-on. Nothing is ended: an admin changes who that Space admits and tries again.
 */

export interface TurnOnRefusedSpace {
	readonly scopeId: string;
	readonly label: string;
	/** A refusal of the audience, or why it couldn't be worked out. */
	readonly reason: string;
}

const REASONS: Partial<Record<string, string>> = {
	device_refused: "it's refused there",
	device_excluded: "a Team excludes it",
	device_not_reviewed: "a Team hasn't reviewed it",
	not_in_audience: "the Space doesn't list it, its person or its Team",
	audience_unavailable: "the Space's list can't be read",
	device_changed: "the Space lists it with another key or owner",
	team_choice_changed: "a Team reviewed it with another key or owner",
	ownership_unverified: "its owner isn't confirmed",
	device_key_unverified: "its key can't be checked",
};

/** Labels and reasons come from stored rows or a remote answer, and reach a terminal. */
const printable = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");

function refusalMessage(spaces: readonly TurnOnRefusedSpace[]): string {
	const named = spaces.map(({ label, reason }) => {
		const why = REASONS[reason] ?? `the Space can't be checked: ${printable(reason)}`;
		return `"${printable(label)}" (${why})`;
	});
	return `The device stays off. These Spaces don't give it access: ${named.join("; ")}. Change who each Space admits, then turn the device on.`;
}

/** Answers like every other refusal of a managed group, and also names the Spaces. */
export class CoordinatorTurnOnRefusedError extends CoordinatorMembershipError {
	constructor(readonly spaces: readonly TurnOnRefusedSpace[]) {
		super("scope_membership_managed" satisfies CoordinatorMembershipErrorCode);
		this.message = spaces.length
			? refusalMessage(spaces)
			: "The device stays off. This group is too large to check which Spaces give it access.";
	}

	/** The Spaces as the route sends them. */
	refusedSpaces() {
		return this.spaces.map(({ scopeId, label, reason }) => ({ scope_id: scopeId, label, reason }));
	}

	/**
	 * Reads `refusedSpaces` back from an answer. An empty list means the group was too large to
	 * check. Null for an answer that isn't a list, or that names no Space it can be read from.
	 */
	static fromAnswer(rows: unknown): CoordinatorTurnOnRefusedError | null {
		if (!Array.isArray(rows)) return null;
		const spaces = rows.flatMap((row) => {
			const { scope_id: scopeId, label, reason } = (row ?? {}) as Record<string, unknown>;
			return typeof scopeId === "string" && typeof label === "string" && typeof reason === "string"
				? [{ scopeId, label, reason }]
				: [];
		});
		if (rows.length > 0 && spaces.length === 0) return null;
		return new CoordinatorTurnOnRefusedError(spaces);
	}
}

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch">> &
	Pick<AuthLinkBackend, "checkTemp">;

interface Device {
	readonly groupId: string;
	readonly deviceId: string;
}

/** The group's active Spaces where the device holds a membership that would count. */
const currentSpaces = ({ groupId, deviceId }: Device): IdSource => ({
	sql: `SELECT s.scope_id FROM main.coordinator_scope_memberships m
	 JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id
	 WHERE s.group_id = ? AND s.status = 'active' AND m.device_id = ? AND m.status = 'active'
	  AND m.membership_epoch >= s.membership_epoch`,
	values: [groupId, deviceId],
});

const teamsOf = ({ sql, values }: IdSource): IdSource => ({
	sql: `SELECT subject_id FROM main.coordinator_space_audience_entries
	 WHERE kind = 'team' AND scope_id IN (${sql})`,
	values,
});

const namedSpaces = ({ sql, values }: IdSource) => ({
	sql: `SELECT json_object('scopeId', scope_id, 'label', label) AS row
	 FROM main.coordinator_scopes WHERE scope_id IN (${sql}) ORDER BY row`,
	values,
});

/** Whether this turn-on would make a stored membership count again in an adopted group. */
async function restoresInAdoptedGroup(
	backend: Backend,
	{ groupId, deviceId }: Device,
): Promise<boolean> {
	const stored = await backend.first<{ publicKey: string }>({
		sql: "SELECT public_key AS publicKey FROM enrolled_devices WHERE group_id = ? AND device_id = ?",
		values: [groupId, deviceId],
	});
	if (!stored) return false;
	const restored = groupsRestoringDevice({
		groupIds: [groupId],
		deviceId,
		publicKey: stored.publicKey,
	});
	const layout = await backend.first<{ storage: string }>(groupAccessStorage());
	const row = await backend.first<{ verdict: string }>(
		restoredAccessVerdict(layout?.storage, restored, { checkTemp: backend.checkTemp }),
	);
	return row?.verdict === "adopted";
}

/** Why the Space no longer admits the device, or null when it still does. */
async function refusalIn(
	{ snapshot, entries }: SpaceEvidence,
	deviceId: string,
	hasKey: KeyCheck,
): Promise<string | null> {
	const about = entries.filter((entry) => entry.kind !== "device" || entry.deviceId === deviceId);
	const lists = await deriveSpaceMembers(onlyAbout(deviceId, snapshot), about, hasKey);
	if (lists.kind !== "complete") return lists.problem;
	if (lists.unchanged.includes(deviceId)) return null;
	return lists.lostAccess.find((lost) => lost.deviceId === deviceId)?.reason ?? "not_in_audience";
}

/**
 * For a turn-on that restores access in an adopted group: the guards that its write runs first,
 * so that it fails when anything checked here has changed. Null when this rule doesn't apply,
 * and the check for restored access decides. Throws when a Space refuses the device.
 */
export async function adoptedTurnOnGuards(
	backend: Backend,
	device: Device,
	options: StorageLayoutOptions = { checkTemp: backend.checkTemp },
): Promise<readonly AuthLinkStatement[] | null> {
	// A read that fails here is left to the check for restored access, which refuses then.
	if (!(await restoresInAdoptedGroup(backend, device).catch(() => false))) return null;
	const spaces = currentSpaces(device);
	const target = { groupId: device.groupId, spaces, teams: teamsOf(spaces) };
	const reading = await readAudiences(
		backend,
		{ ...target, extras: [namedSpaces(spaces)] },
		options,
	);
	if (reading === "audience_too_large") throw new CoordinatorTurnOnRefusedError([]);
	if (typeof reading === "string")
		throw new CoordinatorMembershipError("scope_membership_authority_unavailable");
	const hasKey = keyCheck();
	const refused: TurnOnRefusedSpace[] = [];
	for (const row of reading.extras[0] as { scopeId: string; label: string }[]) {
		const header = reading.headers.find((candidate) => candidate.scopeId === row.scopeId);
		const space = header && reading.space(header);
		const reason = space ? await refusalIn(space, device.deviceId, hasKey) : "audience_unavailable";
		if (reason) refused.push({ ...row, reason });
	}
	if (refused.length > 0) throw new CoordinatorTurnOnRefusedError(refused);
	return reading.guards;
}
