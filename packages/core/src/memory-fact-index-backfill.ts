/** Indexes the facts of memories that were stored before the triggers did it. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Database } from "./db.js";
import { bodyWithFacts, hasFactsIndexed, needsFactsIndexed } from "./memory-fact-index-schema.js";
import {
	PeriodicRetentionRunner,
	type PeriodicRetentionRunnerOptions,
	type RetentionPassBudget,
	type RetentionPassOutcome,
	startRetentionBudget,
} from "./periodic-retention.js";

/** Small enough that a slow disk writes one batch well within another writer's five seconds. */
const BATCH_MEMORIES = 50;
const BATCH_PAUSE_MS = 25;

interface Position {
	checked_through_id: number;
	end_id: number;
}

const readPosition = (db: Database) =>
	db.prepare("SELECT checked_through_id, end_id FROM memory_fact_index_backfill").get() as
		| Position
		| undefined;

/** Reads the wide memory rows before the write lock is taken. */
function findUnindexed(db: Database, position: Position, batch: number) {
	const last = db
		.prepare(`SELECT MAX(id) FROM (SELECT id FROM memory_items
			WHERE id > ? AND id <= ? ORDER BY id LIMIT ?)`)
		.pluck()
		.get(position.checked_through_id, position.end_id, batch) as number | null;
	const through = last ?? position.end_id;
	const ids = db
		.prepare(`SELECT id FROM memory_items
			WHERE id > ? AND id <= ? AND ${needsFactsIndexed("memory_items")}`)
		.pluck()
		.all(position.checked_through_id, through) as number[];
	return { through, ids };
}

/** Reads the memories again, because one may have changed since, and replaces their entries. */
function indexFacts(db: Database, ids: number[]): number {
	const pending = db
		.prepare(`SELECT id FROM memory_items
			WHERE id IN (SELECT value FROM json_each(?))
				AND ${needsFactsIndexed("memory_items")} AND NOT ${hasFactsIndexed("memory_items")}`)
		.pluck()
		.all(JSON.stringify(ids)) as number[];
	const list = JSON.stringify(pending);
	const fromPending = "FROM memory_items WHERE id IN (SELECT value FROM json_each(?))";
	db.prepare(`INSERT INTO memory_fts(memory_fts, rowid, title, body_text, tags_text)
		SELECT 'delete', id, title, body_text, tags_text ${fromPending}`).run(list);
	db.prepare(`INSERT INTO memory_fts(rowid, title, body_text, tags_text)
		SELECT id, title, ${bodyWithFacts("memory_items")}, tags_text ${fromPending}`).run(list);
	db.prepare(`INSERT OR REPLACE INTO memory_fact_index(memory_id, word_counts)
		SELECT id, sz FROM memory_fts_docsize WHERE id IN (SELECT value FROM json_each(?))`).run(list);
	return pending.length;
}

function advance(db: Database, position: Position, through: number): void {
	if (through >= position.end_id) db.prepare("DELETE FROM memory_fact_index_backfill").run();
	else db.prepare("UPDATE memory_fact_index_backfill SET checked_through_id = ?").run(through);
}

/** One batch, saved together with its position. Returns null once no memory is left to check. */
export function indexMissingFactsBatch(db: Database, batch = BATCH_MEMORIES): number | null {
	const position = readPosition(db);
	if (!position) return null;
	const { through, ids } = findUnindexed(db, position, batch);
	return db
		.transaction(() => {
			// Another process may have done this batch since, or a rebuild may have started over.
			const current = readPosition(db);
			if (current?.checked_through_id !== position.checked_through_id) return 0;
			if (current.end_id !== position.end_id) return 0;
			const indexed = indexFacts(db, ids);
			advance(db, position, through);
			return indexed;
		})
		.immediate();
}

export async function runFactIndexBackfillPass(
	db: Database,
	options: RetentionPassBudget = {},
): Promise<{ indexed: number; complete: boolean }> {
	const budget = startRetentionBudget(options);
	let indexed = 0;
	while (!budget.outOfBudget()) {
		const added = indexMissingFactsBatch(db);
		if (added === null) return { indexed, complete: true };
		indexed += added;
		await sleep(BATCH_PAUSE_MS);
	}
	return { indexed, complete: false };
}

/** Runs the backfill in the maintenance worker. Afterwards each pass reads one empty table. */
export class FactIndexBackfillRunner extends PeriodicRetentionRunner {
	protected readonly label = "Fact index backfill";

	constructor(options: PeriodicRetentionRunnerOptions = {}) {
		super({ initialDelayMs: 30_000, backlogIntervalMs: 5_000, ...options });
	}

	protected async runPass(db: Database): Promise<RetentionPassOutcome> {
		const { indexed, complete } = await runFactIndexBackfillPass(db, { signal: this.signal });
		const summary = `Added the facts of ${indexed} older memories to keyword search`;
		return { purged: indexed, complete, summary };
	}
}
