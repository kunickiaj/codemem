import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeTombstone } from "./memory-tombstones.js";
import {
	applyBootstrapSnapshot as applySnapshot,
	mergeBootstrapSnapshot as mergeSnapshot,
} from "./sync-bootstrap.js";
import {
	getReplicationCursor,
	listInboundScopeRejections,
	setSyncResetState,
} from "./sync-replication.js";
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
});

afterEach(() => db.close());

function store(key: string) {
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, visibility, scope_id, origin_device_id, metadata_json)
		VALUES (?, 'discovery', 'Old text', 'body', ?, ?, ?, 1, 'shared', ?, ?, '{}')`).run(
		insertTestSession(db),
		T,
		T,
		key,
		SPACE,
		PEER,
	);
}

function recordDeletion(key: string) {
	storeTombstone(
		db,
		{
			import_key: key,
			scope_id: SPACE,
			author_device_id: PEER,
			clock_rev: 2,
			clock_updated_at: "2026-01-03T12:00:00Z",
			clock_device_id: PEER,
			verified: true,
		},
		{ replaceClock: true },
	);
}

function item(key: string, changes: Record<string, unknown> = {}): SyncMemorySnapshotItem {
	const payload = { kind: "discovery", title: "New text", body_text: "body", visibility: "shared" };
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

const rows = (key: string) =>
	db.prepare("SELECT * FROM memory_items WHERE import_key = ? ORDER BY id").all(key) as Array<{
		title: string;
		active: number;
		rev: number;
		updated_at: string;
	}>;

const UNREADABLE: Array<[string, Record<string, unknown>]> = [
	["no revision", { clock_rev: undefined }],
	["a revision that is text", { clock_rev: "2" }],
	["a revision with a fraction", { clock_rev: 2.5 }],
	["a negative revision", { clock_rev: -1 }],
	["a revision above the largest safe number", { clock_rev: Number.MAX_SAFE_INTEGER + 1 }],
	["no time", { clock_updated_at: null }],
	["a time that is a number", { clock_updated_at: 1_767_312_000_000 }],
	["a time that isn't one", { clock_updated_at: "zzzz" }],
	["a month that doesn't exist", { clock_updated_at: "2026-13-01T00:00:00Z" }],
	["no writer", { clock_device_id: undefined }],
	["an empty writer", { clock_device_id: "" }],
	["a blank writer", { clock_device_id: " " }],
];

describe.each([
	["a replacing snapshot", applyBootstrapSnapshot],
	["a merged snapshot", mergeBootstrapSnapshot],
])("%s", (_name, apply) => {
	it.each(UNREADABLE)("leaves out an update with %s and applies the rest", (_case, changes) => {
		const items = [item("unknown", changes), item("removed", { op_type: "delete" }), item("valid")];

		expect(apply(db, PEER, items, RESET)).toMatchObject({ ok: true, applied: 2 });

		expect(rows("unknown")).toEqual([]);
		expect(rows("removed")).toMatchObject([{ active: 0 }]);
		expect(rows("valid")).toMatchObject([{ title: "New text", active: 1 }]);
		expect(getReplicationCursor(db, PEER, SPACE)[0]).toBe(RESET.baseline_cursor);
	});

	it("names each refused memory once for the device that sent it, also when it is sent again", () => {
		const page = [item("unknown", { clock_rev: -1 }), item("unknown", { clock_rev: -1 })];
		apply(db, PEER, [...page, item("valid")], RESET);
		apply(db, PEER, [...page, item("valid")], RESET);

		expect(listInboundScopeRejections(db)).toMatchObject([
			{
				entity_id: "unknown",
				peer_device_id: PEER,
				scope_id: SPACE,
				reason: "unreadable_version",
			},
		]);
	});

	it("keeps a limited number of names, each of limited length", () => {
		const page = (name: string) =>
			Array.from({ length: 300 }, (_, i) =>
				item(`${name}-${i}-${"x".repeat(500)}`, { clock_rev: -1 }),
			);
		apply(db, PEER, page("first"), { ...RESET, snapshot_id: "s".repeat(4096) });
		apply(db, PEER, page("second"), RESET);

		const names = db.prepare("SELECT op_id, entity_id FROM sync_scope_rejections").all() as Array<{
			op_id: string;
			entity_id: string;
		}>;
		expect(names).toHaveLength(200);
		const written = db.prepare("SELECT MAX(id) FROM sync_scope_rejections").pluck().get();
		expect(written).toBe(400);
		expect(names.every(({ entity_id }) => entity_id.startsWith("second-"))).toBe(true);
		expect(Math.max(...names.map((name) => name.op_id.length + name.entity_id.length))).toBe(208);
	});

	it.each([
		["a negative revision", { clock_rev: -1 }],
		["a time that isn't one", { clock_updated_at: "zzzz" }],
		["an empty writer", { clock_device_id: "" }],
	])("still applies a deletion with %s", (_case, changes) => {
		const deletion = item("absent", { op_type: "delete", ...changes });
		expect(apply(db, PEER, [deletion], RESET)).toMatchObject({ ok: true, applied: 1 });
		expect(listInboundScopeRejections(db)).toEqual([]);
		expect(rows("absent")).toMatchObject([{ active: 0 }]);
	});

	it("takes a readable update for the same memory in place of a refused one", () => {
		apply(db, PEER, [item("valid", { clock_rev: -1 }), item("valid")], RESET);
		expect(rows("valid")).toMatchObject([{ title: "New text", rev: 2 }]);
	});

	it("doesn't take a date without a time as later than a recorded deletion", () => {
		recordDeletion("valid");
		apply(db, PEER, [item("valid", { clock_updated_at: "2026-01-05" })], RESET);
		expect(rows("valid")).toEqual([]);
	});

	it.each([
		["the time JavaScript writes", { clock_updated_at: "2026-01-02T03:04:05.678Z" }],
		["a time without a fraction", { clock_updated_at: "2026-01-02T03:04:05Z" }],
		["the time Python wrote", { clock_updated_at: "2026-01-02T03:04:05.678901+00:00" }],
		["the time SQLite writes", { clock_updated_at: "2026-01-02 03:04:05" }],
		["a date from an imported file", { clock_updated_at: "2026-01-02" }],
		[
			"another time format from an imported file",
			{ clock_updated_at: "Fri, 02 Jan 2026 03:04:05 GMT" },
		],
		["revision 0", { clock_rev: 0 }],
		["the largest safe revision", { clock_rev: Number.MAX_SAFE_INTEGER }],
		["the writer that stands for an unknown device", { clock_device_id: "local" }],
	])("stores an update with %s", (_case, changes) => {
		const update = item("valid", changes);
		expect(apply(db, PEER, [update], RESET)).toMatchObject({ ok: true, applied: 1 });
		expect(rows("valid")).toMatchObject([
			{ active: 1, rev: update.clock_rev, updated_at: update.clock_updated_at },
		]);
	});
});

it("leaves the stored copy as it was when a merged snapshot has no readable update for it", () => {
	store("stored");
	const before = rows("stored");
	mergeBootstrapSnapshot(db, PEER, [item("stored", { clock_updated_at: "zzzz" })], RESET);
	expect(rows("stored")).toEqual(before);
});
