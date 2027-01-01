/**
 * What the device that finished a first-time invitation may read when it asks again, because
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

/** The approved invitation and its roster or audience commit, for this person. */
const RECEIPT_SQL = `SELECT p.destination_kind AS destinationKind, p.destination_id AS destinationId,
 p.claimed_at AS claimedAt
 FROM main.coordinator_person_invitations p
 JOIN main.coordinator_access_commits c ON c.commit_id = p.approval_commit_id
  AND c.group_id = p.group_id AND c.subject_id = p.destination_id
  AND c.kind = iif(p.destination_kind = 'team', 'team_edit', 'audience_edit')
 WHERE p.invitation_id = ? AND p.coordinator_id = ? AND p.group_id = ? AND p.state = 'approved'
  AND p.approved_identity_id = ?`;

const LINK_SQL = `SELECT EXISTS (SELECT 1 FROM coordinator_auth_account_links l
 WHERE l.coordinator_id = ? AND l.link_id = ? AND ${CURRENT_LINK_SQL}) AS holds`;

/** That no removal or block names the device or its key. Each argument is a SQL expression. */
export const notBlockedSql = (device: string, keyId: string) => `NOT EXISTS (SELECT 1
  FROM main.coordinator_device_removals r
  WHERE r.lifted_at IS NULL AND (r.device_id = ${device} OR r.key_id = ${keyId}))
 AND NOT EXISTS (SELECT 1 FROM main.coordinator_device_revocations r
  WHERE (r.subject_kind = 'device_id' AND r.subject_value = ${device})
   OR (r.subject_kind = 'ed25519_key' AND r.subject_value = ${keyId}))`;

const DEVICE_SQL = `SELECT EXISTS (SELECT 1 FROM coordinator_auth_device_claims d
  JOIN main.enrolled_devices e JOIN coordinator_device_ownership_bindings b ON ${OWNED_DEVICE_SQL}
  JOIN main.groups g ON g.group_id = d.group_id AND g.archived_at IS NULL
  WHERE d.coordinator_id = ? AND d.claim_id = ?)
 AND ${notBlockedSql("?", "?")} AS holds`;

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

/**
 * That the person has their own entry on the active Space of an active group, and this device is a
 * member of it now. Each value is a SQL expression, and parameters bind in the order listed.
 */
export const spacePlaceSql = ({
	group,
	device,
	space,
	identity,
}: Record<"group" | "device" | "space" | "identity", string>) =>
	`EXISTS (SELECT 1 FROM main.coordinator_space_audience_entries n
  JOIN main.coordinator_scopes s ON s.scope_id = n.scope_id AND s.status = 'active'
   AND s.group_id = ${group}
  JOIN main.groups g ON g.group_id = s.group_id AND g.archived_at IS NULL
  JOIN main.coordinator_scope_memberships r ON r.scope_id = s.scope_id AND r.device_id = ${device}
   AND r.status = 'active' AND r.membership_epoch >= s.membership_epoch AND ${FROM_ITS_SPACE}
  WHERE n.scope_id = ${space} AND n.kind = 'identity' AND n.subject_id = ${identity})`;

const PLACE_SQL = `SELECT ${spacePlaceSql({ group: "?", device: "?", space: "?", identity: "?" })} AS holds`;

export interface FirstTimeFinishedJoin {
	/** Whether the link, the device and the place on the Team or Space are all still there. */
	readonly stands: boolean;
	readonly access: FirstTimeJoinAccess;
}

interface Receipt {
	readonly destinationKind: "team" | "space";
	readonly destinationId: string;
	readonly claimedAt: string;
}

/** This person's receipt, only when the claim that it came from is the one that made them. */
async function ownReceipt(
	{ backend, config }: Storage,
	finished: FirstTimeFinished,
	invitationId: string,
): Promise<Receipt | null> {
	const { groupId, identityId } = finished;
	const receipt = await backend.first<Receipt>({
		sql: RECEIPT_SQL,
		values: [invitationId, config.coordinatorId, groupId, identityId],
	});
	if (!receipt) return null;
	// This person can accept later invitations too. Only the claim that made the person is this one.
	const madeByClaim = await prospectiveIdentity({
		invitation_id: invitationId,
		claimed_at: receipt.claimedAt,
		claim_issuer: finished.issuer,
		claim_subject: finished.subject,
		claim_device_id: finished.deviceId,
		claim_public_key: finished.publicKey,
	});
	return madeByClaim === identityId ? receipt : null;
}

/** The link and the device, then the person's place. Every row has to hold. */
function standingReads(
	coordinatorId: string,
	{ linkId, groupId, identityId, deviceId, keyId }: FirstTimeFinished,
	{ destinationKind, destinationId }: Receipt,
) {
	const device = [deviceId, keyId];
	const place =
		destinationKind === "team"
			? { sql: MEMBER_SQL, values: [destinationId, identityId, destinationId, identityId] }
			: { sql: PLACE_SQL, values: [groupId, deviceId, destinationId, identityId] };
	return [
		{ sql: LINK_SQL, values: [coordinatorId, linkId] },
		{ sql: DEVICE_SQL, values: [coordinatorId, linkId, ...device, ...device] },
		place,
	];
}

/** What the Team gives the device now. A Space that still stands takes it. */
const accessRead = (
	{ deviceId }: FirstTimeFinished,
	{ destinationKind, destinationId }: Receipt,
) =>
	destinationKind === "team"
		? [{ sql: SPACES_SQL, values: [destinationId, deviceId, destinationId] }]
		: [];

/** Null unless this invitation was finished with this attempt. */
export async function readFinishedJoin(
	storage: Storage,
	finished: FirstTimeFinished,
	invitationId: string,
): Promise<FirstTimeFinishedJoin | null> {
	const receipt = await ownReceipt(storage, finished, invitationId);
	if (!receipt) return null;
	const standing = standingReads(storage.config.coordinatorId, finished, receipt);
	const results = await requireReadBatch(storage.backend).readBatch<Record<string, unknown>>([
		...standing,
		...accessRead(finished, receipt),
	]);
	const stands = results.slice(0, standing.length).every(([row]) => row?.holds === 1);
	if (receipt.destinationKind === "space") return { stands, access: "all" };
	const [counts] = (results[standing.length] ?? []) as unknown as Parameters<
		typeof joinAccess
	>[0][];
	if (!counts) throw new Error("first_time_invitation_unavailable");
	return { stands, access: joinAccess(counts) };
}
