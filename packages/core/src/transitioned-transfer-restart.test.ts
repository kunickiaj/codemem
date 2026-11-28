import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { Database as CoreDatabase } from "./db.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "./scope-serving-proof-store.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { initTestSchema } from "./test-utils.js";
import {
	forgetTransitionedTransferWindows,
	transitionedTransferAllowed,
} from "./transitioned-transfer-window.js";

const connections: CoreDatabase[] = [];
afterEach(() => {
	for (const db of connections.splice(0)) db.close();
});

/** A store whose group-a has transitioned, shared by device-a (this device) and device-b. */
async function transitionedStore(): Promise<CoreDatabase> {
	const db = new Database(":memory:");
	connections.push(db);
	initTestSchema(db);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES ('scope-a', 'A', 'managed_project', 'coordinator', 'server-a', 'group-a', 1, 'active',
		datetime('now'), datetime('now'))`).run();
	for (const device of ["device-a", "device-b"])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES ('scope-a', ?, 'member', 'active', 1, datetime('now'))`).run(device);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('device-a', ?, 'fp-a', datetime('now'))",
	).run(CANONICAL_PUBLIC_KEY);
	prepareScopeServingStore(
		db,
		{
			coordinatorId: "server-a",
			groupId: "group-a",
			generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
		},
		[],
	);
	return db;
}

it("pauses a transitioned group after a restart until this process's own refresh succeeds", async () => {
	const db = await transitionedStore();
	const admits = () =>
		parseSyncScopeRequest("scope-a", true, {
			db,
			localDeviceId: "device-a",
			peerDeviceId: "device-b",
			localSigningPublicKey: CANONICAL_PUBLIC_KEY,
			authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
			negotiatedCapability: "scoped",
		}).ok;
	await refreshTestScopeRows(db, {}, { now: new Date() });
	expect(admits()).toBe(true);

	// The refresh a moment ago is on record, but this process cannot show the time since.
	forgetTransitionedTransferWindows();
	expect(admits()).toBe(false);
	await refreshTestScopeRows(db, {}, { now: new Date() });
	expect(admits()).toBe(true);
});

it("needs current authorization for both this device and the peer while the window is open", async () => {
	const db = await transitionedStore();
	await refreshTestScopeRows(db, {}, { now: new Date() });
	const peer = (deviceId: string) => ({ deviceId, expectedPublicKey: CANONICAL_PUBLIC_KEY });
	expect(transitionedTransferAllowed(db, "scope-a", peer("device-b"))).toBe(true);
	expect(transitionedTransferAllowed(db, "scope-a", peer("device-c"))).toBe(false);
	db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = 'device-a'").run();
	expect(transitionedTransferAllowed(db, "scope-a", peer("device-b"))).toBe(false);
});
