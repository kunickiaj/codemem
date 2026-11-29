import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	revokeUnauthorizedCoordinatorPeerTrust,
	sharedManagedScopes,
} from "./coordinator-runtime.js";
import type { Database as CoreDatabase } from "./db.js";
import {
	refreshScopeMembershipCache,
	type ScopeMembershipCacheFetchers,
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
const START = new Date("2026-11-28T12:00:00Z");
const connections: CoreDatabase[] = [];
/** This process's monotonic clock, in milliseconds. */
let monotonic = 1_000_000;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START);
	monotonic = 1_000_000;
	vi.spyOn(performance, "now").mockImplementation(() => monotonic);
});
afterEach(() => {
	for (const db of connections.splice(0)) db.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Moves the wall clock and this process's monotonic clock forward together. */
function elapse(ms: number) {
	vi.setSystemTime(new Date(Date.now() + ms));
	monotonic += ms;
}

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
	await refresh(db);
	return db;
}

type Echo = "own" | "none" | "other";

/** A coordinator answering the refresh. `echo` is what it returns as the request nonce. */
function coordinator(
	members: string[],
	options: { echo?: Echo; offline?: boolean } = {},
): ScopeMembershipCacheFetchers {
	// The request is optional here only so the same test runs against code that predates it.
	const echo = (nonce: string | undefined) => {
		if (options.echo === "none") return {};
		return { request_nonce: options.echo === "other" ? "an-earlier-nonce" : nonce };
	};
	return {
		listScopes: async (_group, request) => {
			if (options.offline) throw new Error("offline");
			return { version: 1, items: [scope], ...echo(request?.nonce) };
		},
		getScopeSnapshot: async (_group, _scope, request) => ({
			...cacheWireSnapshot(
				scope,
				members.map((device) => cacheMember(scope, device)),
			),
			...echo(request?.nonce),
		}),
	};
}

function refresh(
	db: CoreDatabase,
	options: { echo?: Echo; offline?: boolean; members?: string[] } = {},
) {
	return refreshScopeMembershipCache(db, {
		...authority,
		groupIds: [authority.groupId],
		now: new Date(),
		fetchers: coordinator(options.members ?? ["device-a", "device-b"], options),
	});
}

function transition(db: CoreDatabase) {
	prepareScopeServingStore(
		db,
		{ ...authority, generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62" },
		[],
	);
}

const context = (db: CoreDatabase) => ({
	db,
	localDeviceId: "device-a",
	peerDeviceId: "device-b",
	localSigningPublicKey: CANONICAL_PUBLIC_KEY,
	authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
	negotiatedCapability: "scoped" as const,
});

/** Whether this device would serve or request the scope with device-b now. */
const admits = (db: CoreDatabase) => parseSyncScopeRequest(scope.scope_id, true, context(db)).ok;

const advertised = (db: CoreDatabase) =>
	listAuthorizedScopesForPeer(db, {
		localDeviceId: "device-a",
		peerDeviceId: "device-b",
		localSigningPublicKey: CANONICAL_PUBLIC_KEY,
		authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
	}).map((entry) => entry.scope_id);

describe("a transitioned group's transfer window", () => {
	it("opens for an hour after a refresh whose answers echo this process's nonce", async () => {
		const db = await store();
		transition(db);
		expect(await refresh(db)).toMatchObject({ status: "refreshed" });
		elapse(minutes(59));
		expect(admits(db)).toBe(true);
		elapse(minutes(2));
		expect(parseSyncScopeRequest(scope.scope_id, true, context(db))).toEqual({
			ok: false,
			reason: "transfer_paused",
		});
		expect(advertised(db)).not.toContain(scope.scope_id);
	});

	it("stays closed when the wall clock moves back after it closed", async () => {
		const db = await store();
		transition(db);
		await refresh(db);
		elapse(minutes(61));
		expect(admits(db)).toBe(false);
		// The last successful refresh now looks 30 minutes old by the wall clock.
		vi.setSystemTime(new Date(START.getTime() + minutes(30)));
		expect(admits(db)).toBe(false);
		expect(await refresh(db)).toMatchObject({ status: "refreshed" });
		expect(admits(db)).toBe(true);
	});

	it("is not renewed by a failed refresh", async () => {
		const db = await store();
		transition(db);
		await refresh(db);
		elapse(minutes(61));
		expect(await refresh(db, { offline: true })).toMatchObject({ status: "stale" });
		expect(admits(db)).toBe(false);
	});

	it("keeps local history readable while it is closed", async () => {
		const db = await store();
		transition(db);
		await refresh(db);
		elapse(minutes(120));
		expect(admits(db)).toBe(false);
		expect(
			resolveVisibleScopeIds(db, "device-a", { expectedPublicKey: CANONICAL_PUBLIC_KEY }),
		).toContain(scope.scope_id);
	});

	it("leaves groups that have not transitioned without a window", async () => {
		const db = await store();
		elapse(minutes(60 * 48));
		expect(admits(db)).toBe(true);
	});
});

describe("a refresh whose answers are not bound to its request", () => {
	it("cannot renew the window from a replayed answer from before a removal it has not seen", async () => {
		const db = await store();
		transition(db);
		expect(await refresh(db)).toMatchObject({ status: "refreshed" });
		elapse(minutes(61));
		// The coordinator has since removed device-b. A cache replays the earlier answer,
		// which still lists device-b and matches what this device holds.
		for (const echo of ["none", "other"] as const) {
			expect(await refresh(db, { echo })).toMatchObject({ status: "stale" });
			expect(admits(db)).toBe(false);
		}
	});

	it("does not renew the window or store members from a coordinator that does not echo the nonce", async () => {
		const db = await store();
		transition(db);
		await refresh(db);
		elapse(minutes(61));
		expect(
			await refresh(db, { echo: "none", members: ["device-a", "device-b", "device-c"] }),
		).toMatchObject({ status: "stale" });
		expect(admits(db)).toBe(false);
		expect(
			db
				.prepare("SELECT COUNT(*) FROM scope_memberships WHERE device_id = 'device-c'")
				.pluck()
				.get(),
		).toBe(0);
	});

	it("still refreshes a group that has not transitioned from such a coordinator", async () => {
		const db = await store();
		expect(await refresh(db, { echo: "none", members: ["device-a"] })).toMatchObject({
			status: "refreshed",
		});
		expect(admits(db)).toBe(false);
	});

	it("is refused for any group when the echo names another request", async () => {
		const db = await store();
		expect(await refresh(db, { echo: "other", members: ["device-a"] })).toMatchObject({
			status: "stale",
		});
		expect(admits(db)).toBe(true);
	});
});

describe("relay for a transitioned group", () => {
	async function paired(): Promise<CoreDatabase> {
		const db = await store();
		db.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at,
			trust_provenance, discovered_via_coordinator_id, discovered_via_group_id)
			VALUES ('device-b', ?, 'fp', datetime('now'), 'coordinator_policy', 'server-a', 'group-a')`).run(
			CANONICAL_PUBLIC_KEY,
		);
		transition(db);
		await refresh(db);
		return db;
	}
	const shared = (db: CoreDatabase) =>
		sharedManagedScopes(db, {
			localDeviceId: "device-a",
			peerDeviceId: "device-b",
			coordinatorId: "server-a",
			peerGroupIds: null,
			peerPublicKey: CANONICAL_PUBLIC_KEY,
		});

	it("keeps sharing the scope ten minutes after the last refresh", async () => {
		const db = await paired();
		elapse(minutes(10));
		expect(shared(db)).toEqual({
			scopes: [{ scopeId: scope.scope_id, groupId: "group-a" }],
			indeterminate: false,
		});
	});

	it("pauses once the window closes, and keeps the coordinator pairing", async () => {
		const db = await paired();
		elapse(minutes(61));
		expect(shared(db)).toEqual({ scopes: [], indeterminate: true });
		expect(revokeUnauthorizedCoordinatorPeerTrust(db, "device-a")).toBe(0);
		expect(db.prepare("SELECT peer_device_id FROM sync_peers").pluck().all()).toEqual(["device-b"]);
	});
});
