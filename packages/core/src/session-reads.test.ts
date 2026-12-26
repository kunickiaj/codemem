import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exportMemories } from "./export-import.js";
import { populateMemoryRefs } from "./ref-populate.js";
import { findByConcept, findByFile } from "./ref-queries.js";
import { search } from "./search.js";
import { sessionsWithUnreadableMemories } from "./session-reads.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeBefore,
} from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-session-reads-"));
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const withheld = (sessionIds?: number[]) => {
	const { store } = fixture;
	return [...sessionsWithUnreadableMemories(store.db, store.ownershipFilterContext(), sessionIds)];
};

const exported = () => exportMemories({ dbPath: fixture.dbPath, allProjects: true });

/** A second session, whose only memory is a copy of the one in Local only. */
function addLocalSession(): { sessionId: number; memoryId: number } {
	const { db } = fixture.store;
	const sessionId = insertTestSession(db);
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, metadata_json, scope_id, import_key)
			SELECT ?, kind, 'Second session', body_text, 1, created_at, updated_at, '{}', scope_id, 'second'
			FROM memory_items WHERE id = ?`)
		.run(sessionId, fixture.spaces.personalId);
	return { sessionId, memoryId: Number(lastInsertRowid) };
}

function addPrompt(sessionId: number, text: string): number {
	const { lastInsertRowid } = fixture.store.db
		.prepare(`INSERT INTO user_prompts(session_id, prompt_text, created_at, created_at_epoch)
			VALUES (?, ?, '2026-04-01', 1)`)
		.run(sessionId, text);
	return Number(lastInsertRowid);
}

it("withholds no session while every memory is readable", () => {
	expect(withheld()).toEqual([]);
});

it("withholds a session with an unreadable memory, also when that memory is forgotten", () => {
	const { store, spaces, deny } = fixture;
	const { sessionId } = addLocalSession();
	deny();
	expect(withheld()).toEqual([spaces.sessionId]);
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(spaces.unauthorizedId);
	expect(withheld()).toEqual([spaces.sessionId]);
	expect(withheld([sessionId])).toEqual([]);
	expect(withheld([sessionId, spaces.sessionId])).toEqual([spaces.sessionId]);
});

it("counts a memory without a Space as readable", () => {
	const { store, spaces, deny } = fixture;
	deny();
	const setSpace = store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?");
	setSpace.run(null, spaces.unauthorizedId);
	expect(withheld()).toEqual([]);
	setSpace.run("unknown-space", spaces.unauthorizedId);
	expect(withheld()).toEqual([spaces.sessionId]);
});

it("finds no unreadable memory by file or concept, on every way to ask", () => {
	const { store, spaces, deny } = fixture;
	for (const id of spaces.allIds)
		populateMemoryRefs(store.db, id, ["src/shared.ts"], null, ["mixedscopeleak"]);
	const found = () =>
		[
			store.findByFile("src/shared.ts"),
			store.findByFile("src/"),
			store.findByConcept("mixedscopeleak"),
			findByFile(store.db, "src/shared.ts", () => store.ownershipFilterContext()),
			findByConcept(store.db, "mixedscopeleak", () => store.ownershipFilterContext()),
			search(store, "mixedscopeleak", 20),
		].map((rows) => rows.map(({ id }) => id).sort((a, b) => a - b));
	for (const ids of found()) expect(ids).toEqual(spaces.allIds);
	deny();
	for (const ids of found()) expect(ids).toEqual([spaces.personalId, spaces.authorizedId]);
});

/** Another process ends access to the Space and then changes the memory in it. */
const endAccessAndEdit = (db: BetterSqlite3.Database) => {
	fixture.deny(undefined, db);
	db.prepare("UPDATE memory_items SET title = 'Later text' WHERE id = ?").run(
		fixture.spaces.unauthorizedId,
	);
};

it.each<[string, string, () => unknown]>([
	[
		"one memory",
		"SELECT memory_items.* FROM memory_items",
		() => fixture.store.get(fixture.spaces.unauthorizedId),
	],
	["recent memories", "SELECT memory_items.* FROM memory_items", () => fixture.store.recent(20)],
	[
		"recent memories of a kind",
		"SELECT memory_items.* FROM memory_items",
		() => fixture.store.recentByKinds(["feature"], 20),
	],
	["an export", "FROM memory_items", () => exported()],
])("shows nothing written after access ended, in %s", (_name, query, read) => {
	const written = writeBefore(query, fixture.dbPath, endAccessAndEdit);
	const shown = JSON.stringify(read());
	expect(written()).toBe(true);
	expect(shown).not.toContain("Later text");
	expect(JSON.stringify(read())).not.toMatch(/Later text|Hidden OSS/);
});

it("exports only the ID of a withheld session, without its prompts", () => {
	const { spaces, deny } = fixture;
	addPrompt(spaces.sessionId, "Prompt of the mixed session");
	expect(JSON.stringify(exported())).toContain("Prompt of the mixed session");
	deny();
	const payload = exported();
	expect(payload.sessions).toEqual([
		{
			id: spaces.sessionId,
			export_session_key: expect.any(String),
			export_session_redacted: true,
		},
	]);
	expect(payload.user_prompts).toEqual([]);
	expect(payload.memory_items).toHaveLength(2);
});

it("doesn't export a prompt that an unreadable memory of another session names", () => {
	const { store, spaces, deny } = fixture;
	const { sessionId } = addLocalSession();
	const promptId = addPrompt(sessionId, "Prompt behind the hidden memory");
	addPrompt(sessionId, "Prompt of this session");
	store.db
		.prepare("UPDATE memory_items SET user_prompt_id = ? WHERE id = ?")
		.run(promptId, spaces.unauthorizedId);
	const prompts = () => exported().user_prompts.map((prompt) => prompt.prompt_text);
	expect(prompts()).toHaveLength(2);
	deny();
	expect(prompts()).toEqual(["Prompt of this session"]);
});
