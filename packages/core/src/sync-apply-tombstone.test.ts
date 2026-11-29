import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureMemoryTombstoneSchema } from "./memory-tombstones.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, setSyncResetState } from "./sync-replication.js";
import { initTestSchemaWithPeers, insertTestSession } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

const KEY = "key:unknown-here";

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
	return applyReplicationOps(db, ops, "local", undefined, { activityPeerDeviceId: sender });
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
		.prepare("SELECT import_key, scope_id, author_device_id, clock_rev FROM memory_tombstones")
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

describe("snapshot items after their author's delete", () => {
	const reset: SyncResetRequired = {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 2,
		snapshot_id: "snap-2",
		baseline_cursor: "2026-11-28T12:00:00.000Z|base",
		retained_floor_cursor: null,
		scope_id: "scope-a",
	};

	function item(key: string, rev: number): SyncMemorySnapshotItem {
		const { payload_json, clock_rev, clock_updated_at, clock_device_id } = op("upsert", rev, {
			key,
		});
		return {
			entity_id: key,
			op_type: "upsert",
			payload_json: payload_json ?? "",
			clock_rev,
			clock_updated_at,
			clock_device_id,
		};
	}

	beforeEach(() => {
		setSyncResetState(
			db,
			{ generation: 1, snapshot_id: "snap-1", baseline_cursor: null },
			"scope-a",
		);
		fromPeer(["key:stale", "key:tied", "key:newer"].map((key) => op("delete", 4, { key })));
	});

	const items = () => [item("key:stale", 3), item("key:tied", 4), item("key:newer", 5)];

	it("write only the newer item through merge recovery", () => {
		expect(mergeBootstrapSnapshot(db, "peer-a", items(), reset).ok).toBe(true);

		expect(liveMemories()).toEqual([{ import_key: "key:newer", body_text: "Revision 5" }]);
	});

	it("write only the newer item through a replacement bootstrap", () => {
		expect(applyBootstrapSnapshot(db, "peer-a", items(), reset).ok).toBe(true);

		expect(liveMemories()).toEqual([{ import_key: "key:newer", body_text: "Revision 5" }]);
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
		{ import_key: KEY, scope_id: "scope-a", author_device_id: "peer-a", clock_rev: 5 },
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
