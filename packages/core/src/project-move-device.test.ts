import { lstatSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { connectReadOnly } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { projectMoveSourceCounts, restampLocalProjectMoves } from "./project-move-device.js";
import {
	getEffectiveCachedScopeAuthorization,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

const self = "device-local";
const peer = "device-peer";
const groupId = "group-a";
const coordinatorId = "https://coordinator.example.test";
const source = "team:group-a:default";
const project = "https://git.example.test/org/project.git";
const boundary = managedProjectScopeId(groupId, project);
const unassigned = managedProjectScopeId(groupId, unassignedProjectIdentity(source));
const now = "2026-11-28T00:00:00.000Z";
let store: MemoryStore;
let sequence = 0;
let dbPath: string;
const db = () => store.db;
const options = { groupIds: [groupId], coordinatorId };
const signingKey = { runtimeSigningKey: { deviceId: self, publicKey: CANONICAL_PUBLIC_KEY } };

beforeEach(() => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	dbPath = join(String(process.env.CODEMEM_KEYS_DIR), `project-moves-${++sequence}.sqlite`);
	store = new MemoryStore(dbPath, signingKey);
	recordTestLocalIdentity(db(), self);
	store.close();
	store = new MemoryStore(dbPath, signingKey);
	db()
		.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
	 VALUES (?, ?, ?, ?)`)
		.run(peer, CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), now);
});

afterEach(() => {
	store.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function mapping(identity = project, scope = source) {
	db()
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, created_at, updated_at)
	 VALUES (?, ?, ?, ?, ?)`)
		.run(identity, identity, scope, now, now);
}

function memory(
	input: {
		id?: string;
		scope?: string;
		origin?: string;
		project?: string | null;
		visibility?: string;
	} = {},
) {
	const remote = input.project === undefined ? project : input.project;
	const session = db()
		.prepare("INSERT INTO sessions(git_remote, started_at) VALUES (?, ?)")
		.run(remote, now);
	return Number(
		db()
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
	 updated_at, rev, scope_id, import_key, origin_device_id, visibility)
	 VALUES (?, 'discovery', 'Test', 'Test body', 1, ?, ?, 1, ?, ?, ?, ?)`)
			.run(
				session.lastInsertRowid,
				now,
				now,
				input.scope ?? source,
				input.id ?? `memory-${session.lastInsertRowid}`,
				input.origin ?? self,
				input.visibility ?? "shared",
			).lastInsertRowid,
	);
}

function announce(
	overrides: {
		group?: string;
		source?: string;
		boundary?: string;
		proof?: boolean;
		listMoves?: () => Promise<unknown>;
		onlyBoundary?: boolean;
		remapProjects?: boolean;
	} = {},
) {
	const scope = cacheScope({
		scope_id: source,
		group_id: groupId,
		coordinator_id: coordinatorId,
		membership_epoch: 1,
	});
	const target = cacheScope({
		...scope,
		scope_id: overrides.boundary ?? boundary,
		kind: "managed_project",
	});
	return refreshScopeMembershipCache(db(), {
		...options,
		syncBoundaryMigrationEnabled: overrides.remapProjects ?? true,
		fetchers: {
			async listScopes() {
				return { version: 1, items: overrides.onlyBoundary ? [target] : [scope, target] };
			},
			async getScopeSnapshot(_group, id) {
				const selected = id === source ? scope : target;
				const members = [cacheMember(selected, peer)];
				if (id === source || overrides.proof !== false) members.push(cacheMember(selected, self));
				return cacheWireSnapshot(selected, members);
			},
			async listProjectMoves() {
				if (overrides.listMoves) return overrides.listMoves();
				return {
					moves: [
						{
							version: 1,
							group_id: overrides.group ?? groupId,
							source_scope_id: overrides.source ?? source,
							boundary_scope_id: target.scope_id,
							unknown_field: [null],
						},
					],
				};
			},
		},
	});
}

const scopeOf = (id: number) =>
	db().prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(id);
const mappedScope = () =>
	db()
		.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
		.pluck()
		.get(project);

it("commits the move record and hold before exposing the remapped Project or new proof", async () => {
	mapping();
	db().exec(`CREATE TRIGGER expect_move_record BEFORE INSERT ON project_scope_mappings
	 WHEN NEW.scope_id = '${boundary}' AND NOT EXISTS (SELECT 1 FROM project_boundary_migrations
	  WHERE boundary_scope_id = NEW.scope_id AND source_scope_id = '${source}')
	 BEGIN SELECT RAISE(ABORT, 'missing move record'); END;`);

	expect((await announce()).status).toBe("refreshed");

	expect(mappedScope()).toBe(boundary);
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toMatchObject({ held: true });
});

it("does not publish the new proof or leave a hold when the remap fails", async () => {
	mapping();
	db().exec(`CREATE TRIGGER reject_remap BEFORE INSERT ON project_scope_mappings
	 WHEN NEW.scope_id = '${boundary}' BEGIN SELECT RAISE(ABORT, 'remap failed'); END;`);

	expect((await announce()).status).toBe("stale");
	expect(mappedScope()).toBe(source);
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toBeNull();
	expect(
		getEffectiveCachedScopeAuthorization(db(), {
			deviceId: self,
			scopeId: boundary,
			expectedPublicKey: CANONICAL_PUBLIC_KEY,
		}).authorized,
	).toBe(false);
});

it.each([
	[{ source: "elsewhere" }, true],
	[{ boundary: managedProjectScopeId(groupId, "other-project") }, true],
	[{ group: "other-group" }, false],
	[{ proof: false }, false],
] as const)(
	"keeps the existing mapping unless the log and retained proof match: %j",
	async (overrides, records) => {
		mapping();
		expect((await announce(overrides)).status).toBe("refreshed");
		expect(mappedScope()).toBe(source);
		const hold = getProjectBoundaryMigrationHold(
			db(),
			"boundary" in overrides ? overrides.boundary : boundary,
		);
		expect(Boolean(hold)).toBe(records);
	},
);

it("does not change a named Project without a matching current mapping", async () => {
	memory();
	await announce();
	expect(mappedScope()).toBeUndefined();
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toMatchObject({ held: true });
});

it("records the move while disabled but does not remap or continue restamping", async () => {
	mapping();
	const id = memory();
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "off");
	await announce({ remapProjects: false });
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toMatchObject({ held: true });
	expect(mappedScope()).toBe(source);

	await announce();
	expect(mappedScope()).toBe(boundary);
	const backup = vi.spyOn(db(), "backup");
	await restampLocalProjectMoves(store);
	expect(scopeOf(id)).toBe(source);
	expect(backup).not.toHaveBeenCalled();
});

it("does not restamp if it cannot publish a private backup", async () => {
	mapping();
	const id = memory();
	await announce();
	vi.spyOn(db(), "backup").mockRejectedValue(new Error("backup write failed"));

	await expect(restampLocalProjectMoves(store)).rejects.toThrow("backup");
	expect(scopeOf(id)).toBe(source);
});

it("moves only own rows of the matching Project and source, with a private backup", async () => {
	mapping();
	const own = memory();
	const received = memory({ origin: peer });
	const other = memory({ project: `${project}-other` });
	const unmapped = memory({ scope: "local-default" });
	const privateRow = memory({ visibility: "private" });
	await announce();

	await restampLocalProjectMoves(store);

	expect([own, received, other, unmapped, privateRow].map(scopeOf)).toEqual([
		boundary,
		source,
		source,
		"local-default",
		boundary,
	]);
	expect(
		db().prepare("SELECT visibility FROM memory_items WHERE id = ?").pluck().get(privateRow),
	).toBe("private");
	const backupPath = `${dbPath}.before-project-moves.sqlite`;
	expect(lstatSync(backupPath).mode & 0o777).toBe(0o600);
	const backup = connectReadOnly(backupPath);
	try {
		expect(backup.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(own)).toBe(
			source,
		);
	} finally {
		backup.close();
	}
	expect(projectMoveSourceCounts(db())).toEqual([{ source_scope_id: source, remaining_rows: 2 }]);
	const ops = db().prepare("SELECT * FROM replication_ops").all() as ReplicationOp[];
	const [sent] = filterReplicationOpsForSync(db(), ops, peer, {
		localDeviceId: self,
		scopeId: boundary,
	});
	expect(sent.map(({ entity_id, op_type }) => [entity_id, op_type])).toHaveLength(1);
	expect(sent[0]).toMatchObject({ op_type: "upsert", scope_id: boundary });
	const [oldOps] = filterReplicationOpsForSync(
		db(),
		ops.filter((op) => op.scope_id === source),
		peer,
		{ localDeviceId: self, scopeId: source },
	);
	expect(oldOps).toEqual([]);
	const reset = getSyncResetState(db(), boundary);
	const snapshot = loadMemorySnapshotPageForPeer(db(), {
		peerDeviceId: peer,
		scopeId: boundary,
		generation: reset.generation,
		snapshotId: reset.snapshot_id,
		baselineCursor: reset.baseline_cursor,
	});
	expect(snapshot.items).toHaveLength(1);
});

it("waits for attention to clear and can resume after a crash between batches", async () => {
	mapping();
	db().transaction(() => {
		for (let index = 0; index < 201; index++) memory();
	})();
	await announce();
	db().exec("INSERT INTO sync_daemon_state(id, phase) VALUES (1, 'needs_attention')");
	await restampLocalProjectMoves(store);
	expect(projectMoveSourceCounts(db())[0]?.remaining_rows).toBe(201);
	db().exec("UPDATE sync_daemon_state SET phase = NULL");

	await expect(
		restampLocalProjectMoves(store, async () => {
			throw new Error("interrupted");
		}),
	).rejects.toThrow("interrupted");
	expect(projectMoveSourceCounts(db())[0]?.remaining_rows).toBe(1);
	const backup = `${dbPath}.before-project-moves.sqlite`;
	const inode = lstatSync(backup).ino;
	store.close();
	store = new MemoryStore(dbPath, signingKey);
	await restampLocalProjectMoves(store);
	expect(projectMoveSourceCounts(db())[0]?.remaining_rows).toBe(0);
	expect(lstatSync(backup).ino).toBe(inode);
});

it("moves only Unassigned rows of the older scope without a named mapping", async () => {
	const unnamed = memory({ project: null });
	const named = memory();
	await announce({ boundary: unassigned });
	await restampLocalProjectMoves(store);
	expect([scopeOf(unnamed), scopeOf(named)]).toEqual([unassigned, source]);
});

function pullBoundary() {
	const reset = {
		...getSyncResetState(db(), boundary),
		scope_id: boundary,
		reset_required: true as const,
		reason: "generation_mismatch" as const,
	};
	applyBootstrapSnapshot(
		db(),
		peer,
		[
			{
				entity_id: "received-copy",
				op_type: "upsert",
				clock_rev: 3,
				clock_updated_at: "2026-11-28T00:01:00.000Z",
				clock_device_id: peer,
				payload_json: JSON.stringify({
					scope_id: boundary,
					kind: "discovery",
					title: "Moved",
					body_text: "Same memory",
					visibility: "shared",
					origin_device_id: peer,
					created_at: now,
				}),
			},
		],
		reset,
	);
}

it("reconciles a received copy on the first boundary snapshot without a mapping", async () => {
	memory({ id: "received-copy", origin: peer });
	await announce();
	pullBoundary();
	expect(
		db()
			.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'received-copy'")
			.pluck()
			.all(),
	).toEqual([boundary]);
	expect(mappedScope()).toBeUndefined();
	expect(store.get(onlyCopyId())?.body_text).toBe("Same memory");
});

function onlyCopyId(): number {
	const ids = db()
		.prepare("SELECT id FROM memory_items WHERE import_key = 'received-copy'")
		.pluck()
		.all();
	expect(ids).toHaveLength(1);
	return Number(ids[0]);
}

it.each([false, true])(
	"applies the author's restamp to one readable boundary copy (early pull: %s)",
	async (earlyPull) => {
		memory({ id: "received-copy", origin: peer });
		if (earlyPull) {
			await announce({ listMoves: async () => ({ moves: [] }) });
			pullBoundary();
			expect(
				db()
					.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = 'received-copy'")
					.pluck()
					.get(),
			).toBe(2);
		}
		await announce();
		if (earlyPull) expect(store.get(onlyCopyId())?.body_text).toBe("Same memory");

		const op: ReplicationOp = {
			op_id: "restamp-op",
			entity_type: "memory_item",
			entity_id: "received-copy",
			op_type: "upsert",
			scope_id: boundary,
			clock_rev: 4,
			clock_updated_at: "2026-11-28T00:01:00.000Z",
			clock_device_id: peer,
			device_id: peer,
			created_at: "2026-11-28T00:01:00.000Z",
			payload_json: JSON.stringify({
				scope_id: boundary,
				kind: "discovery",
				title: "Moved",
				body_text: "Restamped",
				visibility: "shared",
				origin_device_id: peer,
			}),
		};
		expect(
			applyReplicationOps(db(), [op], self, undefined, {
				activityPeerDeviceId: peer,
			}),
		).toMatchObject({ applied: 1, errors: [] });
		expect(store.get(onlyCopyId())).toMatchObject({ scope_id: boundary, body_text: "Restamped" });
		expect(mappedScope()).toBeUndefined();
	},
);

it("withholds a new boundary proof until the move log arrives, even without the source in the catalogue", async () => {
	memory({ id: "received-copy", origin: peer });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<unknown>();
	const refreshing = announce({
		onlyBoundary: true,
		listMoves: () => {
			entered.resolve();
			return release.promise;
		},
	});
	const ready = await Promise.race([
		entered.promise.then(() => false),
		refreshing.then(() => true),
	]);
	expect(ready).toBe(false);
	try {
		expect(
			getEffectiveCachedScopeAuthorization(db(), {
				deviceId: self,
				scopeId: boundary,
				expectedPublicKey: CANONICAL_PUBLIC_KEY,
			}).authorized,
		).toBe(false);
	} finally {
		release.resolve({
			moves: [
				{ version: 1, group_id: groupId, source_scope_id: source, boundary_scope_id: boundary },
			],
		});
		await refreshing;
	}
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toMatchObject({ held: true });
});

it.each([{ origin: self }, { visibility: "private" }, { newer: true }])(
	"keeps an older-scope copy that the boundary copy cannot replace: %j",
	async (options) => {
		const old = memory({ id: "received-copy", origin: peer, ...options });
		if ("newer" in options) db().prepare("UPDATE memory_items SET rev = 4 WHERE id = ?").run(old);
		await announce({ listMoves: async () => ({ moves: [] }) });
		pullBoundary();

		await announce();

		expect(scopeOf(old)).toBe(source);
	},
);
