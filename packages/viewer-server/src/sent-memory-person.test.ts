import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "./index.js";

/* The Viewer never returns the person that a received memory only claimed. */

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

it("isn't in the answer of any route that reads", async () => {
	const id = receiveNamed(store);
	const app = createApp({
		storeFactory: () => store,
		getUpdateStatus: () => Promise.reject(new Error("offline")),
	});
	const paths = new Set(
		app.routes
			.filter(({ method, path }) => method === "GET" && path.startsWith("/api/"))
			.map(({ path }) => path.replaceAll(/:[^/]+/g, String(id))),
	);
	const answers: Record<string, string> = {};
	for (const path of [...paths, "/api/observations?view=feed"]) {
		const response = await app.request(path, { signal: AbortSignal.timeout(5000) });
		answers[path] = await response.text();
	}
	expect(Object.values(answers).filter((text) => text.includes(TITLE)).length).toBeGreaterThan(2);
	expect(Object.keys(answers).filter((path) => answers[path]?.includes(SECRET))).toEqual([]);
});
