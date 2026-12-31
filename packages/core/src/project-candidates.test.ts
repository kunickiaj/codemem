/* A Project's short list of memories must never leave out one that the full filter accepts. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildFilterClausesWithContext } from "./filters.js";
import { projectCandidateClause, projectCandidateIds } from "./project-candidates.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";
import type { MemoryFilters } from "./types.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-candidates-"));
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const REPOSITORY = "git:example.com/atlas";
const LABELS = [null, "", "atlas", "/work/atlas", "C:\\work\\atlas", "atlas-old", "other"];

/** A memory for each pair of labels, in readable sessions and in withheld ones. */
function addEveryPairOfLabels(): void {
	const { db } = fixture.store;
	const { authorizedId, unauthorizedId } = fixture.spaces;
	const addSession = db.prepare(`INSERT INTO sessions(started_at, project, git_remote, user,
		tool_version, metadata_json) VALUES ('2026-01-01', ?, ?, 'u', 't', '{}')`);
	const copy = db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active,
			created_at, updated_at, metadata_json, scope_id, project)
		SELECT ?, 'discovery', title, body_text, 1, ?, updated_at, '{}', scope_id, ?
		FROM memory_items WHERE id = ?`);
	let day = 0;
	for (const withheld of [false, true]) {
		for (const sessionProject of LABELS) {
			const session = addSession.run(sessionProject, REPOSITORY).lastInsertRowid;
			if (withheld) copy.run(session, "2025-01-01", null, unauthorizedId);
			for (const label of LABELS) {
				day += 1;
				const date = new Date(Date.UTC(2026, 0, day)).toISOString();
				copy.run(session, date, label, authorizedId);
			}
		}
	}
}

/** What the filter accepts when it tests every memory, newest first. */
function readWithoutCandidates(filters: MemoryFilters): number[] {
	const { store } = fixture;
	const { clauses, params } = buildFilterClausesWithContext(
		filters,
		store.ownershipFilterContext(),
	);
	return store.db
		.prepare(`SELECT memory_items.id FROM memory_items
			JOIN sessions ON sessions.id = memory_items.session_id
			WHERE ${["memory_items.active = 1", ...clauses].join(" AND ")}
			ORDER BY memory_items.created_at DESC, memory_items.id DESC`)
		.pluck()
		.all(...params) as number[];
}

it.each<MemoryFilters>([
	{ project: "atlas" },
	{ project: "/elsewhere/atlas" },
	{ project: "missing" },
	{
		project: "atlas",
		projectRecallAlias: { label: "atlas-old", repositoryIdentity: REPOSITORY },
	},
])("reads the same recent memories with the short list for %j", (filters) => {
	const { store, deny } = fixture;
	addEveryPairOfLabels();
	deny();
	const expected = readWithoutCandidates(filters);
	expect(expected.length > 0).toBe(filters.project !== "missing");
	const candidates = new Set(projectCandidateIds(store.db, filters));
	expect(expected.filter((id) => !candidates.has(id))).toEqual([]);
	expect(store.recent(500, filters).map(({ id }) => id)).toEqual(expected);
	expect(store.recentByKinds(["discovery"], 500, filters).map(({ id }) => id)).toEqual(expected);
});

it("keeps a newest-first read on the date index", () => {
	const { db } = fixture.store;
	const candidates = projectCandidateClause(db, { project: "atlas" });
	const plan = db
		.prepare(`EXPLAIN QUERY PLAN SELECT memory_items.* FROM memory_items
			JOIN sessions ON sessions.id = memory_items.session_id
			WHERE memory_items.active = 1 AND ${candidates?.clause}
			ORDER BY created_at DESC, id DESC LIMIT 5`)
		.all(...(candidates?.params ?? [])) as { detail: string }[];
	expect(plan.map(({ detail }) => detail).join("\n")).toContain("idx_memory_items_active_created");
	expect(plan.map(({ detail }) => detail).join("\n")).not.toContain("ORDER BY");
});

it("stops reading a Project with too many memories to list", () => {
	const { store, spaces } = fixture;
	const sessionId = store.db
		.prepare("SELECT session_id FROM memory_items WHERE id = ?")
		.pluck()
		.get(spaces.authorizedId);
	store.db.prepare("UPDATE sessions SET project = 'atlas' WHERE id = ?").run(sessionId);
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, metadata_json, project)
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
			SELECT ?, 'discovery', 't', 'b', 1, '2026-01-01', '2026-01-01', '{}', 'atlas' FROM n`)
		.run(sessionId);
	let rows = 0;
	const prepare = store.db.prepare.bind(store.db);
	vi.spyOn(store.db, "prepare").mockImplementation((sql: string) =>
		prepare(sql.replaceAll("SELECT memory_items.id", "SELECT seen(memory_items.id) AS id")),
	);
	store.db.function("seen", (id) => {
		rows += 1;
		return id;
	});
	expect(projectCandidateIds(store.db, { project: "atlas" })).toBeNull();
	expect(rows).toBeLessThanOrEqual(2 * 5001);
});
