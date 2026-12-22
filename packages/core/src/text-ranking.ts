/** Rank keyword matches while opening only the memories that can still reach the result. */
import type { Database } from "./db.js";

export interface TextRankingRequest {
	/** An FTS5 expression. */
	match: string;
	/** Joins and conditions on `memory_items` that every returned memory must meet. */
	join: string;
	clauses: string[];
	params: unknown[];
	limit: number;
	/** When known, no other memory can meet the conditions. */
	candidates?: number[] | null;
}

type Row = Record<string, unknown>;
interface Match {
	id: number;
	score: number;
}
interface Ranked extends Match {
	created_at: string;
	recency: number;
	total: number;
}

const SCORE = "-bm25(memory_fts, 1.0, 1.0, 0.25)";
const recencyAt = (now: string) =>
	`(1.0 / (1.0 + ((${now} - julianday(memory_items.created_at)) / 7.0)))`;

// Memories dated up to three days ahead still fit this bound: 1 / (1 - 3 / 7).
const MAX_RECENCY = 1.75;
const FIRST_BATCH = 256;

/** Read every match in one query. This opens each matching memory's full row. */
export function rankAllTextMatches(db: Database, request: TextRankingRequest): Row[] {
	const { match, join, clauses, params, limit } = request;
	return db
		.prepare(`SELECT memory_items.*, ${SCORE} AS score, ${recencyAt("julianday('now')")} AS recency
		FROM memory_fts
		JOIN memory_items ON memory_items.id = memory_fts.rowid
		${join}
		WHERE ${["memory_items.active = 1", "memory_fts MATCH ?", ...clauses].join(" AND ")}
		ORDER BY (score * 1.5 + recency) DESC, memory_items.created_at DESC, memory_items.id DESC
		LIMIT ?`)
		.all(match, ...params, limit) as Row[];
}

function hasFutureMemory(db: Database): boolean {
	// Two days leaves room for any UTC offset in the stored text.
	return !!db
		.prepare(`SELECT 1 FROM memory_items
		WHERE active = 1 AND created_at > strftime('%Y-%m-%d', 'now', '+2 days') LIMIT 1`)
		.get();
}

function compareRanked(a: Ranked, b: Ranked): number {
	if (a.total !== b.total) return b.total - a.total;
	if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
	return b.id - a.id;
}

function rankInBatches(db: Database, request: TextRankingRequest): Row[] {
	const { match, join, clauses, params, limit } = request;
	const now = db.prepare("SELECT julianday('now')").pluck().get() as number;
	const candidates = request.candidates && new Set(request.candidates);
	const found = db
		.prepare(`SELECT rowid AS id, ${SCORE} AS score FROM memory_fts
		WHERE memory_fts MATCH ? ORDER BY score DESC`)
		.all(match) as Match[];
	const matches = candidates ? found.filter(({ id }) => candidates.has(id)) : found;
	const permitted = db.prepare(`SELECT memory_items.id AS id, memory_items.created_at AS created_at,
			${recencyAt("?")} AS recency
		FROM json_each(?) AS requested CROSS JOIN memory_items ON memory_items.id = requested.value
		${join}
		WHERE ${["memory_items.active = 1", ...clauses].join(" AND ")}`);

	let best: Ranked[] = [];
	let size = FIRST_BATCH;
	for (let start = 0; start < matches.length; start += size, size *= 4) {
		const last = best.length === limit ? best.at(-1) : undefined;
		const next = matches[start] as Match;
		// Matches are in score order, so no later one can pass this bound either.
		if (last && next.score * 1.5 + MAX_RECENCY < last.total) break;
		const batch = matches.slice(start, start + size);
		const scores = new Map(batch.map(({ id, score }) => [id, score]));
		const rows = permitted.all(now, JSON.stringify([...scores.keys()]), ...params) as Omit<
			Ranked,
			"score" | "total"
		>[];
		const ranked = rows.map((row) => {
			const score = scores.get(row.id) as number;
			// SQL ranks an unreadable date last, because its recency is null.
			const total = row.recency === null ? Number.NEGATIVE_INFINITY : score * 1.5 + row.recency;
			return { ...row, score, total };
		});
		best = [...best, ...ranked].sort(compareRanked).slice(0, limit);
	}

	const full = db
		.prepare("SELECT * FROM memory_items WHERE id IN (SELECT value FROM json_each(?))")
		.all(JSON.stringify(best.map(({ id }) => id))) as Row[];
	const byId = new Map(full.map((row) => [row.id, row]));
	return best.map(({ id, score, recency }) => ({ ...byId.get(id), score, recency }));
}

/** The highest-ranked matches that meet the conditions, in order. */
export function rankTextMatches(db: Database, request: TextRankingRequest): Row[] {
	if (hasFutureMemory(db)) return rankAllTextMatches(db, request);
	// One read snapshot, so a memory cannot change between its access check and its result.
	return db.transaction(() => rankInBatches(db, request))();
}
