import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect, type Database } from "./db.js";
import { buildFilterClausesWithContext } from "./filters.js";
import { initDatabase } from "./maintenance.js";
import { projectCandidateIds } from "./project-candidates.js";
import { rankAllTextMatches, rankTextMatches, type TextRankingRequest } from "./text-ranking.js";
import type { MemoryFilters } from "./types.js";

const DAY = 86_400_000;

describe("keyword ranking", () => {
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

	it("still ranks a future-dated memory by its date", () => {
		const createdAt = new Date(Date.now() + 6 * DAY).toISOString();
		const text = `listener ${"filler ".repeat(40)}`;
		addMemory({ sessionId: 1, text, createdAt, active: 1, project: null });

		const rows = rankTextMatches(db, request(undefined, 5));

		expect(ids(rows)).toEqual(ids(rankAllTextMatches(db, request(undefined, 5))));
		expect(rows[0]?.created_at).toBe(createdAt);
	});
});
