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
 * The answer holds only numbers, as for a Team removal.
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
	CLAIMED_BY_PERSON,
	PERSONS_ADDRESS,
	SENT_TO_PERSON,
	SOMEBODY_ELSES_ADDRESS,
} from "./coordinator-team-member-removal-invitations.js";

/** `may_be_others`: some of the cancelled ones may have been meant for somebody else. */
export type SpaceSaveInvitations =
	| { readonly checked: true; readonly cancelled: number; readonly may_be_others: boolean }
	| { readonly checked: false; readonly may_be_others: boolean };

type Backend = {
	first<T>(statement: AuthLinkStatement): Promise<T | null | undefined>;
};

/** Who the save takes out, each with whether no device of theirs loses access. */
function takenOut(planned: PinnedAudiencePlan): [identityId: string, withoutDevice: number][] {
	const owners = new Map(
		planned.unenrolledOwners.map((row) => [row.deviceId, row.identityId as string | null]),
	);
	for (const row of planned.enrollments)
		owners.set(row.deviceId, row.ownerIdentityId ?? row.identityId);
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
	const before = new Set([...named(planned.storedEntries), ...losing]);
	return [...before].filter((id) => !after.has(id)).map((id) => [id, losing.has(id) ? 0 : 1]);
}

/** The pending invitations to the Space that the save cancels. */
const CANCELLED_SQL = `SELECT p.invitation_id
 FROM (SELECT ? AS group_id, ? AS scope_id, ? AS now,
  json_extract(value, '$[0]') AS identity_id, json_extract(value, '$[1]') AS without_device
  FROM json_each(?)) q
 JOIN main.coordinator_person_invitations p ON p.group_id = q.group_id
  AND p.version = ${PERSON_INVITATION_STORAGE_VERSION}
  AND p.destination_kind = 'space' AND p.destination_id = q.scope_id
  AND p.state IN ('invited', 'claimed') AND p.expires_at > q.now
 WHERE ${CLAIMED_BY_PERSON} OR ${SENT_TO_PERSON}
  OR (q.without_device = 1 AND p.state = 'invited'
   AND (NOT ${SOMEBODY_ELSES_ADDRESS} OR ${PERSONS_ADDRESS}))`;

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

/** Whether anybody has a pending invitation to the Space. */
async function hasPending(backend: Backend, groupId: string, scopeId: string, now: string) {
	const row = await backend.first<{ pending: number }>({
		sql: `SELECT EXISTS (SELECT 1 FROM main.coordinator_person_invitations
		 WHERE group_id = ? AND destination_kind = 'space' AND destination_id = ?
		  AND state IN ('invited', 'claimed') AND expires_at > ?) AS pending`,
		values: [groupId, scopeId, now],
	});
	return row?.pending !== 0;
}

/** The count and the write, when the storage and what recognises an invitation can be read. */
async function matching(backend: Backend, values: AuthLinkStatement["values"], now: string) {
	const row = await backend.first<{ cancelled: number }>({
		sql: `SELECT count(DISTINCT invitation_id) AS cancelled FROM (${CANCELLED_SQL})`,
		values,
	});
	const statement = {
		sql: `${END_PENDING_SQL} AND invitation_id IN (${CANCELLED_SQL})`,
		values: [now, values[0] as string, ...values],
	};
	return { cancelled: row?.cancelled ?? 0, statements: [statement] };
}

/** How many invitations to the Space the write at `now` cancelled. */
export async function cancelledBySave(
	backend: Backend,
	{ groupId, scopeId }: { readonly groupId: string; readonly scopeId: string },
	now: string,
) {
	const row = await backend.first<{ cancelled: number }>({
		sql: `SELECT count(*) AS cancelled FROM main.coordinator_person_invitations
		 WHERE group_id = ? AND destination_kind = 'space' AND destination_id = ?
		  AND state = 'cancelled' AND cancelled_at = ?`,
		values: [groupId, scopeId, now],
	});
	return row?.cancelled ?? 0;
}

/** Reads what a planned save cancels. It writes nothing and never throws. */
export async function spaceSaveCancellation(
	backend: Backend,
	planned: PinnedAudiencePlan,
	options: StorageLayoutOptions,
	now: string,
): Promise<SpaceSaveCancellation> {
	const people = takenOut(planned);
	if (people.length === 0) return NOTHING;
	const mayBeOthers = people.some(([, withoutDevice]) => withoutDevice === 1);
	const found = (cancelled: number, statements: readonly AuthLinkStatement[]) => ({
		invitations: { checked: true as const, cancelled, may_be_others: mayBeOthers },
		statements,
	});
	const unchecked: SpaceSaveCancellation = {
		invitations: { checked: false, may_be_others: mayBeOthers },
		statements: [],
	};
	const { groupId, scopeId } = planned.plan;
	try {
		const storage = await storageState(backend, options);
		if (storage === "absent") return found(0, []);
		if (storage === "ready") {
			const values = [groupId, scopeId, now, JSON.stringify(people)];
			const matched = await matching(backend, values, now).catch(() => null);
			if (matched) return found(matched.cancelled, matched.statements);
		}
		// With no invitation pending there is nothing to check.
		return (await hasPending(backend, groupId, scopeId, now)) ? unchecked : found(0, []);
	} catch {
		return unchecked;
	}
}
