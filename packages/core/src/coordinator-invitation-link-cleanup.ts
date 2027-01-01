/**
 * Deletes first-time invitation attempts that ended and are older than the retention window, so
 * that they stop counting toward the coordinator-wide limit and keep no device ID or key. Whether
 * the invitation expired, was cancelled or approved, or a later attempt replaced this one makes no
 * difference.
 *
 * The prefix of an attempt's ID never proves what the attempt is, because an older release let a
 * client choose the ID. The whole ID does: it has to be the one that the invitation sign-in makes
 * from this row's own columns. Any other row is kept, and so is an attempt that connected an
 * account.
 */
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { changedRows, snapshotGuard, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type InvitationAttemptOrigin,
	invitationAttemptId,
} from "./coordinator-invitation-link-attempt-id.js";
import {
	INVITATION_LINK_REVIEW_PRESENT_SQL,
	SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL,
} from "./coordinator-invitation-link-review-schema.js";
import {
	PERSON_INVITATION_PRESENT_SQL,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";

const ATTEMPTS = "main.coordinator_auth_link_attempts";
const REVIEWS = "main.coordinator_invitation_link_reviews";
const INVITATIONS = "main.coordinator_person_invitations";

/** Rows read at a time. Rows that are kept never stop the ones behind them from being found. */
const PAGE_ROWS = 256;

/**
 * Takes the coordinator and the newest creation time that is old enough. The table allows no link
 * on a failed or expired attempt.
 */
const ENDED = `a.coordinator_id = ? AND a.created_at_ms <= ? AND a.state IN ('failed','expired')
 AND a.authority_kind = 'device_claim'`;

/** Each with its name in `InvitationAttemptOrigin`. */
const ORIGIN = `'coordinatorId', a.coordinator_id, 'groupId', a.group_id,
 'identityId', a.identity_id, 'deviceId', a.device_id, 'publicKey', a.public_key,
 'issuer', a.issuer, 'runtimeVerifierHash', a.runtime_verifier_hash,
 'browserStartHash', a.browser_start_hash, 'createdAtMs', a.created_at_ms`;

/** Only an expired claim loses its review. A claim that can still be approved keeps it. */
const DELETE_REVIEW_SQL = `DELETE FROM ${REVIEWS} AS r WHERE r.attempt_id = ? AND EXISTS (
 SELECT 1 FROM ${INVITATIONS} p WHERE p.invitation_id = r.invitation_id AND p.coordinator_id = ?
  AND p.state = 'claimed' AND p.claimed_at = r.claimed_at AND p.expires_at <= ?)`;

export interface InvitationAttemptPurge {
	readonly coordinatorId: string;
	readonly now: number;
	readonly retentionMs: number;
	readonly limit: number;
	/** True for SQLite, where a temporary object could stand in for a table. */
	readonly checkTemp?: boolean;
}

/** Each is true only while that storage is exactly as shipped. */
function storagePresent(checkTemp: boolean | undefined) {
	const present = checkTemp
		? [SQLITE_PERSON_INVITATION_PRESENT_SQL, SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL]
		: [PERSON_INVITATION_PRESENT_SQL, INVITATION_LINK_REVIEW_PRESENT_SQL];
	return present.map((sql) => `(SELECT present FROM (${sql})) IS 1`);
}

interface EndedRow {
	readonly id: string;
	readonly origin: InvitationAttemptOrigin;
}

/** The next ended attempts after `last`, oldest first, whatever created them. */
async function endedPage(
	backend: AuthLinkBackend,
	ended: readonly [coordinatorId: string, cutoff: number],
	last: EndedRow | undefined,
): Promise<EndedRow[]> {
	const found = await backend.first<{ rows: string }>({
		sql: `SELECT json_group_array(json(item)) AS rows FROM (
		 SELECT json_object('id', a.attempt_id, 'origin', json_object(${ORIGIN})) AS item
		 FROM ${ATTEMPTS} a WHERE ${ENDED} AND a.attempt_id GLOB 'invite-link:*'
		  AND (a.created_at_ms, a.attempt_id) > (?, ?)
		 ORDER BY a.created_at_ms, a.attempt_id LIMIT ${PAGE_ROWS})`,
		values: [...ended, last?.origin.createdAtMs ?? -1, last?.id ?? ""],
	});
	return JSON.parse(found?.rows ?? "[]") as EndedRow[];
}

/** The oldest ended attempts that the invitation sign-in created, up to `limit`. */
async function endedInvitationAttempts(
	backend: AuthLinkBackend,
	ended: readonly [coordinatorId: string, cutoff: number],
	limit: number,
): Promise<string[]> {
	const ids: string[] = [];
	let page: EndedRow[] = [];
	do {
		page = await endedPage(backend, ended, page.at(-1));
		for (const { id, origin } of page) if (id === (await invitationAttemptId(origin))) ids.push(id);
	} while (ids.length < limit && page.length === PAGE_ROWS);
	return ids.slice(0, limit);
}

/** How many attempts were deleted. None where the invitation storage is missing or altered. */
export async function purgeEndedInvitationAttempts(
	backend: AuthLinkBackend,
	{ coordinatorId, now, retentionMs, limit, checkTemp }: InvitationAttemptPurge,
): Promise<number> {
	const present = storagePresent(checkTemp);
	const storage = await backend.first<{ ready: number }>({
		sql: `SELECT 1 AS ready WHERE ${present.join(" AND ")}`,
		values: [],
	});
	if (storage?.ready !== 1) return 0;
	const cutoff = now - retentionMs;
	const ids = await endedInvitationAttempts(backend, [coordinatorId, cutoff], limit);
	if (ids.length === 0) return 0;
	const expired = new Date(now).toISOString();
	// One batch: each attempt still has to be ended as it is deleted, or nothing is deleted at all.
	const written = await writeGuarded(
		backend,
		present.map((sql) => snapshotGuard({ sql, values: [] })),
		ids.flatMap((id) => [
			{
				sql: `DELETE FROM ${ATTEMPTS} AS a WHERE a.attempt_id = ? AND ${ENDED}`,
				values: [id, coordinatorId, cutoff],
			},
			changedRows(),
			{ sql: DELETE_REVIEW_SQL, values: [id, coordinatorId, expired] },
		]),
	);
	return written === "committed" ? ids.length : 0;
}
