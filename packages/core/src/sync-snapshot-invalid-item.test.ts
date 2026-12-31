import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyBootstrapSnapshot as applySnapshot,
	mergeBootstrapSnapshot as mergeSnapshot,
} from "./sync-bootstrap.js";
import { setReplicationCursor, setSyncResetState } from "./sync-replication.js";
import { ensureSyncTransferActivitySchema } from "./sync-transfer-activity.js";
import { initTestSchemaWithPeers, insertTestSession, pairedSnapshotSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

/** Each snapshot names the paired peer that sends it, as a sync pass does. */
const fromPairedPeer =
	(apply: typeof applySnapshot): typeof applySnapshot =>
	(target, sender, items, info, scanner, options) =>
		apply(target, sender, items, info, scanner, {
			...pairedSnapshotSender(target, "local", sender),
			...options,
		});
const applyBootstrapSnapshot = fromPairedPeer(applySnapshot);
const mergeBootstrapSnapshot = fromPairedPeer(mergeSnapshot);

const PEER = "peer-1";
const SPACE = "acme-work";
const T = "2026-01-01T00:00:00Z";
const RESET: SyncResetRequired = {
	reset_required: true,
	reason: "initial_bootstrap",
	generation: 2,
	snapshot_id: "snap-2",
	baseline_cursor: `${T}|base-op`,
	retained_floor_cursor: null,
	scope_id: SPACE,
};

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
	ensureSyncTransferActivitySchema(db);
	setSyncResetState(db, { generation: 1, snapshot_id: "snap-1", baseline_cursor: null }, SPACE);
	setReplicationCursor(db, PEER, { lastApplied: `${T}|before` }, SPACE);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, visibility, scope_id, origin_device_id, metadata_json)
		VALUES (?, 'discovery', 'Stored', 'body', ?, ?, 'stored', 1, 'shared', ?, ?, '{}')`).run(
		insertTestSession(db),
		T,
		T,
		SPACE,
		PEER,
	);
});

afterEach(() => db.close());

function item(key: string, changes: Record<string, unknown> = {}): SyncMemorySnapshotItem {
	const payload = { kind: "discovery", title: key, body_text: "body", visibility: "shared" };
	return {
		entity_id: key,
		op_type: "upsert",
		payload_json: JSON.stringify({ ...payload, scope_id: SPACE, origin_device_id: PEER }),
		clock_rev: 2,
		clock_updated_at: "2026-01-02T00:00:00Z",
		clock_device_id: PEER,
		...changes,
	} as SyncMemorySnapshotItem;
}

/** Everything a refused snapshot must leave as it was. */
const stored = () =>
	["memory_items", "replication_cursors_v2", "sync_reset_state_v2", "sync_transfer_receipts"].map(
		(table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
	);

const UNREADABLE: Array<[string, unknown]> = [
	["a payload that is not JSON", item("stored", { payload_json: "{not-json" })],
	["a payload that is not an object", item("stored", { payload_json: "[]" })],
	["an empty payload", item("stored", { payload_json: "" })],
	["a payload that is a list", item("stored", { payload_json: [item("stored").payload_json] })],
	["a deletion without a payload", item("stored", { op_type: "delete", payload_json: null })],
	["an unknown operation type", item("stored", { op_type: "archive" })],
	["no operation type", item("stored", { op_type: undefined })],
	["no memory key", item("stored", { entity_id: undefined })],
	["a blank memory key", item("stored", { entity_id: " " })],
	["nothing but null", null],
	["nothing but text", "stored"],
];
const withUnreadable = (entry: unknown) => [
	item("valid"),
	entry as SyncMemorySnapshotItem,
	item("last"),
];

// It removes the stored copies first, so leaving an item out would lose the memory.
it.each(UNREADABLE)(
	"a replacing snapshot is refused as a whole for an item with %s",
	(_, entry) => {
		const before = stored();
		expect(() => applyBootstrapSnapshot(db, PEER, withUnreadable(entry), RESET)).toThrow(
			"snapshot_item_invalid",
		);
		expect(stored()).toEqual(before);
	},
);

it.each(UNREADABLE)("a merged snapshot leaves out and lists an item with %s", (_, entry) => {
	const copy = db.prepare(
		"SELECT title, rev, active FROM memory_items WHERE import_key = 'stored'",
	);
	const listed = db.prepare("SELECT peer_device_id, stream, reason FROM unapplied_changes");
	const before = copy.get();

	expect(mergeBootstrapSnapshot(db, PEER, withUnreadable(entry), RESET)).toMatchObject({
		ok: true,
		applied: 2,
	});

	expect(copy.get()).toEqual(before);
	expect(listed.all()).toEqual([{ peer_device_id: PEER, stream: SPACE, reason: "unreadable" }]);
});

describe.each([
	["a replacing snapshot", applyBootstrapSnapshot],
	["a merged snapshot", mergeBootstrapSnapshot],
])("%s", (_name, apply) => {
	it("leaves no receipt for an unreadable item and applies a corrected one under the same snapshot ID", () => {
		const corrected = item("stored");
		const unreadable = { ...corrected, payload_json: "{not-json" };
		const received = db.prepare(
			"SELECT transfer_id FROM sync_transfer_receipts WHERE kind = 'snapshot' AND direction = 'receive' AND peer_device_id = ?",
		);
		const first = () => apply(db, PEER, [unreadable], RESET);

		if (apply === applyBootstrapSnapshot) expect(first).toThrow("snapshot_item_invalid");
		else expect(first()).toMatchObject({ ok: true, applied: 0 });
		expect(received.all(PEER)).toEqual([]);

		expect(apply(db, PEER, [corrected], RESET)).toMatchObject({ ok: true, applied: 1 });
		expect(received.all(PEER)).toHaveLength(1);
	});

	it("applies updates and deletions", () => {
		const items = [item("valid"), item("removed", { op_type: "delete" })];
		expect(apply(db, PEER, items, RESET)).toMatchObject({ ok: true, applied: 2 });
	});
});
