import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	approveAuthorKey,
	authorKeyState,
	earlierAuthorKeys,
	pinnedKey,
	recordFirstAuthorKey,
} from "./memory-author-keys.js";
import {
	type AuthorFixture,
	assign,
	confirm,
	fingerprintOf,
	keyOf,
	openAuthorStore,
	pair,
	replaceRow,
} from "./memory-author-test-fixtures.js";
import { confirmedOwnDevice } from "./own-device-grants.js";
import type { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const REPLACED = "ssh-ed25519 fixture-replaced-key";

let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	fixture = openAuthorStore();
	store = fixture.store;
});

afterEach(() => fixture.close());

const record = (device: string) =>
	store.db.transaction(() => recordFirstAuthorKey(store.db, device))();

const storedKeys = () =>
	store.db.prepare("SELECT device_id, fingerprint, source FROM memory_author_keys").all();

/** What removing a pairing keeps of its key. */
const keepEarlierKey = (device: string, key: string) =>
	store.db
		.prepare(`INSERT INTO memory_retirement_peer_trust(local_device_id, peer_device_id, public_key,
			pinned_fingerprint) VALUES ('desktop', ?, ?, ?)`)
		.run(device, key, fingerprintPublicKey(key));

describe("the first key a device writes with", () => {
	it("is recorded with who supplied it", () => {
		store.db
			.prepare(`UPDATE sync_peers SET explicit_pairing_fingerprint = NULL
				WHERE peer_device_id = 'mia'`)
			.run();
		record("mia");
		record("laptop");
		expect(storedKeys()).toEqual([
			{ device_id: "mia", fingerprint: fingerprintOf("mia"), source: "coordinator" },
			{ device_id: "laptop", fingerprint: fingerprintOf("laptop"), source: "paired" },
		]);
		expect(authorKeyState(store.db, "mia", fingerprintOf("mia"))).toBe("accepted");
	});

	it("isn't replaced by a later one, also after the pairing was removed", () => {
		record("mia");
		store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = 'mia'").run();
		pair(store, "mia", REPLACED);
		record("mia");
		expect(storedKeys()).toMatchObject([{ fingerprint: fingerprintOf("mia") }]);
		expect(authorKeyState(store.db, "mia", fingerprintPublicKey(REPLACED))).toBe("changed");
	});

	it("isn't recorded over an earlier key that was kept when a pairing was removed", () => {
		keepEarlierKey("mia", REPLACED);
		record("mia");
		expect(storedKeys()).toEqual([]);
		expect(authorKeyState(store.db, "mia", fingerprintOf("mia"))).toBe("changed");
	});

	it("isn't compared with an earlier key that doesn't fit its own fingerprint", () => {
		keepEarlierKey("mia", "another key");
		store.db.prepare("UPDATE memory_retirement_peer_trust SET pinned_fingerprint = 'x'").run();
		expect(authorKeyState(store.db, "mia", fingerprintOf("mia"))).toBe("first_contact");
		store.db.prepare("UPDATE memory_retirement_peer_trust SET local_device_id = 'before'").run();
		keepEarlierKey("mia", "a third key");
		expect(authorKeyState(store.db, "mia", fingerprintOf("mia"))).toBe("changed");
	});

	it("is recorded only inside a transaction", () => {
		expect(() => recordFirstAuthorKey(store.db, "mia")).toThrow(
			"memory_author_transaction_required",
		);
		expect(storedKeys()).toEqual([]);
	});

	it("is recorded when the key that was kept is the same", () => {
		keepEarlierKey("mia", keyOf("mia"));
		record("mia");
		expect(storedKeys()).toHaveLength(1);
	});
});

describe("approving a changed key", () => {
	const approval = {
		deviceId: "mia",
		shownEarlier: [fingerprintOf("mia")],
		shownFingerprint: fingerprintPublicKey(REPLACED),
	};

	it("accepts exactly the key that was shown, and later counts instead of the kept one", () => {
		record("mia");
		keepEarlierKey("mia", keyOf("mia"));
		pair(store, "mia", REPLACED);
		expect(approveAuthorKey(store.db, approval)).toBe(true);
		expect(storedKeys()).toEqual([
			{ device_id: "mia", fingerprint: approval.shownFingerprint, source: "approved" },
		]);
		expect(earlierAuthorKeys(store.db, "mia")).toEqual([approval.shownFingerprint]);
		pair(store, "mia");
		expect(authorKeyState(store.db, "mia", fingerprintOf("mia"))).toBe("changed");
	});

	it("does nothing when the key or the earlier key isn't the one that was shown", () => {
		record("mia");
		pair(store, "mia", "ssh-ed25519 a-third-key");
		expect(approveAuthorKey(store.db, approval)).toBe(false);
		pair(store, "mia", REPLACED);
		expect(approveAuthorKey(store.db, { ...approval, shownEarlier: ["other"] })).toBe(false);
		expect(storedKeys()).toMatchObject([{ fingerprint: fingerprintOf("mia") }]);
	});

	it("does nothing for a key that needs no approval", () => {
		record("mia");
		const shownFingerprint = fingerprintOf("mia");
		expect(approveAuthorKey(store.db, { ...approval, shownFingerprint })).toBe(false);
		expect(storedKeys()).toMatchObject([{ source: "paired" }]);
	});
});

describe("a person's confirmation of an own device", () => {
	const covers = () => confirmedOwnDevice(store.db, "laptop", store.actorId) !== null;
	const change = (sql: string) => store.db.prepare(sql).run();

	it("is needed even when the device is assigned to them", () => {
		expect(covers()).toBe(false);
		expect(confirm(store, "laptop")).toBe(true);
		expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).toEqual(
			pinnedKey(store.db, "laptop"),
		);
	});

	it("isn't stored for another person's device or another key than the one shown", () => {
		expect(confirm(store, "mia")).toBe(false);
		assign(store, "mia", "another-person");
		expect(confirm(store, "mia")).toBe(false);
		expect(confirm(store, "laptop", fingerprintOf("phone"))).toBe(false);
		expect(store.db.prepare("SELECT 1 FROM own_device_grants").all()).toEqual([]);
	});

	it.each([
		["the key", "UPDATE sync_peers SET public_key = 'x', pinned_fingerprint = 'y'"],
		["the pairing instance", "UPDATE sync_peers SET pairing_instance_id = 'another'"],
		["the assignment", "UPDATE identity_devices SET identity_id = 'another-person'"],
		["the assignment's status", "UPDATE identity_devices SET status = 'removed'"],
		["the assignment's version", "UPDATE identity_devices SET assignment_version = 9"],
	])("ends for good when %s changes, also if it changes back", (_what, sql) => {
		confirm(store, "laptop");
		const peers = store.db
			.prepare("SELECT * FROM sync_peers WHERE peer_device_id = 'laptop'")
			.get();
		change(sql);
		expect(covers()).toBe(false);
		store.db
			.prepare(`UPDATE sync_peers SET public_key = @public_key,
				pinned_fingerprint = @pinned_fingerprint, pairing_instance_id = @pairing_instance_id
				WHERE peer_device_id = 'laptop'`)
			.run(peers);
		change(`UPDATE identity_devices SET identity_id = '${store.actorId}', status = 'active'`);
		change("UPDATE identity_devices SET assignment_version = 0");
		expect(covers()).toBe(false);
		expect(confirm(store, "laptop")).toBe(true);
	});

	it.each([
		["sync_peers", "peer_device_id = 'laptop'", { pairing_instance_id: "another" }],
		["identity_devices", "device_id = 'laptop'", { assignment_version: 9 }],
	])("ends when a row of %s is replaced, also when that is undone", (table, where, changes) => {
		confirm(store, "laptop");
		const before = store.db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get() as object;
		expect(() =>
			store.db.transaction(() => {
				replaceRow(store, table, where);
				expect(covers()).toBe(false);
				throw new Error("rolled back");
			})(),
		).toThrow("rolled back");
		expect(covers()).toBe(true);
		replaceRow(store, table, where, changes);
		replaceRow(store, table, where, before);
		expect(covers()).toBe(false);
	});

	it.each(["DELETE FROM sync_peers", "DELETE FROM identity_devices"])("ends with %s", (sql) => {
		confirm(store, "laptop");
		change(sql);
		expect(store.db.prepare("SELECT 1 FROM own_device_grants").all()).toEqual([]);
		pair(store, "laptop");
		assign(store, "laptop");
		expect(covers()).toBe(false);
	});

	it("ends when this device switches to another Identity, also after it switches back", () => {
		confirm(store, "laptop");
		change(
			"CREATE TABLE IF NOT EXISTS local_identity_generation (id INTEGER, generation INTEGER, actor_id TEXT)",
		);
		change("INSERT INTO local_identity_generation VALUES (1, 1, 'another-person')");
		expect(covers()).toBe(false);
		expect(confirm(store, "laptop")).toBe(false);
		change(`UPDATE local_identity_generation SET generation = 2, actor_id = '${store.actorId}'`);
		expect(covers()).toBe(false);
		expect(confirm(store, "laptop")).toBe(true);
		expect(covers()).toBe(true);
	});

	it("doesn't count while the Identity is merged into another one", () => {
		confirm(store, "laptop");
		change("UPDATE actors SET merged_into_actor_id = 'another-person'");
		expect(covers()).toBe(false);
	});
});
