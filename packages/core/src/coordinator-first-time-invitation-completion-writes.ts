/**
 * The writes that finish a first-time Team or Space invitation, in the order that the stored triggers need.
 * They are one batch behind the approval's guards: all of them happen or none does. They write what
 * an ordinary account link and an ordinary approval would, and give nothing beyond the reviewed plan.
 */
import { initialConnectionFloor } from "./coordinator-account-connection-session.js";
import {
	type AuthLinkBackend,
	type AuthLinkStatement,
	deviceFinalizeStatements,
} from "./coordinator-auth-link.js";
import type { CoordinatorAuthLinkConfig } from "./coordinator-auth-link-contract.js";
import { authLinkLiveGenerationSql } from "./coordinator-auth-link-liveness.js";
import { promoteAuthLinkProfile } from "./coordinator-auth-link-profile.js";
import { authDeviceClaimProvenanceSql } from "./coordinator-auth-link-provenance.js";
import { changedRows, snapshotGuard } from "./coordinator-auth-read-set.js";
import { selectedSource } from "./coordinator-first-time-invitation-browser.js";
import type { FirstTimeCurrentReview } from "./coordinator-first-time-invitation-review.js";
import { spaceWrites } from "./coordinator-first-time-invitation-space-plan.js";
import {
	type FirstTimeClaim,
	FIRST_TIME_REVIEWS as REVIEWS,
} from "./coordinator-first-time-invitation-start.js";
import { teamWrites } from "./coordinator-first-time-invitation-team-writes.js";
import { deleteEndedTeamNames } from "./coordinator-invitation-team-name.js";
import { approveStatements } from "./coordinator-person-invitation-team-approval.js";

export interface CompletionWrite {
	readonly config: CoordinatorAuthLinkConfig;
	readonly claim: FirstTimeClaim;
	/** Canonical ID of the claimed key. */
	readonly keyId: string;
	readonly review: FirstTimeCurrentReview;
	readonly attemptId: string;
	readonly runtimeVerifierHash: string;
	readonly completionSecretHash: string;
	/** The one that the attempt was started with. */
	readonly fingerprint: string;
	/** Whether the device has an enrollment without an owner, which the person takes over. */
	readonly enrolled: boolean;
	readonly now: number;
}

const CLAIMS = "coordinator_auth_device_claims";
const iso = (now: number) => new Date(now).toISOString();

function enrollmentStatements(write: CompletionWrite): AuthLinkStatement[] {
	const { claim, keyId, review, fingerprint, now } = write;
	if (write.enrolled)
		return [
			{
				sql: `UPDATE main.enrolled_devices SET identity_id = ?, key_id = ?
				 WHERE group_id = ? AND device_id = ? AND public_key = ? AND fingerprint = ?
				 AND identity_id IS NULL AND enabled = 1 AND (key_id IS NULL OR key_id = ?)`,
				values: [
					...[review.identityId, keyId, claim.groupId, claim.deviceId],
					...[claim.publicKey, fingerprint, keyId],
				],
			},
			changedRows(),
		];
	return [
		{
			sql: `INSERT INTO main.enrolled_devices (group_id, device_id, public_key, fingerprint,
			 identity_id, display_name, enabled, created_at, key_id)
			 SELECT group_id, claim_device_id, claim_public_key, ?, ?, claim_device_display_name, 1, ?, ?
			 FROM main.coordinator_person_invitations WHERE invitation_id = ? AND state = 'claimed'`,
			values: [fingerprint, review.identityId, iso(now), keyId, claim.invitationId],
		},
		changedRows(),
	];
}

/** The attempt ends as `finalized`, with its permanent claim, link and audit entry. */
function accountStatements(write: CompletionWrite, linkId: string): AuthLinkStatement[] {
	const { config, claim, review, attemptId, fingerprint, now } = write;
	const { groupId, deviceId, publicKey } = claim;
	const source = selectedSource(claim, review, attemptId, now)("coordinator_auth_link_attempts");
	const input = {
		attemptId,
		groupId,
		deviceId,
		fingerprint,
		identityId: review.identityId,
		runtimeVerifierHash: write.runtimeVerifierHash,
		completionSecretHash: write.completionSecretHash,
		signer: { groupId, deviceId, publicKey, fingerprint },
	};
	// The account rules need the connection schema, so nothing gets here without it.
	return [
		...deviceFinalizeStatements(input, config, now, linkId, write.keyId, source, true).flatMap(
			(statement) => [statement, changedRows()],
		),
		promoteAuthLinkProfile(config.coordinatorId, attemptId, linkId),
	];
}

/** The same ownership record and audit entry that an ordinary first link gives its device. */
function ownershipStatements(
	{ config, now }: CompletionWrite,
	linkId: string,
): AuthLinkStatement[] {
	const bindingId = globalThis.crypto.randomUUID();
	return [
		{
			sql: `INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id, coordinator_id, binding_id,
			 provenance, source_ref, bound_at)
			 SELECT device_id, key_id, identity_id, coordinator_id, ?, 'owner_enrollment',
			  'device_claim:' || claim_id, ? FROM ${CLAIMS} WHERE coordinator_id = ? AND claim_id = ?`,
			values: [bindingId, iso(now), config.coordinatorId, linkId],
		},
		changedRows(),
		{
			sql: `INSERT INTO coordinator_device_rebind_audit_log (coordinator_id, event_id, attempt_id,
			 action, binding_id, device_id, previous_identity_id, target_identity_id, enrollment_count,
			 created_at_ms)
			 SELECT coordinator_id, ?, source_ref, 'owner_device_rebound', binding_id, device_id,
			  identity_id, identity_id, 1, ? FROM coordinator_device_ownership_bindings WHERE binding_id = ?`,
			values: [globalThis.crypto.randomUUID(), now, bindingId],
		},
		changedRows(),
	];
}

/** The invitation keeps only its receipt. Its approval and the shown name go with it. */
function invitationStatements({ claim, review, now }: CompletionWrite, commitId: string) {
	const { invitationId } = claim;
	const { approvalId, identityId } = review;
	return [
		...approveStatements({ invitationId, commitId, identityId, now: iso(now) }),
		{
			sql: `DELETE FROM ${REVIEWS} WHERE invitation_id = ? AND approval_id = ?`,
			values: [invitationId, approvalId],
		},
		changedRows(),
		deleteEndedTeamNames(iso(now)),
	];
}

/** Whether link `l` passes the check that every reader of accounts makes. */
export const CURRENT_LINK_SQL = `${authLinkLiveGenerationSql({ link: "l", connections: true })}
 AND ${authDeviceClaimProvenanceSql({ link: "l", connections: true })}`;

/** Whether enrollment `e` and ownership record `b` name the same person, device and key as `d`. */
export const OWNED_DEVICE_SQL = `e.group_id = d.group_id AND e.device_id = d.device_id
 AND e.public_key = d.public_key AND e.fingerprint = d.fingerprint AND e.key_id = d.key_id
 AND e.identity_id = d.identity_id AND e.enabled = 1
 AND b.device_id = d.device_id AND b.key_id = d.key_id AND b.identity_id = d.identity_id
 AND b.coordinator_id = d.coordinator_id AND b.source_ref = 'device_claim:' || d.claim_id`;

/** Aborts the batch unless what it stored is what every reader will accept. */
function storedChecks({ config }: CompletionWrite, linkId: string): AuthLinkStatement[] {
	const values = [config.coordinatorId, linkId];
	return [
		snapshotGuard({
			sql: `EXISTS (SELECT 1 FROM coordinator_auth_account_links l
			 WHERE l.coordinator_id = ? AND l.link_id = ? AND ${CURRENT_LINK_SQL})`,
			values,
		}),
		snapshotGuard({
			sql: `EXISTS (SELECT 1 FROM ${CLAIMS} d JOIN enrolled_devices e JOIN coordinator_device_ownership_bindings b
			 ON ${OWNED_DEVICE_SQL} WHERE d.coordinator_id = ? AND d.claim_id = ?)`,
			values,
		}),
	];
}

/** The Team's roster or the Space's audience, with the memberships that the plan lists. */
function destinationStatements({ review, now }: CompletionWrite, commitId: string) {
	const { plan, approvedByDeviceId: signedBy } = review;
	const commit = { commitId, signedBy, now: iso(now) };
	return plan.destinationKind === "team"
		? teamWrites(plan.plan, commit)
		: spaceWrites(plan.plan, commit);
}

export async function completionStatements(
	backend: AuthLinkBackend,
	write: CompletionWrite,
): Promise<AuthLinkStatement[]> {
	const linkId = globalThis.crypto.randomUUID();
	const commitId = globalThis.crypto.randomUUID();
	return [
		...enrollmentStatements(write),
		...accountStatements(write, linkId),
		...(await initialConnectionFloor(backend, write.config.coordinatorId, linkId)),
		changedRows(),
		...ownershipStatements(write, linkId),
		...destinationStatements(write, commitId),
		...invitationStatements(write, commitId),
		...storedChecks(write, linkId),
	];
}
