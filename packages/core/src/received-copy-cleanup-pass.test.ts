import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce, syncScopedPeerPull } from "./sync-pass.js";
import * as replication from "./sync-replication.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import * as vectorMigration from "./vector-migration.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/* When a pass deletes received copies in a Space that this device lost access to. */

const LOCAL = "device-local";
const PEER = "device-peer";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const SHARED = "space-shared";
const LOST = "space-lost";
const KEYS_DIR = "/nonexistent/fixture-keys";
const ADDRESS = "http://peer.example.test:47337";
const T = "2026-01-01T00:00:00Z";
const BASELINE = `${T}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "snapshot-1",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};
const SCOPE = {
	scope_id: SHARED,
	label: SHARED,
	authority_type: "coordinator",
	membership_epoch: 1,
	sync_reset: { ...BOUNDARY, scope_id: SHARED },
};
const CHANGE: ReplicationOp = {
	op_id: "op-1",
	entity_type: "memory_item",
	entity_id: "new-memory",
	op_type: "upsert",
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "New memory",
		body_text: "Peer content",
		visibility: "shared",
		scope_id: SHARED,
		origin_device_id: PEER,
	}),
	clock_rev: 1,
	clock_updated_at: T,
	clock_device_id: PEER,
	device_id: PEER,
	created_at: "2026-01-02T00:00:00Z",
	scope_id: SHARED,
};

/** Which stream of the peer carries the change. */
type Path = "scoped" | "default";

let db: InstanceType<typeof Database>;
/** The copy in the Space whose access ends. */
let copyId: number;
/** Every request to the peer, and whether the copy was still stored then. */
let requests: Array<[string, boolean]>;

function grant(scopeId: string) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		T,
		T,
	);
	for (const deviceId of [LOCAL, PEER])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, deviceId, T);
}

const loseAccess = () =>
	db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?")
		.run(LOST, LOCAL);

const isStored = () =>
	db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(copyId) !== undefined;

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp-local', ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, T);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(PEER, CANONICAL_PUBLIC_KEY, FINGERPRINT, T);
	grant(SHARED);
	grant(LOST);
	for (const scopeId of [undefined, SHARED])
		replication.setReplicationCursor(
			db,
			PEER,
			{ lastApplied: BASELINE, lastAcked: BASELINE },
			scopeId,
		);
	await refreshTestScopeRows(db, {}, { now: new Date() });
	copyId = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, metadata_json, origin_device_id, scope_id, visibility)
				VALUES (?, 'discovery', 'Received', 'Body', ?, ?, 'received', 1, 1, '{}', ?, ?, 'shared')`)
			.run(insertTestSession(db), T, T, PEER, LOST).lastInsertRowid,
	);
	requests = [];
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

const statusReply = (path: Path) => ({
	fingerprint: FINGERPRINT,
	protocol_version: "2",
	sync_capability: "scoped",
	sync_reset: { ...BOUNDARY, scope_id: null },
	authorized_scopes: path === "scoped" ? [SCOPE] : [],
});

const page = (scopeId: string | null, change?: ReplicationOp) => ({
	...BOUNDARY,
	scope_id: scopeId,
	reset_required: false,
	skipped: 0,
	ops: change ? [change] : [],
	next_cursor: change ? `${change.created_at}|${change.op_id}` : null,
});

const streamName = (scopeId: string | null) => scopeId ?? "default";

/** The peer's device. `whileAnswering` runs during the pull that brings the change. */
function peer(path: Path, whileAnswering = () => {}): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		const isStatus = pathname === "/v1/status";
		const scopeId = searchParams.get("scope_id");
		requests.push([isStatus ? "status" : `${method} ${streamName(scopeId)}`, isStored()]);
		if (isStatus) return [200, statusReply(path)];
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		if (scopeId !== (path === "scoped" ? SHARED : null)) return [200, page(scopeId)];
		whileAnswering();
		return [200, page(scopeId, CHANGE)];
	};
}

const pass = (requestExecutor: RequestJsonExecutor) =>
	syncOnce(db, PEER, [ADDRESS], {
		requestExecutor,
		scanner: new SecretScanner(),
		keysDir: KEYS_DIR,
	});

it("deletes the copies after the peer has answered and before anything is read", async () => {
	loseAccess();

	expect(await pass(peer("scoped"))).toMatchObject({ ok: true });

	expect(requests[0]).toEqual(["status", true]);
	expect(requests.length).toBeGreaterThan(2);
	expect(requests.slice(1).filter(([, stored]) => stored)).toEqual([]);
});

it("keeps the copies when another device answers", async () => {
	loseAccess();

	const result = await pass(async () => [200, { fingerprint: "another key" }]);

	expect(result.ok).toBe(false);
	expect(isStored()).toBe(true);
});

describe.each<Path>(["scoped", "default"])("access that ends during the %s pull", (path) => {
	it("deletes the copies before the next request", async () => {
		expect(await pass(peer(path, loseAccess))).toMatchObject({ ok: true });

		const read = requests.findIndex(
			([name]) => name === `GET ${path === "scoped" ? SHARED : "default"}`,
		);
		expect(requests[read]?.[1]).toBe(true);
		const after = requests.slice(read + 1);
		expect(after.filter(([, stored]) => stored)).toEqual([]);
		// The default pull is always followed by the push.
		if (path === "default") expect(after).not.toEqual([]);
		expect(isStored()).toBe(false);
	});

	it("updates the search index for the copies and the change together", async () => {
		const queue = vi.spyOn(vectorMigration, "queueVectorBackfillForIncrementalSync");

		await pass(peer(path, loseAccess));

		const added = db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(CHANGE.entity_id);
		expect(queue).toHaveBeenCalledWith(db, {
			upsertMemoryIds: [added],
			deleteMemoryIds: [copyId],
		});
	});

	it("asks for the peer's copies only, each time with the same limits", async () => {
		const reconcile = vi.spyOn(replication, "reconcileStalePeerReceivedRows");

		await pass(peer(path));

		expect(reconcile.mock.calls.length).toBeGreaterThan(1);
		for (const [, options] of reconcile.mock.calls)
			expect(options).toEqual({
				localDeviceId: LOCAL,
				peerDeviceId: PEER,
				keysDir: KEYS_DIR,
				onlyDeletableScopes: true,
				excludedScopeIds: undefined,
			});
	});
});

it.each([
	["deletes the copies after a pull of another Space", undefined, false],
	["keeps them when their Space is a selected source", new Set([LOST]), true],
])("%s", async (_what, legacySourceOpsScopeIds, stored) => {
	const result = await syncScopedPeerPull(db, {
		peerDeviceId: PEER,
		deviceId: LOCAL,
		baseUrl: ADDRESS,
		scope: SCOPE,
		requestExecutor: peer("scoped", loseAccess),
		scanner: new SecretScanner(),
		limit: 200,
		pinnedFingerprint: FINGERPRINT,
		pairingInstanceId: readPairingInstanceId(db, PEER),
		legacySourceOpsScopeIds,
	});

	expect(result, JSON.stringify(result)).toMatchObject({ ok: true, opsIn: 1 });
	expect(isStored()).toBe(stored);
});
