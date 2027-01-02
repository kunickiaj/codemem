/** Rank keyword matches while opening only the memories that can still reach the result. */

import type { Database } from "./db.js";
import { LIVE_MEMORY_CLAUSES } from "./filters.js";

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
	recency: number | null;
	total: number;
}

const SCORE = "-bm25(memory_fts, 1.0, 1.0, 0.25)";
const recencyAt = (now: string) =>
	`(1.0 / (1.0 + ((${now} - julianday(memory_items.created_at)) / 7.0)))`;

// Memories dated up to three days ahead still fit this bound: 1 / (1 - 3 / 7).
const MAX_RECENCY = 1.75;
const FIRST_BATCH = 256;
// Look past the first 5,376 candidates: for moderately selective terms,
// their tighter cutoff often avoids the date scan entirely.
const DATE_SCAN_LOOKAHEAD = 8192;

/** Read every match in one query. This opens each matching memory's full row. */
export function rankAllTextMatches(db: Database, request: TextRankingRequest): Row[] {
	const { match, join, clauses, params, limit } = request;
	return db
		.prepare(`SELECT memory_items.*, ${SCORE} AS score, ${recencyAt("julianday('now')")} AS recency
		FROM memory_fts
		JOIN memory_items ON memory_items.id = memory_fts.rowid
		${join}
		WHERE ${[...LIVE_MEMORY_CLAUSES, "memory_fts MATCH ?", ...clauses].join(" AND ")}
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

type DatedMatch = Pick<Ranked, "id" | "created_at" | "recency">;

function rank(row: DatedMatch, score: number): Ranked {
	// SQL sorts a null recency after every numeric score.
	const total = row.recency === null ? Number.NEGATIVE_INFINITY : score * 1.5 + row.recency;
	return { ...row, score, total };
}

/** Read only the active/created index. These are ranking hints, never permission to return a row. */
function orderByTotal(db: Database, matches: Match[], now: number): Ranked[] {
	const scores = new Map(matches.map(({ id, score }) => [id, score]));
	const dates = db.prepare(`SELECT id, created_at, ${recencyAt("?")} AS recency
		FROM memory_items WHERE active = 1`);
	const ordered: Ranked[] = [];
	for (const row of dates.iterate(now) as Iterable<DatedMatch>) {
		const score = scores.get(row.id);
		if (score !== undefined) ordered.push(rank(row, score));
	}
	return ordered.sort(compareRanked);
}

function textMatches(db: Database, request: TextRankingRequest): Match[] {
	const candidates = request.candidates && new Set(request.candidates);
	const found = db
		.prepare(`SELECT rowid AS id, ${SCORE} AS score FROM memory_fts
		WHERE memory_fts MATCH ? ORDER BY score DESC`)
		.all(request.match) as Match[];
	return candidates ? found.filter(({ id }) => candidates.has(id)) : found;
}

function canBeat(next: Match | Ranked, last: Ranked): boolean {
	if ("total" in next) return compareRanked(next, last) < 0;
	return next.score * 1.5 + MAX_RECENCY >= last.total;
}

function rankInBatches(db: Database, request: TextRankingRequest): Row[] {
	const { join, clauses, params, limit } = request;
	const now = db.prepare("SELECT julianday('now')").pluck().get() as number;
	const matches = textMatches(db, request);
	if (!matches.length) return [];
	const permitted = db.prepare(`SELECT memory_items.id AS id, memory_items.created_at AS created_at,
			${recencyAt("?")} AS recency
		FROM json_each(?) AS requested CROSS JOIN memory_items ON memory_items.id = requested.value
		${join}
		WHERE ${[...LIVE_MEMORY_CLAUSES, ...clauses].join(" AND ")}`);

	const check = (batch: Match[]) => {
		const scores = new Map(batch.map(({ id, score }) => [id, score]));
		const rows = permitted.all(now, JSON.stringify([...scores.keys()]), ...params) as DatedMatch[];
		return rows.map((row) => rank(row, scores.get(row.id) as number));
	};
	let best = check(matches.slice(0, FIRST_BATCH)).sort(compareRanked).slice(0, limit);
	let remaining = matches.slice(FIRST_BATCH);
	let size = FIRST_BATCH * 4;
	// Skip the date scan if the score bound already excludes the longer tail.
	const beyond = matches[DATE_SCAN_LOOKAHEAD];
	const cutoff = best[limit - 1];
	if (!request.candidates && beyond && (!cutoff || canBeat(beyond, cutoff))) {
		remaining = orderByTotal(db, remaining, now);
		size = FIRST_BATCH;
	}
	for (let start = 0; start < remaining.length; start += size, size *= 4) {
		const last = best[limit - 1];
		if (last && !canBeat(remaining[start] as Match, last)) break;
		const ranked = check(remaining.slice(start, start + size));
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
	// One read snapshot, so a memory cannot change between its access check and its result.
	return db.transaction(() => {
		if (hasFutureMemory(db)) return rankAllTextMatches(db, request);
		return rankInBatches(db, request);
	})();
}
