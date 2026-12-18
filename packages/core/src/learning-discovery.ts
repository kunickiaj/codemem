import { beginLearningAccess } from "./learning-access.js";
import { discoveryOwner } from "./learning-delivery.js";
import { eligibleObservation } from "./learning-observation-comparison.js";
import type { PackDeliveryGuard, PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { repositoryIdentitySql } from "./project.js";

type Position = { owner: string; started_at: string; after_id: number };
type Candidate = { id: number; repository: string | null };

function queueCandidate(
	store: PackDeliveryStore,
	guard: PackDeliveryGuard,
	candidate: Candidate,
	startedAt: number,
) {
	if (!candidate.repository?.trim()) return;
	const access = beginLearningAccess(store, candidate.repository, guard);
	access.useShadowReads((read) => {
		const row = read.memory(candidate.id);
		if (!eligibleObservation(row) || !(Date.parse(row.created_at) >= startedAt)) return;
		store.db
			.prepare(`INSERT INTO local_learning_pending(memory_id,revision,owner_stamp)
			VALUES (?,?,?)`)
			.run(row.id, row.rev, read.ownerStamp);
	});
}

/** These pointers are work hints only. They convey no authority to use or send evidence. */
export function discoverLocalObservations(store: PackDeliveryStore, guard: PackDeliveryGuard) {
	const { db } = store;
	const position = db.prepare<[], Position>(`SELECT d.* FROM local_learning_discovery d
		JOIN local_adaptive_learning p ON p.id=d.id AND p.version=d.preference AND p.enabled=1`);
	const previous = position.get();
	if (!previous) return;
	// Check for work before taking the writer lock. Another worker may advance first.
	if (!db.prepare("SELECT 1 FROM memory_items WHERE id > ? LIMIT 1").get(previous.after_id)) return;
	if (previous.owner !== discoveryOwner(store)) return;
	db.transaction(() => {
		guard.assertCurrent();
		const current = position.get();
		if (!current || current.owner !== discoveryOwner(store)) return;
		const candidates = db
			.prepare<[number], Candidate>(`SELECT m.id,
			${repositoryIdentitySql("sessions.metadata_json")} AS repository
			FROM memory_items m LEFT JOIN sessions ON sessions.id=m.session_id
			WHERE m.id > ? ORDER BY m.id LIMIT 8`)
			.all(current.after_id);
		const last = candidates.at(-1);
		if (!last) return;
		const startedAt = Date.parse(current.started_at);
		for (const candidate of candidates) queueCandidate(store, guard, candidate, startedAt);
		db.prepare("UPDATE local_learning_discovery SET after_id=? WHERE id=1").run(last.id);
		guard.assertCurrent();
	}).immediate();
}
