import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { planReplicationOpsAgePrune } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";

let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	db.prepare("DELETE FROM sync_device").run();
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('self', '', '', '')",
	).run();
});

afterEach(() => {
	db.close();
});

interface Entry {
	type: string;
	payload?: string;
	device?: string;
	createdAt?: string;
}

function write(entries: Entry[]): void {
	const insert = db.prepare(
		`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
		 clock_updated_at, clock_device_id, device_id, created_at)
		 VALUES (?, 'memory_item', 'memory', ?, ?, 1, '', ?, ?, ?)`,
	);
	entries.forEach(({ type, payload, device = "self", createdAt = "2026-01-01" }, index) => {
		insert.run(`op-${index}`, type, payload ?? null, device, device, createdAt);
	});
}

it("counts the deletions, cleanups and moves this device wrote before the cutoff", () => {
	write([
		{ type: "delete" },
		{ type: "delete" },
		{ type: "access_cleanup" },
		{ type: "reassign_scope", payload: '{"side":"old"}' },
		{ type: "reassign_scope", payload: '{"side":"new"}' },
		{ type: "reassign_scope", payload: "{" },
		{ type: "upsert" },
		{ type: "delete", device: "peer" },
		{ type: "delete", createdAt: new Date().toISOString() },
	]);

	expect(planReplicationOpsAgePrune(db, 30, 100)).toMatchObject({
		candidate_ops: 8,
		own_removals: { deletions: 2, access_cleanups: 1, moves: 1 },
	});
});
