import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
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
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { initTestSchema } from "./test-utils.js";

const scope = cacheScope({ kind: "managed_project" });
const authority = { coordinatorId: "server-a", groupId: "group-a" };
const START = new Date("2026-11-28T12:00:00Z");
const connections: CoreDatabase[] = [];
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START);
});
afterEach(() => {
	for (const db of connections.splice(0)) db.close();
	vi.useRealTimers();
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

const context = (db: CoreDatabase) => ({
	db,
	localDeviceId: "device-a",
	peerDeviceId: "device-b",
	localSigningPublicKey: CANONICAL_PUBLIC_KEY,
	authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
});

/** Whether this device would serve or request the scope with device-b now. */
const admits = (db: CoreDatabase) => parseSyncScopeRequest(scope.scope_id, true, context(db)).ok;

describe("a refresh whose answers are not bound to its request", () => {
	it("still refreshes a group from a coordinator that does not echo the nonce", async () => {
		const db = await store();
		expect(await refresh(db, { echo: "none", members: ["device-a"] })).toMatchObject({
			status: "refreshed",
		});
		expect(admits(db)).toBe(false);
	});

	it("is refused when the echo names another request", async () => {
		const db = await store();
		expect(await refresh(db, { echo: "other", members: ["device-a"] })).toMatchObject({
			status: "stale",
		});
		expect(admits(db)).toBe(true);
	});
});
