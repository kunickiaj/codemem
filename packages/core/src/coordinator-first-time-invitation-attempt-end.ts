/** Ends the sign-in attempt that a staged first-time review has selected. */
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { snapshotGuard } from "./coordinator-auth-read-set.js";

const ATTEMPTS = "coordinator_auth_link_attempts";
const UNFINISHED = "('pending','browser_claimed','oidc_verified','confirmed')";

export interface SelectingReview {
	readonly coordinatorId: string;
	readonly invitationId: string;
	readonly approvalId: string;
	readonly now: number;
}

/**
 * Ends whichever attempt the review selects when the batch runs, so that it can never finish, or
 * aborts the batch. It does nothing for a review without one. It has to run before the review is
 * deleted or selects another attempt. The ended row stays, so it still counts toward the limits.
 */
export function endSelectedAttempt({
	coordinatorId,
	invitationId,
	approvalId,
	now,
}: SelectingReview): AuthLinkStatement[] {
	const selected = `coordinator_id = ? AND attempt_id = (
	 SELECT r.attempt_id FROM main.coordinator_invitation_link_reviews r
	 WHERE r.invitation_id = ? AND r.approval_id = ?)`;
	const values = [coordinatorId, invitationId, approvalId];
	const live = "CASE WHEN expires_at_ms > ? THEN";
	return [
		{
			sql: `UPDATE ${ATTEMPTS} SET state = ${live} 'failed' ELSE 'expired' END,
			 failure_reason = ${live} 'device_cancelled' END, failed_at_ms = ${live} ? END,
			 account_subject = NULL
			 WHERE ${selected} AND state IN ${UNFINISHED}`,
			values: [now, now, now, now, ...values],
		},
		{
			sql: `UPDATE coordinator_auth_browser_transactions
			 SET state = 'expired', nonce = NULL, pkce_verifier = NULL
			 WHERE ${selected} AND purpose = 'link' AND state = 'pending'`,
			values,
		},
		{
			sql: `DELETE FROM coordinator_auth_link_profiles WHERE ${selected} AND link_id IS NULL`,
			values,
		},
		snapshotGuard({
			sql: `NOT EXISTS (SELECT 1 FROM ${ATTEMPTS}
			 WHERE ${selected} AND state NOT IN ('failed','expired'))`,
			values,
		}),
	];
}
