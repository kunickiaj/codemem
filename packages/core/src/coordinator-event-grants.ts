import {
	deriveSpaceMembers,
	type KeyCheck,
	keyCheck,
	onlyAbout,
} from "./coordinator-audience-derivation.js";
import type { IdSource } from "./coordinator-audience-evidence.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { authLinkLiveGenerationSql } from "./coordinator-auth-link-liveness.js";
import { type AuthRead, requireReadBatch, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type AudienceReading,
	changedAccounts,
	readAudiences,
	type SpaceEvidence,
} from "./coordinator-space-audience-read.js";
import {
	membershipStatements,
	type SpaceMembershipChanges,
} from "./coordinator-space-membership-write.js";

/**
 * Gives a device the memberships that a Team or a direct share admits it to, after an event that
 * can make this true. It only adds. In an adopted group, a Space gets the device when all of this
 * holds:
 * - a Team that the Space names admits the device, or the Space names the device's person
 *   directly. No Team of the Space refuses it
 * - the device's person wasn't removed from any Team of the Space. Another Team can still admit
 *   them, but an admin decides that in an edit
 * - the device never had a membership there, not even one that was revoked
 * - the device's person has an account linked now. An ownership record stays when the account is
 *   disconnected, and turning a device on asks for no sign-in
 * - that person has never been linked to another account. An admin decides that in an edit too
 * - an audience or roster edit has added a device in the group before. That edit had the admin's
 *   word that every admin device runs 0.55 or newer, which an event can't ask for
 *
 * A direct share also asks the Teams of the group, whether or not the Space names them:
 * - the person is on a Team that takes all devices. So a person on no such Team waits for an edit
 * - no Team excludes the device or has a denial for it
 *
 * The device's own entry doesn't count. The device then waits for the next edit, and so it does
 * whenever something here fails.
 *
 * This runs in a transaction or batch of its own, after the event's own write. A problem with an
 * audience must not make a sign-in or an enrollment fail. So it must never use what the event
 * read: it reads everything again, and the write checks that none of it has changed since.
 */

/** Stored as `event` of the commit. */
export type AccessEvent =
	| "device_claimed"
	| "device_enabled"
	| "device_rebound"
	| "device_rejoined"
	| "owner_enrolled";

export interface DeviceEvent {
	readonly event: AccessEvent;
	readonly deviceId: string;
	/** Where it happened. Left out when it concerns every group that has the device. */
	readonly groupIds?: readonly string[];
}

type GrantBackend = Pick<AuthLinkBackend, "checkTemp" | "first" | "readBatch" | "batch">;
type Backend = GrantBackend & Required<Pick<AuthLinkBackend, "readBatch">>;

/** The actor type of a membership that an event added. */
const DEVICE_EVENT_ACTOR_TYPE = "device_event";
/** Something else in the group can change between the read and the write. */
const ATTEMPTS = 3;

/** The ownership record comes from a sign-in, and an account is linked to its Identity now. */
const ACCOUNT_LINKED_SQL = `EXISTS (SELECT 1 FROM main.coordinator_device_ownership_bindings b
	 JOIN main.coordinator_auth_account_links l
	  ON l.coordinator_id = b.coordinator_id AND l.identity_id = b.identity_id
	 WHERE b.device_id = e.device_id AND b.key_id = e.key_id AND b.identity_id = e.identity_id
	  AND b.provenance = 'owner_enrollment'
	  AND ${authLinkLiveGenerationSql({ link: "l", connections: true, storedTables: true })})`;

/**
 * Active Spaces of the group that name the device's person, directly or through a Team, and never
 * had the device.
 */
const spacesToCheck = (groupId: string, deviceId: string): IdSource => ({
	sql: `SELECT x.scope_id FROM main.coordinator_space_audience_entries x
	 JOIN main.coordinator_scopes s ON s.scope_id = x.scope_id
	 JOIN main.enrolled_devices e ON e.group_id = s.group_id
	 WHERE ((x.kind = 'identity' AND x.subject_id = e.identity_id)
	   OR (x.kind = 'team' AND EXISTS (SELECT 1 FROM main.coordinator_team_members p
	    WHERE p.team_id = x.subject_id AND p.identity_id = e.identity_id)))
	  AND s.status = 'active' AND s.group_id = ? AND e.device_id = ?
	  AND NOT EXISTS (SELECT 1 FROM main.coordinator_scope_memberships m
	   WHERE m.scope_id = x.scope_id AND m.device_id = e.device_id)
	  AND ${ACCOUNT_LINKED_SQL}`,
	values: [groupId, deviceId],
});

const teamsOf = ({ sql, values }: IdSource): IdSource => ({
	sql: `SELECT subject_id FROM main.coordinator_space_audience_entries
	 WHERE kind = 'team' AND scope_id IN (${sql})`,
	values,
});

/**
 * Whether the group's Teams let the device have a Space that names its person directly. It looks
 * at every Team of the group, and the write checks the answer again.
 */
const directShareRead = (groupId: string, deviceId: string): AuthRead => ({
	sql: `SELECT json_object('open',
	 EXISTS (SELECT 1 FROM main.enrolled_devices e
	  JOIN main.coordinator_team_members p ON p.identity_id = e.identity_id
	  JOIN main.coordinator_team_group_bindings g ON g.team_id = p.team_id AND g.group_id = e.group_id
	  JOIN main.coordinator_teams t ON t.team_id = p.team_id
	  WHERE e.group_id = ? AND e.device_id = ?
	   AND t.revision > 0 AND t.device_mode = 'person_all_devices'
	   AND NOT EXISTS (SELECT 1 FROM main.coordinator_team_member_removals r
	    WHERE r.group_id = g.group_id AND r.team_id = p.team_id AND r.identity_id = p.identity_id))
	 AND NOT EXISTS (SELECT 1 FROM main.coordinator_team_device_choices c
	  JOIN main.coordinator_team_group_bindings g ON g.team_id = c.team_id
	  WHERE g.group_id = ? AND c.device_id = ? AND c.decision = 'excluded')
	 AND NOT EXISTS (SELECT 1 FROM main.coordinator_team_recovery_denials d
	  WHERE d.group_id = ? AND d.device_id = ?)) AS row`,
	values: [groupId, deviceId, groupId, deviceId, groupId, deviceId],
});

const personOf = ({ snapshot }: SpaceEvidence, deviceId: string) =>
	snapshot.enrollments.find((row) => row.deviceId === deviceId)?.identityId;

/** Whether the device's person was removed from any Team that the Space names. */
function personRemoved(space: SpaceEvidence, deviceId: string): boolean {
	const person = personOf(space, deviceId);
	const { snapshot, entries } = space;
	return snapshot.teams.some(
		({ teamId, removedIdentityIds }) =>
			entries.some((entry) => entry.kind === "team" && entry.teamId === teamId) &&
			removedIdentityIds.includes(person ?? ""),
	);
}

/** The entries of the Space that an event counts for the device. */
function countedEntries(space: SpaceEvidence, deviceId: string, directShares: boolean) {
	const person = personOf(space, deviceId);
	return space.entries.filter(
		(entry) =>
			entry.kind === "team" ||
			(directShares && entry.kind === "identity" && entry.identityId === person),
	);
}

/** What the Space gives the device, by the rules of an edit, or null when it has to wait. */
async function gainIn(
	space: SpaceEvidence,
	deviceId: string,
	{ hasKey, directShares }: { hasKey: KeyCheck; directShares: boolean },
): Promise<SpaceMembershipChanges | null> {
	if (personRemoved(space, deviceId)) return null;
	const { scopeId, snapshot } = space;
	const entries = countedEntries(space, deviceId, directShares);
	const lists = await deriveSpaceMembers(onlyAbout(deviceId, snapshot), entries, hasKey);
	if (lists.kind !== "complete" || !lists.gains.includes(deviceId)) return null;
	const active = snapshot.members.filter(({ status }) => status === "active");
	return {
		scopeId,
		gains: [deviceId],
		loses: [],
		lostAccess: [],
		unchanged: active.map((member) => member.deviceId),
	};
}

async function gainsIn(reading: AudienceReading, deviceId: string) {
	if (changedAccounts(reading, [deviceId]).length > 0) return [];
	const [teams] = (reading.extras[0] ?? []) as { open: number }[];
	const rules = { hasKey: keyCheck(), directShares: teams?.open === 1 };
	const gains: SpaceMembershipChanges[] = [];
	for (const header of reading.headers) {
		const found = reading.space(header);
		const gain = found && (await gainIn(found, deviceId, rules));
		if (gain) gains.push(gain);
	}
	return gains;
}

async function grantInGroup(
	backend: Backend,
	groupId: string,
	{ event, deviceId }: DeviceEvent,
): Promise<void> {
	const spaces = spacesToCheck(groupId, deviceId);
	const extras = [directShareRead(groupId, deviceId)];
	const target = { groupId, spaces, teams: teamsOf(spaces), extras };
	for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
		const reading = await readAudiences(backend, target, { checkTemp: backend.checkTemp });
		if (typeof reading === "string" || !reading.hasAdded) return;
		const gains = await gainsIn(reading, deviceId);
		if (gains.length === 0) return;
		const commitId = globalThis.crypto.randomUUID();
		const now = new Date().toISOString();
		const written = await writeGuarded(backend, reading.guards, [
			{
				sql: `INSERT INTO main.coordinator_access_commits
				 (commit_id, group_id, kind, subject_id, event, created_at)
				 VALUES (?, ?, 'event', ?, ?, ?)`,
				values: [commitId, groupId, deviceId, event, now],
			},
			...membershipStatements({
				commitId,
				actor: { type: DEVICE_EVENT_ACTOR_TYPE, id: deviceId },
				now,
				spaces: gains,
			}),
		]);
		if (written === "committed") return;
	}
}

const adoptedGroups = ({ deviceId, groupIds }: DeviceEvent) => ({
	sql: `SELECT g.group_id AS groupId FROM main.coordinator_group_access g
	 JOIN main.enrolled_devices e ON e.group_id = g.group_id
	 WHERE g.state = 'adopted' AND e.device_id = ? AND e.enabled = 1
	  AND (? IS NULL OR g.group_id IN (SELECT value FROM json_each(?))) ORDER BY g.group_id`,
	values: [deviceId, ...Array(2).fill(groupIds ? JSON.stringify(groupIds) : null)],
});

/** Call this after the event is stored. It never throws, because the event has already happened. */
export async function grantAccessAfterEvent(
	backend: GrantBackend,
	event: DeviceEvent,
): Promise<void> {
	try {
		const { readBatch } = requireReadBatch(backend);
		const atomic: Backend = { ...backend, readBatch };
		const [groups = []] = await readBatch<{ groupId: string }>([adoptedGroups(event)]);
		// The device waits in this group. The other groups don't depend on it.
		for (const { groupId } of groups) await grantInGroup(atomic, groupId, event).catch(() => {});
	} catch {
		// The device waits for the next edit, which lists it under `gains`.
	}
}
