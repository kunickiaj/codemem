import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	revokeUnauthorizedCoordinatorPeerTrust,
	sharedManagedScopes,
} from "./coordinator-runtime.js";
import type { Database as CoreDatabase } from "./db.js";
import {
	getEffectiveCachedScopeAuthorization,
	refreshScopeMembershipCache,
	TRANSITIONED_PROOF_OFFLINE_VALIDITY_MS,
	upsertCachedScopeMemberships,
} from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
} from "./scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "./scope-serving-proof-store.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import { listAuthorizedScopesForPeer, parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { initTestSchema } from "./test-utils.js";

const scope = cacheScope({ kind: "managed_project" });
const authority = { coordinatorId: "server-a", groupId: "group-a" };
const minutes = (count: number) => count * 60_000;
const connections: CoreDatabase[] = [];
afterEach(() => {
	for (const db of connections.splice(0)) db.close();
});

/** device-a (this device) and device-b share one coordinator scope with retained proofs. */
async function store(): Promise<CoreDatabase> {
	const db = new Database(":memory:");
	connections.push(db);
	initTestSchema(db);
	db.prepare(`INSERT INTO replication_scopes
		(scope_id, label, kind, authority_type, coordinator_id, group_id,
		manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at)
		VALUES (@scope_id, @label, @kind, @authority_type, @coordinator_id, @group_id,
		@manifest_issuer_device_id, @membership_epoch, @manifest_hash, @status, @created_at, @updated_at)`).run(
		scope,
	);
	upsertCachedScopeMemberships(db, [
		cacheMember(scope, "device-a"),
		cacheMember(scope, "device-b"),
	]);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('device-a', ?, 'fp-a', datetime('now'))",
	).run(CANONICAL_PUBLIC_KEY);
	await refreshAt(db, new Date());
	return db;
}

function refreshAt(db: CoreDatabase, now: Date, options: { offline?: boolean } = {}) {
	const snapshot = cacheWireSnapshot(scope, [
		cacheMember(scope, "device-a"),
		cacheMember(scope, "device-b"),
	]);
	return refreshScopeMembershipCache(db, {
		...authority,
		groupIds: [authority.groupId],
		now,
		fetchers: {
			listScopes: async () => {
				if (options.offline) throw new Error("offline");
				return { version: 1, items: [scope] };
			},
			getScopeSnapshot: async () => snapshot,
		},
	});
}

/** The device-local transition step, then the first refresh that restores proofs. */
async function transition(db: CoreDatabase, refreshedAt: Date) {
	prepareScopeServingStore(
		db,
		{ ...authority, generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62" },
		[],
	);
	await refreshAt(db, refreshedAt);
}

function transfer(db: CoreDatabase, now = new Date()) {
	return getEffectiveCachedScopeAuthorization(db, {
		deviceId: "device-b",
		scopeId: scope.scope_id,
		expectedPublicKey: CANONICAL_PUBLIC_KEY,
		now,
	});
}

describe("transitioned group proof freshness", () => {
	it("keeps the offline window at one hour", () => {
		expect(TRANSITIONED_PROOF_OFFLINE_VALIDITY_MS).toBe(3_600_000);
	});

	it("authorizes transfers for an hour after the last successful refresh, then pauses them", async () => {
		const db = await store();
		await transition(db, new Date(Date.now() - minutes(59)));
		expect(transfer(db)).toMatchObject({ authorized: true, keyId: EXPECTED_KEY_ID });

		await refreshAt(db, new Date(Date.now() - minutes(61)));
		const paused = transfer(db);
		expect(paused).toMatchObject({
			authorized: false,
			state: "not_authorized",
			keyId: null,
			transferPaused: true,
		});
	});

	it("keeps local history readable after the window ends", async () => {
		const db = await store();
		await transition(db, new Date(Date.now() - minutes(120)));
		expect(transfer(db).transferPaused).toBe(true);
		expect(
			resolveVisibleScopeIds(db, "device-a", { expectedPublicKey: CANONICAL_PUBLIC_KEY }),
		).toContain(scope.scope_id);
	});

	it("does not let a failed refresh extend the window, and resumes after a successful one", async () => {
		const db = await store();
		await transition(db, new Date(Date.now() - minutes(61)));
		expect(await refreshAt(db, new Date(), { offline: true })).toMatchObject({ status: "stale" });
		expect(transfer(db).transferPaused).toBe(true);
		expect(await refreshAt(db, new Date())).toMatchObject({ status: "refreshed" });
		expect(transfer(db)).toMatchObject({ authorized: true, keyId: EXPECTED_KEY_ID });
	});

	it("does not count a refresh time in the future as fresh", async () => {
		const db = await store();
		await transition(db, new Date(Date.now() + minutes(5)));
		expect(transfer(db).transferPaused).toBe(true);
	});

	it("leaves groups that have not transitioned without an expiry", async () => {
		const db = await store();
		await refreshAt(db, new Date(Date.now() - minutes(60 * 48)));
		expect(transfer(db)).toMatchObject({ authorized: true, keyId: EXPECTED_KEY_ID });
	});
});

describe("transfer paths for a transitioned group whose proofs expired", () => {
	async function transitioned(): Promise<CoreDatabase> {
		const db = await store();
		await transition(db, new Date(Date.now() - minutes(59)));
		return db;
	}
	const expire = (db: CoreDatabase) => refreshAt(db, new Date(Date.now() - minutes(61)));
	const context = (db: CoreDatabase) => ({
		db,
		localDeviceId: "device-a",
		peerDeviceId: "device-b",
		localSigningPublicKey: CANONICAL_PUBLIC_KEY,
		authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
		negotiatedCapability: "scoped" as const,
	});

	it("refuses a requested scope and stops advertising it on direct sync", async () => {
		const db = await transitioned();
		const advertised = () =>
			listAuthorizedScopesForPeer(db, {
				localDeviceId: "device-a",
				peerDeviceId: "device-b",
				localSigningPublicKey: CANONICAL_PUBLIC_KEY,
				authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
			}).map((entry) => entry.scope_id);
		expect(parseSyncScopeRequest(scope.scope_id, true, context(db))).toMatchObject({ ok: true });
		expect(advertised()).toContain(scope.scope_id);
		await expire(db);
		expect(parseSyncScopeRequest(scope.scope_id, true, context(db))).toMatchObject({ ok: false });
		expect(advertised()).not.toContain(scope.scope_id);
	});

	it("gives relay no shared scope, and keeps the coordinator pairing", async () => {
		const db = await transitioned();
		db.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at,
			trust_provenance, discovered_via_coordinator_id, discovered_via_group_id)
			VALUES ('device-b', ?, 'fp', datetime('now'), 'coordinator_policy', 'server-a', 'group-a')`).run(
			CANONICAL_PUBLIC_KEY,
		);
		const shared = () =>
			sharedManagedScopes(db, {
				localDeviceId: "device-a",
				peerDeviceId: "device-b",
				coordinatorId: "server-a",
				peerGroupIds: null,
				peerPublicKey: CANONICAL_PUBLIC_KEY,
			});
		// Relay authorization also requires the one-minute freshness of the cache.
		await refreshAt(db, new Date());
		expect(shared().scopes.map((entry) => entry.scopeId)).toEqual([scope.scope_id]);
		await expire(db);
		expect(shared()).toEqual({ scopes: [], indeterminate: true });
		expect(revokeUnauthorizedCoordinatorPeerTrust(db, "device-a")).toBe(0);
		expect(db.prepare("SELECT peer_device_id FROM sync_peers").pluck().all()).toEqual(["device-b"]);
	});
});
