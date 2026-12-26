import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestSchema, MemoryStore } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../index.js";

const TIME = "2026-12-01T00:00:00.000Z";
const DEVICE = "device-of-mia";

let dir: string;
let store: MemoryStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-claim-device-test-"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	writeFileSync(join(dir, "config.json"), "{}");
	const dbPath = join(dir, "store.sqlite");
	const db = new Database(dbPath);
	initTestSchema(db);
	db.close();
	store = new MemoryStore(dbPath);
	const session = store.db.prepare("INSERT INTO sessions(started_at) VALUES (?)").run(TIME);
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
			updated_at, metadata_json, visibility, origin_device_id)
			VALUES (?, 'discovery', 'Received', 'Text', 1, ?, ?, '{}', 'shared', ?)`)
		.run(session.lastInsertRowid, TIME, TIME, DEVICE);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const claim = () =>
	createApp({ storeFactory: () => store }).request("/api/sync/legacy-devices/claim", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ origin_device_id: DEVICE }),
	});
const person = () => store.db.prepare("SELECT actor_id FROM memory_items").pluck().get();

it("offers and claims a device that is only known from old memories", async () => {
	expect(store.claimableLegacyDeviceIds()).toMatchObject([{ origin_device_id: DEVICE }]);
	expect((await claim()).status).toBe(200);
	expect(person()).toBe(store.actorId);
});

it("doesn't offer or claim a device that sent memories under its own key", async () => {
	store.db
		.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
			VALUES (?, 'key', 'fingerprint', 'paired', ?)`)
		.run(DEVICE, TIME);
	expect(store.claimableLegacyDeviceIds()).toEqual([]);
	expect((await claim()).status).toBe(404);
	expect(person()).toBeNull();
});
