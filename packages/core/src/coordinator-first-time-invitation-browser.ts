/**
 * The browser steps of a first-time Team invitation's second sign-in: what the ordinary link
 * start, callback and confirmation handlers need, for the attempt that the signed start selected.
 * It takes that attempt no further than `confirmed`. Off unless a caller turns it on, and nothing
 * routes here yet. Each call runs the current review's guards in the batch that writes, so a
 * review that no longer matches stops the attempt. Only a request that brings its own browser
 * proof can learn that the approval no longer matches, and never why.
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
function selectedSource(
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
		links: new AuthLinkOperations(backend, clock, isInvitationAttemptId),
		transactions: new CoordinatorAuthBrowserTransactions(backend, clock, isInvitationAttemptId),
	};
}

/** What a browser request itself holds that ties it to one unfinished attempt. */
export type FirstTimeBrowserProof =
	/** The start form: the code that the claimed device put in the start. */
	| { readonly attemptId: string; readonly browserStartHash: string }
	/** The provider's redirect back: its state and the browser's transaction cookie. */
	| { readonly binderHash: string; readonly stateHash: string }
	/** The confirmation form: the browser's transaction cookie. */
	| { readonly binderHash: string; readonly attemptId: string };

function provenAttempt(proof: FirstTimeBrowserProof, coordinatorId: string, now: number) {
	if ("browserStartHash" in proof)
		return {
			sql: `a.attempt_id = ? AND a.browser_start_hash = ?`,
			values: [proof.attemptId, proof.browserStartHash],
		};
	const [column, value] =
		"stateHash" in proof ? ["state_hash", proof.stateHash] : ["attempt_id", proof.attemptId];
	return {
		sql: `EXISTS (SELECT 1 FROM ${TRANSACTIONS} b WHERE b.coordinator_id = ?
		 AND b.attempt_id = a.attempt_id AND b.purpose = 'link' AND b.binder_hash = ?
		 AND b.${column} = ? AND b.state IN ('pending','consumed') AND b.expires_at_ms > ?)`,
		values: [coordinatorId, proof.binderHash, value, now],
	};
}

/**
 * Whether a proven, still unfinished attempt is held up only because its review no longer matches.
 * Anything else, an ended invitation included, answers false.
 */
async function needsApprovalAgain(
	context: FirstTimeSignInStorage,
	proof: FirstTimeBrowserProof,
	config: CoordinatorAuthLinkConfig,
): Promise<boolean> {
	if (!config.enabled) return false;
	const { coordinatorId, issuer, revision } = config;
	const now = context.clock();
	const proven = provenAttempt(proof, coordinatorId, now);
	const row = await context.backend.first<{ attemptId: string }>({
		sql: `SELECT a.attempt_id AS attemptId FROM ${ATTEMPTS} a
		 WHERE a.coordinator_id = ? AND a.issuer = ? AND a.auth_config_revision = ?
		 AND a.state IN ('pending','browser_claimed','oidc_verified','confirmed')
		 AND a.expires_at_ms > ? AND ${proven.sql}`,
		values: [coordinatorId, issuer, revision, now, ...proven.values],
	});
	if (!isInvitationAttemptId(row?.attemptId)) return false;
	const claim = await readFirstTimeClaim(context, "r.attempt_id", row.attemptId);
	if (!claim) return false;
	return (await currentFirstTimeReview(context, claim, config)).kind === "stale";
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

/** Starting and consuming a browser's transaction, and reading it back. */
function transactionSteps(context: FirstTimeSignInStorage): Steps<TransactionStep> {
	return {
		startAuthBrowserTransaction: async (input, config) => {
			const found =
				input.purpose === "link" ? await selected(context, input.attemptId, config) : null;
			return found ? found.transactions.startAuthBrowserTransaction(input, config) : UNAVAILABLE;
		},
		consumeAuthBrowserTransaction: async (input, config) => {
			const row = await context.backend.first<{ attemptId: string | null }>({
				sql: `SELECT attempt_id AS attemptId FROM ${TRANSACTIONS}
				 WHERE coordinator_id = ? AND binder_hash = ? AND purpose = 'link'`,
				values: [config.coordinatorId, input.binderHash],
			});
			const found = await selected(context, row?.attemptId, config);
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
	};
}
