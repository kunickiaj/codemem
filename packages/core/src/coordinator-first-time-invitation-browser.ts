/**
 * The browser steps of a first-time Team invitation's second sign-in: what the ordinary link
 * start, callback and confirmation handlers need, for the attempt that the signed start selected.
 * It takes that attempt no further than `confirmed`. Off unless a caller turns it on. Each step forward runs the current review's guards in the batch that writes, so
 * a review that no longer matches stops the attempt. Only a browser whose sign-in has verified the
 * account that claimed the invitation can learn that the approval no longer matches, and never why.
 */

import { CoordinatorAuthBrowserTransactions } from "./coordinator-auth-browser-transaction.js";
import type {
	CoordinatorAuthBrowserConfig,
	CoordinatorAuthBrowserTransactionStore,
} from "./coordinator-auth-browser-transaction-contract.js";
import {
	type AuthLinkBackend,
	AuthLinkOperations,
	type AuthLinkStatement,
} from "./coordinator-auth-link.js";
import type {
	CoordinatorAuthLinkConfig,
	CoordinatorAuthLinkStore,
} from "./coordinator-auth-link-contract.js";
import { isSnapshotChanged } from "./coordinator-auth-read-set.js";
import {
	type FirstTimeJoin,
	firstTimeJoinAccess,
} from "./coordinator-first-time-invitation-join-access.js";
import type { FirstTimeCurrentReview } from "./coordinator-first-time-invitation-review.js";
import {
	currentFirstTimeReview,
	type FirstTimeClaim,
	type FirstTimeSignInStorage,
	firstTimeSignInStorage,
	readFirstTimeClaim,
	FIRST_TIME_REVIEWS as TABLE,
} from "./coordinator-first-time-invitation-start.js";
import { isInvitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

export type FirstTimeSignInBrowserStore = Pick<
	CoordinatorAuthBrowserTransactionStore,
	| "startAuthBrowserTransaction"
	| "readAuthBrowserTransactionActivity"
	| "consumeAuthBrowserTransaction"
	| "resolveAuthLinkBrowserTransaction"
	| "retireAuthBrowserTransactions"
> &
	Pick<
		CoordinatorAuthLinkStore,
		| "recordAuthLinkOidcVerified"
		| "readAuthLinkCompletionDestination"
		| "confirmAuthLinkAttempt"
		| "failAuthLinkAttempt"
	>;

const ATTEMPTS = "coordinator_auth_link_attempts";
const TRANSACTIONS = "coordinator_auth_browser_transactions";

/** Holds only for the attempt that the review still selects, for the claimed device and account. */
export function selectedSource(
	claim: FirstTimeClaim,
	review: FirstTimeCurrentReview,
	attemptId: string,
	now: number,
) {
	return (alias: string): AuthLinkStatement => ({
		sql: `(${alias}.attempt_id = ? AND ${alias}.authority_kind = 'device_claim' AND ${alias}.link_id IS NULL
 AND ${alias}.group_id = ? AND ${alias}.device_id = ? AND ${alias}.public_key = ? AND ${alias}.identity_id = ?
 AND (${alias}.account_subject IS NULL OR ${alias}.account_subject = ?)
 AND EXISTS (SELECT 1 FROM ${TABLE} r WHERE r.attempt_id = ${alias}.attempt_id
  AND r.approval_id = ? AND r.expires_at > ?))`,
		values: [
			attemptId,
			claim.groupId,
			claim.deviceId,
			claim.publicKey,
			review.identityId,
			claim.subject,
			review.approvalId,
			new Date(now).toISOString(),
		],
	});
}

/** A backend whose writes run the review's guards first, and change nothing when one fails. */
function guardedBackend(
	backend: AuthLinkBackend,
	guards: readonly AuthLinkStatement[],
	source: (alias: string) => AuthLinkStatement,
): AuthLinkBackend {
	const batch = async (statements: AuthLinkStatement[]) => {
		try {
			const counts = (await backend.batch([...guards, ...statements])) as unknown[];
			return counts.slice(guards.length);
		} catch (error) {
			if (!isSnapshotChanged(error)) throw error;
			return statements.map(() => 0);
		}
	};
	return {
		...backend,
		batch,
		run: async (statement) => Number((await batch([statement]))[0]),
		prepareAuthLinkSource: async (_attemptId, _config, _now, alias) => source(alias ?? ATTEMPTS),
		prepareAuthLinkBrowserSource: async () => source("a"),
	};
}

/** The selected attempt's operations, while its review is current. Null otherwise. */
async function selected(
	context: FirstTimeSignInStorage,
	attemptId: unknown,
	config: CoordinatorAuthLinkConfig,
) {
	if (!config.enabled || !isInvitationAttemptId(attemptId)) return null;
	const claim = await readFirstTimeClaim(context, "r.attempt_id", attemptId);
	if (!claim) return null;
	const review = await currentFirstTimeReview(context, claim, config);
	if (review.kind !== "current") return null;
	const { clock } = context;
	const source = selectedSource(claim, review, attemptId, clock());
	const backend = guardedBackend(context.backend, review.guards, source);
	return {
		claim,
		review,
		links: new AuthLinkOperations(backend, clock, isInvitationAttemptId),
		transactions: new CoordinatorAuthBrowserTransactions(backend, clock, isInvitationAttemptId),
	};
}

/** What a confirmation or cancel form holds: its attempt, and the browser's transaction cookie. */
export interface FirstTimeBrowserProof {
	readonly attemptId: string;
	readonly binderHash: string;
}

/** The same browser's transaction, once an ordinary handler has resolved its cookie. */
export interface FirstTimeBrowserTransaction {
	readonly attemptId: string;
	readonly browserTransactionHash: string;
}

/**
 * The account that this browser's own sign-in has verified for a still unfinished attempt. An
 * attempt gets a subject only when the provider's answer is recorded.
 */
const verifiedAccount = (
	{ backend, clock }: FirstTimeSignInStorage,
	proof: FirstTimeBrowserProof | FirstTimeBrowserTransaction,
	{ coordinatorId, issuer, revision }: CoordinatorAuthLinkConfig,
) =>
	backend.first<{ issuer: string; subject: string }>({
		sql: `SELECT a.issuer AS issuer, a.account_subject AS subject FROM ${ATTEMPTS} a
		 JOIN ${TRANSACTIONS} b ON b.coordinator_id = a.coordinator_id AND b.attempt_id = a.attempt_id
		  AND b.browser_transaction_hash = a.browser_transaction_hash
		 WHERE a.coordinator_id = ? AND a.attempt_id = ? AND a.issuer = ?
		 AND a.auth_config_revision = ? AND a.state IN ('oidc_verified','confirmed')
		 AND a.expires_at_ms > ? AND b.purpose = 'link'
		 AND ${"binderHash" in proof ? "b.binder_hash" : "b.browser_transaction_hash"} = ?`,
		values: [
			...[coordinatorId, proof.attemptId, issuer, revision, clock()],
			"binderHash" in proof ? proof.binderHash : proof.browserTransactionHash,
		],
	});

/**
 * Whether an unfinished attempt is held up only because its review no longer matches. Anything
 * else answers false: an ended invitation, or an account that isn't verified as the claimant's.
 */
async function needsApprovalAgain(
	context: FirstTimeSignInStorage,
	proof: FirstTimeBrowserProof,
	config: CoordinatorAuthLinkConfig,
): Promise<boolean> {
	if (!config.enabled || !isInvitationAttemptId(proof.attemptId)) return false;
	const account = await verifiedAccount(context, proof, config);
	if (!account) return false;
	const claim = await readFirstTimeClaim(context, "r.attempt_id", proof.attemptId);
	if (claim?.issuer !== account.issuer || claim.subject !== account.subject) return false;
	return (await currentFirstTimeReview(context, claim, config)).kind === "stale";
}

/**
 * What the approved plan gives, for the browser that verified the claimant's account. Confirming
 * runs the same approval's guards, so it can only confirm the plan that this describes.
 */
async function readJoin(
	context: FirstTimeSignInStorage,
	proof: FirstTimeBrowserTransaction,
	config: CoordinatorAuthLinkConfig,
): Promise<FirstTimeJoin | null> {
	const account = await verifiedAccount(context, proof, config);
	// The approval comes last, so that a change before that read is seen.
	const found = account && (await selected(context, proof.attemptId, config));
	if (!found || account.issuer !== found.claim.issuer || account.subject !== found.claim.subject)
		return null;
	const { plan } = found.review;
	// These pages say "Team". A Space invitation is refused here, so nothing can confirm it.
	if (plan.destinationKind !== "team") return null;
	const access = firstTimeJoinAccess(plan, found.claim.deviceId);
	return { teamName: plan.teamName, device: plan.device, access };
}

const UNAVAILABLE = { kind: "rejected", error: "attempt_unavailable" } as const;

type Steps<Name extends keyof FirstTimeSignInBrowserStore> = Pick<
	FirstTimeSignInBrowserStore,
	Name
>;
type UpkeepStep = "readAuthBrowserTransactionActivity" | "retireAuthBrowserTransactions";
type TransactionStep =
	| "startAuthBrowserTransaction"
	| "consumeAuthBrowserTransaction"
	| "resolveAuthLinkBrowserTransaction";

/** Neither reading a browser's activity nor retiring spent secrets needs a current review. */
function upkeepSteps({ backend, clock }: FirstTimeSignInStorage): Steps<UpkeepStep> {
	const transactions = new CoordinatorAuthBrowserTransactions(
		backend,
		clock,
		isInvitationAttemptId,
	);
	return {
		readAuthBrowserTransactionActivity: (input, config) =>
			transactions.readAuthBrowserTransactionActivity(input, config),
		// Only one named invitation attempt: maintenance of every attempt isn't this store's.
		retireAuthBrowserTransactions: async (config, options) =>
			isInvitationAttemptId(options?.attemptId)
				? transactions.retireAuthBrowserTransactions(config, options)
				: { kind: "rejected", error: "invalid_input" },
	};
}

/** The attempt of the one link transaction that this browser cookie opened, or null. */
export async function browserAttemptId(
	backend: AuthLinkBackend,
	coordinatorId: string,
	binderHash: string,
): Promise<string | null> {
	const row = await backend.first<{ attemptId: string | null }>({
		sql: `SELECT attempt_id AS attemptId FROM ${TRANSACTIONS}
		 WHERE coordinator_id = ? AND binder_hash = ? AND purpose = 'link'`,
		values: [coordinatorId, binderHash],
	});
	return row?.attemptId ?? null;
}

/** Starting and consuming a browser's transaction, and reading it back. */
function transactionSteps(context: FirstTimeSignInStorage): Steps<TransactionStep> {
	return {
		startAuthBrowserTransaction: async (input, config) => {
			const found =
				input.purpose === "link" ? await selected(context, input.attemptId, config) : null;
			return found ? found.transactions.startAuthBrowserTransaction(input, config) : UNAVAILABLE;
		},
		consumeAuthBrowserTransaction: async (input, config) => {
			const { coordinatorId } = config;
			const attemptId = await browserAttemptId(context.backend, coordinatorId, input.binderHash);
			const found = await selected(context, attemptId, config);
			return found
				? found.transactions.consumeAuthBrowserTransaction(input, config)
				: { kind: "rejected", error: "transaction_unavailable" };
		},
		resolveAuthLinkBrowserTransaction: async (input, config) => {
			const found = await selected(context, input.attemptId, config);
			return found ? found.transactions.resolveAuthLinkBrowserTransaction(input, config) : null;
		},
	};
}

/** The attempt's own writes, and the loopback destination that a confirmation reads. */
function attemptSteps(
	context: FirstTimeSignInStorage,
): Omit<FirstTimeSignInBrowserStore, UpkeepStep | TransactionStep> {
	return {
		recordAuthLinkOidcVerified: async (input, config) => {
			const found = await selected(context, input.attemptId, config);
			// Only the account that claimed the invitation can continue.
			if (
				!found ||
				input.account.issuer !== found.claim.issuer ||
				input.account.subject !== found.claim.subject
			)
				return UNAVAILABLE;
			return found.links.recordAuthLinkOidcVerified(input, config);
		},
		readAuthLinkCompletionDestination: async (input, config) => {
			const found = await selected(context, input.attemptId, config);
			return found ? found.links.readAuthLinkCompletionDestination(input, config) : null;
		},
		confirmAuthLinkAttempt: async (input, config) => {
			const found = await selected(context, input.attemptId, config);
			return found ? found.links.confirmAuthLinkAttempt(input, config) : UNAVAILABLE;
		},
		failAuthLinkAttempt: async (input, config) => {
			const found = await selected(context, input.attemptId, config);
			return found ? found.links.failAuthLinkAttempt(input, config) : UNAVAILABLE;
		},
	};
}

export type FirstTimeInvitationBrowser = FirstTimeSignInBrowserStore & {
	needsApprovalAgain(
		proof: FirstTimeBrowserProof,
		config: CoordinatorAuthLinkConfig,
	): Promise<boolean>;
	readJoin(
		transaction: FirstTimeBrowserTransaction,
		config: CoordinatorAuthLinkConfig,
	): Promise<FirstTimeJoin | null>;
};

/** Null unless turned on, so that a caller has nothing to call. */
export function firstTimeInvitationBrowser(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: StorageLayoutOptions & {
		/** Only the exact value `true` turns the browser steps on. */
		readonly enabled?: boolean;
		/** The current browser sign-in settings. */
		readonly config: CoordinatorAuthBrowserConfig;
	},
): FirstTimeInvitationBrowser | null {
	if (options.enabled !== true || !options.config.enabled) return null;
	const context = firstTimeSignInStorage(backend, invitations, options);
	return {
		...upkeepSteps(context),
		...transactionSteps(context),
		...attemptSteps(context),
		needsApprovalAgain: (proof, config) => needsApprovalAgain(context, proof, config),
		readJoin: (transaction, config) => readJoin(context, transaction, config),
	};
}
