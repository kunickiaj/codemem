import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyReplicationOps,
	connect,
	ensureDeviceIdentity,
	filterReplicationOpsForSync,
	fingerprintPublicKey,
	managedProjectScopeId,
	type ReplicationOp,
	refreshScopeMembershipCache,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ed25519KeyId } from "../../../core/src/coordinator-ed25519-key-id.js";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
} from "../../../core/src/scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "../../../core/src/scope-serving-proof-store.js";

const mocks = vi.hoisted(() => ({
	calls: [] as string[],
	refresh: vi.fn(),
	projectRefresh: vi.fn(),
	pass: vi.fn(),
}));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	refreshConfiguredScopeMembershipCache: mocks.refresh,
	refreshProjectMovesBeforeSync: mocks.projectRefresh,
	runSyncPass: mocks.pass,
}));
const { syncCommand } = await import("./sync.js");

let dir = "";
let dbPath = "";
const exitCode = process.exitCode;
beforeEach(() => {
	mocks.calls.length = 0;
	mocks.projectRefresh.mockReset().mockImplementation(async () => {
		mocks.calls.push("project-refresh");
	});
	mocks.refresh.mockReset().mockImplementation(async (_db, _config, options) => {
		mocks.calls.push(`refresh:${options.onlyIfStale}`);
		return { status: "refreshed", coordinatorId: "c", groups: [] };
	});
	mocks.pass.mockReset().mockImplementation(async (_db, peer) => {
		mocks.calls.push(`pass:${peer}`);
		return { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
	});
	dir = mkdtempSync(join(tmpdir(), "sync-once-refresh-"));
	dbPath = join(dir, "store.sqlite");
	const db = connect(dbPath);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, claimed_local_actor, created_at) VALUES ('peer-a', 0, 'now')",
	).run();
	db.close();
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it("checks Project moves before a one-shot sync even with no transitioned group", async () => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	await once();
	expect(mocks.calls).toEqual(["project-refresh", "pass:peer-a"]);
});

const once = () =>
	syncCommand.parseAsync(["once", "--db-path", dbPath, "--json"], { from: "user" });

const moveSource = cacheScope();
const repository = "https://git.example.test/work.git";
const moveBoundary = cacheScope({
	scope_id: managedProjectScopeId("group-a", repository),
	kind: "managed_project",
});
const memoryKey = "offline-write";

function seedBeforeMove() {
	const keysDir = join(dir, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	const db = connect(dbPath);
	try {
		const [device] = ensureDeviceIdentity(db, { keysDir });
		db.prepare(
			"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = 'peer-a'",
		).run(CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY));
		const session = db
			.prepare("INSERT INTO sessions(started_at,git_remote) VALUES ('now',?)")
			.run(repository).lastInsertRowid;
		db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
			VALUES (?,?,?,'now','now')`).run(repository, repository, moveSource.scope_id);
		db.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,scope_id,import_key,origin_device_id,visibility,created_at,updated_at)
			VALUES (?,'discovery','Offline write','Written offline',?,?,?,'shared','now','now')`).run(
			session,
			moveSource.scope_id,
			memoryKey,
			device,
		);
		return device;
	} finally {
		db.close();
	}
}

async function announceMove(db: ReturnType<typeof connect>, device: string) {
	const key = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
	const keyId = await ed25519KeyId(key);
	if (!keyId) throw new Error("Expected a local signing key");
	const result = await refreshScopeMembershipCache(db, {
		groupIds: ["group-a"],
		coordinatorId: "server-a",
		syncBoundaryMigrationEnabled: true,
		fetchers: {
			listScopes: async () => ({ version: 1, items: [moveSource, moveBoundary] }),
			getScopeSnapshot: async (_group, id) => {
				const scope = id === moveSource.scope_id ? moveSource : moveBoundary;
				const snapshot = cacheWireSnapshot(scope, [
					cacheMember(scope, device),
					cacheMember(scope, "peer-a"),
				]);
				const local = snapshot.items[0];
				if (!local) throw new Error("Expected local scope membership");
				local.key_id = keyId;
				local.enrollment.public_key = key;
				local.enrollment.fingerprint = fingerprintPublicKey(key);
				return snapshot;
			},
			listProjectMoves: async () => ({
				moves: [
					{
						version: 1,
						group_id: "group-a",
						source_scope_id: moveSource.scope_id,
						boundary_scope_id: moveBoundary.scope_id,
					},
				],
			}),
		},
	});
	expect(result.status).toBe("refreshed");
	expect(
		db
			.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
			.pluck()
			.get(repository),
	).toBe(moveBoundary.scope_id);
}

it("backs up and sends a Project's own older memory in its new setup using sync once alone", async () => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	const device = seedBeforeMove();
	mocks.projectRefresh.mockImplementationOnce((db) => announceMove(db, device));
	const receiver = connect(":memory:");
	try {
		mocks.pass.mockImplementationOnce(async (db, peer) => {
			expect(
				db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").pluck().get(memoryKey),
			).toBe(moveBoundary.scope_id);
			const ops = db
				.prepare("SELECT * FROM replication_ops WHERE scope_id = ?")
				.all(moveBoundary.scope_id) as ReplicationOp[];
			const [sent] = filterReplicationOpsForSync(db, ops, peer, {
				localDeviceId: device,
				supportsReassignScope: true,
			});
			expect(sent).toHaveLength(1);
			expect(applyReplicationOps(receiver, sent, peer).errors).toEqual([]);
			return { ok: true, opsIn: 0, opsOut: sent.length, addressErrors: [] };
		});
		await once();
		expect(
			receiver
				.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?")
				.pluck()
				.get(memoryKey),
		).toBe(moveBoundary.scope_id);
		expect(lstatSync(`${dbPath}.before-project-moves.sqlite`).mode & 0o777).toBe(0o600);
	} finally {
		receiver.close();
	}
});

/** The device-local transition step. Only a transitioned group needs this process's own refresh. */
function transition(): void {
	const db = connect(dbPath);
	try {
		prepareScopeServingStore(
			db,
			{
				coordinatorId: "https://coordinator.test",
				groupId: "group-a",
				generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
			},
			[],
		);
	} finally {
		db.close();
	}
}

it("does not refresh before a one-shot sync when no group has transitioned", async () => {
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
});

it("refreshes coordinator memberships before a one-shot sync of a transitioned store", async () => {
	transition();
	await once();
	expect(mocks.calls).toEqual(["refresh:true", "pass:peer-a"]);
});

it("still syncs a transitioned store when the coordinator cannot be reached", async () => {
	transition();
	mocks.refresh.mockRejectedValueOnce(new Error("fetch failed"));
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
	expect(process.exitCode).not.toBe(1);
});
