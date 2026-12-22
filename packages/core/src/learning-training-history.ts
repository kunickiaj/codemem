import { createHmac } from "node:crypto";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Db = PackDeliveryStore["db"];
type Preference = { enabled: boolean; binding: string; version: number };
type Entry = { attempt_id: string; generation: number; started_at: string };
type Rating = { target: string; version: number; rating: string | null };
/** Titles of memories the reader can access now, or null. */
type TitleOf = (id: number) => string | null;
type Snapshot = { binding: string; anchor: string; token: string };
export type HistoryOperation =
	| { kind: "trainingHistory"; before?: string }
	| ({ kind: "undoTraining"; target: string } & Snapshot)
	| ({ kind: "eraseTraining" } & Snapshot)
	| { kind: "eraseAllTraining"; binding: string };

function ratedMemory(db: Db, target: string, titleOf: TitleOf) {
	const id = db
		.prepare<[string], number | null>(`SELECT COALESCE(json_extract(claim_json,'$.replacement.id'),
		json_extract(claim_json,'$.selected.id')) FROM local_training_feedback WHERE target=?`)
		.pluck()
		.get(target);
	return id ? { memory: titleOf(id) } : {};
}

function describe(db: Db, pref: Preference, entry: Entry, titleOf: TitleOf) {
	const rows = db
		.prepare<[string], Rating>(`SELECT target,version,rating FROM local_training_feedback
		WHERE attempt_id=? ORDER BY claim_json IS NOT NULL,target`)
		.all(entry.attempt_id);
	const anchor = rows[0]?.target;
	if (!anchor) throw new Error("training_unavailable");
	// Bind deletion to all ratings, including a sibling changed by another client.
	const token = createHmac("sha256", pref.binding).update(JSON.stringify(rows)).digest("hex");
	return {
		anchor,
		token,
		startedAt: entry.started_at,
		active: pref.enabled && pref.version === entry.generation,
		ratings: rows
			.filter((row) => row.rating !== null)
			.map(({ target, rating }) => ({ target, rating, ...ratedMemory(db, target, titleOf) })),
	};
}

const from = `FROM local_training_attempts a JOIN retrieval_attempts r
	ON r.attempt_id=a.attempt_id AND r.request_id=a.request_id WHERE a.history_owner=?`;

function page(db: Db, owner: string, pref: Preference, titleOf: TitleOf, before?: string) {
	let cursor: number | null = null;
	if (before) {
		const entry = db
			.prepare<[string, string], { position: number }>(`SELECT a.rowid AS position ${from}
			AND a.attempt_id=(SELECT attempt_id FROM local_training_feedback WHERE target=? AND claim_json IS NULL)`)
			.get(owner, before);
		if (!entry) return null;
		cursor = entry.position;
	}
	const rows = db
		.prepare<
			[string, number | null, number | null],
			Entry
		>(`SELECT a.attempt_id,a.generation,r.started_at ${from}
		AND (? IS NULL OR a.rowid < ?) AND EXISTS (SELECT 1 FROM local_training_feedback f
			WHERE f.attempt_id=a.attempt_id AND f.rating IS NOT NULL)
		ORDER BY a.rowid DESC LIMIT 21`)
		.all(owner, cursor, cursor);
	const attempts = rows.slice(0, 20).map((row) => describe(db, pref, row, titleOf));
	return { ...pref, attempts, next: rows.length > 20 ? attempts.at(-1)?.anchor : null };
}

export function trainingHistory(
	db: Db,
	owner: string,
	pref: Preference,
	op: HistoryOperation,
	titleOf: TitleOf,
) {
	if (op.kind === "trainingHistory") return page(db, owner, pref, titleOf, op.before);
	if (op.binding !== pref.binding) return null;
	if (op.kind === "eraseAllTraining") {
		// Ratings from an earlier identity are hidden from this owner, but remain on this device.
		db.prepare("DELETE FROM local_training_attempts").run();
		return { saved: true };
	}
	const row = db
		.prepare<[string, string], Entry>(`SELECT a.attempt_id,a.generation,r.started_at ${from}
		AND a.attempt_id=(SELECT attempt_id FROM local_training_feedback WHERE target=?)`)
		.get(owner, op.anchor);
	if (!row) return null;
	const snapshot = describe(db, pref, row, titleOf);
	if (snapshot.anchor !== op.anchor || snapshot.token !== op.token) return null;
	if (op.kind === "eraseTraining") {
		// The training trigger removes dependent sources and feedback even for pinned ledger attempts.
		db.prepare("DELETE FROM local_training_attempts WHERE attempt_id=? AND history_owner=?").run(
			row.attempt_id,
			owner,
		);
	} else {
		if (!snapshot.active || !snapshot.ratings.some((item) => item.target === op.target))
			return null;
		db.prepare(`UPDATE local_training_feedback SET rating=NULL,correction=NULL,version=version+1
			WHERE attempt_id=? AND target=?`).run(row.attempt_id, op.target);
	}
	return { saved: true };
}
