import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { planCoordinatorDeviceGroupRead } from "./coordinator-device-group-read.js";
import { registerCoordinatorDeviceGroupTests } from "./coordinator-device-group-test-harness.js";

describe("SQLite coordinator device group fixture", () => {
	registerCoordinatorDeviceGroupTests(async (use) => {
		using db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
		// The native D1 suite uses the actual enrollment schema. This stand-in only seeds an unplaced device.
		db.exec(`CREATE TABLE enrolled_devices (
		 group_id TEXT NOT NULL, device_id TEXT NOT NULL, identity_id TEXT, public_key TEXT NOT NULL,
		 fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (group_id, device_id)
		)`);
		await use({
			write(sql, ...values) {
				return Promise.resolve().then(() => {
					db.prepare(sql).run(...values);
				});
			},
			readBatch(statements) {
				db.exec("PRAGMA query_only = ON; BEGIN");
				try {
					return Promise.resolve(
						statements.map(({ sql, values }) => ({ results: db.prepare(sql).all(...values) })),
					);
				} finally {
					db.exec("ROLLBACK; PRAGMA query_only = OFF");
				}
			},
		});
	});
});

const lookup = planCoordinatorDeviceGroupRead({ ownerIdentityId: "owner", deviceGroupId: "home" });
const row = {
	ownerIdentityId: "owner",
	deviceGroupId: "home",
	deviceId: "device",
	ownershipBindingId: "binding",
	keyFingerprint: "a0".repeat(32),
};
const empty = { ...row, deviceId: null, ownershipBindingId: null, keyFingerprint: null };

it.each([
	{ name: "no result", result: undefined },
	{ name: "failed read", result: { success: false, results: [] } },
	{ name: "wrong owner", result: { results: [{ ...row, ownerIdentityId: "other" }] } },
	{ name: "wrong group", result: { results: [{ ...row, deviceGroupId: "other" }] } },
	{ name: "duplicate pin", result: { results: [row, row] } },
	{ name: "partial pin", result: { results: [{ ...empty, keyFingerprint: row.keyFingerprint }] } },
	{ name: "mixed empty and populated rows", result: { results: [empty, row] } },
])("does not treat $name as an empty group", ({ result }) => {
	expect(lookup.decode(result)).toEqual({ kind: "unavailable" });
});
