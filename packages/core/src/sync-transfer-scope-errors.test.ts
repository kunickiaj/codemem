import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removePairingState } from "./pairing-removal.js";
import { createRelayScopeRotation } from "./relay-peer-reachability.js";
import { runSyncPass } from "./sync-orchestration.js";
import { readPeerSyncActivity, recordSyncTransferObservation } from "./sync-transfer-activity.js";
import { completeScopePull, dropUnsharedScopeErrors } from "./sync-transfer-scope-settle.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const PEER = "peer";
let directory: string;
let db: Database.Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-scope-errors-"));
	db = new Database(join(directory, "mem.sqlite"));
	initTestSchema(db);
	insertTestPeer(db, PEER);
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

const receiveError = (target = db) =>
	readPeerSyncActivity(target, [PEER]).get(PEER)?.receive.errorCode;

/** What the channel pass records when a pull of a Space fails, or "" for no known Space. */
const fail = (scopeId: string, options: { pairingInstanceId?: string } = {}) =>
	recordSyncTransferObservation(db, PEER, "receive", {
		errorCode: "apply_failed",
		scopeId,
		...options,
	});

/** What the channel pass records when a pull of a Space completes. */
function complete(scopeId: string, servedScopeIds = ["a", "b"]) {
	recordSyncTransferObservation(db, PEER, "receive", { preserveScopedError: true });
	completeScopePull(db, { peerDeviceId: PEER, scopeId, servedScopeIds });
}

/** An error stored by a version that kept no Space. */
function olderError(target = db) {
	recordSyncTransferObservation(target, PEER, "receive", { errorCode: "scope_rejected" });
}

const rowCount = () => db.prepare("SELECT COUNT(*) FROM sync_transfer_scope_pulls").pluck().get();

function revoke(scopeId: string, status = "revoked", epoch = 1) {
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
		status, created_at, updated_at) VALUES (?, ?, 'team', 'coordinator', ?, 'active', 'now', 'now')`,
	).run(scopeId, scopeId, epoch);
	db.prepare(
		`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		VALUES (?, ?, 'member', ?, 1, 'now')`,
	).run(scopeId, PEER, status);
}

it("keeps a Space's error while another completes, and clears it when its own does", () => {
	fail("a");
	complete("b");
	expect(receiveError()).toBe("apply_failed");

	complete("a");
	expect(receiveError()).toBeNull();
	expect(rowCount()).toBe(0);
});

it("waits for each failed Space", () => {
	fail("a");
	fail("b");
	complete("a");
	expect(receiveError()).toBe("apply_failed");
	complete("b");
	expect(receiveError()).toBeNull();
});

it("clears an older error once the relay rotation has completed every Space it serves", () => {
	olderError();
	const rotate = createRelayScopeRotation();
	const served = ["a", "b", "c"].map((scopeId) => ({ scopeId, groupId: "group" }));
	const pass = () =>
		complete(
			rotate(PEER, served)?.scopeId ?? "",
			served.map(({ scopeId }) => scopeId),
		);

	pass();
	pass();
	expect(receiveError()).toBe("scope_rejected");
	pass();
	expect(receiveError()).toBeNull();
});

it("doesn't count a Space completed before an error with no known Space", () => {
	fail("a");
	complete("b");
	fail("");
	complete("a");
	expect(receiveError()).toBe("apply_failed");
	complete("b");
	expect(receiveError()).toBeNull();
});

it("keeps an older error that a newer known one overwrote until every Space completed", () => {
	olderError();
	fail("a");
	complete("a");
	expect(receiveError()).not.toBeNull();
	complete("b");
	expect(receiveError()).toBeNull();
});

it("keeps a known error of a Space the relay doesn't serve until a direct exchange", () => {
	fail("direct-only");
	complete("a");
	complete("b");
	expect(receiveError()).toBe("apply_failed");

	recordSyncTransferObservation(db, PEER, "receive", {});
	expect(receiveError()).toBeNull();
	expect(rowCount()).toBe(0);
});

it.each(["revoked", "active"])("treats a Space with a %s membership accordingly", (status) => {
	fail("a");
	revoke("a", status);
	complete("b", ["b"]);
	expect(receiveError()).toBe(status === "revoked" ? null : "apply_failed");
});

it("drops an unshared Space's error for a device with no Space left on the relay", () => {
	fail("a");
	dropUnsharedScopeErrors(db, PEER);
	// No record says the sharing ended, so the error stays.
	expect(receiveError()).toBe("apply_failed");

	revoke("a");
	dropUnsharedScopeErrors(db, PEER);
	expect(receiveError()).toBeNull();
	expect(rowCount()).toBe(0);
});

it("leaves errors from the other device's sends alone", () => {
	recordSyncTransferObservation(db, PEER, "receive", {
		errorCode: "scope_rejected",
		source: "inbound",
	});
	complete("a", ["a"]);
	expect(receiveError()).toBe("scope_rejected");
});

it("deletes a device's rows when it is removed", () => {
	fail("a");
	removePairingState(db, { reason: "local", deviceIds: [PEER], localDeviceId: "local" });
	expect(rowCount()).toBe(0);
});

it("drops an earlier pairing's rows, also when the key was replaced in place", () => {
	fail("a");
	db.prepare("UPDATE sync_peers SET pinned_fingerprint = 'replaced'").run();
	complete("b", ["b"]);
	// The stored error stays, now with no known Space, until every served Space completed.
	expect(receiveError()).toBeNull();
	expect(rowCount()).toBe(0);
});

it("writes nothing for a pass that outlived its pairing", () => {
	const pairingInstanceId = db
		.prepare("SELECT pairing_instance_id FROM sync_peers")
		.pluck()
		.get() as string;
	db.prepare("DELETE FROM sync_peers").run();
	insertTestPeer(db, PEER);

	fail("a", { pairingInstanceId });
	completeScopePull(db, {
		peerDeviceId: PEER,
		scopeId: "a",
		servedScopeIds: ["a"],
		pairingInstanceId,
	});

	expect(rowCount()).toBe(0);
	expect(receiveError()).toBe("apply_failed");
});

it("creates its table beside an older version with the database open", () => {
	const older = new Database(join(directory, "mem.sqlite"));
	try {
		const statement = older.prepare("SELECT COUNT(*) FROM sync_peers").pluck();
		statement.get();
		olderError(older);

		complete("a", ["a", "b"]);

		expect(statement.get()).toBe(1);
		olderError(older);
		complete("b", ["a", "b"]);
		complete("a", ["a", "b"]);
		expect(receiveError(older)).toBeNull();
	} finally {
		older.close();
	}
});

it("never fails a sync when its table can't be written", () => {
	db.exec(`DROP TABLE sync_transfer_scope_pulls;
		CREATE TABLE sync_transfer_scope_pulls (unexpected TEXT)`);
	expect(() => fail("a")).not.toThrow();
	expect(() => db.transaction(() => fail("a"))()).not.toThrow();
	expect(() => complete("a")).not.toThrow();
	expect(() => dropUnsharedScopeErrors(db, PEER)).not.toThrow();
	expect(() => recordSyncTransferObservation(db, PEER, "receive", {})).not.toThrow();
	expect(receiveError()).toBeNull();
});

it("keeps the error of a Space whose revocation is from an older epoch", () => {
	fail("a");
	revoke("a", "revoked", 2);
	complete("b", ["b"]);
	expect(receiveError()).toBe("apply_failed");
});

it("keeps an error whose Space couldn't be written until every Space completed", () => {
	fail("a");
	db.exec(`CREATE TRIGGER refuse_b BEFORE INSERT ON sync_transfer_scope_pulls
		WHEN NEW.scope_id = 'b' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
	fail("b");
	db.exec("DROP TRIGGER refuse_b");

	complete("a");
	expect(receiveError()).toBe("apply_failed");
	complete("b");
	expect(receiveError()).toBeNull();
});

it("removes a device also when the table can't be written", () => {
	db.exec(`DROP TABLE sync_transfer_scope_pulls;
		CREATE TABLE sync_transfer_scope_pulls (unexpected TEXT)`);
	removePairingState(db, { reason: "local", deviceIds: [PEER], localDeviceId: "local" });
	expect(db.prepare("SELECT COUNT(*) FROM sync_peers").pluck().get()).toBe(0);
});

it("drops an unshared Space's error on a pass with no relay route", async () => {
	fail("a");
	revoke("a");
	await runSyncPass(db, PEER, { keysDir: directory });
	expect(rowCount()).toBe(0);
});

it("restores the Space of an unwritten error, also when the relay doesn't serve it", () => {
	fail("a");
	db.exec(`CREATE TRIGGER refuse_b BEFORE INSERT ON sync_transfer_scope_pulls
		WHEN NEW.scope_id = 'b' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
	fail("b");
	db.exec("DROP TRIGGER refuse_b");

	complete("a", ["a"]);
	expect(receiveError()).toBe("apply_failed");
});

it("leaves everything when deleting the rows rolls back a removal", () => {
	fail("a");
	db.prepare("INSERT INTO replication_cursors(peer_device_id, updated_at) VALUES (?, 'now')").run(
		PEER,
	);
	db.exec(`CREATE TRIGGER undo BEFORE DELETE ON sync_transfer_scope_pulls
		BEGIN SELECT RAISE(ROLLBACK, 'undone'); END`);

	expect(() =>
		removePairingState(db, { reason: "local", deviceIds: [PEER], localDeviceId: "local" }),
	).toThrow();

	for (const table of ["sync_peers", "replication_cursors"])
		expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(1);
});

it("creates the table when the store opens, without keeping earlier releases out", () => {
	expect(rowCount()).toBe(0);
	expect(
		db
			.prepare("SELECT blocks_older_releases FROM schema_migrations WHERE name = ?")
			.pluck()
			.get("sync_transfer_scope_pulls"),
	).toBe(0);
});

it("forgets an unwritten error once a full exchange has retried everything", () => {
	db.exec(`CREATE TRIGGER refuse_b BEFORE INSERT ON sync_transfer_scope_pulls
		WHEN NEW.scope_id = 'b' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
	fail("b");
	db.exec("DROP TRIGGER refuse_b");
	recordSyncTransferObservation(db, PEER, "receive");

	fail("a");
	complete("a", ["a"]);
	expect(receiveError()).toBeNull();
});
