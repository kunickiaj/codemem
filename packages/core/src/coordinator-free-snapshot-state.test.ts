import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removePairingState } from "./pairing-removal.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const TABLES = ["coordinator_free_snapshot_progress", "coordinator_free_snapshot_receipts"];
let db: InstanceType<typeof Database>;

const peers = (table: string) =>
	db.prepare(`SELECT peer_device_id FROM ${table} ORDER BY peer_device_id`).pluck().all();

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	insertTestPeer(db, "removed");
	insertTestPeer(db, "kept");
});
afterEach(() => db.close());

it("deletes an unpaired device's leftover snapshot rows and keeps another's", () => {
	// Only an earlier codemem could create these tables, so a store may or may not have them.
	for (const table of TABLES)
		db.exec(`CREATE TABLE ${table} (peer_device_id TEXT NOT NULL);
			INSERT INTO ${table} VALUES ('removed'), ('kept');`);

	removePairingState(db, { localDeviceId: "local", reason: "local", deviceIds: ["removed"] });

	for (const table of TABLES) expect(peers(table)).toEqual(["kept"]);
});
