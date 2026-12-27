import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { recordLocalCreationSnapshot } from "./memory-creation-provenance.js";
import { allocateLocalMemorySource } from "./memory-source-identity.js";
import { UNVERIFIED_TOMBSTONES_PER_SENDER } from "./memory-tombstone-limits.js";
import { ensureMemoryTombstoneSchema } from "./memory-tombstones.js";
import { MemoryStore } from "./store.js";
import { applyReplicationOps } from "./sync-replication.js";
import { initTestSchemaWithPeers, insertTestSession, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const KEY = "key:unknown-here";

// Keep the real apply and eviction code, with a smaller ledger to scan per delete.
vi.mock("./memory-tombstone-limits.js", () => ({ UNVERIFIED_TOMBSTONES_PER_SENDER: 250 }));

it("defaults to 50,000 unverified tombstones per sender", async () => {
	const limits = await vi.importActual<typeof import("./memory-tombstone-limits.js")>(
		"./memory-tombstone-limits.js",
	);
	expect(limits.UNVERIFIED_TOMBSTONES_PER_SENDER).toBe(50_000);
});

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, ["peer-a", "peer-b"]);
});

afterEach(() => db.close());

function clockAt(rev: number): string {
	return `2026-11-28T12:0${rev}:00.000Z`;
}

function op(
	opType: "upsert" | "delete",
	rev: number,
	changes: { author?: string; scope?: string; key?: string } = {},
): ReplicationOp {
	const author = changes.author ?? "peer-a";
	const scope = changes.scope ?? "scope-a";
	return {
		op_id: `${opType}-${rev}-${author}-${scope}-${changes.key ?? KEY}`,
		entity_type: "memory_item",
		entity_id: changes.key ?? KEY,
		op_type: opType,
		payload_json:
			opType === "upsert"
				? JSON.stringify({
						kind: "discovery",
						title: "Title",
						body_text: `Revision ${rev}`,
						visibility: "shared",
						scope_id: scope,
						origin_device_id: author,
					})
				: null,
		clock_rev: rev,
		clock_updated_at: clockAt(rev),
		clock_device_id: author,
		device_id: author,
		created_at: clockAt(rev),
		scope_id: scope,
	};
}

/** Applies ops a peer sent, as the authenticated sender. */
function fromPeer(ops: ReplicationOp[], sender = "peer-a") {
	return applyReplicationOps(db, ops, "local", undefined, { ...pairedSender(db, sender) });
}

function liveMemories(): unknown[] {
	return db
		.prepare(
			`SELECT import_key, body_text FROM memory_items
			 WHERE active = 1 AND deleted_at IS NULL ORDER BY import_key`,
		)
		.all();
}

function tombstones(): unknown[] {
	return db
		.prepare(
			"SELECT import_key, scope_id, author_device_id, clock_rev, verified FROM memory_tombstones",
		)
		.all();
}

describe("an upsert after its author's delete", () => {
	it("does not recreate the memory from an older version", () => {
		fromPeer([op("delete", 4)]);

		expect(fromPeer([op("upsert", 3)])).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(liveMemories()).toEqual([]);
	});

	it("does not recreate it from a version with the delete's own clock", () => {
		fromPeer([op("delete", 4)]);

		fromPeer([{ ...op("upsert", 4), op_id: "upsert-same-clock" }]);

		expect(liveMemories()).toEqual([]);
	});

	it("creates the memory from a newer version", () => {
		fromPeer([op("delete", 4)]);

		expect(fromPeer([op("upsert", 5)])).toMatchObject({ applied: 1, errors: [] });
		expect(liveMemories()).toEqual([{ import_key: KEY, body_text: "Revision 5" }]);
	});

	it("still does not recreate it after op retention pruned the delete", () => {
		fromPeer([op("delete", 4)]);
		db.prepare("DELETE FROM replication_ops").run();

		fromPeer([op("upsert", 3)]);

		expect(liveMemories()).toEqual([]);
	});
});

describe("a move into a scope after its author's delete there", () => {
	function moveIn(rev: number): ReplicationOp {
		return {
			...op("upsert", rev, { scope: "scope-b" }),
			op_id: `move-${rev}`,
			op_type: "reassign_scope",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: "Title",
				body_text: `Moved at ${rev}`,
				origin_device_id: "peer-a",
				visibility: "shared",
				operation_id: `move-operation-${rev}`,
				memory_id: KEY,
				old_scope_id: "scope-a",
				new_scope_id: "scope-b",
				revision: rev,
				side: "new",
				scope_id: "scope-b",
			}),
		};
	}

	it("does not recreate the memory from an older move", () => {
		fromPeer([op("delete", 4, { scope: "scope-b" })]);

		fromPeer([moveIn(3)]);

		expect(liveMemories()).toEqual([]);
	});

	it("creates it from a newer move", () => {
		fromPeer([op("delete", 4, { scope: "scope-b" })]);

		expect(fromPeer([moveIn(5)])).toMatchObject({ applied: 1, errors: [] });
		expect(liveMemories()).toEqual([{ import_key: KEY, body_text: "Moved at 5" }]);
	});
});

describe("a delete that suppresses nothing", () => {
	it("from a different sender, even with a future clock", () => {
		fromPeer([op("delete", 9, { author: "peer-b" })], "peer-b");

		fromPeer([op("upsert", 3)]);

		expect(liveMemories()).toEqual([{ import_key: KEY, body_text: "Revision 3" }]);
	});

	it("for a different scope, even with a future clock", () => {
		fromPeer([op("delete", 9, { scope: "scope-b" })]);

		fromPeer([op("upsert", 3)]);

		expect(liveMemories()).toEqual([{ import_key: KEY, body_text: "Revision 3" }]);
	});

	it("that names an author other than the device that sent it", () => {
		fromPeer([op("delete", 9)], "peer-b");

		fromPeer([op("upsert", 3)]);

		expect(tombstones()).toEqual([]);
		expect(liveMemories()).toEqual([{ import_key: KEY, body_text: "Revision 3" }]);
	});

	it("without a scope, which still applies", () => {
		const result = fromPeer([{ ...op("delete", 9), scope_id: null }]);

		expect(result).toMatchObject({ rejected: 0, errors: [] });
		expect(tombstones()).toEqual([]);
	});

	it("from a device that did not create the stored copy", () => {
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			 visibility, origin_device_id, active, metadata_json, import_key, scope_id, rev)
			 VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', 'peer-b', 1,
			 '{"clock_device_id":"peer-b"}', ?, 'scope-a', 1)`,
		).run(insertTestSession(db), clockAt(1), clockAt(1), KEY);

		fromPeer([op("delete", 9)]);

		expect(tombstones()).toEqual([]);
	});
});

describe("unverified tombstones", () => {
	const CAP = UNVERIFIED_TOMBSTONES_PER_SENDER;
	const count = (author: string, verified: number) =>
		db
			.prepare("SELECT COUNT(*) FROM memory_tombstones WHERE author_device_id = ? AND verified = ?")
			.pluck()
			.get(author, verified);
	const present = (key: string) =>
		db.prepare("SELECT 1 FROM memory_tombstones WHERE import_key = ?").get(key) !== undefined;

	beforeEach(() => {
		// A sender already at the cap, a few of its verified ones, and another sender's.
		const insert = db.prepare(
			`INSERT INTO memory_tombstones(import_key, scope_id, author_device_id, clock_rev,
			 clock_updated_at, clock_device_id, verified) VALUES (?, 'scope-a', ?, 1, ?, ?, ?)`,
		);
		db.transaction(() => {
			// Both protected sets are older than the entries eligible for eviction.
			for (let i = 0; i < 5; i++) insert.run(`kept:${i}`, "peer-a", clockAt(1), "peer-a", 1);
			for (let i = 0; i < 10; i++) insert.run(`other:${i}`, "peer-b", clockAt(1), "peer-b", 0);
			for (let i = 0; i < CAP; i++) insert.run(`old:${i}`, "peer-a", clockAt(1), "peer-a", 0);
		})();
	});

	it("stay at the cap per sender through sustained distinct-key deletes, oldest first", () => {
		for (let offset = 0; offset < 100; offset += 10) {
			fromPeer(Array.from({ length: 10 }, (_, i) => op("delete", 4, { key: `new:${offset + i}` })));
			expect(count("peer-a", 0)).toBe(CAP);
		}

		expect(present("old:99")).toBe(false);
		expect(present("old:100")).toBe(true);
		expect(present("new:99")).toBe(true);
		expect(count("peer-a", 1)).toBe(5);
		expect(count("peer-b", 0)).toBe(10);
	});
});

describe("forgetting a memory", () => {
	let dir: string;
	let store: MemoryStore;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-forget-tombstone-"));
		// A store with its own device identity, so its writes carry creation evidence.
		const setup = new MemoryStore(join(dir, "mem.sqlite"));
		setup.db
			.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('forget-device', 'key', 'fp', ?)",
			)
			.run(clockAt(1));
		setup.close();
		store = new MemoryStore(join(dir, "mem.sqlite"));
		expect(store.deviceId).toBe("forget-device");
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** A memory this store creates, with the creation evidence its own writes leave. */
	function createHere(): number {
		return store.db.transaction(() => {
			const memoryId = Number(
				store.db
					.prepare(
						`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
						 visibility, origin_device_id, active, metadata_json, import_key, scope_id, rev)
						 VALUES (?, 'discovery', 'Title', 'Original', ?, ?, 'shared', ?, 1, '{}', ?, 'scope-a', 1)`,
					)
					.run(
						insertTestSession(store.db),
						clockAt(1),
						clockAt(1),
						store.deviceId,
						allocateLocalMemorySource(store.db).entityId,
					).lastInsertRowid,
			);
			recordLocalCreationSnapshot(store.db, memoryId);
			return memoryId;
		})();
	}

	function stored(memoryId: number) {
		return store.db
			.prepare("SELECT import_key, scope_id, rev, updated_at FROM memory_items WHERE id = ?")
			.get(memoryId) as { import_key: string; scope_id: string; rev: number; updated_at: string };
	}

	it("this device created keeps an older upsert naming this device from bringing it back", () => {
		const memoryId = createHere();
		const created = stored(memoryId);
		expect(memoryWrittenHere(store.db, memoryId, store.deviceId)).toBe(true);
		store.forget(memoryId);
		// The row goes later, as an access cleanup or retirement can remove it.
		store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(memoryId);

		const stale: ReplicationOp = {
			op_id: "stale-upsert",
			entity_type: "memory_item",
			entity_id: created.import_key,
			op_type: "upsert",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: "Title",
				body_text: "Original",
				visibility: "shared",
				scope_id: created.scope_id,
			}),
			clock_rev: created.rev,
			clock_updated_at: created.updated_at,
			clock_device_id: store.deviceId,
			device_id: "peer-a",
			created_at: created.updated_at,
			scope_id: created.scope_id,
		};
		applyReplicationOps(store.db, [stale], store.deviceId, undefined, {
			...pairedSender(store.db, "peer-a"),
		});

		expect(
			store.db
				.prepare("SELECT author_device_id, verified FROM memory_tombstones WHERE import_key = ?")
				.all(created.import_key),
		).toEqual([{ author_device_id: store.deviceId, verified: 1 }]);
		expect(store.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
	});

	it("another device created records nothing", () => {
		const received = { ...op("upsert", 1), clock_device_id: "peer-a", device_id: "peer-a" };
		applyReplicationOps(store.db, [received], store.deviceId, undefined, {
			...pairedSender(store.db, "peer-a"),
		});
		const memoryId = store.db.prepare("SELECT id FROM memory_items").pluck().get() as number;

		store.forget(memoryId);

		expect(store.db.prepare("SELECT COUNT(*) FROM memory_tombstones").pluck().get()).toBe(0);
	});
});

it("records the deletes a store already had when the table is created", () => {
	db.exec("DROP TABLE memory_tombstones");
	for (const rev of [5, 2]) {
		const deletion = op("delete", rev);
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json,
			 clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES (?, 'memory_item', ?, 'delete', NULL, ?, ?, ?, ?, ?, ?)`,
		).run(
			deletion.op_id,
			KEY,
			rev,
			deletion.clock_updated_at,
			"peer-a",
			"peer-a",
			deletion.created_at,
			"scope-a",
		);
	}

	ensureMemoryTombstoneSchema(db);

	expect(tombstones()).toEqual([
		{ import_key: KEY, scope_id: "scope-a", author_device_id: "peer-a", clock_rev: 5, verified: 0 },
	]);
});

it("waits for the op log's scope column before creating the table", () => {
	db.exec(`DROP TABLE memory_tombstones;
		ALTER TABLE replication_ops RENAME TO replication_ops_current;
		CREATE TABLE replication_ops (op_id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT,
			op_type TEXT, clock_rev INTEGER, clock_updated_at TEXT, clock_device_id TEXT, device_id TEXT);`);

	ensureMemoryTombstoneSchema(db);

	expect(
		db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_tombstones'").get(),
	).toBeUndefined();
});

it("waits for the memories' import key column before creating the table", () => {
	db.exec(`DROP TABLE memory_tombstones;
		ALTER TABLE memory_items RENAME TO memory_items_current;
		CREATE TABLE memory_items (id INTEGER PRIMARY KEY, session_id INTEGER, origin_device_id TEXT);`);

	ensureMemoryTombstoneSchema(db);

	expect(
		db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_tombstones'").get(),
	).toBeUndefined();
});
