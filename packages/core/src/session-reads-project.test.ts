/* What the Project, dates and prompts of a withheld session tell someone who only asks questions. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exportMemories } from "./export-import.js";
import { populateMemoryRefs } from "./ref-populate.js";
import { findByConcept, findByFile } from "./ref-queries.js";
import { explain, search } from "./search.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeBefore,
} from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

const HIDDEN = "hidden-project";
const REMOTE = "git@example.invalid:team/hidden.git";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-session-project-"));
	fixture = await openDeniableStore(dir);
	const { db } = fixture.store;
	const { sessionId, personalId, authorizedId, allIds } = fixture.spaces;
	for (const id of allIds) populateMemoryRefs(db, id, ["src/shared.ts"], null, ["mixedscopeleak"]);
	db.prepare("UPDATE sessions SET project = ?, git_remote = ? WHERE id = ?").run(
		HIDDEN,
		REMOTE,
		sessionId,
	);
	const setProject = db.prepare("UPDATE memory_items SET project = ? WHERE id = ?");
	setProject.run("/work/own-label", personalId);
	setProject.run(null, authorizedId);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const exported = (options: Parameters<typeof exportMemories>[0]) =>
	exportMemories({ dbPath: fixture.dbPath, ...options });

const byProject: [string, (project: string) => { id?: unknown }[]][] = [
	["recent memories", (project) => fixture.store.recent(20, { project })],
	["files", (project) => fixture.store.findByFile("src/shared.ts", { project })],
	["concepts", (project) => fixture.store.findByConcept("mixedscopeleak", { project })],
	["search", (project) => search(fixture.store, "mixedscopeleak", 20, { project })],
	["search by text alone", (project) => search(fixture.store, "context", 20, { project })],
	["an export", (project) => exported({ project }).memory_items],
];

it.each(byProject)(
	"matches a withheld session only by its memories' own label, in %s",
	(_, read) => {
		const { spaces, deny } = fixture;
		const ids = (project: string) => read(project).map(({ id }) => id);
		expect(ids(HIDDEN).sort()).toEqual(spaces.allIds);
		expect(ids("own-label")).toEqual([]);
		deny();
		expect(ids(HIDDEN)).toEqual([]);
		expect(ids("own-label")).toEqual([spaces.personalId]);
	},
);

it("doesn't match a withheld session by its remote", () => {
	const filters = {
		project: "renamed",
		projectRecallAlias: { label: HIDDEN, repositoryIdentity: REMOTE },
	};
	const { store, spaces, deny } = fixture;
	const found = () => store.recent(20, filters).map(({ id }) => id);
	expect(found().sort()).toEqual(spaces.allIds);
	deny();
	expect(found()).toEqual([]);
});

it("explains a result with the memory's own label once its session is withheld", () => {
	const { store, spaces, deny } = fixture;
	const projects = () =>
		explain(store, null, [spaces.personalId, spaces.authorizedId]).items.map(
			({ project }) => project,
		);
	expect(projects()).toEqual([HIDDEN, HIDDEN]);
	deny();
	expect(projects()).toEqual(["/work/own-label", null]);
});

/** Another process ends access to the Space and then changes the memory in it. */
const endAccessAndEdit = (db: BetterSqlite3.Database) => {
	fixture.deny(undefined, db);
	db.prepare(
		"UPDATE memory_items SET title = 'Later mixedscopeleak 修复乱码 text' WHERE id = ?",
	).run(fixture.spaces.unauthorizedId);
};

it.each<[string, string, () => unknown]>([
	["files", "SELECT mi.id", () => fixture.store.findByFile("src/shared.ts")],
	["concepts", "SELECT mi.id", () => fixture.store.findByConcept("mixedscopeleak")],
	[
		"files without the store",
		"SELECT mi.id",
		() =>
			findByFile(fixture.store.db, "src/shared.ts", () => fixture.store.ownershipFilterContext()),
	],
	[
		"concepts without the store",
		"SELECT mi.id",
		() =>
			findByConcept(fixture.store.db, "mixedscopeleak", () =>
				fixture.store.ownershipFilterContext(),
			),
	],
	["part of a word", "WITH newest", () => search(fixture.store, "修复", 20)],
	["search", "'+2 days'", () => search(fixture.store, "mixedscopeleak", 20)],
])("shows nothing written after access ended, by %s", (_name, query, read) => {
	const written = writeBefore(query, fixture.dbPath, endAccessAndEdit);
	const shown = JSON.stringify(read());
	expect(written()).toBe(true);
	expect(shown).not.toContain("Later");
	expect(JSON.stringify(read())).not.toMatch(/Later|Hidden OSS/);
});

it("looks up withheld sessions again for each search, and once for all queries of one", () => {
	const { store, spaces, deny } = fixture;
	const found = () => search(store, "mixedscopeleak", 20, { project: HIDDEN }).map(({ id }) => id);
	expect(found().sort()).toEqual(spaces.allIds);
	// Another process ends access after the search chose its candidates.
	const written = writeBefore("'+2 days'", fixture.dbPath, (db) => fixture.deny(undefined, db));
	expect(found().sort()).toEqual(spaces.allIds);
	expect(written()).toBe(true);
	expect(found()).toEqual([]);
	store.db.exec("DELETE FROM space_read_denials");
	expect(found().sort()).toEqual(spaces.allIds);
	deny();
	expect(found()).toEqual([]);
});

it("explains no Project written after access ended", () => {
	const { store, spaces } = fixture;
	const shown = () =>
		JSON.stringify(
			explain(store, null, [spaces.personalId], 10, null).items.map(({ project }) => project),
		);
	const written = writeBefore("sessions.project END AS project", fixture.dbPath, (db) => {
		fixture.deny(undefined, db);
		db.exec("UPDATE sessions SET project = 'later-project'");
	});
	expect(shown()).toBe(JSON.stringify([HIDDEN]));
	expect(written()).toBe(true);
	expect(shown()).toBe(JSON.stringify(["/work/own-label"]));
});

it("exports a withheld session as one without a date", () => {
	const { store, spaces, deny } = fixture;
	const { db } = store;
	const other = insertTestSession(db);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
			updated_at, metadata_json, scope_id, import_key)
		SELECT ?, kind, 'Other session', body_text, 1, created_at, updated_at, '{}', scope_id, 'other'
		FROM memory_items WHERE id = ?`).run(other, spaces.personalId);
	const startAt = (id: number, start: string) =>
		db.prepare("UPDATE sessions SET started_at = ? WHERE id = ?").run(start, id);
	db.exec("UPDATE memory_items SET created_at = '2026-03-10T00:00:00.000Z'");
	startAt(other, "2026-03-05T00:00:00.000Z");
	const sessions = (since: string | null) =>
		exported({ allProjects: true, since }).sessions.map(({ id }) => id);
	deny();
	for (const start of ["2026-01-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"]) {
		startAt(spaces.sessionId, start);
		expect(sessions(null)).toEqual([spaces.sessionId, other]);
		expect(sessions("2026-03-04T00:00:00.000Z")).toEqual([spaces.sessionId, other]);
		expect(sessions("2026-03-08T00:00:00.000Z")).toEqual([spaces.sessionId]);
		expect(sessions("2026-03-20T00:00:00.000Z")).toEqual([]);
	}
	expect(JSON.stringify(exported({ allProjects: true }).sessions)).not.toMatch(
		/shown_start|"withheld/,
	);
});
