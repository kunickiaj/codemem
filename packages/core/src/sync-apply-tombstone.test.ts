import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyReplicationOps } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => db.close());

function op(opType: "upsert" | "delete", rev: number): ReplicationOp {
	const at = `2026-11-28T12:0${rev}:00.000Z`;
	return {
		op_id: `${opType}-${rev}`,
		entity_type: "memory_item",
		entity_id: "key:unknown-here",
		op_type: opType,
		payload_json:
			opType === "upsert"
				? JSON.stringify({
						kind: "discovery",
						title: "Title",
						body_text: `Revision ${rev}`,
						visibility: "shared",
						scope_id: "scope-a",
					})
				: null,
		clock_rev: rev,
		clock_updated_at: at,
		clock_device_id: "peer-a",
		device_id: "peer-a",
		created_at: at,
		scope_id: "scope-a",
	};
}

function liveMemories(): unknown[] {
	return db
		.prepare("SELECT body_text, rev FROM memory_items WHERE active = 1 AND deleted_at IS NULL")
		.all();
}

it("does not recreate a memory from an upsert older than the delete that arrived first", () => {
	applyReplicationOps(db, [op("delete", 4)], "local");

	const result = applyReplicationOps(db, [op("upsert", 3)], "local");

	expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
	expect(liveMemories()).toEqual([]);
});

it("does not recreate it from an upsert with the delete's own clock", () => {
	const deletion = op("delete", 4);
	applyReplicationOps(db, [deletion], "local");

	applyReplicationOps(db, [{ ...op("upsert", 4), op_id: "upsert-same-clock" }], "local");

	expect(liveMemories()).toEqual([]);
});

it("creates the memory from an upsert newer than the delete", () => {
	applyReplicationOps(db, [op("delete", 4)], "local");

	const result = applyReplicationOps(db, [op("upsert", 5)], "local");

	expect(result).toMatchObject({ applied: 1, errors: [] });
	expect(liveMemories()).toEqual([{ body_text: "Revision 5", rev: 5 }]);
});
