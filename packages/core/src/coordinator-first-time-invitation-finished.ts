/**
 * What the device that finished a first-time Team invitation may read when it asks again, because
 * the first answer was lost. The claim and the approval are gone by then, so this starts from the
 * permanent device claim of the sign-in attempt. It writes nothing.
 */
import { requireReadBatch } from "./coordinator-auth-read-set.js";
import { FROM_ITS_SPACE } from "./coordinator-first-time-invitation-checks.js";
import {
	CURRENT_LINK_SQL,
	OWNED_DEVICE_SQL,
} from "./coordinator-first-time-invitation-completion-writes.js";
import {
	type FirstTimeJoinAccess,
	joinAccess,
} from "./coordinator-first-time-invitation-join-access.js";
import { prospectiveIdentity } from "./coordinator-first-time-invitation-plan.js";
import type { FirstTimeSignInStorage } from "./coordinator-first-time-invitation-start.js";

interface Storage extends FirstTimeSignInStorage {
	readonly config: { readonly coordinatorId: string };
}

export interface FirstTimeFinished {
	readonly attemptId: string;
	readonly linkId: string;
	readonly groupId: string;
	readonly identityId: string;
	readonly deviceId: string;
	readonly publicKey: string;
	readonly keyId: string;
	readonly runtimeVerifierHash: string;
	readonly completionSecretHash: string;
	readonly issuer: string;
	readonly subject: string;
}

/** The key that has to have signed, with the two hashes that the request has to match. */
export const readFinishedAttempt = (
	{ backend, config }: Storage,
	{ attemptId }: { readonly attemptId: string },
) =>
	backend.first<FirstTimeFinished>({
		sql: `SELECT a.attempt_id AS attemptId, a.link_id AS linkId, a.group_id AS groupId,
		 a.identity_id AS identityId, d.device_id AS deviceId, d.public_key AS publicKey,
		 d.key_id AS keyId, a.runtime_verifier_hash AS runtimeVerifierHash,
		 a.completion_secret_hash AS completionSecretHash, a.issuer AS issuer, a.account_subject AS subject
		 FROM coordinator_auth_link_attempts a JOIN coordinator_auth_device_claims d
		  ON d.coordinator_id = a.coordinator_id AND d.attempt_id = a.attempt_id AND d.claim_id = a.link_id
		 WHERE a.coordinator_id = ? AND a.attempt_id = ? AND a.state = 'finalized'`,
		values: [config.coordinatorId, attemptId],
	});

/** The approved invitation and its roster commit, for this person. */
const RECEIPT_SQL = `SELECT p.destination_id AS teamId, p.claimed_at AS claimedAt
 FROM main.coordinator_person_invitations p
 JOIN main.coordinator_access_commits c ON c.commit_id = p.approval_commit_id
  AND c.group_id = p.group_id AND c.kind = 'team_edit' AND c.subject_id = p.destination_id
 WHERE p.invitation_id = ? AND p.coordinator_id = ? AND p.group_id = ? AND p.state = 'approved'
  AND p.destination_kind = 'team' AND p.approved_identity_id = ?`;

const LINK_SQL = `SELECT EXISTS (SELECT 1 FROM coordinator_auth_account_links l
 WHERE l.coordinator_id = ? AND l.link_id = ? AND ${CURRENT_LINK_SQL}) AS holds`;

const DEVICE_SQL = `SELECT EXISTS (SELECT 1 FROM coordinator_auth_device_claims d
  JOIN main.enrolled_devices e JOIN coordinator_device_ownership_bindings b ON ${OWNED_DEVICE_SQL}
  JOIN main.groups g ON g.group_id = d.group_id AND g.archived_at IS NULL
  WHERE d.coordinator_id = ? AND d.claim_id = ?)
 AND NOT EXISTS (SELECT 1 FROM coordinator_device_removals r
  WHERE r.lifted_at IS NULL AND (r.device_id = ? OR r.key_id = ?))
 AND NOT EXISTS (SELECT 1 FROM coordinator_device_revocations r
  WHERE (r.subject_kind = 'device_id' AND r.subject_value = ?)
   OR (r.subject_kind = 'ed25519_key' AND r.subject_value = ?)) AS holds`;

const MEMBER_SQL = `SELECT EXISTS (SELECT 1 FROM main.coordinator_team_members m
  WHERE m.team_id = ? AND m.identity_id = ?)
 AND NOT EXISTS (SELECT 1 FROM main.coordinator_team_member_removals r
  WHERE r.team_id = ? AND r.identity_id = ?) AS holds`;

/** The Team's active Spaces, and those where this device is a member now. */
const SPACES_SQL = `SELECT count(*) AS spaces, count(r.device_id) AS admitted,
 (SELECT t.device_mode FROM main.coordinator_teams t WHERE t.team_id = ?) AS deviceMode
 FROM main.coordinator_scopes s
 LEFT JOIN main.coordinator_scope_memberships r ON r.scope_id = s.scope_id AND r.device_id = ?
  AND r.status = 'active' AND r.membership_epoch >= s.membership_epoch AND ${FROM_ITS_SPACE}
 WHERE s.status = 'active' AND s.scope_id IN (SELECT n.scope_id
  FROM main.coordinator_space_audience_entries n WHERE n.kind = 'team' AND n.subject_id = ?)`;

export interface FirstTimeFinishedJoin {
	/** Whether the link, the device and the place on the Team are all still there. */
	readonly stands: boolean;
	readonly access: FirstTimeJoinAccess;
}

/** Null unless this invitation was finished with this attempt. */
export async function readFinishedJoin(
	{ backend, config }: Storage,
	finished: FirstTimeFinished,
	invitationId: string,
): Promise<FirstTimeFinishedJoin | null> {
	const { linkId, groupId, identityId, deviceId, keyId } = finished;
	const { coordinatorId } = config;
	const receipt = await backend.first<{ teamId: string; claimedAt: string }>({
		sql: RECEIPT_SQL,
		values: [invitationId, coordinatorId, groupId, identityId],
	});
	if (!receipt) return null;
	// This person can accept later invitations too. Only the claim that made the person is this one.
	const madeByClaim = await prospectiveIdentity({
		invitation_id: invitationId,
		claimed_at: receipt.claimedAt,
		claim_issuer: finished.issuer,
		claim_subject: finished.subject,
		claim_device_id: deviceId,
		claim_public_key: finished.publicKey,
	});
	if (madeByClaim !== identityId) return null;
	const { teamId } = receipt;
	const device = [deviceId, keyId];
	const [spaces, ...standing] = await requireReadBatch(backend).readBatch<Record<string, unknown>>([
		{ sql: SPACES_SQL, values: [teamId, deviceId, teamId] },
		{ sql: LINK_SQL, values: [coordinatorId, linkId] },
		{ sql: DEVICE_SQL, values: [coordinatorId, linkId, ...device, ...device] },
		{ sql: MEMBER_SQL, values: [teamId, identityId, teamId, identityId] },
	]);
	const [counts] = (spaces ?? []) as unknown as Parameters<typeof joinAccess>[0][];
	if (!counts) throw new Error("first_time_invitation_unavailable");
	return {
		stands: standing.every(([row]) => row?.holds === 1),
		access: joinAccess(counts),
	};
}
