/* A memory written here that leaves a Space before access to it ends doesn't withhold a conversation. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { recordRetrievalSurface } from "./retrieval-surface-ledger.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";
import { isSessionWithheld } from "./withheld-sessions.js";

const TALK = { source: "opencode", streamId: "talk" };
let dir: string;
let fixture: DeniableStore;
let refused: string;
let readable: string;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-withheld-own-"));
	fixture = await openDeniableStore(dir);
	refused = fixture.spaces.unauthorizedScopeId;
	readable = fixture.spaces.authorizedScopeId;
});

afterEach(() => {
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** A memory that this device writes into the Space. */
function write(spaceId: string): number {
	const { store } = fixture;
	const at = "2026-04-01T00:00:00.000Z";
	store.db
		.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
			created_at, updated_at) VALUES ('/fixture/*', ?, 100, 'user', ?, ?)`)
		.run(spaceId, at, at);
	const session = store.startSession({
		cwd: "/fixture/garden",
		project: "garden",
		user: "fixture",
		toolVersion: "test",
	});
	const id = store.remember(session, "discovery", "Watering", "Twice a week in summer.");
	expect(store.get(id)?.scope_id).toBe(spaceId);
	return id;
}

function use(memoryId: number) {
	const { db } = fixture.store;
	const at = new Date().toISOString();
	const outcome = recordRetrievalSurface(db, {
		attemptId: randomUUID(),
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: at,
		completedAt: at,
		retrievalStatus: "succeeded",
		deliveryStatus: "handed_off",
		selectedIds: [memoryId],
		recorderVersion: "test",
		...TALK,
	});
	expect(outcome).toMatchObject({ ok: true });
}

function keyOf(id: number): string {
	return fixture.store.db
		.prepare("SELECT import_key FROM memory_items WHERE id = ?")
		.pluck()
		.get(id) as string;
}

const reassign = (id: number, spaceId: string) =>
	void fixture.store.reassignMemoryScope(id, spaceId);

function refile(id: number, spaceId: string) {
	const { db, deviceId } = fixture.store;
	const row = db
		.prepare("SELECT id, import_key, scope_id, rev, metadata_json FROM memory_items WHERE id = ?")
		.get(id) as { id: number; import_key: string; scope_id: string; rev: number };
	const [oldScopeId, now] = [row.scope_id, new Date().toISOString()];
	db.transaction(() =>
		recordOwnMemoryScopeMove(db, row as never, {
			deviceId,
			oldScopeId,
			newScopeId: spaceId,
			now,
			reason: {
				key: "last_project_space_refile",
				value: { old_scope_id: oldScopeId, new_scope_id: spaceId, updated_at: now },
			},
		}),
	)();
}

it.each([
	["stays in the Space", () => {}],
	["was moved by a person", reassign],
	["was moved with its Project", refile],
	[
		"was moved twice",
		(id: number, spaceId: string) => {
			refile(id, "local-default");
			reassign(id, spaceId);
		},
	],
])("sends a conversation whose own memory %s", (_name, move) => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	move(id, readable);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(false);
});

it("withholds it when the memory was changed after it was written", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	reassign(id, readable);
	store.db.prepare("UPDATE memory_items SET body_text = 'Daily.' WHERE id = ?").run(id);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when another device has changed the memory", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	reassign(id, readable);
	store.db.transaction(() => recordForeignMemoryRevision(store.db, keyOf(id), "replication"))();
	deny();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when the memory was written in another Space than it was used in", () => {
	const { store, deny } = fixture;
	const id = write(readable);
	reassign(id, refused);
	use(id);
	reassign(id, readable);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when the Space that the memory moved to is refused", () => {
	const { store, deny } = fixture;
	const id = write(readable);
	use(id);
	reassign(id, refused);
	deny();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it for a received memory, whatever device that names as its author", () => {
	const { store, spaces, deny } = fixture;
	const id = spaces.unauthorizedId;
	store.db
		.prepare("UPDATE memory_items SET origin_device_id = ? WHERE id = ?")
		.run(store.deviceId, id);
	use(id);
	store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(readable, id);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});
