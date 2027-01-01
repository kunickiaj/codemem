/**
 * Finishes a first-time Team or Space invitation. The person has confirmed in the browser, and now
 * their device signs one request that writes everything or nothing: the enrollment, the account
 * link, the ownership record, the Team's roster or the Space's audience, the reviewed Space
 * memberships and the approved invitation.
 * It gives exactly the plan that the admin approved. It opens no browser session, and it never runs
 * the code that adds access after an event. Off unless a caller turns it on.
 *
 * A request that wrote nothing leaves the attempt confirmed, so the same request can be sent again
 * while the attempt is in time. After a lost answer, the same request only reads.
 */
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import {
	decodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import { writeGuarded } from "./coordinator-auth-read-set.js";
import { isFreshDeviceRejoinStart } from "./coordinator-device-rejoin-start-input.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { completionStatements } from "./coordinator-first-time-invitation-completion-writes.js";
import {
	type FirstTimeFinished,
	readFinishedAttempt,
	readFinishedJoin,
} from "./coordinator-first-time-invitation-finished.js";
import {
	type FirstTimeJoinAccess,
	firstTimeJoinAccess,
} from "./coordinator-first-time-invitation-join-access.js";
import type { FirstTimeCurrentReview } from "./coordinator-first-time-invitation-review.js";
import {
	currentFirstTimeReview,
	type FirstTimeClaim,
	type FirstTimeInvitationStartOptions,
	type FirstTimeSignInStorage,
	firstTimeSignInStorage,
	readFirstTimeClaim,
} from "./coordinator-first-time-invitation-start.js";
import { isInvitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import { carryKeptAccess } from "./coordinator-kept-access.js";
import { verifyOwnerEnrollmentSignature } from "./coordinator-owner-enrollment-proof.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

/** Signed requests that one claimed key can send in a minute, a retry included. */
export const FIRST_TIME_COMPLETIONS_PER_MINUTE = 10;

export interface FirstTimeCompletion {
	readonly invitationId: string;
	readonly attemptId: string;
	/** The secret whose hash the signed start named. */
	readonly runtimeVerifier: string;
	/** The secret that the browser handed to this device after the confirmation. */
	readonly completionSecret: string;
	readonly timestampMs: number;
	/** The claimed device's signature over `firstTimeCompletionMessage`. */
	readonly signature: string;
}

interface Proofs {
	readonly runtimeVerifierHash: string;
	readonly completionSecretHash: string;
}

/** The message that the claimed device signs. Its device and key are the claim's, not a request's. */
export function firstTimeCompletionMessage(
	proof: Pick<FirstTimeCompletion, "invitationId" | "attemptId" | "timestampMs"> &
		Proofs & { origin: string; coordinatorId: string; deviceId: string; publicKey: string },
): string {
	return JSON.stringify([
		"codemem-first-time-invitation-completion-v1",
		proof.origin,
		proof.coordinatorId,
		proof.invitationId,
		proof.attemptId,
		proof.deviceId,
		proof.publicKey,
		proof.runtimeVerifierHash,
		proof.completionSecretHash,
		proof.timestampMs,
	]);
}

export type FirstTimeCompletionResult =
	| {
			readonly kind: "joined";
			/**
			 * Null for a Space invitation, and in the answer to a retry: the coordinator deletes the
			 * name once the person joins.
			 */
			readonly teamName: string | null;
			/** Only in the first answer for a Space invitation. */
			readonly spaceName?: string;
			readonly access: FirstTimeJoinAccess;
	  }
	/** The person joined with this request, but the link, the device or their place has ended since. */
	| { readonly kind: "joined_but_ended" }
	/** An admin has to approve again. It never says why. */
	| { readonly kind: "approval_needed" }
	/** This sign-in ran out of time or was replaced. The approval still stands. */
	| { readonly kind: "sign_in_again" }
	/** For the claimed device only: this coordinator doesn't serve its invitation. */
	| { readonly kind: "not_served" }
	/** Nothing was written. The same request can be sent again. */
	| { readonly kind: "try_again_later" }
	/** One answer for everything else, so that it doesn't tell what was wrong. */
	| { readonly kind: "unavailable" };

interface Context extends FirstTimeSignInStorage {
	readonly config: CoordinatorAuthBrowserConfig;
	readonly limiter: InMemoryRequestRateLimiter;
	readonly layout: StorageLayoutOptions;
	readonly serves: FirstTimeInvitationStartOptions["serves"];
}

interface Request extends FirstTimeCompletion, Proofs {}

async function hashed(secret: string): Promise<string | null> {
	const bytes = decodeCoordinatorAuthProof32(secret);
	return bytes && hashCoordinatorAuthProofBytes32(bytes);
}

async function validRequest(
	{ clock }: Context,
	input: FirstTimeCompletion,
): Promise<Request | null> {
	if (
		!isAuthControllerId(input.invitationId) ||
		!isInvitationAttemptId(input.attemptId) ||
		!isFreshDeviceRejoinStart(input.timestampMs, clock())
	)
		return null;
	const runtimeVerifierHash = await hashed(input.runtimeVerifier);
	const completionSecretHash = await hashed(input.completionSecret);
	if (!runtimeVerifierHash || !completionSecretHash) return null;
	return { ...input, runtimeVerifierHash, completionSecretHash };
}

/** The device and key that must have signed, as the claim or its permanent record has them. */
interface Signer {
	readonly deviceId: string;
	readonly publicKey: string;
}

/**
 * Null when this device signed the request, its invitation is served and it has some left for now.
 * Only its key is read before the signature holds, and a wrong signature spends nothing.
 */
async function refusedSender(
	{ config, limiter, serves }: Context,
	{ deviceId, publicKey }: Signer,
	request: Request,
): Promise<FirstTimeCompletionResult | null> {
	const { coordinatorId, redirectUri } = config;
	const message = firstTimeCompletionMessage({
		...request,
		origin: new URL(redirectUri).origin,
		coordinatorId,
		deviceId,
		publicKey,
	});
	// A cancelled claim has no key left, so nothing verifies.
	if (!(await verifyOwnerEnrollmentSignature(publicKey, message, request.signature)))
		return { kind: "unavailable" };
	if (serves && !(await serves(request.invitationId))) return { kind: "not_served" };
	const keyId = await ed25519KeyId(publicKey);
	const key = JSON.stringify(["first-time-invitation-completion", coordinatorId, keyId]);
	const { allowed } = limiter.check(key, FIRST_TIME_COMPLETIONS_PER_MINUTE);
	return allowed ? null : { kind: "try_again_later" };
}

interface StoredAttempt {
	readonly state: string;
	readonly expiresAtMs: number;
	readonly fingerprint: string;
	/** 1 when the device is enrolled in the invitation's group. */
	readonly enrolled: number;
}

/** The claimed device's attempt, when the request has both of its secrets. */
const readAttempt = ({ backend, config }: Context, claim: FirstTimeClaim, request: Request) =>
	backend.first<StoredAttempt>({
		sql: `SELECT a.state AS state, a.expires_at_ms AS expiresAtMs, a.fingerprint AS fingerprint,
		 EXISTS (SELECT 1 FROM main.enrolled_devices e WHERE e.group_id = a.group_id
		  AND e.device_id = a.device_id) AS enrolled
		 FROM main.coordinator_auth_link_attempts a
		 WHERE a.coordinator_id = ? AND a.attempt_id = ? AND a.group_id = ? AND a.device_id = ?
		 AND a.public_key = ? AND a.runtime_verifier_hash = ? AND a.completion_secret_hash = ?`,
		values: [
			...[config.coordinatorId, request.attemptId, claim.groupId, claim.deviceId],
			...[claim.publicKey, request.runtimeVerifierHash, request.completionSecretHash],
		],
	});

interface Ready {
	readonly kind: "ready";
	readonly claim: FirstTimeClaim;
	readonly review: FirstTimeCurrentReview;
	readonly attempt: StoredAttempt;
}

const UNAVAILABLE = { kind: "unavailable" } as const;

/** A review that conflicts was replaced just now, which ended every attempt on it. */
const WITHOUT_REVIEW = {
	stale: "approval_needed",
	conflict: "sign_in_again",
	unavailable: "unavailable",
} as const;

/** What this request can finish now, or what the claimed device is told instead. */
async function judge(
	context: Context,
	claim: FirstTimeClaim,
	request: Request,
): Promise<Ready | FirstTimeCompletionResult> {
	const attempt = await readAttempt(context, claim, request);
	if (!attempt) return { kind: "unavailable" };
	const review = await currentFirstTimeReview(context, claim, context.config);
	if (review.kind !== "current") return { kind: WITHOUT_REVIEW[review.kind] };
	const inTime = attempt.state === "confirmed" && attempt.expiresAtMs > context.clock();
	if (claim.attemptId !== request.attemptId || !inTime) return { kind: "sign_in_again" };
	return { kind: "ready", claim, review, attempt };
}

async function write(context: Context, request: Request, ready: Ready) {
	const { claim, review, attempt } = ready;
	const { backend, config } = context;
	const keyId = await ed25519KeyId(claim.publicKey);
	if (keyId === null) return "changed" as const;
	const { coordinatorId, issuer, revision, enabled } = config;
	const statements = await completionStatements(backend, {
		config: { coordinatorId, issuer, revision, enabled },
		claim,
		keyId,
		review,
		attemptId: request.attemptId,
		runtimeVerifierHash: request.runtimeVerifierHash,
		completionSecretHash: request.completionSecretHash,
		fingerprint: attempt.fingerprint,
		enrolled: attempt.enrolled === 1,
		now: context.clock(),
	});
	const written = await writeGuarded(backend, review.guards, statements);
	if (written === "committed") await afterWrite(context, review);
	return written;
}

/** As after every save of a Space: kept entries move on to its new revision. It gives no access. */
async function afterWrite({ backend, layout }: Context, { plan }: FirstTimeCurrentReview) {
	if (plan.destinationKind !== "space") return;
	const { scopeId, revision } = plan.plan;
	await carryKeptAccess(backend, { scopeId, from: revision, to: revision + 1 }, layout);
}

const shownName = (plan: FirstTimeCurrentReview["plan"]) =>
	plan.destinationKind === "team"
		? { teamName: plan.teamName }
		: { teamName: null, spaceName: plan.spaceName };

const claimOf = (context: Context, { invitationId }: Request) =>
	readFirstTimeClaim(context, "p.invitation_id", invitationId);

/**
 * The result of this request when it finished on another connection since its claim was read, or
 * else `refusal`. It only reads, and only for the device and key that signed.
 */
async function finishedMeanwhile(
	context: Context,
	signer: FirstTimeClaim,
	request: Request,
	refusal: FirstTimeCompletionResult,
): Promise<FirstTimeCompletionResult> {
	const finished = await readFinishedAttempt(context, request);
	if (finished?.deviceId !== signer.deviceId || finished.publicKey !== signer.publicKey)
		return refusal;
	return finishedAnswer(context, finished, request);
}

/** Why a write that changed nothing was refused, judged again from what is stored now. */
async function lostWrite(
	context: Context,
	signer: FirstTimeClaim,
	request: Request,
): Promise<FirstTimeCompletionResult> {
	const claim = await claimOf(context, request);
	const judged = claim ? await judge(context, claim, request) : UNAVAILABLE;
	if (judged.kind === "ready") return { kind: "try_again_later" };
	return finishedMeanwhile(context, signer, request, judged);
}

async function finish(
	context: Context,
	claim: FirstTimeClaim,
	request: Request,
): Promise<FirstTimeCompletionResult> {
	const refused = await refusedSender(context, claim, request);
	if (refused) return refused;
	const judged = await judge(context, claim, request);
	if (judged.kind !== "ready") return finishedMeanwhile(context, claim, request, judged);
	if ((await write(context, request, judged)) !== "committed")
		return lostWrite(context, claim, request);
	const { plan } = judged.review;
	return {
		kind: "joined",
		...shownName(plan),
		access: firstTimeJoinAccess(plan, claim.deviceId),
	};
}

async function finishedAnswer(
	context: Context,
	finished: FirstTimeFinished,
	request: Request,
): Promise<FirstTimeCompletionResult> {
	if (
		finished.runtimeVerifierHash !== request.runtimeVerifierHash ||
		finished.completionSecretHash !== request.completionSecretHash
	)
		return { kind: "unavailable" };
	const join = await readFinishedJoin(context, finished, request.invitationId);
	if (!join) return { kind: "unavailable" };
	if (!join.stands) return { kind: "joined_but_ended" };
	return { kind: "joined", teamName: null, access: join.access };
}

/** The answer to a request that has finished before. It writes nothing. */
async function repeat(context: Context, request: Request): Promise<FirstTimeCompletionResult> {
	const finished = await readFinishedAttempt(context, request);
	if (!finished) return { kind: "unavailable" };
	const refused = await refusedSender(context, finished, request);
	return refused ?? finishedAnswer(context, finished, request);
}

async function complete(
	context: Context,
	input: FirstTimeCompletion,
): Promise<FirstTimeCompletionResult> {
	const request = await validRequest(context, input);
	if (!request) return { kind: "unavailable" };
	const claim = await claimOf(context, request);
	return claim ? finish(context, claim, request) : repeat(context, request);
}

export interface FirstTimeInvitationCompletion {
	/** An error means that the outcome is unknown. The same request can be sent again. */
	complete(request: FirstTimeCompletion): Promise<FirstTimeCompletionResult>;
}

/** Null unless turned on, so that a caller has nothing to call. */
export function firstTimeInvitationCompletion(
	backend: FirstTimeSignInStorage["backend"],
	invitations: PersonInvitationOperations,
	options: FirstTimeInvitationStartOptions,
): FirstTimeInvitationCompletion | null {
	if (options.enabled !== true || !options.config.enabled) return null;
	const context: Context = {
		...firstTimeSignInStorage(backend, invitations, options),
		config: options.config,
		limiter: options.limiter,
		layout: { checkTemp: options.checkTemp },
		serves: options.serves,
	};
	return { complete: (request) => complete(context, request) };
}
