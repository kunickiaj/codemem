import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fromJson, toJson } from "./db.js";
import { hasPendingDedupKeyBackfill } from "./dedup-key-backfill.js";
import { backfillMemoryDedupKeys } from "./maintenance/dedup-keys.js";
import { buildMemoryDedupKey } from "./memory-dedup.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps } from "./sync-replication.js";
import { initTestSchema, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

const STAMP = "2026-01-01T00:00:00.000Z";
const TITLE = "Retry budget is per request";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => db.close());

function payload(deleted: boolean) {
	return toJson({
		title: TITLE,
		body_text: "body",
		kind: "discovery",
		visibility: "shared",
		workspace_id: "shared:default",
		workspace_kind: "shared",
		origin_device_id: "peer",
		project: "api",
		// The writer's session, so that ops of one session land in one here.
		session_id: 7,
		active: deleted ? 0 : 1,
		deleted_at: deleted ? STAMP : null,
	});
}

const version = (key: string, deleted: boolean) => ({
	entity_id: key,
	payload_json: payload(deleted),
	clock_rev: 1,
	clock_updated_at: STAMP,
	clock_device_id: "peer",
});

function applyOps(keys: Array<[string, "live" | "deleted"]>) {
	const ops: ReplicationOp[] = keys.map(([key, state]) => ({
		...version(key, state === "deleted"),
		op_id: `op-${key}`,
		entity_type: "memory_item",
		op_type: "upsert",
		device_id: "peer",
		created_at: STAMP,
		scope_id: null,
	}));
	const result = applyReplicationOps(db, ops, "local", undefined, pairedSender(db, "peer"));
	expect(result.errors).toEqual([]);
}

function applySnapshot(keys: Array<[string, "live" | "deleted"]>) {
	const items: SyncMemorySnapshotItem[] = keys.map(([key, state]) => ({
		...version(key, state === "deleted"),
		op_type: state === "deleted" ? "delete" : "upsert",
	}));
	const reset = {
		reset_required: true as const,
		reason: "boundary_mismatch" as const,
		scope_id: "space-a",
		generation: 1,
		snapshot_id: "snapshot",
		baseline_cursor: null,
		retained_floor_cursor: null,
	};
	const sender = pairedSnapshotSender(db, "local", "peer");
	const result = applyBootstrapSnapshot(db, "peer", items, reset, undefined, sender);
	expect(result.error).toBeUndefined();
}

const stored = () =>
	db
		.prepare("SELECT import_key, dedup_key, updated_at FROM memory_items ORDER BY import_key")
		.all();
const row = (key: string, dedupKey: string | null) => ({
	import_key: key,
	dedup_key: dedupKey,
	updated_at: STAMP,
});

describe.each([
	["an op", applyOps],
	["a snapshot", applySnapshot],
])("a memory received in %s", (_, receive) => {
	const key = buildMemoryDedupKey(TITLE);

	it("is stored with its dedup key, so the job has nothing to fill", () => {
		receive([["key:a", "live"]]);

		expect(stored()).toEqual([row("key:a", key)]);
		expect(hasPendingDedupKeyBackfill(db)).toBe(false);
	});

	it("gets no key while an active memory of its session holds it", () => {
		receive([
			["key:a", "live"],
			["key:b", "live"],
		]);

		expect(stored()).toEqual([row("key:a", key), row("key:b", null)]);
	});

	it("gets its key when it arrives deleted, whoever holds it", () => {
		receive([
			["key:a", "live"],
			["key:b", "deleted"],
		]);

		expect(stored()).toEqual([row("key:a", key), row("key:b", key)]);
	});
});

describe("a later version received in an op", () => {
	const OTHER = "Another title";
	const rename = (key: string, title: string) => {
		const op: ReplicationOp = {
			...version(key, false),
			payload_json: toJson({ ...fromJson(payload(false)), title }),
			clock_rev: 2,
			op_id: `rename-${key}`,
			entity_type: "memory_item",
			op_type: "upsert",
			device_id: "peer",
			created_at: STAMP,
			scope_id: null,
		};
		const sender = pairedSender(db, "peer");
		expect(applyReplicationOps(db, [op], "local", undefined, sender).errors).toEqual([]);
	};

	it("takes the new title's key and frees the old one", () => {
		applyOps([["key:a", "live"]]);
		rename("key:a", OTHER);
		applyOps([["key:b", "live"]]);

		expect(stored()).toEqual([
			row("key:a", buildMemoryDedupKey(OTHER)),
			row("key:b", buildMemoryDedupKey(TITLE)),
		]);
	});

	it("gets no key when another active memory holds the new title", () => {
		applyOps([["key:a", "live"]]);
		rename("key:a", OTHER);
		applyOps([["key:b", "live"]]);
		rename("key:b", OTHER);

		expect(stored()).toEqual([row("key:a", buildMemoryDedupKey(OTHER)), row("key:b", null)]);
	});
});

it("keeps the writer's time when the job fills a missing key", () => {
	applyOps([["key:a", "live"]]);
	db.exec("UPDATE memory_items SET dedup_key = NULL");

	expect(backfillMemoryDedupKeys(db).updated).toBe(1);

	expect(stored()).toEqual([row("key:a", buildMemoryDedupKey(TITLE))]);
});
