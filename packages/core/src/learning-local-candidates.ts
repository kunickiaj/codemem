import { beginLearningAccess } from "./learning-access.js";
import { similarity, terms, timestamp } from "./learning-candidate-ranking.js";
import { eligibleObservation } from "./learning-observation-comparison.js";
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
			SELECT memory_id FROM local_learning_pending WHERE owner_stamp=? AND memory_id>?
			ORDER BY memory_id LIMIT ${candidateWindow}
		)`)
		.run(owner, id);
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
	let best: number | null = null;
	let score = 0;
	for (const pointer of candidates) {
		const updated = timestamp(pointer.updated_at);
		if (!(updated < timestamp(newer.created_at))) continue;
		const earlier = currentObservation(read, pointer, since);
		if (!earlier || timestamp(earlier.created_at) > updated) continue;
		const overlap = similarity(words, terms(earlier));
		if (overlap <= score) continue;
		best = earlier.id;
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
			.run(earlier, next.memory_id);
	});
}
