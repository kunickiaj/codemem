import {
	type AudienceSnapshot,
	deriveSpaceMembers,
	type KeyCheck,
	keyCheck,
} from "./coordinator-audience-derivation.js";
import type { IdSource } from "./coordinator-audience-evidence.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { requireReadBatch, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type AudienceReading,
	readAudiences,
	type SpaceEvidence,
} from "./coordinator-space-audience-read.js";
import {
	membershipStatements,
	type SpaceMembershipChanges,
} from "./coordinator-space-membership-write.js";

/**
 * Gives a device the memberships that a Team entry admits it to, after an event that can make
 * this true. It only adds. In an adopted group, a Space gets the device when all of this holds:
 * - a Team that the Space names admits the device, and no Team of the Space refuses it
 * - the device's person wasn't removed from any Team of the Space. Another Team can still admit
 *   them, but an admin decides that in an edit
 * - the device never had a membership there, not even one that was revoked
 * - an audience or roster edit has added a device in the group before. That edit had the admin's
 *   word that every admin device runs 0.53 or newer, which an event can't ask for
 *
 * A person entry or the device's own entry doesn't count. The device then waits for the next edit,
 * and so it does whenever something here fails.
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

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;

/** The actor type of a membership that an event added. */
const DEVICE_EVENT_ACTOR_TYPE = "device_event";
/** Something else in the group can change between the read and the write. */
const ATTEMPTS = 3;

/** Active Spaces of the group that name a Team of the device's person, and never had the device. */
const spacesToCheck = (groupId: string, deviceId: string): IdSource => ({
	sql: `SELECT x.scope_id FROM main.coordinator_space_audience_entries x
	 JOIN main.coordinator_scopes s ON s.scope_id = x.scope_id
	 JOIN main.coordinator_team_members p ON p.team_id = x.subject_id
	 JOIN main.enrolled_devices e ON e.group_id = s.group_id AND e.identity_id = p.identity_id
	 WHERE x.kind = 'team' AND s.status = 'active' AND s.group_id = ? AND e.device_id = ?
	  AND NOT EXISTS (SELECT 1 FROM main.coordinator_scope_memberships m
	   WHERE m.scope_id = x.scope_id AND m.device_id = e.device_id)`,
	values: [groupId, deviceId],
});

const teamsOf = ({ sql, values }: IdSource): IdSource => ({
	sql: `SELECT subject_id FROM main.coordinator_space_audience_entries
	 WHERE kind = 'team' AND scope_id IN (${sql})`,
	values,
});

/** Evidence about another device can be out of date. That stops an edit, but not this device. */
const onlyAbout = (deviceId: string, snapshot: AudienceSnapshot): AudienceSnapshot => {
	const ofDevice = (row: { readonly deviceId: string }) => row.deviceId === deviceId;
	return {
		...snapshot,
		enrollments: snapshot.enrollments.filter(ofDevice),
		members: snapshot.members.filter(ofDevice),
		teams: snapshot.teams.map((team) => ({
			...team,
			deviceChoices: team.deviceChoices.filter(ofDevice),
		})),
	};
};

/** Whether the device's person was removed from any Team that the Space names. */
function personRemoved({ snapshot, entries }: SpaceEvidence, deviceId: string): boolean {
	const person = snapshot.enrollments.find((row) => row.deviceId === deviceId)?.identityId;
	return snapshot.teams.some(
		({ teamId, removedIdentityIds }) =>
			entries.some((entry) => entry.kind === "team" && entry.teamId === teamId) &&
			removedIdentityIds.includes(person ?? ""),
	);
}

/** What the Space's Teams give the device, by the rules of an edit, or null when it has to wait. */
async function gainIn(
	space: SpaceEvidence,
	deviceId: string,
	hasKey: KeyCheck,
): Promise<SpaceMembershipChanges | null> {
	if (personRemoved(space, deviceId)) return null;
	const { scopeId, snapshot, entries } = space;
	const teams = entries.filter(({ kind }) => kind === "team");
	const lists = await deriveSpaceMembers(onlyAbout(deviceId, snapshot), teams, hasKey);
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
	const hasKey = keyCheck();
	const gains: SpaceMembershipChanges[] = [];
	for (const header of reading.headers) {
		const found = reading.space(header);
		const gain = found && (await gainIn(found, deviceId, hasKey));
		if (gain) gains.push(gain);
	}
	return gains;
}

/**
 * The commit row says why the device has access. The second statement raises when a trigger
 * skipped or changed the row, and nothing of the batch is then stored.
 */
function commitStatements(
	row: readonly [id: string, group: string, device: string, event: string],
) {
	return [
		{
			sql: `INSERT INTO main.coordinator_access_commits
			 (commit_id, group_id, kind, subject_id, event, created_at)
			 VALUES (?, ?, 'event', ?, ?, ?)`,
			values: [...row, new Date().toISOString()],
		},
		{
			sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM main.coordinator_access_commits
			  WHERE commit_id = ? AND group_id = ? AND kind = 'event' AND subject_id = ? AND event = ?)
			 THEN 1 ELSE json_extract('{}', 'event_commit_incomplete') END AS complete`,
			values: [...row],
		},
	];
}

async function grantInGroup(
	backend: Backend,
	groupId: string,
	{ event, deviceId }: DeviceEvent,
): Promise<void> {
	const spaces = spacesToCheck(groupId, deviceId);
	const target = { groupId, spaces, teams: teamsOf(spaces) };
	for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
		const reading = await readAudiences(backend, target, {});
		if (typeof reading === "string" || !reading.hasAdded) return;
		const gains = await gainsIn(reading, deviceId);
		if (gains.length === 0) return;
		const commitId = globalThis.crypto.randomUUID();
		const written = await writeGuarded(backend, reading.guards, [
			...commitStatements([commitId, groupId, deviceId, event]),
			...membershipStatements({
				commitId,
				actor: { type: DEVICE_EVENT_ACTOR_TYPE, id: deviceId },
				now: new Date().toISOString(),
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
	backend: Pick<AuthLinkBackend, "first" | "readBatch" | "batch">,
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
