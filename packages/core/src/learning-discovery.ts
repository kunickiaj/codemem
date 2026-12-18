import { beginLearningAccess } from "./learning-access.js";
import { discoveryOwner } from "./learning-delivery.js";
import { rankPendingObservation, revisitNewerRankings } from "./learning-local-candidates.js";
import { eligibleObservation } from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import {
	captureDeliveryProof,
	type PackDeliveryGuard,
	type PackDeliveryStore,
} from "./pack-worker/pack-delivery-proof.js";
import { repositoryIdentitySql } from "./project.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

type Position = { owner: string; started_at: string; after_id: number };
type Candidate = { id: number; repository: string | null };

function queueCandidate(
	store: PackDeliveryStore,
	guard: PackDeliveryGuard,
	candidate: Candidate,
	startedAt: number,
) {
	if (!candidate.repository?.trim()) {
		store.db
			.prepare("INSERT INTO local_learning_rechecks(memory_id,waiting) VALUES (?,1)")
			.run(candidate.id);
		return;
	}
	const access = beginLearningAccess(store, candidate.repository, guard);
	access.useShadowReads((read) => {
		const row = read.memory(candidate.id);
		if (!eligibleObservation(row) || !(Date.parse(row.created_at) >= startedAt)) return;
		store.db
			.prepare(`INSERT INTO local_learning_pending(memory_id,revision,owner_stamp)
			VALUES (?,?,?)`)
			.run(row.id, row.rev, read.ownerStamp);
		revisitNewerRankings(store, read.ownerStamp, row.id);
	});
}

const candidateFields = `m.id, ${repositoryIdentitySql("sessions.metadata_json")} AS repository`;
const batchSize = 8;

function processBatch(store: PackDeliveryStore, guard: PackDeliveryGuard, current: Position) {
	const { db } = store;
	const startedAt = Date.parse(current.started_at);
	// Reserve independent capacity for edits, even during a burst of new observations.
	const edits = db
		.prepare<[], Candidate>(`SELECT ${candidateFields}
		FROM local_learning_rechecks r JOIN memory_items m ON m.id=r.memory_id
		LEFT JOIN sessions ON sessions.id=m.session_id
		WHERE r.waiting=0 ORDER BY r.memory_id LIMIT ${batchSize}`)
		.all();
	for (const edit of edits) {
		db.prepare("DELETE FROM local_learning_rechecks WHERE memory_id=?").run(edit.id);
		queueCandidate(store, guard, edit, startedAt);
	}
	const latest = db.prepare<[], number>("SELECT MAX(id) FROM memory_items").pluck().get();
	if (!latest || latest <= current.after_id) return;
	const candidates = db
		.prepare<[number, string, string, string], Candidate>(`SELECT ${candidateFields}
		FROM memory_items m LEFT JOIN sessions ON sessions.id=m.session_id
		WHERE m.id > ? AND m.origin_device_id=? AND m.active=1 AND m.scope_id=?
			AND m.actor_id=? AND m.deleted_at IS NULL AND m.import_key IS NOT NULL
		ORDER BY m.id LIMIT ${batchSize}`)
		.all(
			current.after_id,
			store.deviceId,
			LOCAL_DEFAULT_SCOPE_ID,
			captureDeliveryProof(store).actorId,
		);
	for (const candidate of candidates) queueCandidate(store, guard, candidate, startedAt);
	const through = candidates[batchSize - 1]?.id ?? latest;
	db.prepare("UPDATE local_learning_discovery SET after_id=? WHERE id=1").run(through);
}

/** These pointers are work hints only. They convey no authority to use or send evidence. */
export function discoverLocalObservations(store: PackDeliveryStore, guard: PackDeliveryGuard) {
	// Supervised pilots use their own evidence permissions and comparison schedule.
	if (store.db.inTransaction || isComparisonPilotStore(store)) return;
	const { db } = store;
	const position = db.prepare<[], Position>(`SELECT d.* FROM local_learning_discovery d
		JOIN local_adaptive_learning p ON p.id=d.id AND p.version=d.preference AND p.enabled=1`);
	const previous = position.get();
	if (!previous) return;
	// Check for work before taking the writer lock. Another worker may advance first.
	if (
		!db
			.prepare(`SELECT 1 FROM memory_items WHERE id > ?
		UNION ALL SELECT 1 FROM local_learning_rechecks WHERE waiting=0
		UNION ALL SELECT 1 FROM local_learning_pending WHERE ranked=0 LIMIT 1`)
			.get(previous.after_id)
	)
		return;
	if (previous.owner !== discoveryOwner(store)) return;
	const run = db.transaction(() => {
		guard.assertCurrent();
		const current = position.get();
		if (!current || current.owner !== discoveryOwner(store)) return;
		rankPendingObservation(store, guard, Date.parse(current.started_at));
		processBatch(store, guard, current);
		guard.assertCurrent();
	});
	try {
		run.immediate();
	} catch (error) {
		// The Viewer can be saving a decision. The next tick retries the same work.
		if (!isTransientSqliteBusy(error)) throw error;
	}
}
