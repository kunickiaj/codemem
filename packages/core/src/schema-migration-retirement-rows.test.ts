import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applySchemaMigrations } from "./schema-migrations.js";
import { initTestSchema } from "./test-utils.js";

const rows = {
	memory_retirement_deliveries: `INSERT INTO memory_retirement_deliveries
		(control_id, peer_device_id, entity_id, source_device_id, retired_scope_id)
		VALUES ('control', 'peer', 'entity', 'source', 'old')`,
	memory_retirement_receipts: `INSERT INTO memory_retirement_receipts
		(control_id, source_device_id, received_at) VALUES ('control', 'source', 'now')`,
	memory_retirement_reset_receivers: `INSERT INTO memory_retirement_reset_receivers
		(reset_id, source_device_id, source_public_key, local_device_id, boundary)
		VALUES ('reset', 'source', 'key', 'local', '{}')`,
	memory_retirement_reset_manifests: `INSERT INTO memory_retirement_reset_manifests
		(reset_id, peer_device_id, source_device_id, boundary, controls_json)
		VALUES ('reset', 'peer', 'source', '{}', '[]')`,
};

let db: InstanceType<typeof Database>;

const recordedSteps = () =>
	db.prepare("SELECT id FROM schema_migrations ORDER BY id").pluck().all();

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	// A store that the previous release left, so the check has not run on it.
	db.prepare("DELETE FROM schema_migrations WHERE id >= 38").run();
});
afterEach(() => db.close());

it.each(Object.entries(rows))("stops the upgrade while %s holds a row", (table, insert) => {
	db.exec(insert);
	const before = recordedSteps();

	expect(() => applySchemaMigrations(db)).toThrow(
		`cannot handle (${table}). The upgrade stopped and deleted nothing.`,
	);
	expect(recordedSteps()).toEqual(before);
	expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(1);
});

it("upgrades a store that only keeps retired-memory rows and saved device keys", () => {
	db.exec(`INSERT INTO memory_scope_retirements(entity_id, source_device_id, retired_scope_id, retired_at)
		VALUES ('entity', 'source', 'old', 'now')`);
	db.exec(`INSERT INTO memory_retirement_peer_trust
		(local_device_id, peer_device_id, public_key, pinned_fingerprint)
		VALUES ('local', 'peer', 'key', 'fingerprint')`);

	expect(applySchemaMigrations(db)).toContain(38);
});
