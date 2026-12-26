/* What the maintenance reports and the duplicate cleanup show of memories that aren't readable. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadDistillVectorFeatures } from "./distill.js";
import { getSessionExtractionEval } from "./extraction-eval.js";
import {
	dedupNearDuplicateMemories,
	getMemoryArtifactReport,
	getMemoryRoleReport,
} from "./maintenance.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeBefore,
} from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-space-reports-"));
	fixture = await openDeniableStore(dir);
	const { store, spaces } = fixture;
	store.db
		.prepare("UPDATE sessions SET project = 'hidden-project', ended_at = '2026-04-02' WHERE id = ?")
		.run(spaces.sessionId);
	store.db
		.prepare("UPDATE memory_items SET project = 'own-label' WHERE id = ?")
		.run(spaces.personalId);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const HIDDEN_WORDS = /Hidden OSS|hidden oss|hidden-project/;

const reports: [string, (project?: string) => { totals: Record<string, number> }][] = [
	[
		"artifacts",
		(project) =>
			getMemoryArtifactReport(fixture.dbPath, {
				project,
				allProjects: !project,
				includeInactive: true,
				exampleLimit: 20,
			}),
	],
	[
		"roles",
		(project) =>
			getMemoryRoleReport(fixture.dbPath, {
				project,
				allProjects: !project,
				includeInactive: true,
			}),
	],
];

it.each(reports)(
	"counts every memory but shows only the readable ones, in the report on %s",
	(_, report) => {
		const { deny } = fixture;
		const before = report();
		expect(before.totals).toMatchObject({ memories: 3, active: 3, sessions: 1, unreadable: 0 });
		expect(JSON.stringify(before)).toMatch(HIDDEN_WORDS);
		deny();
		const after = report();
		expect(after.totals).toMatchObject({ memories: 3, active: 3, sessions: 1, unreadable: 1 });
		expect(JSON.stringify(after)).not.toMatch(HIDDEN_WORDS);
	},
);

it.each(reports)(
	"doesn't find a withheld session by its Project, in the report on %s",
	(_, report) => {
		const { deny } = fixture;
		expect(report("hidden-project").totals).toMatchObject({ memories: 3 });
		deny();
		expect(report("hidden-project").totals).toMatchObject({ memories: 0 });
		fixture.store.db
			.prepare("UPDATE memory_items SET project = 'hidden-label' WHERE id = ?")
			.run(fixture.spaces.unauthorizedId);
		expect(report("hidden-label").totals).toMatchObject({ memories: 0 });
		expect(report("own-label").totals).toMatchObject({ memories: 1, unreadable: 0 });
	},
);

it.each(reports)("shows nothing written after access ended, in the report on %s", (_, report) => {
	const written = writeBefore("AS readable", fixture.dbPath, (db) => {
		fixture.deny(undefined, db);
		db.exec("UPDATE memory_items SET kind = 'later-kind'");
	});
	expect(JSON.stringify(report())).not.toContain("later-kind");
	expect(written()).toBe(true);
	expect(report().totals).toMatchObject({ unreadable: 1 });
});

it("shows neither the length nor the outcome of a withheld session", () => {
	const { store, spaces, dbPath, deny } = fixture;
	store.db
		.prepare(`UPDATE sessions SET ended_at = datetime(started_at, '+30 seconds'), metadata_json = ?
			WHERE id = ?`)
		.run('{"post":{"session_class":"working","summary_disposition":"stored"}}', spaces.sessionId);
	store.db
		.prepare("UPDATE memory_items SET kind = 'session_summary' WHERE id = ?")
		.run(spaces.personalId);
	const shown = () => {
		const roles = getMemoryRoleReport(dbPath, { allProjects: true });
		return {
			lasted: Object.entries(roles.session_duration_buckets).filter(([, count]) => count > 0),
			classes: roles.session_class_buckets,
			outcomes: roles.summary_disposition_buckets,
			reasons: getMemoryArtifactReport(dbPath, { allProjects: true }).counts_by_reason,
		};
	};
	expect(shown()).toMatchObject({
		lasted: [["<1m", 1]],
		classes: { working: 1 },
		outcomes: { stored: 1 },
		reasons: { session_summary_micro: 1 },
	});
	deny();
	const after = shown();
	expect(after).toMatchObject({
		lasted: [["open", 1]],
		classes: { unknown: 1 },
		outcomes: { unknown: 1 },
	});
	expect(after.reasons).not.toHaveProperty("session_summary_micro");
});

it("doesn't evaluate the extraction of a withheld session", () => {
	const { spaces, dbPath, deny } = fixture;
	const evaluate = () =>
		getSessionExtractionEval(dbPath, {
			sessionId: spaces.sessionId,
			scenarioId: "rich-batch-shape",
		});
	expect(evaluate().session.project).toBe("hidden-project");
	deny();
	expect(evaluate).toThrow("memories that this device may not read");
});

/** A copy of a memory in a new session, better or worse than the original. */
function addDuplicate(of: number, options: { confidence: number; spaceId?: string }): number {
	const { db } = fixture.store;
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, active,
				created_at, updated_at, metadata_json, scope_id, import_key)
			SELECT ?, kind, title, body_text, ?, 1, created_at, updated_at, '{}',
				COALESCE(?, scope_id), import_key || '-copy'
			FROM memory_items WHERE id = ?`)
		.run(insertTestSession(db), options.confidence, options.spaceId ?? null, of);
	return Number(lastInsertRowid);
}

const isActive = (id: number) =>
	fixture.store.db.prepare("SELECT active FROM memory_items WHERE id = ?").pluck().get(id) === 1;

it.each([true, false])(
	"doesn't hide the readable one of two duplicates for one that isn't (dry run: %s)",
	(dryRun) => {
		const { store, spaces, deny } = fixture;
		const better = addDuplicate(spaces.personalId, {
			confidence: 0.99,
			spaceId: spaces.unauthorizedScopeId,
		});
		expect(dedupNearDuplicateMemories(store.db, { dryRun: true })).toMatchObject({
			deactivated: 1,
			unreadable: 0,
			pairs: [{ kept_id: better, deactivated_id: spaces.personalId }],
		});
		deny();
		expect(dedupNearDuplicateMemories(store.db, { dryRun })).toEqual({
			checked: 1,
			deactivated: 0,
			skipped: 0,
			unreadable: 1,
			pairs: [],
		});
		expect(isActive(spaces.personalId)).toBe(true);
	},
);

it.each([true, false])(
	"hides a duplicate that isn't readable without its title (dry run: %s)",
	(dryRun) => {
		const { store, spaces, deny } = fixture;
		const better = addDuplicate(spaces.unauthorizedId, { confidence: 0.99 });
		deny();
		expect(dedupNearDuplicateMemories(store.db, { dryRun })).toMatchObject({
			deactivated: 1,
			unreadable: 0,
			pairs: [{ kept_id: better, deactivated_id: spaces.unauthorizedId, title: null }],
		});
		expect(isActive(spaces.unauthorizedId)).toBe(dryRun);
	},
);

it("shows the title of the readable one of two duplicates", () => {
	const { store, spaces, deny } = fixture;
	const worse = addDuplicate(spaces.personalId, {
		confidence: 0.01,
		spaceId: spaces.unauthorizedScopeId,
	});
	store.db.prepare("UPDATE memory_items SET title = UPPER(title) WHERE id = ?").run(worse);
	deny();
	expect(dedupNearDuplicateMemories(store.db, { dryRun: true }).pairs).toEqual([
		{
			kept_id: spaces.personalId,
			deactivated_id: worse,
			title: "Personal mixed-domain fixture memory",
		},
	]);
});

it("checks what is readable once it may write", () => {
	const { store, spaces } = fixture;
	addDuplicate(spaces.personalId, { confidence: 0.99, spaceId: spaces.unauthorizedScopeId });
	const readContext = () => store.ownershipFilterContext();
	const written = writeBefore("AS id_a", fixture.dbPath, () => {});
	const result = dedupNearDuplicateMemories(store.db, {
		readContext: () => {
			// The plan is ready by now, and this runs under the write lock.
			expect(store.db.inTransaction).toBe(true);
			fixture.deny();
			return readContext();
		},
	});
	expect(written()).toBe(true);
	expect(result).toMatchObject({ deactivated: 0, unreadable: 1 });
	expect(isActive(spaces.personalId)).toBe(true);
});

it("suggests lessons for the memory's own Project once its session is withheld", () => {
	const { store, spaces, deny } = fixture;
	const projects = () =>
		loadDistillVectorFeatures(store, store.recent(20)).map(({ memory_id, project }) => [
			memory_id,
			project,
		]);
	expect(projects()).toContainEqual([spaces.personalId, "hidden-project"]);
	deny();
	expect(projects()).toEqual([
		[spaces.authorizedId, null],
		[spaces.personalId, "own-label"],
	]);
});
