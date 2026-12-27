import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callCodememToolLocally } from "./local-call.js";

/* No memory tool returns the person that a received memory only claimed. */

const SECRET = "someone-only-claimed";
const TITLE = "Received sentinel";

vi.mock("../../core/src/memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

let directory: string;
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-sent-person-"));
	vi.stubEnv("HOME", directory);
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = new MemoryStore(join(directory, "mem.sqlite"));
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** A received memory with what it named kept beside it. */
function receiveNamed(store: MemoryStore): number {
	const { db } = store;
	const time = new Date().toISOString();
	const session = db
		.prepare("INSERT INTO sessions(started_at, user, project) VALUES (?, 'sync', 'atlas')")
		.run(time).lastInsertRowid;
	const id = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				metadata_json, origin_device_id, active)
				VALUES (?, 'discovery', ?, 'Some text', ?, ?, '{}', 'device-of-mia', 1)`)
			.run(session, TITLE, time, time).lastInsertRowid,
	);
	db.prepare(
		"INSERT INTO memory_copy_identities(memory_id, copy_id, created_at) VALUES (?, 'copy', ?)",
	).run(id, time);
	db.prepare(`INSERT INTO sent_memory_persons(copy_id, actor_id, metadata_actor_id)
		VALUES ('copy', ?, ?)`).run(SECRET, SECRET);
	return id;
}

it("isn't in the answer of any tool that reads", async () => {
	const id = receiveNamed(store);
	const all = { project: "atlas" };
	const calls: [string, Record<string, unknown>][] = [
		["memory_get", { memory_id: id }],
		["memory_get_observations", { ids: [id] }],
		["memory_expand", { ids: [id], ...all }],
		["memory_timeline", { memory_id: id, ...all }],
		["memory_recent", all],
		["memory_search", { query: "sentinel", ...all }],
		["memory_search_index", { query: "sentinel", ...all }],
		["memory_explain", { query: "sentinel", ids: [id], ...all }],
		["memory_pack", { context: "sentinel", ...all }],
		["memory_distill_candidates", all],
	];
	const answers: Record<string, string> = {};
	for (const [name, args] of calls)
		answers[name] = JSON.stringify(await callCodememToolLocally(store, name, args));
	expect(Object.values(answers).filter((text) => text.includes(TITLE)).length).toBeGreaterThan(5);
	expect(Object.keys(answers).filter((name) => answers[name]?.includes(SECRET))).toEqual([]);
});

it("gets no unconfirmed name from a memory's own fields, and is told so", async () => {
	const id = receiveNamed(store);
	const claimed = JSON.stringify({ actor_id: SECRET, actor_display_name: SECRET });
	store.db
		.prepare(`UPDATE memory_items SET actor_id = ?, actor_display_name = ?,
			workspace_id = 'personal:' || ?, metadata_json = ?`)
		.run(SECRET, SECRET, SECRET, claimed);
	const all = { project: "atlas" };
	const calls: [string, Record<string, unknown>][] = [
		["memory_get", { memory_id: id }],
		["memory_get_observations", { ids: [id] }],
		["memory_expand", { ids: [id], include_observations: true, ...all }],
		["memory_timeline", { memory_id: id, ...all }],
		["memory_recent", all],
		["memory_search", { query: "sentinel", ...all }],
		["memory_pack", { context: "sentinel", ...all }],
	];
	for (const [name, args] of calls) {
		const answer = JSON.stringify(await callCodememToolLocally(store, name, args));
		expect(answer, name).toContain('"author_check":"unchecked"');
		expect(answer, name).not.toContain(SECRET);
	}
	for (const name of ["memory_search_index", "memory_explain", "memory_distill_candidates"]) {
		const args = { query: "sentinel", ids: [id], ...all };
		expect(JSON.stringify(await callCodememToolLocally(store, name, args)), name).not.toContain(
			SECRET,
		);
	}
});
