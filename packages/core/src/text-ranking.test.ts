import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, type Database } from "./db.js";
import { buildFilterClausesWithContext } from "./filters.js";
import { initDatabase } from "./maintenance.js";
import { projectCandidateIds } from "./project-candidates.js";
import { rankAllTextMatches, rankTextMatches, type TextRankingRequest } from "./text-ranking.js";
import type { MemoryFilters } from "./types.js";

const DAY = 86_400_000;

let dir: string;
let db: Database;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-text-ranking-"));
	const path = join(dir, "test.sqlite");
	initDatabase(path);
	db = connect(path);
	const session = db.prepare(`INSERT INTO sessions (id, started_at, project, user, tool_version)
			VALUES (?, '2026-01-01T00:00:00Z', ?, 'u', 't')`);
	const projects = ["alpha", "beta", null, "/work/alpha"];
	projects.forEach((project, index) => {
		session.run(index + 1, project);
	});
	// Repeated wording and dates produce ties, and old strong matches compete with new weak ones.
	for (let i = 0; i < 1500; i++) {
		const words = `listener ${"listener ".repeat((i * 7) % 5)}${"filler ".repeat((i * 11) % 13)}`;
		addMemory({
			sessionId: (i % 4) + 1,
			text: words,
			createdAt: new Date(Date.now() - ((i * 37) % 400) * DAY).toISOString(),
			active: i % 9 === 0 ? 0 : 1,
			project: i % 8 === 2 ? "alpha" : null,
		});
	}
});
afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

function addMemory(memory: {
	sessionId: number;
	text: string;
	createdAt: string;
	active: number;
	project: string | null;
}) {
	db.prepare(`INSERT INTO memory_items
			(session_id, kind, title, body_text, active, created_at, updated_at, project)
			VALUES (?, 'discovery', ?, ?, ?, ?, ?, ?)`).run(
		memory.sessionId,
		"title",
		memory.text,
		memory.active,
		memory.createdAt,
		memory.createdAt,
		memory.project,
	);
}

function request(filters: MemoryFilters | undefined, limit: number): TextRankingRequest {
	const { clauses, params, joinSessions } = buildFilterClausesWithContext(filters);
	return {
		match: "listener",
		join: joinSessions ? "JOIN sessions ON sessions.id = memory_items.session_id" : "",
		clauses,
		params,
		limit,
		candidates: projectCandidateIds(db, filters),
	};
}
const ids = (rows: Record<string, unknown>[]) => rows.map(({ id }) => id);

function addBroadMatches() {
	db.exec(`INSERT INTO memory_items (session_id, kind, title, body_text, active, created_at, updated_at)
		SELECT session_id, kind, title, body_text, active, created_at, updated_at
		FROM memory_items CROSS JOIN (VALUES (1), (2), (3), (4), (5), (6))`);
}

describe("keyword ranking", () => {
	it.each([
		[undefined, 5],
		[undefined, 80],
		[{ project: "alpha" }, 20],
		[{ project: "alpha" }, 1000],
		[{ project: "beta" }, 80],
		[{ project: "missing" }, 20],
	])("returns what one full query returns for %j, limit %i", (filters, limit) => {
		const expected = rankAllTextMatches(db, request(filters, limit));
		const actual = rankTextMatches(db, request(filters, limit));

		expect(ids(actual)).toEqual(ids(expected));
		expect(Object.keys(actual[0] ?? {}).sort()).toEqual(Object.keys(expected[0] ?? {}).sort());
	});

	it("includes a memory whose project is recorded only on the memory", () => {
		const rows = rankTextMatches(db, request({ project: "alpha" }, 2000));

		expect(rows.some((row) => row.session_id === 3)).toBe(true);
	});

	it("checks only two small batches when recency decides a broad search", () => {
		addBroadMatches();
		let checked = 0;
		db.function("count_candidate", (id: unknown) => {
			checked++;
			return Number(id) % 2;
		});
		const input = request(undefined, 40);
		input.clauses.push("count_candidate(memory_items.id) = 1");
		const statements = vi.spyOn(db, "prepare");
		const actual = rankTextMatches(db, input);
		const dateQuery = statements.mock.calls.find(([sql]) =>
			sql.startsWith("SELECT id, created_at,"),
		)?.[0];
		statements.mockRestore();
		expect(dateQuery).toBeDefined();
		const plan = db.prepare(`EXPLAIN QUERY PLAN ${dateQuery}`).all(0);
		expect(plan).toContainEqual(
			expect.objectContaining({ detail: expect.stringContaining("COVERING INDEX") }),
		);
		expect(checked).toBeGreaterThan(0);
		expect(checked).toBeLessThanOrEqual(512);
		expect(ids(actual)).toEqual(ids(rankAllTextMatches(db, input)));
	});

	it.each([undefined, { project: "beta" }])(
		"skips the date scan for a modest result set with %j",
		(filters) => {
			const input = request(filters, 40);
			const statements = vi.spyOn(db, "prepare");
			const actual = rankTextMatches(db, input);
			const scansDates = statements.mock.calls.some(([sql]) =>
				sql.startsWith("SELECT id, created_at,"),
			);
			statements.mockRestore();
			expect(scansDates).toBe(false);
			expect(ids(actual)).toEqual(ids(rankAllTextMatches(db, input)));
		},
	);

	it("continues past a rejected date batch even when the first score batch filled the limit", () => {
		addBroadMatches();
		// Stronger text matches fill the first batch, but recent weak matches outrank them.
		db.exec(`UPDATE memory_items SET active = 1,
			body_text = CASE WHEN id <= 256 THEN 'listener listener listener' ELSE 'listener filler filler' END,
			created_at = CASE WHEN id <= 256 THEN '2020-01-01' ELSE '2025-01-01' END`);
		const input = request(undefined, 40);
		input.clauses.push("memory_items.id <= 1000");
		const actual = rankTextMatches(db, input);
		expect(actual[0]?.id).toBe(1000);
		expect(ids(actual)).toEqual(ids(rankAllTextMatches(db, input)));
	});

	it("balances text relevance against recency when ordering the remaining matches", () => {
		addBroadMatches();
		// Keep the term below half the corpus so BM25 has a meaningful weight.
		db.exec(`INSERT INTO memory_items (session_id, kind, title, body_text, active, created_at, updated_at)
			SELECT session_id, kind, title, 'unrelated', active, created_at, updated_at
			FROM memory_items CROSS JOIN (VALUES (1), (2))`);
		const input = request(undefined, 40);
		const statements = vi.spyOn(db, "prepare");
		const actual = rankTextMatches(db, input);
		const usedDates = statements.mock.calls.some(([sql]) =>
			sql.startsWith("SELECT id, created_at,"),
		);
		statements.mockRestore();
		expect(usedDates).toBe(true);
		expect(Number(actual[0]?.score)).toBeGreaterThan(0.1);
		expect(ids(actual)).toEqual(ids(rankAllTextMatches(db, input)));
	});

	it("still ranks a future-dated memory by its date", () => {
		const createdAt = new Date(Date.now() + 6 * DAY).toISOString();
		const text = `listener ${"filler ".repeat(40)}`;
		addMemory({ sessionId: 1, text, createdAt, active: 1, project: null });

		const rows = rankTextMatches(db, request(undefined, 5));

		expect(ids(rows)).toEqual(ids(rankAllTextMatches(db, request(undefined, 5))));
		expect(rows[0]?.created_at).toBe(createdAt);
	});
});
