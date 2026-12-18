import { beginLearningAccess } from "./learning-access.js";
import { similarity, terms, timestamp } from "./learning-candidate-ranking.js";
import { discoveryOwner } from "./learning-delivery.js";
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
	let best: { id: number; rev: number } | null = null;
	let score = 0;
	for (const pointer of candidates) {
		const updated = timestamp(pointer.updated_at);
		if (!(updated < timestamp(newer.created_at))) continue;
		const earlier = currentObservation(read, pointer, since);
		if (!earlier || timestamp(earlier.created_at) > updated) continue;
		const overlap = similarity(words, terms(earlier));
		if (overlap <= score) continue;
		best = { id: earlier.id, rev: earlier.rev };
		score = overlap;
	}
	return best;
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
	beginLearningAccess(store, next.repository, guard).useShadowReads((read) => {
		const newer = currentObservation(read, next, since);
		if (!newer) return retire();
		const earlier = selectEarlier(store, read, newer, since);
		return db
			.prepare("UPDATE local_learning_pending SET ranked=1, earlier_id=? WHERE memory_id=?")
			.run(earlier?.id ?? null, next.memory_id);
	});
}

/** Resolve a hint under the current owner lock. Never substitute a different pair on this read. */
export function readLocalCandidate(
	store: PackDeliveryStore,
	request: { repository: string; preferenceVersion: number; memoryId: number; rankOrder?: number },
) {
	const { db } = store;
	if (db.inTransaction || isComparisonPilotStore(store) || !store.hasCurrentIdentity()) return null;
	if (!request.repository.trim()) return null;
	return beginLearningAccess(store, request.repository).useShadowReads((read) => {
		const pointer = db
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
		if (!pointer) return null;
		if (request.rankOrder !== undefined && pointer.rank_order !== request.rankOrder) return null;
		const since = timestamp(pointer.started_at);
		const newer = currentObservation(read, pointer, since);
		if (!newer) {
			db.prepare("DELETE FROM local_learning_pending WHERE memory_id=?").run(pointer.memory_id);
			return null;
		}
		const earlier = selectEarlier(store, read, newer, since);
		if ((earlier?.id ?? null) !== pointer.earlier_id) {
			db.prepare(
				"UPDATE local_learning_pending SET ranked=0, earlier_id=NULL WHERE memory_id=?",
			).run(newer.id);
			return null;
		}
		return { newer: { id: newer.id, rev: newer.rev }, earlier };
	});
}

export type LocalWork = NonNullable<ReturnType<typeof readLocalCandidate>> & {
	repository: string;
	preferenceVersion: number;
};

type Progress = {
	version: number;
	boundary: number;
	replay: number;
	fresh: number;
	preferReplay: boolean;
};

function nextRanking(store: PackDeliveryStore, progress: Progress) {
	const position = store.db
		.prepare<[], { preference: number; owner: string; last_rank: number }>(`
			SELECT d.preference,d.owner,d.last_rank FROM local_learning_discovery d JOIN local_adaptive_learning p
			ON p.id=d.id AND p.enabled=1 AND p.version=d.preference`)
		.get();
	if (!position) return;
	if (progress.version !== position.preference) {
		progress.version = position.preference;
		progress.boundary = position.last_rank;
		progress.fresh = position.last_rank;
		progress.replay = 0;
		progress.preferReplay = false;
	}
	if (progress.replay >= progress.boundary && progress.fresh >= position.last_rank) return;
	if (position.owner !== discoveryOwner(store)) return;
	const find = store.db.prepare<
		[number, number],
		{ memoryId: number; repository: string | null; rankOrder: number }
	>(`
			SELECT q.memory_id AS memoryId, q.rank_order AS rankOrder, ${repositoryIdentitySql("s.metadata_json")} AS repository
			FROM local_learning_pending q JOIN memory_items m ON m.id=q.memory_id
			JOIN sessions s ON s.id=m.session_id
			WHERE q.ranked=1 AND q.rank_order>? AND q.rank_order<=? ORDER BY q.rank_order LIMIT 1`);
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
}

function selectWork(
	store: PackDeliveryStore,
	progress: Progress,
	guard: PackDeliveryGuard,
	signal: AbortSignal,
) {
	if (signal.aborted || store.db.inTransaction || isComparisonPilotStore(store)) return;
	const next = nextRanking(store, progress);
	if (!next) return;
	guard.assertCurrent();
	const selected = readLocalCandidate(store, next);
	guard.assertCurrent();
	if (signal.aborted) return;
	progress[next.source] = next.rankOrder;
	progress.preferReplay = next.source === "fresh";
	if (selected)
		return { repository: next.repository, preferenceVersion: next.preferenceVersion, ...selected };
}

/** Scheduling only. A restart can offer work again, so consumers still need durable leases. */
export function localWorkSchedule(store: PackDeliveryStore, offer: (work: LocalWork) => void) {
	const progress = { version: 0, boundary: 0, replay: 0, fresh: 0, preferReplay: false };
	return (guard: PackDeliveryGuard, signal: AbortSignal) => {
		let work: LocalWork | undefined;
		try {
			work = selectWork(store, progress, guard, signal);
		} catch (error) {
			if (!isTransientSqliteBusy(error)) throw error;
		}
		if (work) return offer(work);
	};
}
