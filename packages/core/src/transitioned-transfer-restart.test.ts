import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { Database as CoreDatabase } from "./db.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "./scope-serving-proof-store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { applyReplicationOps, holdPausedOps } from "./sync-replication.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { initTestSchema } from "./test-utils.js";
import {
	forgetTransitionedTransferWindows,
	transitionedTransferAllowed,
} from "./transitioned-transfer-window.js";
import type { ReplicationOp } from "./types.js";

// Counts admission checks without changing their answers.
const admissionChecks = vi.hoisted(() => ({ count: 0 }));
vi.mock("./scope-device-admission.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./scope-device-admission.js")>();
	return {
		...actual,
		isScopeDeviceAdmissionRefused: (
			...args: Parameters<typeof actual.isScopeDeviceAdmissionRefused>
		) => {
			admissionChecks.count += 1;
			return actual.isScopeDeviceAdmissionRefused(...args);
		},
	};
});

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

it("renews a transitioned group's window from a coordinator file read in this process", async () => {
	const root = mkdtempSync(join(tmpdir(), "transitioned-local-coordinator-"));
	try {
		const device = (name: string) => {
			const scratch = new Database(":memory:");
			try {
				initTestSchema(scratch);
				const keysDir = join(root, `${name}-keys`);
				const [deviceId, fingerprint] = ensureDeviceIdentity(scratch, { keysDir });
				return { deviceId, fingerprint, publicKey: loadPublicKey(keysDir) ?? "", keysDir };
			} finally {
				scratch.close();
			}
		};
		const db = new Database(":memory:");
		connections.push(db);
		initTestSchema(db);
		const keysDir = join(root, "local-keys");
		const [localId, localFingerprint] = ensureDeviceIdentity(db, { keysDir });
		const local = {
			deviceId: localId,
			fingerprint: localFingerprint,
			publicKey: loadPublicKey(keysDir) ?? "",
		};
		const peer = device("peer");
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, datetime('now'))",
		).run(peer.deviceId, peer.publicKey, peer.fingerprint);
		const coordinatorDbPath = join(root, "coordinator.sqlite");
		const coordinator = new BetterSqliteCoordinatorStore(coordinatorDbPath);
		try {
			await coordinator.createGroup("group-a");
			await coordinator.createScope({
				scopeId: "scope-local",
				label: "Local",
				kind: "managed_project",
				coordinatorId: "local",
				groupId: "group-a",
			});
			for (const member of [local, peer]) {
				await coordinator.enrollDevice("group-a", member);
				await coordinator.grantScopeMembership({
					effectId: `grant-${member.deviceId}`,
					scopeId: "scope-local",
					deviceId: member.deviceId,
				});
			}
		} finally {
			await coordinator.close();
		}
		const refresh = () =>
			refreshScopeMembershipCache(db, { groupIds: ["group-a"], coordinatorDbPath, keysDir });
		expect(await refresh()).toMatchObject({ status: "refreshed" });
		prepareScopeServingStore(
			db,
			{
				coordinatorId: "local",
				groupId: "group-a",
				generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
			},
			[],
		);
		forgetTransitionedTransferWindows();
		const allowed = () =>
			transitionedTransferAllowed(db, "scope-local", {
				deviceId: peer.deviceId,
				expectedPublicKey: peer.publicKey,
			});
		expect(allowed()).toBe(false);
		expect(await refresh()).toMatchObject({ status: "refreshed" });
		expect(allowed()).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("checks a pulled window's transitioned scope once, not once per op", async () => {
	const db = await transitionedStore();
	await refreshTestScopeRows(db, {}, { now: new Date() });
	const at = "2026-12-01T00:00:00.000Z";
	const ops = Array.from(
		{ length: 25 },
		(_, index): ReplicationOp => ({
			op_id: `pulled-${index}`,
			entity_type: "memory_item",
			entity_id: `key:pulled-${index}`,
			op_type: "upsert",
			payload_json: JSON.stringify({ scope_id: "scope-a", visibility: "shared" }),
			clock_rev: 1,
			clock_updated_at: at,
			clock_device_id: "device-b",
			device_id: "device-b",
			created_at: at,
			scope_id: "scope-a",
		}),
	);
	admissionChecks.count = 0;

	const held = holdPausedOps(
		db,
		{ ops, nextCursor: null, since: null },
		{
			deviceId: "device-b",
			expectedPublicKey: CANONICAL_PUBLIC_KEY,
		},
	);

	expect(held.held).toBe(0);
	expect(held.ops).toHaveLength(25);
	// This device and the peer are each checked once for the scope.
	expect(admissionChecks.count).toBeLessThanOrEqual(2);
});

it("checks a pushed batch's transitioned scope a fixed number of times, not once per op", async () => {
	const db = await transitionedStore();
	await refreshTestScopeRows(db, {}, { now: new Date() });
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES ('device-b', ?, ?, datetime('now'))",
	).run(CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY));
	const at = "2026-12-01T00:00:00.000Z";
	const ops = Array.from(
		{ length: 25 },
		(_, index): ReplicationOp => ({
			op_id: `pushed-${index}`,
			entity_type: "memory_item",
			entity_id: `key:pushed-${index}`,
			op_type: "upsert",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: `pushed ${index}`,
				body_text: "body",
				scope_id: "scope-a",
				visibility: "shared",
			}),
			clock_rev: 1,
			clock_updated_at: at,
			clock_device_id: "device-b",
			device_id: "device-b",
			created_at: at,
			scope_id: "scope-a",
		}),
	);
	admissionChecks.count = 0;

	const result = applyReplicationOps(db, ops, "device-a", undefined, {
		inboundScopeValidation: { peerDeviceId: "device-b" },
	});

	expect(result.rejected).toBe(0);
	// The shared decision looks at the window once more than the gate did by itself.
	expect(admissionChecks.count).toBeLessThanOrEqual(7);
});
