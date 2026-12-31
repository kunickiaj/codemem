/**
 * The person invitations that a removal from a Team cancels: the pending ones that are recorded as
 * being for the removed person, in the whole group, when they were issued before the removal.
 * Approval refuses each of them for that removal, whichever Team of the group it was from.
 *
 * An invitation names an email address, and an Identity only once an account with one has claimed
 * it. So it counts as the person's when
 * - its claim names the person's Identity,
 * - its claim names none, and the account that made it has only ever been connected to the person, or
 * - nobody has claimed it, and its address is the verified one of the person's connected account
 *   and of no account that is, or was, connected to somebody else.
 *
 * The address is the one from an account's last sign-in, because no earlier ones are kept. If it
 * passed to somebody whose account doesn't show it, their invitation is cancelled and has to be
 * sent again.
 *
 * Invitations to a Space stay open. Approval refuses them all, so none is refused for a removal.
 *
 * The answer holds only numbers. Which invitation matched would tell an admin whose address it is.
 */
import { connectionProfileColumns } from "./coordinator-account-connection-session.js";
import type { DeviceRemovalBackend, RemovalStatement } from "./coordinator-device-removal.js";
import {
	deleteEndedTeamNames,
	invitationTeamNamesPresent,
} from "./coordinator-invitation-team-name.js";
import {
	END_PENDING_SQL,
	PERSON_INVITATION_STORAGE_VERSION,
} from "./coordinator-person-invitation.js";
import { TEAM_REMOVAL_AFTER } from "./coordinator-person-invitation-removal-checks.js";
import {
	PERSON_INVITATION_PRESENT_SQL,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";
import {
	INVITATIONS_NOT_CHECKED,
	type RemovalInvitations,
	type RemovedMember,
} from "./coordinator-team-member-removal-access.js";
import {
	teamMembershipHistoryInstalled,
	teamMembershipHistoryTrusted,
} from "./coordinator-team-membership-history-read.js";

export interface RemovalInvitationOperations {
	/** What the removal would cancel. Writes nothing and never throws. */
	preview(member: RemovedMember, now: string): Promise<RemovalInvitations>;
	/**
	 * Put the statements after the one that records the removal, in the same transaction or batch.
	 * Null when the storage isn't as shipped.
	 */
	cancelling(
		member: RemovedMember,
		now: string,
	): Promise<{
		readonly statements: RemovalStatement[];
		decode(results: readonly unknown[]): RemovalInvitations;
	} | null>;
}

const CONNECTIONS = `(SELECT coordinator_id, link_id, issuer, subject, identity_id
  FROM main.coordinator_auth_account_links
 UNION ALL SELECT coordinator_id, link_id, issuer, subject, identity_id
  FROM main.coordinator_auth_account_connection_history)`;

/** A connection, now or before, of the account that claimed `p`. */
const CLAIMANT_CONNECTION = `SELECT 1 FROM ${CONNECTIONS} c
 WHERE c.coordinator_id = p.coordinator_id AND c.issuer = p.claim_issuer
  AND c.subject = p.claim_subject AND c.identity_id`;

const CLAIMED_BY_PERSON = `(p.state = 'claimed' AND (p.claim_identity_id = q.identity_id
 OR (p.claim_identity_id IS NULL AND EXISTS (${CLAIMANT_CONNECTION} = q.identity_id)
  AND NOT EXISTS (${CLAIMANT_CONNECTION} <> q.identity_id))))`;

/** As a claim compares the address that its account verified. */
const isAddress = (profile: string) =>
	`${profile}.email_verified = 1 AND lower(trim(${profile}.email)) = p.intended_email`;

/** The address that the person's connected account shows. */
const PERSONS_ADDRESS = `EXISTS (SELECT 1 FROM (SELECT ${connectionProfileColumns("m")}
  FROM main.coordinator_auth_account_links l
  LEFT JOIN main.coordinator_auth_account_profiles m
   ON m.coordinator_id = l.coordinator_id AND m.link_id = l.link_id
  LEFT JOIN main.coordinator_auth_link_profiles b
   ON b.coordinator_id = l.coordinator_id AND b.link_id = l.link_id
  WHERE l.coordinator_id = p.coordinator_id AND l.identity_id = q.identity_id
   AND l.revoked_at_ms IS NULL) a WHERE ${isAddress("a")})`;

const shows = (table: string) => `EXISTS (SELECT 1 FROM main.${table} a
  WHERE a.coordinator_id = c.coordinator_id AND a.link_id = c.link_id AND ${isAddress("a")})`;
/** The address is the last verified one of an account that is, or was, somebody else's. */
const SOMEBODY_ELSES_ADDRESS = `EXISTS (SELECT 1 FROM ${CONNECTIONS} c
 WHERE c.coordinator_id = p.coordinator_id AND c.identity_id <> q.identity_id
  AND (${shows("coordinator_auth_account_profiles")} OR ${shows("coordinator_auth_link_profiles")}))`;

const SENT_TO_PERSON = `(p.state = 'invited' AND ${PERSONS_ADDRESS} AND NOT ${SOMEBODY_ELSES_ADDRESS})`;

/**
 * Issued before this removal. One that isn't recorded yet comes after every invitation. Repeating a
 * recorded one leaves later invitations alone, also when the person was removed from another Team
 * since. Repeating that other removal cancels them.
 */
const ISSUED_BEFORE = `(NOT EXISTS (SELECT 1 FROM main.coordinator_team_member_removals r
  WHERE r.group_id = q.group_id AND r.team_id = q.team_id AND r.identity_id = q.identity_id)
 OR EXISTS (${TEAM_REMOVAL_AFTER({ groupId: "p.group_id", seq: "p.issued_after_removal_seq" })}
  AND v.team_id = q.team_id AND v.identity_id = q.identity_id))`;

/** The person's pending invitations. An expired one is left to the admin's next request. */
const PERSONS_SQL = `SELECT p.invitation_id, p.destination_kind
 FROM (SELECT ? AS group_id, ? AS team_id, ? AS identity_id, ? AS now) q
 JOIN main.coordinator_person_invitations p ON p.group_id = q.group_id
  AND p.version = ${PERSON_INVITATION_STORAGE_VERSION}
  AND p.state IN ('invited', 'claimed') AND p.expires_at > q.now
 WHERE ${ISSUED_BEFORE} AND (${CLAIMED_BY_PERSON} OR ${SENT_TO_PERSON})`;

const rowsOf = <T>(result: unknown) => (result as { results: T[] }).results;

interface Counts {
	trusted: number;
	cancelled: number;
	spaces_open: number;
}

function decodeCounts(result: unknown): RemovalInvitations {
	const [row] = rowsOf<Counts>(result);
	if (row?.trusted !== 1) return INVITATIONS_NOT_CHECKED;
	return { checked: true, cancelled: row.cancelled, spaces_open: row.spaces_open };
}

export function removalInvitationOperations(
	backend: DeviceRemovalBackend,
	{ checkTemp = false }: { readonly checkTemp?: boolean } = {},
): RemovalInvitationOperations {
	const present = checkTemp ? SQLITE_PERSON_INVITATION_PRESENT_SQL : PERSON_INVITATION_PRESENT_SQL;
	const installed = teamMembershipHistoryInstalled(checkTemp);
	const trusted = teamMembershipHistoryTrusted(checkTemp);
	const readiness = async () => {
		const sql = `SELECT (${present}) = 1 AND ${installed} AS ready,
		 ${invitationTeamNamesPresent(checkTemp)} AS names`;
		const result = await backend.all({ sql, values: [], read: true });
		const [row] = rowsOf<{ ready: number; names: number }>(result);
		return { ready: row?.ready === 1, names: row?.names === 1 };
	};
	const boundValues = ({ groupId, teamId, identityId }: RemovedMember, now: string) => [
		groupId,
		teamId,
		identityId,
		now,
	];
	const count = (member: RemovedMember, now: string): RemovalStatement => ({
		sql: `SELECT (${trusted}) AS trusted,
		 count(*) FILTER (WHERE i.destination_kind = 'team') AS cancelled,
		 count(*) FILTER (WHERE i.destination_kind = 'space') AS spaces_open
		 FROM (${PERSONS_SQL}) i`,
		values: boundValues(member, now),
		read: true,
	});
	const cancel = (member: RemovedMember, now: string): RemovalStatement => ({
		sql: `${END_PENDING_SQL} AND ${trusted}
		 AND invitation_id IN (SELECT i.invitation_id FROM (${PERSONS_SQL}) i
		  WHERE i.destination_kind = 'team')`,
		values: [now, member.groupId, ...boundValues(member, now)],
	});
	return {
		preview: async (member, now) => {
			try {
				return (await readiness()).ready
					? decodeCounts(await backend.all(count(member, now)))
					: INVITATIONS_NOT_CHECKED;
			} catch {
				return INVITATIONS_NOT_CHECKED;
			}
		},
		cancelling: async (member, now) => {
			const storage = await readiness().catch(() => null);
			if (!storage?.ready) return null;
			const names = storage.names ? [deleteEndedTeamNames(now)] : [];
			return {
				statements: [count(member, now), cancel(member, now), ...names],
				decode: ([counts]) => decodeCounts(counts),
			};
		},
	};
}
