import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { tableExists } from "./schema-lookups.js";
import { SecretScanner } from "./secret-scanner.js";
import { applyReplicationOps } from "./sync-replication.js";
import { initTestSchemaWithPeers, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const AT = "2026-01-01T00:00:00Z";

const arriving = (n: number): ReplicationOp => ({
	op_id: `op-${n}`,
	entity_type: "memory_item",
	entity_id: `key:${n}`,
	op_type: "upsert",
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "Remote memory",
		body_text: "Remote body",
		active: 1,
		created_at: AT,
		updated_at: AT,
		origin_device_id: "dev-remote",
	}),
	clock_rev: 1,
	clock_updated_at: AT,
	clock_device_id: "dev-remote",
	device_id: "dev-remote",
	created_at: AT,
	scope_id: "work-scope",
});

it("asks whether a table exists once per apply, however many changes it holds", () => {
	const db = new Database(":memory:");
	initTestSchemaWithPeers(db, ["dev-remote"]);
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
		 status, created_at, updated_at) VALUES ('work-scope', 'Work', 'team', 'local', 1, 'active', ?, ?)`,
	).run(AT, AT);
	for (const device of ["dev-local", "dev-remote"])
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES ('work-scope', ?, 'member', 'active', 1, ?)`,
		).run(device, AT);
	// Every statement shares this prototype, also the ones compiled before this test.
	const get = vi.spyOn(Object.getPrototypeOf(db.prepare("SELECT 1")), "get");
	// The scanner runs inside the apply for each change, so it can ask a question each time.
	const scanner = new SecretScanner();
	const scan = scanner.scan.bind(scanner);
	const scans = vi.spyOn(scanner, "scan").mockImplementation((text) => {
		tableExists(db, "probe");
		return scan(text);
	});

	const sender = pairedSender(db, "dev-remote");
	// A store's first apply still sets up tables, and keeps no answers once it has.
	applyReplicationOps(db, [arriving(0)], "dev-local", scanner, sender);
	get.mockClear();
	scans.mockClear();

	const result = applyReplicationOps(db, [1, 2, 3].map(arriving), "dev-local", scanner, sender);
	const asked = get.mock.calls.filter(([table]) => table === "probe").length;
	get.mockRestore();
	db.close();

	expect(result.applied).toBe(3);
	expect(scans.mock.calls.length).toBeGreaterThan(1);
	expect(asked).toBe(1);
});
