import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginLearningAccess } from "./learning-access.js";
import { readLaunchHistory } from "./learning-branch-snapshots.js";
import { beginComparisonStore, currentComparisonLease } from "./learning-comparison-store.js";
import { transition } from "./learning-comparison-verification.js";
import { currentComparisonSubscription, localComparisonPolicy } from "./learning-delivery.js";
import { checkoutStatement } from "./learning-fact-ranking.js";
import { learningProposal } from "./learning-judgment.js";
import { matchesLocalRanking, subscriptionQueue } from "./learning-local-candidates.js";
import {
	comparisonInstructions,
	eligibleObservation,
	passage,
} from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import { shardScheduleProof } from "./learning-shard-schedule.js";
import { preflightComparison } from "./learning-subscription.js";
import type { PackDeliveryGuard, PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { isSemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";

type Offer = NonNullable<ReturnType<ReturnType<typeof subscriptionQueue>>>;
type Reservation = NonNullable<ReturnType<Offer["reserve"]>>;
type Prepared = Awaited<ReturnType<typeof preflightComparison>>;
type Attempt = {
	launchDirectory?: string;
	store: PackDeliveryStore;
	guard: PackDeliveryGuard;
	signal: AbortSignal;
	deadline: number;
};

/** Start the single-use process or save its answer while both observations are still authorized. */
function withPair<T>(
	{ store, guard, signal, deadline }: Attempt,
	{ work, lease }: Reservation,
	use: (evidence: string) => T,
) {
	if (signal.aborted || store.db.inTransaction || isComparisonPilotStore(store)) return;
	return beginLearningAccess(store, work.repository, guard).useShadowReads((read) => {
		const grant = currentComparisonSubscription(store, work.preferenceVersion);
		if (!grant) return;
		const input = currentComparisonLease(store.db, read, lease);
		if (
			!input ||
			input.preferenceVersion !== work.preferenceVersion ||
			input.provider !== grant.provider ||
			input.requestedModel !== grant.model ||
			input.policyVersion !== localComparisonPolicy ||
			input.from.id !== work.newer.id ||
			input.to.id !== work.earlier?.id
		)
			return;
		const newer = read.memory(input.from.id);
		const earlier = read.memory(input.to.id);
		if (!eligibleObservation(newer) || !eligibleObservation(earlier)) return;
		const ranked = matchesLocalRanking(
			store,
			read,
			{
				repository: work.repository,
				preferenceVersion: work.preferenceVersion,
				memoryId: newer.id,
			},
			earlier.id,
		);
		if (!ranked || signal.aborted || Date.now() >= deadline) return;
		guard.assertCurrent();
		return { value: use(JSON.stringify({ newer: passage(newer), earlier: passage(earlier) })) };
	});
}

function checkoutProof(
	pin: Parameters<typeof transition>[0],
	earlier: Parameters<typeof checkoutStatement>[0],
	newer: Parameters<typeof checkoutStatement>[0],
) {
	const after = checkoutStatement(newer);
	if (!after) return shardScheduleProof(pin, earlier, newer);
	const before = checkoutStatement(earlier, after.subject);
	return before ? transition(pin, before.body, after.body) : null;
}

async function checkCheckout(
	{ store, guard, signal, launchDirectory }: Attempt,
	{ work, lease }: Reservation,
) {
	if (!launchDirectory || signal.aborted) return;
	const { repository, preferenceVersion } = work;
	const pin = await readLaunchHistory(launchDirectory, repository, signal);
	if (!pin || signal.aborted) return;
	beginLearningAccess(store, repository, guard).useShadowReads((read) => {
		const grant = currentComparisonSubscription(store, preferenceVersion);
		if (!grant) return;
		const pair = beginComparisonStore(store, repository, signal).replay(lease.id);
		if (pair?.result.proposal.kind !== "supersedes") return;
		const { input } = pair;
		if (
			input.preferenceVersion !== preferenceVersion ||
			input.provider !== grant.provider ||
			input.requestedModel !== grant.model ||
			input.policyVersion !== localComparisonPolicy
		)
			return;
		const newer = read.memory(input.from.id);
		const earlier = read.memory(input.to.id);
		if (
			!eligibleObservation(newer) ||
			!eligibleObservation(earlier) ||
			newer.created_at <= earlier.created_at
		)
			return;
		const proofId = checkoutProof(pin, earlier, newer);
		const outcome = JSON.stringify({
			branch: pin.branch,
			head: pin.head,
			proofId,
			...(proofId && { checkedAt: Date.now() }),
		});
		store.db
			.prepare(`UPDATE project_learning_comparisons SET checkout_outcome=?
			WHERE id=? AND lease=? AND checkout_outcome IS NULL`)
			.run(outcome, lease.id, lease.lease);
	});
}

async function compare(attempt: Attempt, reservation: Reservation, run: Prepared) {
	const started = performance.now();
	const response = withPair(attempt, reservation, (evidence) => {
		const pending = run({ instructions: comparisonInstructions, evidence });
		// A failed commit must not leave a rejected provider promise unhandled.
		void pending.catch(() => undefined);
		return { pending };
	});
	if (!response) return;
	const answer = await response.value.pending;
	const proposal = learningProposal.safeParse(answer.proposal);
	if (!proposal.success) return;
	const saved = withPair(attempt, reservation, () => {
		const records = beginComparisonStore(
			attempt.store,
			reservation.work.repository,
			attempt.signal,
		);
		return records.complete(reservation.lease, {
			...answer,
			proposal: proposal.data,
			elapsedMs: Math.round(performance.now() - started),
			costUsdMicros: null,
		});
	});
	if (saved?.value && proposal.data.kind === "supersedes")
		await checkCheckout(attempt, reservation);
}

async function processOffer(attempt: Attempt, offer: Offer) {
	using directory = mkdtempDisposableSync(join(tmpdir(), "codemem-comparison-"));
	const run = await preflightComparison(
		{ cli: offer.cli, emptyDirectory: directory.path },
		attempt.signal,
	);
	if (attempt.signal.aborted || Date.now() >= attempt.deadline) return;
	const reservation = offer.reserve(attempt.signal);
	if (reservation) await compare(attempt, reservation, run);
}

/** Keep a single provider job off the maintenance tick. Preflight failures consume no lease. */
export function backgroundComparisons(
	store: PackDeliveryStore,
	parent: AbortSignal,
	report: () => void,
	launchDirectory?: string,
) {
	const next = subscriptionQueue(store);
	let retryAt = 0;
	let active: { controller: AbortController; offer: Offer; pending: Promise<void> } | undefined;
	return {
		tick(guard: PackDeliveryGuard) {
			if (parent.aborted || store.db.inTransaction) return;
			if (active) {
				const { offer, controller } = active;
				const grant = store.db
					.transaction(() => currentComparisonSubscription(store, offer.version))
					.immediate();
				if (grant?.provider !== offer.cli) controller.abort();
				return;
			}
			if (Date.now() < retryAt) return;
			const offer = next(guard, parent);
			if (!offer) return;
			const controller = new AbortController();
			const signal = AbortSignal.any([parent, controller.signal, AbortSignal.timeout(58_000)]);
			const attempt = { store, guard, signal, launchDirectory, deadline: Date.now() + 58_000 };
			const pending = processOffer(attempt, offer)
				.catch((error) => {
					if (parent.aborted || controller.signal.aborted || isSemanticIdentityChangedError(error))
						return;
					retryAt = Date.now() + 60_000;
					report();
				})
				.finally(() => {
					active = undefined;
				});
			active = { controller, offer, pending };
		},
		drain: () => active?.pending,
	};
}
