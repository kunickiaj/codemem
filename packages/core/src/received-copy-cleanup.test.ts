import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	cleanUpReceivedCopies,
	deleteCopiesWithoutAccess,
	type ReceivedCopyCleanup,
} from "./received-copy-cleanup.js";
import { upsertCachedScopeMemberships } from "./scope-membership-cache.js";
import { getReplicationCursor, setReplicationCursor } from "./sync-replication.js";
import { initTestSchema, insertTestPeer, insertTestSession } from "./test-utils.js";
import * as vectorMigration from "./vector-migration.js";
import * as vectors from "./vectors.js";

const NOW = "2026-01-01T00:00:00.000Z";
const LOCAL = "device-local";
const PEER = "device-peer";
const OTHER_PEER = "device-other";
const KEPT = "space-kept";
const LOST = "space-lost";
const ALSO_LOST = "space-also-lost";
const cleanup: ReceivedCopyCleanup = { localDeviceId: LOCAL, peerDeviceId: PEER };

let db: InstanceType<typeof Database>;
let sessionId: number;

function addSpace(scopeId: string, status: "active" | "revoked"): void {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
		status, created_at, updated_at) VALUES (?, ?, 'team', 'coordinator', 3, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		NOW,
		NOW,
	);
	upsertCachedScopeMemberships(db, [
		{
			scope_id: scopeId,
			device_id: LOCAL,
			role: "member",
			status,
			membership_epoch: 3,
			coordinator_id: null,
			group_id: null,
			manifest_issuer_device_id: null,
			manifest_hash: null,
			signed_manifest_json: null,
			updated_at: NOW,
		},
	]);
}

function addCopy(scopeId: string, originDeviceId = PEER): number {
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, metadata_json, origin_device_id, scope_id)
			VALUES (?, 'discovery', 'Received fixture', 'Body', ?, ?, ?, 1, 1, '{}', ?, ?)`)
		.run(sessionId, NOW, NOW, `${originDeviceId}:${scopeId}`, originDeviceId, scopeId);
	return Number(lastInsertRowid);
}

const remaining = () => db.prepare("SELECT id FROM memory_items ORDER BY id").pluck().all();

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	sessionId = insertTestSession(db);
	insertTestPeer(db, PEER);
	insertTestPeer(db, OTHER_PEER);
	addSpace(KEPT, "active");
	addSpace(LOST, "revoked");
	addSpace(ALSO_LOST, "revoked");
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

it("deletes only the peer's copies in Spaces this device has lost", () => {
	const kept = addCopy(KEPT);
	const lost = [addCopy(LOST), addCopy(ALSO_LOST)];
	const fromOther = addCopy(LOST, OTHER_PEER);

	expect(deleteCopiesWithoutAccess(db, cleanup)).toEqual(lost);

	expect(remaining()).toEqual([kept, fromOther]);
});

it("forgets how far every peer was read in a Space whose copies it deletes", () => {
	addCopy(LOST);
	for (const scopeId of [KEPT, LOST])
		for (const peer of [PEER, OTHER_PEER])
			setReplicationCursor(db, peer, { lastApplied: `${NOW}|op` }, scopeId);

	deleteCopiesWithoutAccess(db, cleanup);

	const position = (peer: string, scopeId: string) => getReplicationCursor(db, peer, scopeId)[0];
	expect([PEER, OTHER_PEER].map((peer) => position(peer, LOST))).toEqual([null, null]);
	expect([PEER, OTHER_PEER].map((peer) => position(peer, KEPT))).toEqual([
		`${NOW}|op`,
		`${NOW}|op`,
	]);
});

it("keeps the copies in an excluded Space", () => {
	const excluded = addCopy(LOST);
	const lost = addCopy(ALSO_LOST);
	const excludedScopeIds = new Set([LOST]);

	expect(deleteCopiesWithoutAccess(db, { ...cleanup, excludedScopeIds })).toEqual([lost]);

	expect(remaining()).toEqual([excluded]);
});

it.each(["", "  "])("refuses to run without a peer (%j)", (peerDeviceId) => {
	const lost = addCopy(LOST);

	expect(() => deleteCopiesWithoutAccess(db, { ...cleanup, peerDeviceId })).toThrow(
		"peerDeviceId must be a non-empty string",
	);

	expect(remaining()).toEqual([lost]);
});

it("queues the deleted copies for the search index", async () => {
	const queue = vi.spyOn(vectorMigration, "queueVectorBackfillForIncrementalSync");
	const lost = addCopy(LOST);

	await cleanUpReceivedCopies(db, cleanup);

	expect(queue.mock.calls).toEqual([[db, { upsertMemoryIds: [], deleteMemoryIds: [lost] }]]);
	expect(remaining()).toEqual([]);
});

it("leaves the search index alone when it deletes nothing", async () => {
	const queue = vi.spyOn(vectorMigration, "queueVectorBackfillForIncrementalSync");
	addCopy(KEPT);

	await cleanUpReceivedCopies(db, cleanup);

	expect(queue).not.toHaveBeenCalled();
});

it.each([
	["goes on when the index is updated at once instead", []],
	["fails when the index can't be updated either", ["index is locked"]],
])("%s", async (_what, errors) => {
	vi.spyOn(vectorMigration, "queueVectorBackfillForIncrementalSync").mockImplementation(() => {
		throw new Error("queue write failed");
	});
	const atOnce = vi
		.spyOn(vectors, "bestEffortMaintainVectorsForSyncFallback")
		.mockResolvedValue({ deleted: 0, inserted: 0, errors });
	const lost = addCopy(LOST);

	const run = cleanUpReceivedCopies(db, cleanup);

	if (errors.length === 0) await expect(run).resolves.toBeUndefined();
	else await expect(run).rejects.toThrow(/queue write failed; fallback failed: index is locked/);
	expect(atOnce).toHaveBeenCalledWith(db, { upsertMemoryIds: [], deleteMemoryIds: [lost] });
	expect(remaining()).toEqual([]);
});
