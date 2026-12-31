/**
 * Deletes first-time invitation attempts that ended and are older than the retention window, so
 * that they stop counting toward the coordinator-wide limit. An attempt ID never proves what an
 * attempt is, so only stored proof deletes one: a review selects it and its claim names the same
 * account, device and key.
 *
 * Everything else is kept. That includes a replaced attempt, which no review selects any more and
 * which keeps counting as ended ordinary attempts do (codemem-zztbg.3.4), and the attempt of a
 * cancelled or approved invitation, whose claim no longer has the proof.
 */
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { changedRows, snapshotGuard, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	INVITATION_LINK_REVIEW_PRESENT_SQL,
	SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL,
} from "./coordinator-invitation-link-review-schema.js";
import {
	deleteEndedTeamNames,
	invitationTeamNamesPresent,
} from "./coordinator-invitation-team-name.js";
import {
	PERSON_INVITATION_PRESENT_SQL,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";

const ATTEMPTS = "main.coordinator_auth_link_attempts";
const REVIEWS = "main.coordinator_invitation_link_reviews";
const INVITATIONS = "main.coordinator_person_invitations";

const epochMs = (column: string) =>
	`CAST(strftime('%s', ${column}) AS INTEGER) * 1000 + CAST(substr(${column}, 21, 3) AS INTEGER)`;

/**
 * Takes the coordinator and the newest creation time that is old enough. The review's approval
 * window keeps a selected ID from matching a row that was created with that ID later.
 */
const PROOF = `a.coordinator_id = ? AND a.created_at_ms <= ? AND a.state IN ('failed','expired')
 AND a.link_id IS NULL AND a.authority_kind = 'device_claim' AND EXISTS (
  SELECT 1 FROM ${REVIEWS} r JOIN ${INVITATIONS} p ON p.invitation_id = r.invitation_id
  WHERE r.attempt_id = a.attempt_id AND r.identity_id = a.identity_id
   AND p.coordinator_id = a.coordinator_id AND p.group_id = a.group_id
   AND p.state = 'claimed' AND p.claimed_at = r.claimed_at AND p.claim_issuer = a.issuer
   AND p.claim_device_id = a.device_id AND p.claim_public_key = a.public_key
   AND (a.account_subject IS NULL OR p.claim_subject = a.account_subject)
   AND a.created_at_ms >= ${epochMs("r.approved_at")}
   AND a.created_at_ms < ${epochMs("r.expires_at")})`;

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

/** An expired invitation can wait a long time for the admin's request that ends it. Its name can't. */
async function purgeEndedTeamNames(backend: AuthLinkBackend, now: number, checkTemp?: boolean) {
	const invitations = storagePresent(checkTemp)[0];
	const present = `${invitations} AND ${invitationTeamNamesPresent(checkTemp)} IS 1`;
	const storage = await backend.first<{ ready: number }>({
		sql: `SELECT 1 AS ready WHERE ${present}`,
		values: [],
	});
	if (storage?.ready !== 1) return;
	const guard = snapshotGuard({ sql: present, values: [] });
	await writeGuarded(backend, [guard], [deleteEndedTeamNames(new Date(now).toISOString())]);
}

/** How many attempts were deleted. None where the invitation storage is missing or altered. */
export async function purgeEndedInvitationAttempts(
	backend: AuthLinkBackend,
	{ coordinatorId, now, retentionMs, limit, checkTemp }: InvitationAttemptPurge,
): Promise<number> {
	await purgeEndedTeamNames(backend, now, checkTemp);
	const present = storagePresent(checkTemp);
	const storage = await backend.first<{ ready: number }>({
		sql: `SELECT 1 AS ready WHERE ${present.join(" AND ")}`,
		values: [],
	});
	if (storage?.ready !== 1) return 0;
	const cutoff = now - retentionMs;
	const found = await backend.first<{ ids: string }>({
		sql: `SELECT json_group_array(id) AS ids FROM (SELECT a.attempt_id AS id FROM ${ATTEMPTS} a
		 WHERE ${PROOF} ORDER BY a.created_at_ms, a.attempt_id LIMIT ?)`,
		values: [coordinatorId, cutoff, limit],
	});
	const ids = JSON.parse(found?.ids ?? "[]") as string[];
	if (ids.length === 0) return 0;
	const expired = new Date(now).toISOString();
	// One batch: each attempt is proven again as it is deleted, or nothing is deleted at all.
	const written = await writeGuarded(
		backend,
		present.map((sql) => snapshotGuard({ sql, values: [] })),
		ids.flatMap((id) => [
			{
				sql: `DELETE FROM ${ATTEMPTS} AS a WHERE a.attempt_id = ? AND ${PROOF}`,
				values: [id, coordinatorId, cutoff],
			},
			changedRows(),
			{ sql: DELETE_REVIEW_SQL, values: [id, coordinatorId, expired] },
		]),
	);
	return written === "committed" ? ids.length : 0;
}
