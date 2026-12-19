import { beginLearningAccess } from "./learning-access.js";
import { similarity, terms, timestamp } from "./learning-candidate-ranking.js";
import { beginComparisonStore } from "./learning-comparison-store.js";
import {
	comparisonBudget,
	currentComparisonSubscription,
	discoveryOwner,
	localComparisonPolicy,
} from "./learning-delivery.js";
import { preferVerifiedFact } from "./learning-fact-ranking.js";
import { eligibleObservation } from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import type { PackDeliveryGuard, PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { repositoryIdentitySql } from "./project.js";

type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Pointer = { memory_id: number; revision: number; owner_stamp: string };
type Pending = Pointer & { repository: string | null };
const candidateWindow = 16;

export function revisitNewerRankings(store: PackDeliveryStore, owner: string, id: number) {
	// Only the next window of IDs can now see this earlier observation.
	store.db
		.prepare(`UPDATE local_learning_pending SET ranked=0, earlier_id=NULL
		WHERE ranked=1 AND memory_id IN (
			SELECT p.memory_id FROM local_learning_pending p
			JOIN memory_items m ON m.id=p.memory_id AND m.rev=p.revision
			WHERE p.owner_stamp=? AND p.memory_id>? ORDER BY p.memory_id LIMIT ${candidateWindow}
		) AND EXISTS (
			SELECT 1 FROM memory_items newer, memory_items earlier
			WHERE newer.id=local_learning_pending.memory_id AND earlier.id=?
			AND julianday(earlier.updated_at)<julianday(newer.created_at)
		)`)
		.run(owner, id, id);
}

function currentObservation(read: Reads, pointer: Pointer, since: number) {
	if (pointer.owner_stamp !== read.ownerStamp) return;
	const row = read.memory(pointer.memory_id);
	if (!eligibleObservation(row) || row.rev !== pointer.revision) return;
	if (timestamp(row.created_at) >= since) return row;
}

function selectEarlier(
	store: PackDeliveryStore,
	read: Reads,
	repository: string,
	newer: NonNullable<ReturnType<typeof currentObservation>>,
	since: number,
) {
	// Only examine pointers admitted during this opt-in, never the full project history.
	const candidates = store.db
		.prepare<[string, number], Pointer & { updated_at: string }>(`
		SELECT p.memory_id,p.revision,p.owner_stamp,m.updated_at FROM local_learning_pending p
		JOIN memory_items m ON m.id=p.memory_id AND m.rev=p.revision
		WHERE p.owner_stamp=? AND p.memory_id < ? ORDER BY p.memory_id DESC LIMIT ${candidateWindow}`)
		.all(read.ownerStamp, newer.id);
	const words = terms(newer);
	const eligible = new Map<number, typeof newer>();
	let best: typeof newer | undefined;
	let score = 0;
	for (const pointer of candidates) {
		const updated = timestamp(pointer.updated_at);
		if (!(updated < timestamp(newer.created_at))) continue;
		const earlier = currentObservation(read, pointer, since);
		if (!earlier || timestamp(earlier.created_at) > updated) continue;
		const overlap = similarity(words, terms(earlier));
		if (overlap > 0) eligible.set(earlier.id, earlier);
		if (overlap <= score) continue;
		best = earlier;
		score = overlap;
	}
	if (!best) return null;
	const { id, rev } = preferVerifiedFact(store, read, repository, newer, eligible, best);
	return { id, rev };
}

/** A local ranking hint grants no permission to send evidence or suppress guidance. */
export function rankPendingObservation(
	store: PackDeliveryStore,
	guard: PackDeliveryGuard,
	since: number,
) {
	const { db } = store;
	const next = db
		.prepare<[], Pending>(`
		SELECT p.memory_id,p.revision,p.owner_stamp,${repositoryIdentitySql("s.metadata_json")} AS repository
		FROM local_learning_pending p LEFT JOIN memory_items m ON m.id=p.memory_id AND m.rev=p.revision
		LEFT JOIN sessions s ON s.id=m.session_id
		WHERE p.ranked=0 ORDER BY p.memory_id LIMIT 1`)
		.get();
	if (!next) return;
	const retire = () =>
		db.prepare("DELETE FROM local_learning_pending WHERE memory_id=?").run(next.memory_id);
	if (!next.repository?.trim()) return retire();
	const repository = next.repository;
	beginLearningAccess(store, repository, guard).useShadowReads((read) => {
		const newer = currentObservation(read, next, since);
		if (!newer) return retire();
		const earlier = selectEarlier(store, read, repository, newer, since);
		return db
			.prepare("UPDATE local_learning_pending SET ranked=1, earlier_id=? WHERE memory_id=?")
			.run(earlier?.id ?? null, next.memory_id);
	});
}

type Request = {
	repository: string;
	preferenceVersion: number;
	memoryId: number;
	rankOrder?: number;
};
type Revision = { id: number; rev: number };
export type LocalWork = {
	repository: string;
	preferenceVersion: number;
	newer: Revision;
	earlier: Revision | null;
};
type Lease = NonNullable<ReturnType<ReturnType<typeof beginComparisonStore>["reserve"]>>;

export type LocalConsumer = {
	onLocalWork?: (work: LocalWork) => undefined;
	localComparison?: {
		provider: string;
		requestedModel: string;
		policyVersion: string;
		ready: () => boolean;
		/** Synchronously enqueue the lease. Provider work must not run on the maintenance tick. */
		onReserved: (work: LocalWork, lease: Lease) => undefined;
	};
};

type Route = Pick<
	NonNullable<LocalConsumer["localComparison"]>,
	"provider" | "requestedModel" | "policyVersion"
>;
type Reservation = { route: Route; signal: AbortSignal; stage?: "probe" | "prepared" };

function reserveComparison(
	store: PackDeliveryStore,
	read: Reads,
	work: LocalWork,
	{ route, signal, stage }: Reservation,
) {
	if (!work.earlier || signal.aborted) return null;
	if (stage) {
		const grant = currentComparisonSubscription(store, work.preferenceVersion);
		if (!grant || grant.provider !== route.provider || grant.model !== route.requestedModel)
			return null;
	}
	const from = read.comparisonStamp(work.newer.id);
	const to = read.comparisonStamp(work.earlier.id);
	if (!from || !to) return null;
	const records = beginComparisonStore(store, work.repository, signal);
	const input = {
		from: { ...work.newer, stamp: from },
		to: { ...work.earlier, stamp: to },
		preferenceVersion: work.preferenceVersion,
		provider: route.provider,
		requestedModel: route.requestedModel,
		policyVersion: route.policyVersion,
	};
	if (stage === "probe") {
		if (records.available(input)) return { lease: null, retryAt: undefined, available: true };
		return { lease: null, retryAt: records.retryAt(input) };
	}
	if (stage !== "prepared") return records.reserveWithRetry(input);
	// Recheck under the same writer lock as the lease. Another worker may
	// have used the final slot during subscription preflight.
	const budget = comparisonBudget(store);
	// Keep the pair due. The preflight gate will reopen on the next local day.
	if (!budget || budget.clockPaused || budget.attempts >= budget.limit)
		return { lease: null, retryAt: Date.now() };
	const result = records.reserveWithRetry(input);
	if (result?.lease) {
		store.db
			.prepare("UPDATE local_learning_budget SET day=?,attempts=? WHERE id=1")
			.run(budget.day, budget.attempts + 1);
	}
	return result;
}

function rankedPointer(store: PackDeliveryStore, read: Reads, request: Request) {
	return store.db
		.prepare<
			[number, string, number, string],
			Pointer & {
				started_at: string;
				earlier_id: number | null;
				rank_order: number;
			}
		>(`SELECT q.*,d.started_at FROM local_learning_pending q
			JOIN local_learning_discovery d ON d.id=1
			JOIN local_adaptive_learning p ON p.id=d.id AND p.enabled=1 AND p.version=d.preference
			WHERE q.memory_id=? AND q.owner_stamp=? AND q.ranked=1
			AND p.version=? AND d.owner=?`)
		.get(request.memoryId, read.ownerStamp, request.preferenceVersion, discoveryOwner(store));
}

/** Recheck the ranking without changing maintenance state during recall. */
export function matchesLocalRanking(
	store: PackDeliveryStore,
	read: Reads,
	request: Request,
	earlierId: number,
) {
	if (!store.db.inTransaction || isComparisonPilotStore(store)) return false;
	const pointer = rankedPointer(store, read, request);
	if (!pointer || pointer.earlier_id !== earlierId) return false;
	const since = timestamp(pointer.started_at);
	const newer = currentObservation(read, pointer, since);
	return !!newer && selectEarlier(store, read, request.repository, newer, since)?.id === earlierId;
}

/** Only the selected pair can acquire a lease, before releasing the owner lock. */
function resolveRanking(store: PackDeliveryStore, request: Request, reservation?: Reservation) {
	const { db } = store;
	if (db.inTransaction || isComparisonPilotStore(store) || !store.hasCurrentIdentity()) return null;
	if (!request.repository.trim()) return null;
	return beginLearningAccess(store, request.repository).useShadowReads((read) => {
		const pointer = rankedPointer(store, read, request);
		if (!pointer) return null;
		if (request.rankOrder !== undefined && pointer.rank_order !== request.rankOrder) return null;
		const since = timestamp(pointer.started_at);
		const newer = currentObservation(read, pointer, since);
		if (!newer) {
			db.prepare("DELETE FROM local_learning_pending WHERE memory_id=?").run(pointer.memory_id);
			return null;
		}
		const earlier = selectEarlier(store, read, request.repository, newer, since);
		if ((earlier?.id ?? null) !== pointer.earlier_id) {
			db.prepare(
				"UPDATE local_learning_pending SET ranked=0, earlier_id=NULL WHERE memory_id=?",
			).run(newer.id);
			return null;
		}
		const { repository, preferenceVersion } = request;
		const work = {
			repository,
			preferenceVersion,
			newer: { id: newer.id, rev: newer.rev },
			earlier,
		};
		if (!reservation || !earlier) return { work, lease: null, retryAt: undefined };
		const result = reserveComparison(store, read, work, reservation);
		return result && { work, ...result };
	});
}

export function readLocalCandidate(store: PackDeliveryStore, request: Request) {
	const result = resolveRanking(store, request);
	if (!result) return null;
	const { newer, earlier } = result.work;
	return { newer, earlier };
}

type Progress = {
	kind: "all" | "standalone" | "pairs";
	version: number;
	boundary: number;
	replay: number;
	fresh: number;
	preferReplay: boolean;
	retries: Map<number, number>;
	preferRetry: boolean;
};

function startProgress(kind: Progress["kind"]): Progress {
	return {
		kind,
		version: 0,
		boundary: 0,
		replay: 0,
		fresh: 0,
		preferReplay: false,
		retries: new Map(),
		preferRetry: true,
	};
}

const filters = {
	all: "",
	standalone: "AND q.earlier_id IS NULL",
	pairs: "AND q.earlier_id IS NOT NULL",
};

function dueRanking(progress: Progress) {
	const now = Date.now();
	for (const [rank, retryAt] of progress.retries) if (retryAt <= now) return rank;
}

function nextRanking(store: PackDeliveryStore, progress: Progress) {
	const position = store.db
		.prepare<[], { preference: number; owner: string; last_rank: number }>(`
			SELECT d.preference,d.owner,d.last_rank FROM local_learning_discovery d JOIN local_adaptive_learning p
			ON p.id=d.id AND p.enabled=1 AND p.version=d.preference`)
		.get();
	if (!position) {
		progress.retries.clear();
		return;
	}
	if (progress.version !== position.preference) {
		Object.assign(progress, startProgress(progress.kind), { version: position.preference });
		progress.boundary = position.last_rank;
		progress.fresh = position.last_rank;
	}
	const due = dueRanking(progress);
	if (!due && progress.replay >= progress.boundary && progress.fresh >= position.last_rank) return;
	if (position.owner !== discoveryOwner(store)) return;
	return findRanking(store, progress, position, due);
}

function findRanking(
	store: PackDeliveryStore,
	progress: Progress,
	position: { preference: number; last_rank: number },
	due?: number,
) {
	const find = store.db.prepare<
		[number, number],
		{ memoryId: number; repository: string | null; rankOrder: number }
	>(`
			SELECT q.memory_id AS memoryId, q.rank_order AS rankOrder, ${repositoryIdentitySql("s.metadata_json")} AS repository
			FROM local_learning_pending q JOIN memory_items m ON m.id=q.memory_id
			JOIN sessions s ON s.id=m.session_id
			WHERE q.ranked=1 AND q.rank_order>? AND q.rank_order<=? ${filters[progress.kind]}
			ORDER BY q.rank_order LIMIT 1`);
	const retry = () => {
		if (!due) return;
		const row = find.get(due - 1, due);
		if (row)
			return {
				...row,
				repository: row.repository ?? "",
				source: "retry" as const,
				preferenceVersion: position.preference,
			};
		progress.retries.delete(due);
	};
	if (progress.preferRetry && due) return retry();
	const order = progress.preferReplay
		? (["replay", "fresh"] as const)
		: (["fresh", "replay"] as const);
	for (const source of order) {
		const limit = source === "replay" ? progress.boundary : position.last_rank;
		if (progress[source] >= limit) continue;
		const next = find.get(progress[source], limit);
		if (next)
			return {
				...next,
				source,
				repository: next.repository ?? "",
				preferenceVersion: position.preference,
			};
		// Every ranking created after this snapshot gets a higher number.
		progress[source] = limit;
	}
	return retry();
}

function advance(
	progress: Progress,
	next: NonNullable<ReturnType<typeof nextRanking>>,
	retryAt?: number,
) {
	progress.preferRetry = next.source !== "retry";
	if (next.source === "retry") progress.retries.delete(next.rankOrder);
	else {
		progress[next.source] = next.rankOrder;
		progress.preferReplay = next.source === "fresh";
	}
	if (retryAt !== undefined) progress.retries.set(next.rankOrder, retryAt);
}

function selectWork(
	store: PackDeliveryStore,
	progress: Progress,
	guard: PackDeliveryGuard,
	signal: AbortSignal,
	route: LocalConsumer["localComparison"],
) {
	if (signal.aborted || store.db.inTransaction || isComparisonPilotStore(store)) return;
	const next = nextRanking(store, progress);
	if (!next) return;
	guard.assertCurrent();
	if (route && !route.ready()) return;
	if (signal.aborted) return;
	const selected = resolveRanking(store, next, route ? { route, signal } : undefined);
	guard.assertCurrent();
	if (signal.aborted) return;
	advance(progress, next, selected?.retryAt);
	if (route && !selected?.lease) return;
	return selected;
}

/** Preflight only work that can be reserved. Never carry evidence over the asynchronous check. */
export function subscriptionQueue(store: PackDeliveryStore) {
	const progress = startProgress("pairs");
	return (guard: PackDeliveryGuard, signal: AbortSignal) => {
		if (signal.aborted || store.db.inTransaction || isComparisonPilotStore(store)) return;
		if (
			!store.db
				.prepare(
					"SELECT 1 FROM local_learning_discovery WHERE id=1 AND comparison_grant IS NOT NULL",
				)
				.get()
		)
			return;
		const next = nextRanking(store, progress);
		if (!next) return;
		guard.assertCurrent();
		const grant = store.db
			.transaction(() => currentComparisonSubscription(store, next.preferenceVersion))
			.immediate();
		if (!grant) return;
		const budget = comparisonBudget(store);
		if (!budget || budget.clockPaused || budget.attempts >= budget.limit) return;
		const route = {
			provider: grant.provider,
			requestedModel: grant.model,
			policyVersion: localComparisonPolicy,
		};
		const probe = resolveRanking(store, next, { route, signal, stage: "probe" });
		if (!probe || !("available" in probe) || !probe.available) {
			advance(progress, next, probe?.retryAt);
			return;
		}
		return {
			cli: grant.provider,
			version: next.preferenceVersion,
			reserve(active: AbortSignal) {
				if (active.aborted || store.db.inTransaction) return;
				guard.assertCurrent();
				const selected = resolveRanking(store, next, { route, signal: active, stage: "prepared" });
				advance(progress, next, selected?.retryAt);
				if (!selected?.lease) return;
				return { work: selected.work, lease: selected.lease };
			},
		};
	};
}

/** Scheduling only. A restart can offer work again, so consumers still need durable leases. */
export function localWorkSchedule(
	store: PackDeliveryStore,
	{ onLocalWork, localComparison }: LocalConsumer,
) {
	if (!onLocalWork && !localComparison) return;
	const queues: Progress[] = [];
	if (onLocalWork) queues.push(startProgress(localComparison ? "standalone" : "all"));
	if (localComparison) queues.push(startProgress("pairs"));
	function next(guard: PackDeliveryGuard, signal: AbortSignal) {
		for (const progress of queues) {
			const route = progress.kind === "pairs" ? localComparison : undefined;
			const selected = selectWork(store, progress, guard, signal, route);
			if (selected) return selected;
		}
	}
	return (guard: PackDeliveryGuard, signal: AbortSignal) => {
		let selected: ReturnType<typeof selectWork>;
		try {
			selected = next(guard, signal);
		} catch (error) {
			if (!isTransientSqliteBusy(error)) throw error;
			return;
		} finally {
			queues.reverse();
		}
		if (!selected) return;
		if (selected.lease) localComparison?.onReserved(selected.work, selected.lease);
		else onLocalWork?.(selected.work);
	};
}
