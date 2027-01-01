/**
 * The signed start of a first-time Team invitation's second sign-in. The claimant's own device
 * signs it, and it selects a real `device_claim` attempt on the admin's staged review, replacing
 * any earlier one. It gives nothing: nothing here finalizes, links, enrolls or signs anyone in.
 * Off unless a caller turns it on.
 *
 * The attempt shares the ordinary attempt budgets of its device and Identity.
 */
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import { isAuthControllerId, isAuthControllerUniqueError } from "./coordinator-auth-controller.js";
import {
	type AuthLinkBackend,
	type AuthLinkStatement,
	creationAdmissionSql,
	creationAdmissionValues,
	isSharedAdmissionLimit,
} from "./coordinator-auth-link.js";
import { AUTH_LINK_ATTEMPT_TTL_MS } from "./coordinator-auth-link-contract.js";
import { parseCoordinatorAuthLoopback } from "./coordinator-auth-loopback.js";
import {
	changedRows,
	readAfterGuards,
	requireReadBatch,
	snapshotGuard,
	writeGuarded,
} from "./coordinator-auth-read-set.js";
import { isFreshDeviceRejoinStart } from "./coordinator-device-rejoin-start-input.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { endSelectedAttempt } from "./coordinator-first-time-invitation-attempt-end.js";
import {
	type FirstTimeCurrentReview,
	type FirstTimeInvitationReviewOperations,
	firstTimeInvitationReviewOperations,
} from "./coordinator-first-time-invitation-review.js";
import { invitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import { verifyOwnerEnrollmentSignature } from "./coordinator-owner-enrollment-proof.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/** New attempts that one claimed key can ask for in a minute. An exact retry isn't counted. */
export const FIRST_TIME_SIGN_IN_STARTS_PER_MINUTE = 10;

export interface FirstTimeSignInProof {
	readonly invitationId: string;
	readonly runtimeVerifierHash: string;
	readonly browserStartHash: string;
	readonly loopbackRedirect: string;
	readonly timestampMs: number;
}

export interface FirstTimeSignInStart extends FirstTimeSignInProof {
	/** The claimed device's signature over `firstTimeSignInProofMessage`. */
	readonly signature: string;
}

/** The message that the claimed device signs. Its device and key are the claim's, not a request's. */
export function firstTimeSignInProofMessage(
	proof: FirstTimeSignInProof & {
		origin: string;
		coordinatorId: string;
		deviceId: string;
		publicKey: string;
	},
): string {
	return JSON.stringify([
		"codemem-first-time-invitation-sign-in-v1",
		proof.origin,
		proof.coordinatorId,
		proof.invitationId,
		proof.deviceId,
		proof.publicKey,
		proof.runtimeVerifierHash,
		proof.browserStartHash,
		proof.loopbackRedirect,
		proof.timestampMs,
	]);
}

export type FirstTimeSignInResult =
	| {
			readonly kind: "started" | "existing";
			readonly attemptId: string;
			readonly expiresAtMs: number;
	  }
	/** For the claimed device only: this coordinator doesn't serve its invitation. */
	| { readonly kind: "not_served" }
	/** `stale`, for the claimed device only: an admin has to approve again. It never says why. */
	| { readonly kind: "stale" | "try_again_later" | "conflict" | "unavailable" };

export interface FirstTimeInvitationStartOptions extends StorageLayoutOptions {
	/** Only the exact value `true` turns the sign-in on. */
	readonly enabled?: boolean;
	/** The current browser sign-in settings. */
	readonly config: CoordinatorAuthBrowserConfig;
	readonly limiter: InMemoryRequestRateLimiter;
	/**
	 * Whether this coordinator serves the invitation. Asked only once the request's signature holds,
	 * so that no other sender learns anything from the answer. Every one is served without it.
	 */
	readonly serves?: (invitationId: string) => Promise<boolean>;
}

type Config = Pick<CoordinatorAuthBrowserConfig, "coordinatorId" | "issuer" | "revision">;

export interface FirstTimeSignInStorage {
	readonly backend: AuthLinkBackend;
	readonly reviews: FirstTimeInvitationReviewOperations;
	readonly clock: () => number;
}

interface Context extends FirstTimeSignInStorage {
	readonly config: CoordinatorAuthBrowserConfig;
	readonly limiter: InMemoryRequestRateLimiter;
	readonly serves: FirstTimeInvitationStartOptions["serves"];
}

export const FIRST_TIME_REVIEWS = "main.coordinator_invitation_link_reviews";
const TABLE = FIRST_TIME_REVIEWS;
const ATTEMPTS = "coordinator_auth_link_attempts";
const UNFINISHED = "('pending','browser_claimed','oidc_verified','confirmed')";

/** The claim as stored, with the review that was staged for it. */
export interface FirstTimeClaim {
	readonly groupId: string;
	readonly invitationId: string;
	readonly issuer: string;
	readonly subject: string;
	readonly deviceId: string;
	readonly publicKey: string;
	readonly approvalId: string;
	readonly attemptId: string | null;
}

export const readFirstTimeClaim = (
	{ backend }: FirstTimeSignInStorage,
	column: "p.invitation_id" | "r.attempt_id",
	value: string,
) =>
	backend.first<FirstTimeClaim>({
		sql: `SELECT p.group_id AS groupId, p.invitation_id AS invitationId, p.claim_issuer AS issuer,
		 p.claim_subject AS subject, p.claim_device_id AS deviceId, p.claim_public_key AS publicKey,
		 r.approval_id AS approvalId, r.attempt_id AS attemptId
		 FROM ${TABLE} r JOIN main.coordinator_person_invitations p ON p.invitation_id = r.invitation_id
		 WHERE ${column} = ?`,
		values: [value],
	});

/**
 * The claim's review while it still matches and is the one read with the claim, or what that
 * claimant is told instead.
 */
export async function currentFirstTimeReview(
	{ reviews }: FirstTimeSignInStorage,
	claim: FirstTimeClaim,
	{ coordinatorId, issuer, revision }: Config,
): Promise<FirstTimeCurrentReview | { readonly kind: "stale" | "conflict" | "unavailable" }> {
	const review = await reviews.read({
		groupId: claim.groupId,
		invitationId: claim.invitationId,
		config: { coordinatorId, issuer, revision },
		claimant: claim,
	});
	if (!review) return { kind: "unavailable" };
	if (review.kind === "stale") return review;
	// Replaced between the two reads: nothing sampled from the claim counts.
	return review.approvalId === claim.approvalId ? review : { kind: "conflict" };
}

const isHash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

function validStart(context: Context, start: FirstTimeSignInStart) {
	return (
		isAuthControllerId(start.invitationId) &&
		isHash(start.runtimeVerifierHash) &&
		isHash(start.browserStartHash) &&
		parseCoordinatorAuthLoopback(start.loopbackRedirect).ok &&
		typeof start.signature === "string" &&
		isFreshDeviceRejoinStart(start.timestampMs, context.clock())
	);
}

/** The claim that this signature proves the sender holds. */
async function signedClaim(context: Context, start: FirstTimeSignInStart) {
	if (!validStart(context, start)) return null;
	const claim = await readFirstTimeClaim(context, "p.invitation_id", start.invitationId);
	if (!claim) return null;
	const { coordinatorId, redirectUri } = context.config;
	const message = firstTimeSignInProofMessage({
		...start,
		origin: new URL(redirectUri).origin,
		coordinatorId,
		deviceId: claim.deviceId,
		publicKey: claim.publicKey,
	});
	const signed = await verifyOwnerEnrollmentSignature(claim.publicKey, message, start.signature);
	return signed ? claim : null;
}

/** Spends one of the claimed key's starts. False when it has none left for now. */
async function allowed({ config, limiter }: Context, claim: FirstTimeClaim) {
	const keyId = await ed25519KeyId(claim.publicKey);
	const key = JSON.stringify(["first-time-invitation-sign-in", config.coordinatorId, keyId]);
	return keyId !== null && limiter.check(key, FIRST_TIME_SIGN_IN_STARTS_PER_MINUTE).allowed;
}

/**
 * The selected attempt, when this exact start created it and it can still finish. Read in the
 * same batch as the review's guards, so a review that stopped matching answers nothing.
 */
async function repeated(
	context: Context,
	claim: FirstTimeClaim,
	review: FirstTimeCurrentReview,
	start: FirstTimeSignInStart,
): Promise<FirstTimeSignInResult | null> {
	const { attemptId } = claim;
	if (!attemptId) return null;
	const { coordinatorId, issuer, revision } = context.config;
	const now = context.clock();
	const read = await readAfterGuards<{ expiresAtMs: number }>(
		requireReadBatch(context.backend),
		review.guards,
		{
			sql: `SELECT a.expires_at_ms AS expiresAtMs FROM ${TABLE} r
			 JOIN main.${ATTEMPTS} a ON a.attempt_id = r.attempt_id
			 WHERE r.invitation_id = ? AND r.approval_id = ? AND r.attempt_id = ? AND r.expires_at > ?
			 AND a.coordinator_id = ? AND a.state IN ${UNFINISHED} AND a.expires_at_ms > ?
			 AND a.runtime_verifier_hash = ? AND a.browser_start_hash = ? AND a.loopback_redirect = ?
			 AND a.issuer = ? AND a.auth_config_revision = ?`,
			values: [
				claim.invitationId,
				review.approvalId,
				attemptId,
				new Date(now).toISOString(),
				coordinatorId,
				now,
				start.runtimeVerifierHash,
				start.browserStartHash,
				start.loopbackRedirect,
				issuer,
				revision,
			],
		},
	);
	if (read.changed || !read.row) return null;
	return { kind: "existing", attemptId, expiresAtMs: read.row.expiresAtMs };
}

interface NewAttempt {
	readonly claim: FirstTimeClaim;
	readonly review: FirstTimeCurrentReview;
	readonly start: FirstTimeSignInStart;
	readonly attemptId: string;
	readonly now: number;
}

/** Inserts the attempt within the ordinary per-device budgets and selects it on the review. */
function selectStatements(
	{ config }: Context,
	{ claim, review, start, attemptId, now }: NewAttempt,
): AuthLinkStatement[] {
	const fingerprint = fingerprintPublicKey(claim.publicKey);
	return [
		{
			sql: `INSERT INTO ${ATTEMPTS} (coordinator_id, attempt_id, identity_id, group_id, device_id,
			 public_key, fingerprint, authority_kind, issuer, auth_config_revision, runtime_verifier_hash,
			 loopback_redirect, browser_start_hash, state, created_at_ms, expires_at_ms)
			 SELECT p.coordinator_id, p.attempt_id, p.identity_id, p.group_id, p.device_id, ?,
			 coalesce((SELECT e.fingerprint FROM enrolled_devices e
			  WHERE e.group_id = p.group_id AND e.device_id = p.device_id), ?),
			 'device_claim', ?, ?, ?, ?, ?, 'pending', p.now_ms, ?
			 FROM (SELECT ? AS coordinator_id, ? AS attempt_id, ? AS identity_id, ? AS group_id,
			  ? AS device_id, ? AS now_ms) p
			 WHERE 1 = 1 ${creationAdmissionSql("p")}`,
			values: [
				claim.publicKey,
				fingerprint,
				config.issuer,
				config.revision,
				start.runtimeVerifierHash,
				start.loopbackRedirect,
				start.browserStartHash,
				now + AUTH_LINK_ATTEMPT_TTL_MS,
				config.coordinatorId,
				attemptId,
				review.identityId,
				claim.groupId,
				claim.deviceId,
				now,
				...creationAdmissionValues(attemptId, now),
			],
		},
		changedRows(),
		{
			sql: `UPDATE ${TABLE} SET attempt_id = ? WHERE invitation_id = ? AND approval_id = ?`,
			values: [attemptId, claim.invitationId, review.approvalId],
		},
		changedRows(),
	];
}

/** Ends the prior attempt and selects the new one, only while review and prior are as read. */
async function select(context: Context, attempt: NewAttempt) {
	const { claim, review, now } = attempt;
	const pinned = snapshotGuard({
		sql: `EXISTS (SELECT 1 FROM ${TABLE}
		 WHERE invitation_id = ? AND approval_id = ? AND attempt_id IS ? AND expires_at > ?)`,
		values: [claim.invitationId, review.approvalId, claim.attemptId, new Date(now).toISOString()],
	});
	const writes = [
		...endSelectedAttempt({
			coordinatorId: context.config.coordinatorId,
			invitationId: claim.invitationId,
			approvalId: review.approvalId,
			now,
		}),
		...selectStatements(context, attempt),
	];
	try {
		return await writeGuarded(context.backend, [...review.guards, pinned], writes);
	} catch (error) {
		if (isAuthControllerUniqueError(error)) return "conflict";
		if (isSharedAdmissionLimit(error)) return "unmatched";
		throw error;
	}
}

/** Why a write whose checks failed was refused, judged again from what is stored now. */
async function lostStart(
	context: Context,
	start: FirstTimeSignInStart,
): Promise<FirstTimeSignInResult> {
	const claim = await readFirstTimeClaim(context, "p.invitation_id", start.invitationId);
	if (!claim) return { kind: "unavailable" };
	const review = await currentFirstTimeReview(context, claim, context.config);
	if (review.kind !== "current") return { kind: review.kind };
	return (await repeated(context, claim, review, start)) ?? { kind: "conflict" };
}

async function startSignIn(
	context: Context,
	start: FirstTimeSignInStart,
): Promise<FirstTimeSignInResult> {
	const claim = await signedClaim(context, start);
	if (!claim) return { kind: "unavailable" };
	if (context.serves && !(await context.serves(claim.invitationId))) return { kind: "not_served" };
	// Nothing is written or counted without a current approval of this claim.
	const review = await currentFirstTimeReview(context, claim, context.config);
	if (review.kind !== "current") return { kind: review.kind };
	const existing = await repeated(context, claim, review, start);
	if (existing) return existing;
	if (!(await allowed(context, claim))) return { kind: "try_again_later" };
	const now = context.clock();
	const attemptId = await invitationAttemptId({
		coordinatorId: context.config.coordinatorId,
		groupId: claim.groupId,
		identityId: review.identityId,
		deviceId: claim.deviceId,
		publicKey: claim.publicKey,
		issuer: context.config.issuer,
		runtimeVerifierHash: start.runtimeVerifierHash,
		browserStartHash: start.browserStartHash,
		createdAtMs: now,
	});
	const written = await select(context, { claim, review, start, attemptId, now });
	if (written === "committed")
		return { kind: "started", attemptId, expiresAtMs: now + AUTH_LINK_ATTEMPT_TTL_MS };
	// The budgets are full. The batch rolled back, so the earlier attempt is still selected.
	if (written === "unmatched") return { kind: "try_again_later" };
	if (written === "conflict") return { kind: "conflict" };
	return lostStart(context, start);
}

/** What a store hands out for a first-time person's own requests. */
export interface FirstTimeInvitationStorage {
	readonly backend: AuthLinkBackend;
	readonly invitations: PersonInvitationOperations;
	readonly options: StorageLayoutOptions;
}

/** The private storage that the start and the browser steps share. */
export function firstTimeSignInStorage(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	{ checkTemp }: StorageLayoutOptions,
): FirstTimeSignInStorage {
	return {
		backend,
		reviews: firstTimeInvitationReviewOperations(backend, invitations, {
			checkTemp,
			enabled: true,
		}),
		clock: invitations.storage().clock,
	};
}

export interface FirstTimeInvitationStart {
	/** An error from the write means that its outcome is unknown; the same start can be sent again. */
	start(start: FirstTimeSignInStart): Promise<FirstTimeSignInResult>;
}

/** Null unless turned on, so that a caller has nothing to call. */
export function firstTimeInvitationStart(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: FirstTimeInvitationStartOptions,
): FirstTimeInvitationStart | null {
	if (options.enabled !== true || !options.config.enabled) return null;
	const context: Context = {
		...firstTimeSignInStorage(backend, invitations, options),
		config: options.config,
		limiter: options.limiter,
		serves: options.serves,
	};
	return { start: (start) => startSignIn(context, start) };
}
