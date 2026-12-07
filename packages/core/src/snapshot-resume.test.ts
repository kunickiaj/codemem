import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	clearPeerSnapshotResume,
	clearSnapshotResume,
	readSnapshotResume,
	saveSnapshotResume,
} from "./snapshot-resume.js";
import { clearReplicationCursorLastApplied } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { SyncResetRequired } from "./types.js";

let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => {
	db.close();
});

const snapshot: SyncResetRequired = {
	reset_required: true,
	reason: "initial_bootstrap",
	generation: 3,
	snapshot_id: "snap-1",
	baseline_cursor: "2026-12-06T00:00:00Z|peer",
	retained_floor_cursor: null,
	scope_id: "oss",
};

it("resumes the same snapshot from its saved page", () => {
	saveSnapshotResume(db, "peer", snapshot, "key-200|1");
	expect(readSnapshotResume(db, "peer", snapshot)).toEqual({ pageToken: "key-200|1" });
	expect(readSnapshotResume(db, "other-peer", snapshot)).toBeNull();
	expect(readSnapshotResume(db, "peer", { ...snapshot, scope_id: "personal" })).toBeNull();
});

it.each([
	["generation", { generation: 4 }],
	["snapshot ID", { snapshot_id: "snap-2" }],
	["baseline", { baseline_cursor: null }],
] as const)("starts over and forgets the position when the peer's %s changes", (_, change) => {
	saveSnapshotResume(db, "peer", snapshot, "key-200|1");
	expect(readSnapshotResume(db, "peer", { ...snapshot, ...change })).toBeNull();
	expect(readSnapshotResume(db, "peer", snapshot)).toBeNull();
});

it("forgets the position once the merge finishes", () => {
	saveSnapshotResume(db, "peer", snapshot, "key-200|1");
	clearSnapshotResume(db, "peer", "oss");
	expect(readSnapshotResume(db, "peer", snapshot)).toBeNull();
});

it("forgets the position when the peer's sync position for the scope is reset", () => {
	saveSnapshotResume(db, "peer", snapshot, "key-200|1");
	clearReplicationCursorLastApplied(db, "peer", "oss");
	expect(readSnapshotResume(db, "peer", snapshot)).toBeNull();
});

it("forgets every position from an unpaired peer", () => {
	saveSnapshotResume(db, "peer", snapshot, "key-200|1");
	saveSnapshotResume(db, "peer", { ...snapshot, scope_id: "personal" }, "key-9|1");
	saveSnapshotResume(db, "other-peer", snapshot, "key-5|1");
	expect(clearPeerSnapshotResume(db, "peer")).toBe(2);
	expect(readSnapshotResume(db, "other-peer", snapshot)).toEqual({ pageToken: "key-5|1" });
});
