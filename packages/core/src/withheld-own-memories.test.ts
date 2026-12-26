/* A memory written here that leaves a Space before access to it ends doesn't withhold a conversation. */
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { addReadableTestSpace } from "./project-space-test-fixtures.js";
import { runLedgerRetentionPass } from "./retrieval-ledger-retention.js";
import { recordRetrievalSurface } from "./retrieval-surface-ledger.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { recordScopeReassignment } from "./sync-replication.js";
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

function use(memoryId: number, at = new Date().toISOString()) {
	const { db } = fixture.store;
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

/** As sharing a Project moves its memories into the boundary. */
function moveToBoundary(id: number, spaceId: string) {
	const { db, deviceId } = fixture.store;
	const oldScopeId = db
		.prepare("SELECT scope_id FROM memory_items WHERE id = ?")
		.pluck()
		.get(id) as string;
	recordScopeReassignment(db, {
		operationId: randomUUID(),
		memoryId: id,
		oldScopeId,
		newScopeId: spaceId,
		deviceId,
		claimLocalOrigin: true,
	});
}

it.each([
	["stays in the Space", () => {}],
	["was moved by a person", reassign],
	["was moved with its Project", refile],
	["was moved into a Project's boundary", moveToBoundary],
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

it.each([
	["by a person", reassign],
	["into boundaries", moveToBoundary],
])("withholds it when the memory went through another refused Space, moved %s", (_name, move) => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	addReadableTestSpace(store.db, "between");
	move(id, "between");
	move(id, readable);
	deny();
	deny("between");
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when the memory came back to its first Space before the last move", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	addReadableTestSpace(store.db, "between");
	moveToBoundary(id, "between");
	moveToBoundary(id, refused);
	moveToBoundary(id, readable);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it for a replacement under the same key, even with the same content", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	reassign(id, readable);
	const { db } = store;
	db.exec(`CREATE TEMP TABLE kept AS SELECT * FROM memory_items WHERE id = ${id}`);
	db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
	db.exec(`UPDATE kept SET id = ${id + 100}; INSERT INTO memory_items SELECT * FROM kept`);
	deny();
	expect(keyOf(id + 100)).toBeTruthy();
	expect(store.get(id + 100)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when a move that leaves no note followed the first one", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	addReadableTestSpace(store.db, "between");
	moveToBoundary(id, "between");
	store.db
		.prepare("UPDATE memory_items SET scope_id = ?, rev = rev + 1 WHERE id = ?")
		.run(readable, id);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when the use names another Space than the one the memory was written in", () => {
	const { store, deny } = fixture;
	addReadableTestSpace(store.db, "first");
	const id = write("first");
	use(id);
	reassign(id, readable);
	const named = store.db
		.prepare("UPDATE retrieval_exposures SET memory_scope_id = ? WHERE memory_id = ?")
		.run(refused, id);
	expect(named.changes).toBe(1);
	deny();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when this device has another key than the one that wrote the memory", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	addReadableTestSpace(store.db, "local-team");
	reassign(id, "local-team");
	const keysDir = join(dir, "new-keys");
	const other = new MemoryStore(join(dir, "other.sqlite"), { keysDir });
	const [, fingerprint] = ensureDeviceIdentity(other.db, { keysDir });
	other.close();
	cpSync(keysDir, fixture.keysDir, { recursive: true });
	store.db
		.prepare("UPDATE sync_device SET public_key = ?, fingerprint = ?")
		.run(loadPublicKey(keysDir), fingerprint);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("withholds it when another device wrote the memory", () => {
	const { store, deny } = fixture;
	const id = write(refused);
	use(id);
	addReadableTestSpace(store.db, "local-team");
	reassign(id, "local-team");
	const { db } = store;
	const triggers = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (?, ?)")
		.pluck()
		.all("memory_source_bindings", "memory_local_creation_snapshots");
	for (const name of triggers) db.exec(`DROP TRIGGER ${name}`);
	db.exec(`UPDATE memory_source_bindings SET source_device_id = 'other-device';
		UPDATE memory_local_creation_snapshots SET source_public_key = NULL`);
	deny();
	expect(store.get(id)).not.toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});

it("keeps the record of a use that no longer withholds, for a Space that is refused later", async () => {
	const { store, spaces, deny } = fixture;
	const id = write(refused);
	store.recordRawEvent({
		opencodeSessionId: TALK.streamId,
		eventId: "one",
		eventType: "user_prompt",
		payload: { type: "user_prompt", prompt_text: "How is the garden watered?" },
		tsWallMs: Date.now(),
	});
	const received = spaces.authorizedId;
	for (const memoryId of [id, received]) use(memoryId, "2020-01-01T00:00:00.000Z");
	reassign(id, readable);
	deny();
	expect(isSessionWithheld(store, TALK)).toBe(false);
	await runLedgerRetentionPass(store.db);
	deny(readable);
	expect(store.get(received)).toBeNull();
	expect(isSessionWithheld(store, TALK)).toBe(true);
});
