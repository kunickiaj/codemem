/* A push whose store another process keeps locked: it applies nothing and leaves a failure behind. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connect, type Database } from "./db.js";
import { writingPush } from "./push-transaction.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const PEER = "peer";
let directory: string;
let db: Database;
let other: Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-push-transaction-"));
	db = connect(join(directory, "store.sqlite"));
	initTestSchema(db);
	insertTestPeer(db, PEER);
	db.pragma("busy_timeout = 50");
	other = connect(join(directory, "store.sqlite"));
	other.exec("BEGIN IMMEDIATE");
});

afterEach(() => {
	vi.restoreAllMocks();
	other.close();
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

const write = vi.fn();
const push = () => writingPush(db, { peerDeviceId: PEER, selected: false }, write);
const failures = () =>
	db.prepare("SELECT peer_device_id, source, error_code FROM sync_transfer_observations").all();

it("records the failure when the store is free again by then", () => {
	const pragma = db.pragma.bind(db);
	// Recording stops waiting for locks first. The other process finishes just before that.
	vi.spyOn(db, "pragma").mockImplementation((...args) => {
		if (other.inTransaction) other.exec("COMMIT");
		return pragma(...args);
	});

	expect(push).toThrow("database is locked");

	expect(write).not.toHaveBeenCalled();
	expect(failures()).toEqual([
		{ peer_device_id: PEER, source: "inbound", error_code: "apply_failed" },
	]);
});

it("reports the lock without waiting for it again when the store is still locked", () => {
	const pragma = vi.spyOn(db, "pragma");

	expect(push).toThrow("database is locked");

	expect(write).not.toHaveBeenCalled();
	expect(pragma).toHaveBeenCalledWith("busy_timeout = 0");
	expect(db.pragma("busy_timeout", { simple: true })).toBe(50);
});
