/**
 * The person invitations that a save of a Space's audience cancels: the pending ones to that Space
 * that are recorded as being for somebody the save takes out of it. They are recognised as for a
 * Team removal.
 *
 * Approval refuses an invitation sent before access ended. When the person had no device with
 * access, nothing ends, and nothing records that they were taken out. The save then also cancels
 * the Space's unclaimed invitations to any address that isn't another account's, and it isn't
 * written while the coordinator can't check them. An address that the person's own account shows
 * is included then, also when another account shows it, because the person could claim it.
 *
 * A device entry can name a device that was removed from the group. Its owner is then read from
 * the device's ownership binding and this group's removal records. When they name nobody, or more
 * than one person, nobody is guessed: the save also cancels the unclaimed invitations to every
 * address, except one that only accounts of people whom the Space still names show.
 *
 * The answer lists the addresses that the admin who saves needs to invite again. It goes to the
 * signed preview and save requests only. A Team removal answers numbers only.
 */

import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	END_PENDING_SQL,
	PERSON_INVITATION_STORAGE_VERSION,
} from "./coordinator-person-invitation.js";
import {
	PERSON_INVITATION_PRESENT_SQL,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";
import type { PinnedAudiencePlan } from "./coordinator-space-audience-plan.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import {
	addressShownBy,
	CLAIMED_BY_PERSON,
	PERSONS_ADDRESS,
	SENT_TO_PERSON,
	SOMEBODY_ELSES_ADDRESS,
} from "./coordinator-team-member-removal-invitations.js";

/**
 * `may_be_others`: some of the cancelled ones may have been meant for somebody else. `addresses`:
 * one for each cancelled invitation. It has fewer than `cancelled`, or is left out, when the
 * coordinator can't tell them all.
 */
export type SpaceSaveInvitations =
	| {
			readonly checked: true;
			readonly cancelled: number;
			readonly may_be_others: boolean;
			readonly addresses?: readonly string[];
	  }
	| { readonly checked: false; readonly may_be_others: boolean };

type Backend = {
	first<T>(statement: AuthLinkStatement): Promise<T | null | undefined>;
};

/** The owner of each device that is enrolled or still a member. */
function knownOwners(planned: PinnedAudiencePlan) {
	const owners = new Map(
		planned.unenrolledOwners.map((row) => [row.deviceId, row.identityId as string | null]),
	);
	for (const row of planned.enrollments)
		owners.set(row.deviceId, row.ownerIdentityId ?? row.identityId);
	return owners;
}

/**
 * The devices that are no longer enrolled whose own entry the save takes out. An enrolled device
 * without an owner is left alone: its access ends here, which is recorded.
 */
function removedDevices(planned: PinnedAudiencePlan): string[] {
	const owners = knownOwners(planned);
	const devices = (entries: readonly CoordinatorAudienceEntry[]) =>
		entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : []));
	const kept = new Set(devices(planned.plan.entries));
	return devices(planned.storedEntries).filter((id) => !kept.has(id) && !owners.has(id));
}

/** Everybody whom the ownership binding and the removal records of this group name. */
async function recordedOwners(backend: Backend, planned: PinnedAudiencePlan) {
	const devices = removedDevices(planned);
	if (devices.length === 0) return new Map<string, string[]>();
	const { coordinatorId, groupId } = planned.plan;
	const row = await backend.first<{ owners: string }>({
		sql: `SELECT json_group_array(json_array(d.value, o.identity_id)) AS owners
		 FROM json_each(?) d LEFT JOIN (
		  SELECT device_id, identity_id FROM main.coordinator_device_ownership_bindings
		   WHERE coordinator_id = ?
		  UNION SELECT device_id, identity_id FROM main.coordinator_device_removals
		   WHERE group_id = ?) o ON o.device_id = d.value`,
		values: [JSON.stringify(devices), coordinatorId, groupId],
	});
	const owners = new Map<string, string[]>(devices.map((device) => [device, []]));
	for (const [device, identity] of JSON.parse(row?.owners ?? "null") as [string, string | null][])
		if (identity) owners.get(device)?.push(identity);
	return owners;
}

interface TakenOut {
	/** Each with whether no device of theirs loses access. A null person is an unknown owner. */
	readonly people: readonly [identityId: string | null, withoutDevice: number][];
	/** Everybody whom the audience names after the save. */
	readonly named: readonly string[];
}

/** Who the save takes out. `recorded` has the possible owners of each removed device. */
function takenOut(planned: PinnedAudiencePlan, recorded: ReadonlyMap<string, string[]>): TakenOut {
	const owners = knownOwners(planned);
	const rosters = new Map(planned.plan.teams.map((team) => [team.teamId, team.roster]));
	const members = (teamId: string) => {
		const roster = rosters.get(teamId);
		const removed = new Set(roster?.removedIdentityIds);
		return roster?.memberIdentityIds.filter((id) => !removed.has(id)) ?? [];
	};
	const named = (entries: readonly CoordinatorAudienceEntry[]) =>
		entries.flatMap((entry) => {
			if (entry.kind === "identity") return [entry.identityId];
			if (entry.kind === "team") return members(entry.teamId);
			return owners.get(entry.deviceId) ?? [];
		});
	const losing = new Set(planned.plan.loses.flatMap((deviceId) => owners.get(deviceId) ?? []));
	const after = new Set(named(planned.plan.entries));
	// A recorded owner only counts as taken out: a removed device gets no access that keeps them.
	const before = new Set([
		...named(planned.storedEntries),
		...losing,
		...[...recorded.values()].flat(),
	]);
	const people: [string | null, number][] = [...before]
		.filter((id) => !after.has(id))
		.map((id) => [id, losing.has(id) ? 0 : 1]);
	if ([...recorded.values()].some((candidates) => candidates.length !== 1)) people.push([null, 1]);
	return { people, named: [...after] };
}

const STILL_NAMED = "c.identity_id IN (SELECT value FROM json_each(q.named))";
/** Only accounts of people whom the Space still names show the address. */
const ONLY_THE_NAMEDS_ADDRESS = `(${addressShownBy(STILL_NAMED)}
  AND NOT ${addressShownBy(`NOT ${STILL_NAMED}`)})`;

/** The pending invitations to the Space that the save cancels. */
const CANCELLED_SQL = `SELECT p.invitation_id
 FROM (SELECT ? AS group_id, ? AS scope_id, ? AS now, ? AS named,
  json_extract(value, '$[0]') AS identity_id, json_extract(value, '$[1]') AS without_device
  FROM json_each(?)) q
 JOIN main.coordinator_person_invitations p ON p.group_id = q.group_id
  AND p.version = ${PERSON_INVITATION_STORAGE_VERSION}
  AND p.destination_kind = 'space' AND p.destination_id = q.scope_id
  AND p.state IN ('invited', 'claimed') AND p.expires_at > q.now
 WHERE ${CLAIMED_BY_PERSON} OR ${SENT_TO_PERSON}
  OR (q.identity_id IS NOT NULL AND q.without_device = 1 AND p.state = 'invited'
   AND (NOT ${SOMEBODY_ELSES_ADDRESS} OR ${PERSONS_ADDRESS}))
  OR (q.identity_id IS NULL AND p.state = 'invited' AND NOT ${ONLY_THE_NAMEDS_ADDRESS})`;

export interface SpaceSaveCancellation {
	/** What the save would cancel now. Null when it takes nobody out. */
	readonly invitations: SpaceSaveInvitations | null;
	/** To write with the save. */
	readonly statements: readonly AuthLinkStatement[];
}

const NOTHING: SpaceSaveCancellation = { invitations: null, statements: [] };

/** A coordinator without the invitation tables has none. Altered ones can't be checked. */
async function storageState(backend: Backend, { checkTemp }: StorageLayoutOptions) {
	const present = checkTemp ? SQLITE_PERSON_INVITATION_PRESENT_SQL : PERSON_INVITATION_PRESENT_SQL;
	const row = await backend.first<{ ready: number; named: number }>({
		sql: `SELECT (${present}) AS ready, (SELECT count(*) FROM main.sqlite_schema
		 WHERE lower(name) = 'coordinator_person_invitations') AS named`,
		values: [],
	});
	if (row?.ready === 1) return "ready";
	return row?.named === 0 ? "absent" : "unchecked";
}

/** What matches now, and the write. It throws when what recognises an invitation can't be read. */
async function matching(backend: Backend, values: AuthLinkStatement["values"], now: string) {
	const row = await backend.first<{ addresses: string }>({
		sql: `SELECT json_group_array(intended_email) AS addresses
		 FROM main.coordinator_person_invitations WHERE invitation_id IN (${CANCELLED_SQL})`,
		values,
	});
	const statement = {
		sql: `${END_PENDING_SQL} AND invitation_id IN (${CANCELLED_SQL})`,
		values: [now, values[0] as string, ...values],
	};
	const addresses = (JSON.parse(row?.addresses ?? "null") as string[]).sort();
	return { addresses, statements: [statement] };
}

interface InvitedSpace {
	readonly groupId: string;
	readonly scopeId: string;
}

const OF_THE_SPACE = `FROM main.coordinator_person_invitations
 WHERE group_id = ? AND destination_kind = 'space' AND destination_id = ?`;

/**
 * The address of each open invitation to the Space, by its ID. An ended invitation keeps none, so
 * read them before the write. Empty when they can't be read, which must not stop the save.
 */
export async function openAddresses(backend: Backend, { groupId, scopeId }: InvitedSpace) {
	try {
		const row = await backend.first<{ open: string }>({
			sql: `SELECT json_group_array(json_array(invitation_id, intended_email)) AS open
			 ${OF_THE_SPACE} AND state IN ('invited', 'claimed')`,
			values: [groupId, scopeId],
		});
		return new Map(JSON.parse(row?.open ?? "[]") as [string, string][]);
	} catch {
		return new Map<string, string>();
	}
}

/**
 * What the write at `now` cancelled. Invitations can change after they were first matched, so this
 * reads which ones ended. One made after `open` was read has no address here.
 */
export async function writtenCancellation(
	backend: Backend,
	{ groupId, scopeId }: InvitedSpace,
	predicted: SpaceSaveInvitations & { readonly checked: true },
	open: ReadonlyMap<string, string>,
	now: string,
): Promise<SpaceSaveInvitations> {
	const { may_be_others } = predicted;
	try {
		const row = await backend.first<{ ended: string }>({
			sql: `SELECT json_group_array(invitation_id) AS ended
			 ${OF_THE_SPACE} AND state = 'cancelled' AND cancelled_at = ?`,
			values: [groupId, scopeId, now],
		});
		const ended = JSON.parse(row?.ended ?? "null") as string[];
		const addresses = ended.flatMap((id) => open.get(id) ?? []).sort();
		return { checked: true, cancelled: ended.length, may_be_others, addresses };
	} catch {
		// The addresses that were matched before may not be the ones that were cancelled.
		return { checked: true, cancelled: predicted.cancelled, may_be_others };
	}
}

/** Reads what a planned save cancels. It writes nothing and never throws. */
export async function spaceSaveCancellation(
	backend: Backend,
	planned: PinnedAudiencePlan,
	options: StorageLayoutOptions,
	now: string,
): Promise<SpaceSaveCancellation> {
	let taken: TakenOut;
	try {
		taken = takenOut(planned, await recordedOwners(backend, planned));
	} catch {
		// Somebody may be taken out without a device, and nothing would record it.
		return { invitations: { checked: false, may_be_others: true }, statements: [] };
	}
	const { people, named } = taken;
	if (people.length === 0) return NOTHING;
	const mayBeOthers = people.some(([, withoutDevice]) => withoutDevice === 1);
	const found = (addresses: string[], statements: readonly AuthLinkStatement[]) => ({
		invitations: {
			checked: true as const,
			cancelled: addresses.length,
			may_be_others: mayBeOthers,
			addresses,
		},
		statements,
	});
	const unchecked: SpaceSaveCancellation = {
		invitations: { checked: false, may_be_others: mayBeOthers },
		statements: [],
	};
	const { groupId, scopeId } = planned.plan;
	try {
		const storage = await storageState(backend, options);
		if (storage === "absent") return found([], []);
		if (storage === "unchecked") return unchecked;
		const values = [groupId, scopeId, now, JSON.stringify(named), JSON.stringify(people)];
		const matched = await matching(backend, values, now);
		return found(matched.addresses, matched.statements);
	} catch {
		return unchecked;
	}
}
