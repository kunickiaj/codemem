import { fsyncSync, lstatSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { connectReadOnly } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { verifyAuthenticatedMemorySource } from "./memory-source-identity.js";
import { ensureMemoryTombstoneSchema } from "./memory-tombstones.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { reconcilePreviouslyPulledProjectMove } from "./project-move-arrival.js";
import {
	type MoveFacts,
	type MoveOutcome,
	type MoveState,
	planProjectMove,
} from "./project-move-arrival-plan.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import {
	adoptProjectMoves,
	projectMoveSourceCounts,
	restampLocalProjectMoves,
} from "./project-move-device.js";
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
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import * as syncAuth from "./sync-auth.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as syncIdentity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	getReplicationCursor,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	recordScopeReassignment,
	setReplicationCursor,
} from "./sync-replication.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), openSync: vi.fn(fs.openSync) };
});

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
		enrolledPeople?: Record<string, string>;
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
				for (const device of Object.keys(overrides.enrolledPeople ?? {})) {
					if (device !== peer && device !== self) members.push(cacheMember(selected, device));
				}
				const snapshot = cacheWireSnapshot(selected, members);
				for (const item of snapshot.items)
					item.enrollment.identity_id =
						overrides.enrolledPeople?.[item.membership.device_id] ?? null;
				return snapshot;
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

function producedMoveSnapshot(scopeId: string, projectMoveEvidence = true) {
	const reset = getSyncResetState(db(), scopeId);
	return loadMemorySnapshotPageForPeer(db(), {
		peerDeviceId: peer,
		scopeId,
		generation: reset.generation,
		snapshotId: reset.snapshot_id,
		baselineCursor: reset.baseline_cursor,
		projectMoveEvidence,
	}).items;
}

function producerInactiveCopy(evidence: "deleted" | "unknown", key = "received-copy") {
	db().exec("SAVEPOINT producer");
	try {
		db().prepare("DELETE FROM memory_items WHERE import_key = ?").run(key);
		const id = memory({ id: key, scope: boundary, origin: peer });
		db()
			.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, rev = 4, metadata_json = ?
		WHERE id = ?`)
			.run(now, JSON.stringify({ clock_device_id: peer }), id);
		if (evidence === "deleted") seedMatrixDeleteEvidence(boundary, 4, key);
		const items = producedMoveSnapshot(boundary);
		expect(items).toHaveLength(1);
		return items;
	} finally {
		db().exec("ROLLBACK TO producer; RELEASE producer");
	}
}

it.each(["merge", "replace"] as const)(
	"keeps a live copy when the %s snapshot producer only knows the newer copy is inactive",
	async (mode) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		const items = producerInactiveCopy("unknown");
		expect(JSON.parse(items[0]?.payload_json ?? "{}")).toMatchObject({ inactive_kind: "inactive" });
		const id = memory({ id: "received-copy", origin: peer });
		await announce();
		const apply = mode === "merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
		expect(apply(db(), peer, items, matrixReset(boundary)).ok).toBe(true);
		expect(onlyCopyId()).toBe(id);
		expect(store.get(id)).toMatchObject({ scope_id: boundary, active: 1, body_text: "Test body" });
	},
);

it("remembers a proven snapshot deletion applied before a move", async () => {
	await announce({ listMoves: async () => ({ moves: [] }) });
	const items = producerInactiveCopy("deleted");
	expect(applyBootstrapSnapshot(db(), peer, items, matrixReset(boundary)).ok).toBe(true);
	expect(
		db()
			.prepare(`SELECT json_extract(metadata_json, '$.project_move_delete_clock')
		FROM memory_items WHERE import_key = 'received-copy'`)
			.pluck()
			.get(),
	).toBe(JSON.stringify([4, now, peer]));
	expect(
		db()
			.prepare(`SELECT clock_rev FROM memory_tombstones WHERE import_key = 'received-copy'
		AND scope_id = ? AND author_device_id = ?`)
			.pluck()
			.get(boundary, peer),
	).toBe(4);
	await announce();
	applyTestArrival("snapshot merge", boundary, 3, now);
	expect(store.get(onlyCopyId())).toMatchObject({ scope_id: boundary, active: 0, rev: 4 });
	db().prepare("DELETE FROM memory_items WHERE import_key = 'received-copy'").run();
	applyTestArrival("snapshot merge", boundary, 3, now);
	expect(receivedCopies()).toEqual([]);
});

it("does not export a backfilled legacy re-filing as a proven deletion after op pruning", async () => {
	await announce({ listMoves: async () => ({ moves: [] }) });
	db().exec("SAVEPOINT producer");
	const id = memory({ id: "received-copy", scope: boundary, origin: peer });
	db()
		.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, rev = 4, metadata_json = ?
		WHERE id = ?`)
		.run(now, JSON.stringify({ clock_device_id: peer }), id);
	seedMatrixDeleteEvidence(boundary, 4, "received-copy");
	db().exec(`UPDATE replication_ops SET op_id = '~scope-reassign:fixture:0-delete'
		WHERE entity_id = 'received-copy'; DROP TABLE memory_tombstones;`);
	ensureMemoryTombstoneSchema(db());
	db().exec("DELETE FROM replication_ops WHERE entity_id = 'received-copy'");
	const items = producedMoveSnapshot(boundary);
	db().exec("ROLLBACK TO producer; RELEASE producer");
	expect(items).toHaveLength(1);
	const held = memory({ id: "received-copy", origin: peer });
	await announce();
	expect(mergeBootstrapSnapshot(db(), peer, items, matrixReset(boundary)).ok).toBe(true);
	expect(store.get(held)).toMatchObject({ scope_id: boundary, active: 1, body_text: "Test body" });
	expect(JSON.parse(items[0]?.payload_json ?? "{}")).toMatchObject({ inactive_kind: "inactive" });
});

const identifiedMoveKey = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:df8ea06a-6c06-4d48-8fae-af3d220802f6`;

it.each([
	{ key: identifiedMoveKey, expectedScopes: [] },
	{ key: "ambiguous-key", expectedScopes: [boundary, source].sort() },
])(
	"compares both held copies before applying a proven deletion to $key",
	async ({ key, expectedScopes }) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		if (key === identifiedMoveKey) verifyMoveKey(key);
		const items = producerInactiveCopy("deleted", key);
		expect(applyBootstrapSnapshot(db(), peer, items, matrixReset(boundary)).ok).toBe(true);
		db().prepare("DELETE FROM memory_items WHERE import_key = ?").run(key);
		seedMoveLive(key, source, 2);
		seedMoveLive(key, boundary, 3);
		await announce();
		expect(
			liveMoveRows(key)
				.map(({ scope_id }) => scope_id)
				.sort(),
		).toEqual(expectedScopes);
		reconcilePreviouslyPulledProjectMove(db(), source, boundary);
		expect(
			liveMoveRows(key)
				.map(({ scope_id }) => scope_id)
				.sort(),
		).toEqual(expectedScopes);
	},
);

function verifyMoveKey(key: string) {
	db().transaction(() =>
		verifyAuthenticatedMemorySource(db(), {
			entityId: key,
			verifiedPeerDeviceId: peer,
		}),
	)();
}

function seedMoveLive(key: string, scope: string, rev: number) {
	const id = memory({ id: key, origin: peer, scope });
	db()
		.prepare("UPDATE memory_items SET rev = ?, metadata_json = ? WHERE id = ?")
		.run(rev, JSON.stringify({ clock_device_id: peer }), id);
}

function liveMoveRows(
	key: string,
): Array<{ id: number; scope_id: string; rev: number; body_text: string }> {
	return db()
		.prepare(`SELECT id, scope_id, rev, body_text FROM memory_items
		WHERE import_key = ? AND active = 1 AND deleted_at IS NULL ORDER BY scope_id`)
		.all(key) as ReturnType<typeof liveMoveRows>;
}

it.each(["ops", "snapshot merge", "snapshot"] as const)(
	"applies a fresh proven %s deletion to both copies of a verified memory",
	async (path) => {
		await announce();
		const key = identifiedMoveKey;
		verifyMoveKey(key);
		seedMoveLive(key, source, 2);
		seedMoveLive(key, boundary, 3);
		if (path === "ops") {
			receiveAuthorDelete(key, boundary, 4);
		} else {
			const apply = path === "snapshot merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
			expect(
				apply(db(), peer, producerInactiveCopy("deleted", key), matrixReset(boundary)).ok,
			).toBe(true);
		}
		expect(liveMoveRows(key)).toEqual([]);
	},
);

it.each(["ops", "snapshot merge", "snapshot"] as const)(
	"blocks a stale %s arrival using the writer's durable deletion in the other move scope",
	async (path) => {
		await announce();
		seedRetainedPersonDelete("received-copy", source, 3);
		applyTestArrival(path, boundary, 3, now, { validateScope: true });
		expect(
			db()
				.prepare(
					"SELECT count(*) FROM memory_items WHERE import_key = 'received-copy' AND active = 1",
				)
				.pluck()
				.get(),
		).toBe(0);
	},
);

it("discards a stale boundary pull when learning the move after the deleted row was pruned", async () => {
	await announce({ listMoves: async () => ({ moves: [] }) });
	seedRetainedPersonDelete("received-copy", source, 3);
	applyTestArrival("snapshot", boundary, 2, now);
	expect(store.get(onlyCopyId())).toMatchObject({ scope_id: boundary, active: 1 });
	await announce();
	expect(receivedCopies()).toEqual([]);
});

it("does not use a durable deletion from outside the recorded pair", async () => {
	await announce();
	seedRetainedPersonDelete("received-copy", "unrelated-scope", 4);
	applyTestArrival("snapshot", boundary, 3, now);
	expect(store.get(onlyCopyId())).toMatchObject({ scope_id: boundary, active: 1 });
});

it.each([2, 3])(
	"uses a proven revision 3 over a legacy revision 4 tombstone for live revision %s",
	async (liveRev) => {
		const key = "old-store-copy";
		await announce({ listMoves: async () => ({ moves: [] }) });
		seedMatrixDeleteEvidence(source, 4, key, { legacy: true });
		db().exec("DROP TABLE memory_tombstones");
		ensureMemoryTombstoneSchema(db());
		db().exec("ALTER TABLE memory_tombstones DROP COLUMN person_delete_clock");
		ensureMemoryTombstoneSchema(db());
		receiveAuthorDelete(key, source, 3);
		db().prepare("DELETE FROM replication_ops WHERE entity_id = ?").run(key);
		seedMoveLive(key, boundary, liveRev);
		await announce();
		expect(liveMoveRows(key).map(({ rev }) => rev)).toEqual(liveRev === 3 ? [3] : []);
	},
);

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

const arrivalCases = [
	{
		label: "newer timestamp",
		origin: peer,
		rev: 1,
		time: "2026-11-28T00:00:01.000Z",
		matches: true,
		keeps: false,
	},
	{ label: "older clock", origin: peer, rev: 0, time: now, matches: true, keeps: true },
	{
		label: "newer device tiebreak",
		origin: peer,
		rev: 1,
		time: now,
		clockDevice: `${peer}-later`,
		matches: true,
		keeps: false,
	},
	{ label: "equal clock", origin: peer, rev: 1, time: now, matches: true, keeps: true },
	{ label: "different author", origin: "other-author", rev: 3, time: now, matches: false },
	{ label: "private copy", origin: peer, visibility: "private", rev: 3, time: now, matches: false },
	{ label: "empty origin", origin: "", rev: 3, time: now, matches: false },
	{ label: "two candidates", origin: peer, ambiguous: true, rev: 3, time: now, matches: false },
	{
		label: "conflicting author proof",
		origin: peer,
		conflictingProof: true,
		rev: 3,
		time: now,
		matches: false,
	},
];

function arrivals() {
	return (["snapshot", "snapshot merge", "ops"] as const).flatMap((path) =>
		[source, boundary].map((scope) => ({ path, scope, cases: arrivalCases })),
	);
}

type ArrivalPath = ReturnType<typeof arrivals>[number]["path"];

function applyTestArrival(
	path: ArrivalPath,
	scope: string,
	rev: number,
	time: string,
	{
		clock = peer,
		origin = peer,
		metadataPrivate = false,
		opId = `arrived:${rev}`,
		validateScope = false,
	}: {
		clock?: string;
		origin?: string;
		metadataPrivate?: boolean;
		opId?: string;
		validateScope?: boolean;
	} = {},
) {
	const item = {
		entity_id: "received-copy",
		op_type: "upsert" as const,
		clock_rev: rev,
		clock_updated_at: time,
		clock_device_id: clock,
		payload_json: JSON.stringify({
			scope_id: scope,
			kind: "discovery",
			title: "Moved",
			body_text: "incoming",
			visibility: metadataPrivate ? null : "shared",
			origin_device_id: origin,
			metadata_json: { scope_id: scope, ...(metadataPrivate ? { visibility: "private" } : {}) },
		}),
	};
	if (path !== "ops") {
		const apply = path === "snapshot" ? applyBootstrapSnapshot : mergeBootstrapSnapshot;
		const result = apply(db(), peer, [item], {
			...getSyncResetState(db(), scope),
			scope_id: scope,
			reset_required: true,
			reason: "generation_mismatch",
		});
		expect(result.ok).toBe(true);
		return result;
	}
	const result = applyReplicationOps(
		db(),
		[
			{
				...item,
				op_id: opId,
				entity_type: "memory_item",
				device_id: peer,
				scope_id: scope,
				created_at: time,
			},
		],
		self,
		undefined,
		{
			activityPeerDeviceId: peer,
			inboundScopeValidation: validateScope ? { peerDeviceId: peer } : undefined,
		},
	);
	expect(result.errors).toEqual([]);
	expect(result.rejections).toEqual([]);
	return result;
}

it.each([
	["ops", 3, ""],
	["ops", 1, ""],
	["ops", 3, peer],
	["snapshot", 3, ""],
	["snapshot merge", 3, ""],
] as const)(
	"%s handles a non-replay of an unattributed copy as it does without a recorded move (rev %i, origin %j)",
	async (path, rev, origin) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		const held = memory({ id: "received-copy", scope: source, origin: "local" });
		memory({ id: "received-copy", scope: boundary, origin: "another-author" });
		db()
			.prepare(`UPDATE memory_items SET metadata_json = '{"clock_device_id":"before-peer"}'
			WHERE id = ?`)
			.run(held);
		if (path !== "ops") {
			// Merge considers this newer same-key row too. A reset replaces both source rows.
			const newer = memory({ id: "received-copy", scope: source, origin: "third-author" });
			db().prepare("UPDATE memory_items SET rev = 4 WHERE id = ?").run(newer);
		}
		const before = receivedCopies();
		const heldRow = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const original = heldRow.get(held);
		const receive = () => {
			applyTestArrival(path, source, rev, now, { origin, validateScope: true });
			return {
				rows: receivedCopies(),
				opRecorded:
					db().prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(`arrived:${rev}`) !==
					undefined,
			};
		};

		db().exec("SAVEPOINT without_move");
		const ordinary = receive();
		db().exec("ROLLBACK TO without_move; RELEASE without_move");
		await announce();

		if (path !== "snapshot") expect(ordinary.rows).toEqual(before);
		expect(ordinary.opRecorded).toBe(false);
		expect(receive()).toEqual(ordinary);
		if (path !== "snapshot") expect(heldRow.get(held)).toEqual(original);
	},
);

it.each([
	["ops", 3, 2],
	["ops", 5, 2],
	["snapshot merge", 3, 2],
	["snapshot merge", 5, 1],
] as const)(
	"%s handles already-duplicated attributed copies like ordinary sync (rev %i, %i rows)",
	async (path, rev, count) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		memory({ id: "received-copy", origin: peer });
		const newer = memory({ id: "received-copy", origin: peer });
		db().prepare("UPDATE memory_items SET rev = 4 WHERE id = ?").run(newer);
		const receive = () =>
			["first-update", "second-update"].map((opId) => {
				applyTestArrival(path, source, rev, now, { opId, validateScope: true });
				return receivedCopies();
			});

		db().exec("SAVEPOINT without_move");
		const ordinary = receive();
		db().exec("ROLLBACK TO without_move; RELEASE without_move");
		await announce();

		for (const rows of ordinary) expect(rows).toHaveLength(count);
		expect(receive()).toEqual(ordinary);
	},
);

function peerReassignment(id: number): { oldSide: ReplicationOp; newSide: ReplicationOp } {
	// Build the author's wire operations, then restore the receiver's original row.
	db().exec("SAVEPOINT author");
	const { oldOpId, newOpId } = recordScopeReassignment(db(), {
		operationId: "paired-reassignment",
		memoryId: id,
		oldScopeId: source,
		newScopeId: boundary,
		deviceId: peer,
		createdAt: now,
	});
	const byId = db().prepare("SELECT * FROM replication_ops WHERE op_id = ?");
	const oldSide = byId.get(oldOpId) as ReplicationOp;
	const newSide = byId.get(newOpId) as ReplicationOp;
	db().exec("ROLLBACK TO author; RELEASE author");
	return { oldSide, newSide };
}

it.each([false, true])(
	"keeps a paired reassignment readable after both sides arrive (old side first: %s)",
	async (oldFirst) => {
		await announce();
		const id = memory({ id: "received-copy", origin: peer });
		const { oldSide, newSide } = peerReassignment(id);

		const row = db().prepare("SELECT scope_id, active, deleted_at FROM memory_items WHERE id = ?");
		for (const op of oldFirst ? [oldSide, newSide] : [newSide, oldSide]) {
			const result = applyReplicationOps(db(), [op], self, undefined, {
				activityPeerDeviceId: peer,
				inboundScopeValidation: { peerDeviceId: peer },
			});
			expect(result.errors).toEqual([]);
			expect(result.rejections).toEqual([]);
			if (op === oldSide && oldFirst)
				expect(row.get(id)).toEqual({ scope_id: boundary, active: 1, deleted_at: null });
		}
		expect(onlyCopyId()).toBe(id);
		expect(row.get(id)).toEqual({ scope_id: boundary, active: 1, deleted_at: null });
		expect(store.get(id)).toMatchObject({ scope_id: boundary, body_text: "Test body" });
	},
);

it.each(["merge", "replace"] as const)(
	"keeps live boundary content when a %s snapshot carries a newer old-side marker",
	async (mode) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		const id = memory({ id: "received-copy", origin: peer });
		const { oldSide } = peerReassignment(id);
		db().exec("SAVEPOINT serving_copy");
		expect(applyReplicationOps(db(), [oldSide], self).applied).toBe(1);
		db()
			.prepare(`UPDATE memory_items SET metadata_json = json_set(metadata_json,
			'$.last_scope_reassignment.private_probe', 'not for the snapshot') WHERE id = ?`)
			.run(id);
		const reset = getSyncResetState(db(), source);
		const { items } = loadMemorySnapshotPageForPeer(db(), {
			peerDeviceId: peer,
			scopeId: source,
			generation: reset.generation,
			snapshotId: reset.snapshot_id,
			baselineCursor: reset.baseline_cursor,
			projectMoveEvidence: true,
		});
		const [legacyItem] = producedMoveSnapshot(source, false);
		db().exec("ROLLBACK TO serving_copy; RELEASE serving_copy");
		expect(items).toHaveLength(1);
		expect(items[0]?.payload_json).toContain('"side":"old"');
		expect(items[0]?.payload_json).not.toContain("private_probe");
		expect(legacyItem?.payload_json).not.toContain("inactive_kind");
		expect(legacyItem?.payload_json).not.toContain("last_scope_reassignment");
		db().prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(boundary, id);
		await announce();
		const apply = mode === "merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
		expect(apply(db(), peer, items, matrixReset(source)).ok).toBe(true);
		expect(onlyCopyId()).toBe(id);
		expect(store.get(id)).toMatchObject({
			scope_id: boundary,
			active: 1,
			body_text: "Test body",
			rev: 1,
		});
	},
);

for (const path of ["ops", "snapshot"] as const) {
	it.each([
		{ label: "newer revision", rev: 3, time: now, clock: peer, newer: true },
		{
			label: "newer timestamp",
			rev: 2,
			time: "2026-11-28T00:00:01.000Z",
			clock: peer,
			newer: true,
		},
		{ label: "newer clock device", rev: 2, time: now, clock: `${peer}-later`, newer: true },
		{ label: "equal clock", rev: 2, time: now, clock: peer, newer: false },
		{ label: "older revision", rev: 1, time: now, clock: peer, newer: false },
	])(
		`${path} reconciles a reassignment against a held copy with $label`,
		async ({ rev, time, clock, newer }) => {
			await announce();
			const id = memory({ id: "received-copy", origin: peer });
			const { newSide } = peerReassignment(id);
			db()
				.prepare(`UPDATE memory_items SET rev = ?, updated_at = ?, metadata_json = ?,
			body_text = 'Held content' WHERE id = ?`)
				.run(rev, time, JSON.stringify({ clock_device_id: clock }), id);

			if (path === "ops") {
				expect(
					applyReplicationOps(db(), [newSide], self, undefined, {
						activityPeerDeviceId: peer,
						inboundScopeValidation: { peerDeviceId: peer },
					}),
				).toMatchObject({ errors: [], rejections: [] });
			} else {
				applyTestArrival(path, boundary, newSide.clock_rev, now, { clock: peer });
			}

			const keepsHeld = newer || (path === "snapshot" && rev === newSide.clock_rev);
			const incomingContent = path === "ops" ? "Test body" : "incoming";
			expect(
				db()
					.prepare(`SELECT scope_id, body_text, rev, updated_at,
			json_extract(metadata_json, '$.clock_device_id') AS clock_device_id
			FROM memory_items WHERE id = ?`)
					.get(onlyCopyId()),
			).toEqual({
				scope_id: boundary,
				body_text: keepsHeld ? "Held content" : incomingContent,
				rev: keepsHeld ? rev : newSide.clock_rev,
				updated_at: keepsHeld ? time : now,
				clock_device_id: keepsHeld ? clock : peer,
			});
		},
	);
}

it.each([
	{ held: source, sent: boundary, origin: "creator-device", samePerson: true, active: 0 },
	{ held: boundary, sent: source, origin: "creator-device", samePerson: true, active: 0 },
	{ held: boundary, sent: boundary, origin: "creator-device", samePerson: false, active: 1 },
	{ held: source, sent: source, origin: "local", samePerson: false, active: 0 },
])(
	"applies a Project move delete by verified ownership: $origin, $samePerson, $held",
	async ({ held, sent, origin, samePerson, active }) => {
		await announce({
			enrolledPeople: {
				[peer]: "sending-person",
				"creator-device": samePerson ? "sending-person" : "different-person",
			},
		});
		const id = memory({ id: "received-copy", scope: held, origin });
		const op: ReplicationOp = {
			op_id: "same-person-delete",
			entity_type: "memory_item",
			entity_id: "received-copy",
			op_type: "delete",
			payload_json: null,
			clock_rev: 3,
			clock_updated_at: now,
			clock_device_id: peer,
			device_id: peer,
			created_at: now,
			scope_id: sent,
		};
		const result = applyReplicationOps(db(), [op], self, undefined, {
			activityPeerDeviceId: peer,
			inboundScopeValidation: { peerDeviceId: peer },
		});
		expect(result.errors).toEqual([]);
		expect(result.rejections).toEqual([]);
		expect(db().prepare("SELECT active, scope_id FROM memory_items WHERE id = ?").get(id)).toEqual({
			active,
			scope_id: held,
		});
	},
);

function receivedCopies() {
	return db()
		.prepare(`SELECT scope_id, origin_device_id, body_text
		FROM memory_items WHERE import_key = 'received-copy' ORDER BY id`)
		.all();
}

function markLegacyPrivate(id: number) {
	db()
		.prepare(`UPDATE memory_items SET visibility = NULL, metadata_json = '{"visibility":"private"}'
		WHERE id = ?`)
		.run(id);
}

for (const { path, scope, cases } of arrivals()) {
	const otherScope = scope === source ? boundary : source;
	const lane = `${path} in ${scope === source ? "the source" : "the boundary"}`;
	it.each([
		{ label: "metadata-only private origin", origin: peer, heldPrivate: true },
		{ label: "legacy local origin", origin: "local", heldPrivate: false },
		{ label: "incoming metadata-only private copy", origin: peer, metadataPrivate: true },
	])(`${lane} handles $label`, async ({ origin, heldPrivate, metadataPrivate }) => {
		await announce();
		const id = memory({ id: "received-copy", scope: otherScope, origin });
		if (heldPrivate) markLegacyPrivate(id);
		const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const before = row.get(id);
		applyTestArrival(path, scope, 3, now, { origin, metadataPrivate });
		if (path === "ops" && hasUnattributedOrigin(origin)) {
			// Ordinary incremental apply updates the lone copy and stamps the op's scope.
			expect(receivedCopies()).toEqual([
				{ scope_id: scope, origin_device_id: origin, body_text: "incoming" },
			]);
			return;
		}
		expect(row.get(id)).toEqual(before);
		expect(receivedCopies()).toEqual([
			{ scope_id: otherScope, origin_device_id: origin, body_text: "Test body" },
			{ scope_id: scope, origin_device_id: origin, body_text: "incoming" },
		]);
		if (metadataPrivate && path !== "ops")
			expect(
				db().prepare("SELECT visibility FROM memory_items WHERE id <> ?").pluck().get(id),
			).toBe("private");
	});

	it.each([peer, "", "local"])(`${lane} replays origin %j in place`, async (origin) => {
		await announce();
		expect(applyTestArrival(path, scope, 1, now, { origin }).applied).toBe(1);
		const replayWrites = path === "snapshot" && hasUnattributedOrigin(origin) ? 1 : 0;
		for (let repeat = 0; repeat < 2; repeat++)
			expect(applyTestArrival(path, scope, 1, now, { origin }).applied).toBe(replayWrites);
		// The same op ID is acknowledged only once. A new ID with the same clock
		// also has to find the copy already held in this scope.
		if (path === "ops")
			expect(applyTestArrival(path, scope, 1, now, { origin, opId: "same-clock" }).applied).toBe(0);
		expect(receivedCopies()).toEqual([
			{ scope_id: scope, origin_device_id: origin, body_text: "incoming" },
		]);
	});

	it(`${lane} replays without touching a private sibling in the same scope`, async () => {
		await announce();
		const id = memory({ id: "received-copy", scope, origin: peer });
		markLegacyPrivate(id);
		const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const before = row.get(id);
		applyTestArrival(path, scope, 3, now);
		applyTestArrival(path, scope, 3, now, { opId: "sibling-replay" });
		expect(row.get(id)).toEqual(before);
		expect(receivedCopies()).toEqual([
			{ scope_id: scope, origin_device_id: peer, body_text: "Test body" },
			{ scope_id: scope, origin_device_id: peer, body_text: "incoming" },
		]);
	});

	it.each(cases)(
		`${path} in ${scope === source ? "the source" : "the boundary"} handles $label`,
		async (test) => {
			await announce();
			const held = scope === source ? boundary : source;
			const id = memory({
				id: "received-copy",
				scope: held,
				origin: test.origin,
				visibility: test.visibility,
			});
			db()
				.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
				.run(JSON.stringify({ clock_device_id: peer }), id);
			if (test.ambiguous) memory({ id: "received-copy", scope: held, origin: peer });
			if (test.conflictingProof)
				db()
					.prepare(`INSERT INTO memory_source_bindings
		 (entity_id, source_device_id, evidence, created_at) VALUES ('received-copy', 'other-author',
		  'authenticated_namespace', ?)`)
					.run(now);
			const rows = () =>
				db()
					.prepare(`SELECT scope_id, origin_device_id, visibility, body_text
		 FROM memory_items WHERE import_key = 'received-copy' ORDER BY scope_id, body_text`)
					.all();
			const before = rows();
			applyTestArrival(path, scope, test.rev, test.time, { clock: test.clockDevice });
			const incoming = {
				scope_id: scope,
				origin_device_id: peer,
				visibility: "shared",
				body_text: "incoming",
			};
			if (path === "ops" && hasUnattributedOrigin(test.origin)) {
				expect(rows()).toEqual([incoming]);
				return;
			}
			if (test.matches) {
				expect(rows()).toEqual([
					{ ...incoming, scope_id: boundary, body_text: test.keeps ? "Test body" : "incoming" },
				]);
				if (!test.keeps)
					expect(
						db()
							.prepare("SELECT json_extract(metadata_json, '$.scope_id') FROM memory_items")
							.pluck()
							.get(),
					).toBe(boundary);
				if (test.keeps && scope === source && path === "snapshot") {
					applyTestArrival("ops", boundary, 5, now);
					expect(rows()).toEqual([{ ...incoming, scope_id: boundary }]);
				}
			} else {
				expect(rows()).toHaveLength(before.length + 1);
				expect(rows()).toEqual(expect.arrayContaining([...before, incoming]));
			}
		},
	);
	it(`${path} updates only its own copy if both move scopes already hold the same origin (${scope === source ? "source" : "boundary"})`, async () => {
		await announce();
		const held = scope === source ? boundary : source;
		const untouched = memory({ id: "received-copy", scope: held, origin: peer });
		const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const before = row.get(untouched);
		memory({ id: "received-copy", scope, origin: peer });
		applyTestArrival(path, scope, 3, now);
		expect(row.get(untouched)).toEqual(before);
		expect(
			db()
				.prepare(`SELECT scope_id, origin_device_id, visibility, body_text
			FROM memory_items WHERE id <> ?`)
				.all(untouched),
		).toEqual([
			{ scope_id: scope, origin_device_id: peer, visibility: "shared", body_text: "incoming" },
		]);
	});
}

it.each(["private-source", "private-boundary", "local"])(
	"preserves both early copies while recording the move: %s",
	async (kind) => {
		const origin = kind === "local" ? "local" : peer;
		const old = memory({ id: "received-copy", scope: source, origin });
		const moved = memory({ id: "received-copy", scope: boundary, origin });
		db().prepare("UPDATE memory_items SET rev = 3 WHERE id = ?").run(moved);
		if (kind === "private-source") markLegacyPrivate(old);
		if (kind === "private-boundary") markLegacyPrivate(moved);
		const before = receivedCopies();
		await announce();
		expect(receivedCopies()).toEqual(before);
	},
);

it("keeps metadata-only private rows absent from a reset of a recorded scope", async () => {
	await announce();
	const id = memory({ scope: boundary, origin: self });
	markLegacyPrivate(id);
	const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
	const before = row.get(id);
	applyTestArrival("snapshot", boundary, 3, now);
	expect(row.get(id)).toEqual(before);
});

it("keeps the author's restamped memory readable after the boundary proof is lost", async () => {
	mapping();
	await announce({ listMoves: async () => ({ moves: [] }) });
	const session = store.startSession({ cwd: "/tmp/fixture", gitRemote: project });
	const id = store.remember(session, "discovery", "Author's memory", "Local creation");
	expect(scopeOf(id)).toBe(source);
	await announce();
	await restampLocalProjectMoves(store);
	expect(scopeOf(id)).toBe(boundary);
	db()
		.prepare("DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ?")
		.run(boundary);
	expect(
		getEffectiveCachedScopeAuthorization(db(), { deviceId: self, scopeId: boundary }).authorized,
	).toBe(false);
	expect(store.get(id)?.body_text).toBe("Local creation");
});

it("does not change the ordinary key-only op path before recording a move", async () => {
	await announce({ listMoves: async () => ({ moves: [] }) });
	const id = memory({ id: "received-copy", scope: source, origin: peer });
	applyTestArrival("ops", boundary, 3, now);
	expect(scopeOf(id)).toBe(boundary);
	expect(onlyCopyId()).toBe(id);
});

it("applies a boundary op without changing a same-key row in a local-only scope", async () => {
	await announce();
	const id = memory({ id: "received-copy", scope: "local-default", origin: self });
	const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
	const before = row.get(id);
	applyTestArrival("ops", boundary, 3, now);
	expect(row.get(id)).toEqual(before);
	expect(
		db().prepare("SELECT scope_id, body_text FROM memory_items WHERE id <> ?").all(id),
	).toEqual([{ scope_id: boundary, body_text: "incoming" }]);
});

it("does not reconcile two originless copies of the same key", async () => {
	await announce();
	const id = memory({ id: "received-copy", scope: source, origin: "" });
	applyTestArrival("snapshot", boundary, 3, now, { origin: "" });
	expect(scopeOf(id)).toBe(source);
	expect(db().prepare("SELECT scope_id FROM memory_items ORDER BY id").pluck().all()).toEqual([
		source,
		boundary,
	]);
});

it("does not update a boundary copy from a source arrival after losing the boundary proof", async () => {
	await announce();
	const id = memory({ id: "received-copy", scope: boundary, origin: peer });
	const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
	const before = row.get(id);
	db()
		.prepare("DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ?")
		.run(boundary);
	applyTestArrival("snapshot", source, 3, now);
	expect(row.get(id)).toEqual(before);
	expect(
		db().prepare("SELECT scope_id, body_text FROM memory_items WHERE id <> ?").all(id),
	).toEqual([{ scope_id: source, body_text: "incoming" }]);
});

it("syncs the backup directory before restamping a memory", async () => {
	mapping();
	memory();
	await announce();
	const opened = vi.mocked(openSync);
	const synced = vi.mocked(fsyncSync);
	opened.mockClear();
	synced.mockClear();
	const restamp = vi.spyOn(store, "reassignMemoryScope");

	await restampLocalProjectMoves(store);

	const directory = opened.mock.calls.findIndex(([path]) => path === dirname(dbPath));
	expect(directory).toBeGreaterThanOrEqual(0);
	const fd = opened.mock.results[directory]?.value;
	const directoryOpen = opened.mock.invocationCallOrder[directory] ?? Infinity;
	const directorySync = synced.mock.calls.findIndex(
		([value], index) =>
			value === fd && (synced.mock.invocationCallOrder[index] ?? 0) > directoryOpen,
	);
	expect(directorySync).toBeGreaterThanOrEqual(0);
	expect(synced.mock.invocationCallOrder[directorySync]).toBeLessThan(
		restamp.mock.invocationCallOrder[0] ?? 0,
	);
});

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

it.each([{ origin: self }, { visibility: "private" }])(
	"keeps an older-scope copy that the boundary copy cannot replace: %j",
	async (options) => {
		const old = memory({ id: "received-copy", origin: peer, ...options });
		await announce({ listMoves: async () => ({ moves: [] }) });
		pullBoundary();

		await announce();

		expect(scopeOf(old)).toBe(source);
	},
);

it("keeps the newer source contents under the boundary when recording a move after a pull", async () => {
	const id = memory({ id: "received-copy", origin: peer });
	db()
		.prepare("UPDATE memory_items SET rev = 4, metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ clock_device_id: peer, scope_id: source }), id);
	await announce({ listMoves: async () => ({ moves: [] }) });
	pullBoundary();
	await announce();
	expect(store.get(onlyCopyId())).toMatchObject({ scope_id: boundary, body_text: "Test body" });
	expect(
		db()
			.prepare(`SELECT rev, updated_at,
		json_extract(metadata_json, '$.clock_device_id') AS clock_device_id
		FROM memory_items WHERE id = ?`)
			.get(id),
	).toEqual({ rev: 4, updated_at: now, clock_device_id: peer });
	expect(db().prepare("SELECT COUNT(*) FROM replication_ops").pluck().get()).toBe(0);
});

const matrixPaths = ["incremental", "merge snapshot", "replace snapshot", "record move"] as const;
const heldStates = [
	"live",
	"deleted",
	"old-side tombstone",
	"durable tombstone only",
	"unclassified inactive",
] as const;
const heldVisibilities = ["shared", "private column", "private metadata"] as const;
const heldOrigins = [peer, "another-origin", "", "local"] as const;
const incomingKinds = ["upsert", "delete", "reassignment", "inactive"] as const;
const clockOrders = ["newer", "equal", "older"] as const;
const pairScopes = [source, boundary] as const;

type MatrixPath = (typeof matrixPaths)[number];
type MatrixHeld = {
	state: (typeof heldStates)[number];
	scope: string;
	visibility: (typeof heldVisibilities)[number];
	origin: (typeof heldOrigins)[number];
	order: (typeof clockOrders)[number];
};
type MatrixArrival = {
	path: MatrixPath;
	kind: (typeof incomingKinds)[number];
	scope: string;
	origin: string;
	held: MatrixHeld | null;
	wire: "fixture" | "producer" | "producer with retained delete";
};

const matrixHeldVersions = heldStates.flatMap((state) =>
	pairScopes.flatMap((scope) =>
		heldVisibilities.flatMap((visibility) =>
			matrixHeldOrigins(state).flatMap((origin) =>
				clockOrders.map((order) => ({ state, scope, visibility, origin, order })),
			),
		),
	),
);

function matrixHeldOrigins(state: MatrixHeld["state"]): readonly MatrixHeld["origin"][] {
	// Retained tombstones are keyed to an actual author. Blank and "local"
	// cannot turn an otherwise unclassified stored row into a known delete.
	return state === "durable tombstone only" ? [peer, "another-origin"] : heldOrigins;
}

function matrixArrivalScopes(path: MatrixPath, kind: MatrixArrival["kind"]): readonly string[] {
	// The new side goes only to the boundary. Snapshots represent it as an
	// upsert with reassignment metadata. On record, the boundary item has
	// already arrived and the only other copy cleanup considers is in the source.
	if (kind === "reassignment" || path === "record move") return [boundary];
	return pairScopes;
}

function moveMatrix(path: MatrixPath): MatrixArrival[] {
	const held =
		path === "record move"
			? matrixHeldVersions.filter((version) => version.scope === source)
			: matrixHeldVersions;
	// No held copy means no held scope, visibility, origin or clock. A prior
	// broken receive can leave an old-side tombstone even in the boundary.
	return incomingKinds.flatMap((kind) =>
		matrixArrivalScopes(path, kind).flatMap((scope) =>
			matrixIncomingOrigins(path, kind).flatMap((origin) =>
				matrixWireSources(path, kind, origin).flatMap((wire) =>
					[null, ...held].map((version) => ({ path, kind, scope, origin, held: version, wire })),
				),
			),
		),
	);
}

function matrixWireSources(
	path: MatrixPath,
	kind: MatrixArrival["kind"],
	origin: string,
): readonly MatrixArrival["wire"][] {
	// Incremental ops do not come from the snapshot producer. Retained-only
	// evidence can't prove a deletion on an unattributed publisher's row.
	if (path === "incremental") return ["fixture"];
	if (kind === "delete" && !hasUnattributedOrigin(origin))
		return ["fixture", "producer", "producer with retained delete"];
	return ["fixture", "producer"];
}

function matrixIncomingOrigins(path: MatrixPath, kind: MatrixArrival["kind"]): readonly string[] {
	// A paired new side is authored with an origin. Incremental deletes
	// have no stored-origin field in their envelope, only the writer's ID.
	if (kind === "reassignment" || (path === "incremental" && kind === "delete")) return [peer];
	return [peer, "", "local"];
}

const matrixKey = "matrix-copy";
const matrixStart = `${now}|before`;
const matrixEnd = `${now}|matrix-arrival`;
const matrixRev = 2;
const matrixBody = "Incoming version";
const heldRevs = { newer: 1, equal: 2, older: 3 };

function matrixReassignment(revision: number, side: "old" | "new") {
	return {
		operation_id: "matrix-reassignment",
		memory_id: matrixKey,
		old_scope_id: source,
		new_scope_id: boundary,
		revision,
		side,
	};
}

function seedMatrixHeld(input: MatrixArrival): void {
	const held = input.held;
	if (!held) return;
	const rev = heldRevs[held.order];
	const id = memory({
		id: matrixKey,
		scope: held.scope,
		origin: held.origin,
	});
	const live = held.state === "live";
	const visibility = held.visibility === "private column" ? "private" : null;
	const writer =
		(held.state === "durable tombstone only" || held.state === "deleted") &&
		!hasUnattributedOrigin(held.origin)
			? held.origin
			: peer;
	const metadata = {
		clock_device_id: writer,
		...(held.visibility === "shared" ? { visibility: "shared" } : {}),
		...(held.visibility === "private metadata" ? { visibility: "private" } : {}),
		...(held.state === "old-side tombstone"
			? { last_scope_reassignment: matrixReassignment(rev, "old") }
			: {}),
	};
	// Two live copies with the same full clock already name the same content.
	const body = live && held.order === "equal" ? matrixBody : "Held version";
	db()
		.prepare(`UPDATE memory_items SET rev = ?, body_text = ?, active = ?, deleted_at = ?,
			visibility = ?, metadata_json = ? WHERE id = ?`)
		.run(rev, body, live ? 1 : 0, live ? null : now, visibility, JSON.stringify(metadata), id);
	if (held.state === "deleted") seedMatrixDeleteEvidence(held.scope, rev, matrixKey, { writer });
	if (held.state === "durable tombstone only")
		seedRetainedPersonDelete(matrixKey, held.scope, rev, held.origin);
}

function seedRetainedPersonDelete(key: string, scopeId: string, rev: number, author = peer): void {
	retainPersonMoveDelete(db(), { key, scopeId, author, clock: [rev, now, author], verified: true });
}

function seedMatrixDeleteEvidence(
	scopeId: string,
	rev: number,
	key = matrixKey,
	{ writer = peer, legacy = false }: { writer?: string; legacy?: boolean } = {},
): void {
	db()
		.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type,
		payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
		VALUES (?, 'memory_item', ?, 'delete', NULL, ?, ?, ?, ?, ?, ?)`)
		.run(
			legacy ? `~scope-reassign:${scopeId}:0-delete` : `existing-delete:${scopeId}`,
			key,
			rev,
			now,
			writer,
			writer,
			now,
			scopeId,
		);
}

function matrixFixtureItem(input: MatrixArrival): SyncMemorySnapshotItem {
	const inactive = input.kind === "delete" || input.kind === "inactive";
	return {
		entity_id: matrixKey,
		op_type: inactive ? "delete" : "upsert",
		clock_rev: matrixRev,
		clock_updated_at: now,
		clock_device_id: peer,
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "Matrix memory",
			...(inactive
				? { inactive_kind: input.kind === "delete" ? "deleted" : "inactive" }
				: { body_text: matrixBody }),
			scope_id: input.scope,
			visibility: "shared",
			origin_device_id: input.origin,
			active: inactive ? 0 : 1,
			deleted_at: inactive ? now : null,
			metadata_json:
				input.kind === "reassignment"
					? { last_scope_reassignment: matrixReassignment(matrixRev, "new") }
					: {},
			...(input.kind === "reassignment" ? matrixReassignment(matrixRev, "new") : {}),
		}),
	};
}

const matrixProducedItems = new Map<string, SyncMemorySnapshotItem>();

function matrixItem(input: MatrixArrival): SyncMemorySnapshotItem {
	const fixture = matrixFixtureItem(input);
	if (input.wire === "fixture") return fixture;
	const cacheKey = JSON.stringify([input.kind, input.scope, input.origin, input.wire]);
	const cached = matrixProducedItems.get(cacheKey);
	if (cached) return cached;
	// The producer's stored row is independent of the receiver's held copy.
	// Generate the same wire item once, then test it against every receiver state.
	db().exec("SAVEPOINT matrix_producer");
	try {
		seedMatrixProducer(input, fixture);
		const item = producedMoveSnapshot(input.scope).find((row) => row.entity_id === matrixKey);
		if (!item) throw new Error("Matrix producer did not emit its row");
		matrixProducedItems.set(cacheKey, item);
		return item;
	} finally {
		db().exec("ROLLBACK TO matrix_producer; RELEASE matrix_producer");
	}
}

function seedMatrixProducer(input: MatrixArrival, fixture: SyncMemorySnapshotItem) {
	const { scope, origin } = input;
	const id = memory({ id: matrixKey, scope, origin });
	const payload = JSON.parse(fixture.payload_json);
	db()
		.prepare(`UPDATE memory_items SET rev = ?, active = ?, deleted_at = ?, body_text = ?,
		metadata_json = ? WHERE id = ?`)
		.run(
			matrixRev,
			payload.active,
			payload.deleted_at,
			payload.body_text ?? "",
			JSON.stringify({ ...payload.metadata_json, clock_device_id: peer }),
			id,
		);
	if (input.wire === "producer with retained delete")
		seedRetainedPersonDelete(matrixKey, scope, matrixRev, origin);
	else if (input.kind === "delete") seedMatrixDeleteEvidence(scope, matrixRev);
}

function matrixReset(scope: string) {
	return {
		...getSyncResetState(db(), scope),
		scope_id: scope,
		baseline_cursor: matrixEnd,
		reset_required: true as const,
		reason: "generation_mismatch" as const,
	};
}

function matrixOp(input: MatrixArrival, item: SyncMemorySnapshotItem): ReplicationOp {
	return {
		...item,
		op_id: "matrix-arrival",
		entity_type: "memory_item",
		op_type: matrixIncrementalKind(input.kind),
		device_id: peer,
		created_at: now,
		scope_id: input.scope,
		payload_json: input.kind === "delete" ? null : item.payload_json,
	};
}

function matrixIncrementalKind(kind: MatrixArrival["kind"]) {
	if (kind === "reassignment") return "reassign_scope";
	return kind === "delete" ? "delete" : "upsert";
}

async function pullMatrixOp(input: MatrixArrival, op: ReplicationOp) {
	const reset = matrixReset(input.scope);
	const requestExecutor: RequestJsonExecutor = async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/v1/status") {
			return [
				200,
				{
					fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: { ...reset, scope_id: null },
					authorized_scopes: [
						{
							scope_id: input.scope,
							label: "Matrix scope",
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: reset,
						},
					],
				},
			];
		}
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		const scoped = searchParams.get("scope_id") === input.scope;
		if (pathname !== "/v1/ops") throw new Error(`Unexpected matrix request: ${pathname}`);
		return [
			200,
			{
				...reset,
				reset_required: false,
				scope_id: scoped ? input.scope : null,
				ops: scoped ? [op] : [],
				next_cursor: scoped ? matrixEnd : null,
				skipped: 0,
			},
		];
	};
	const result = await syncOnce(db(), peer, ["http://matrix.example.test:47337"], {
		requestExecutor,
		scanner: new SecretScanner(),
	});
	return result.ok;
}

function checksMatrixPullCursor(input: MatrixArrival): boolean {
	// All rows go through authenticated incremental apply. Also exercise the
	// real pull cursor for every version and clock in the tracked S-to-B case.
	// Running full exchange negotiation for every fixture obscures the rule
	// under test and makes the exhaustive matrix too slow for the core suite.
	return (
		input.scope === boundary &&
		input.held?.scope === source &&
		input.origin === peer &&
		input.held.origin === peer &&
		input.held.visibility === "shared"
	);
}

async function receiveMatrixOp(input: MatrixArrival, item: SyncMemorySnapshotItem) {
	const op = matrixOp(input, item);
	if (checksMatrixPullCursor(input)) return pullMatrixOp(input, op);
	const result = applyReplicationOps(db(), [op], self, undefined, {
		activityPeerDeviceId: peer,
		inboundScopeValidation: { peerDeviceId: peer },
	});
	return result.rejected === 0 && result.errors.length === 0;
}

function recordMatrixMove() {
	adoptProjectMoves(
		db(),
		{ coordinatorId, groupId },
		[{ source_scope_id: source, boundary_scope_id: boundary }],
		{ remapProjects: false },
	);
}

async function receiveMatrixItem(input: MatrixArrival, item: SyncMemorySnapshotItem) {
	if (input.path === "record move") {
		recordMatrixMove();
		return true;
	}
	if (input.path === "incremental") return receiveMatrixOp(input, item);
	const apply = input.path === "merge snapshot" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
	return apply(db(), peer, [item], matrixReset(input.scope)).ok;
}

interface MatrixRow {
	id: number;
	scope_id: string;
	origin_device_id: string;
	active: number;
	deleted_at: string | null;
	body_text: string;
	visibility: string | null;
	metadata_json: string;
	rev: number;
	updated_at: string;
	clock_device_id: string;
}

function matrixRows(): MatrixRow[] {
	return db()
		.prepare(`SELECT *, json_extract(metadata_json, '$.clock_device_id') AS clock_device_id
		FROM memory_items WHERE import_key = ? ORDER BY id`)
		.all(matrixKey) as MatrixRow[];
}

async function matrixRollback<T>(name: "scenario" | "ordinary", run: () => Promise<T>): Promise<T> {
	db().exec(`SAVEPOINT ${name}`);
	try {
		return await run();
	} finally {
		db().exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
	}
}

const matrixBytes = (rows: MatrixRow[]) => JSON.stringify(rows);
const isMatrixLive = (row: MatrixRow) => row.active === 1 && row.deleted_at === null;

function matrixExpected(input: MatrixArrival, held: MatrixRow | undefined) {
	const state = input.held;
	const liveIncoming = matrixIncomingState(input.kind) === "live";
	const matches = state?.visibility === "shared" && state.origin === peer;
	const keepsHeld = !!state && matches && matrixKeepsHeld(input, state);
	const retainedBlocks =
		state?.state === "durable tombstone only" &&
		state.origin === input.origin &&
		matrixRetainedDeleteWins(input.path, state.order) &&
		liveIncoming;
	const expectedLive = !retainedBlocks && (keepsHeld ? state?.state === "live" : liveIncoming);
	const scope =
		matches && (state?.scope === boundary || input.scope === boundary) ? boundary : input.scope;
	return {
		matches,
		expectedLive,
		scope,
		clock:
			keepsHeld && held
				? [held.rev, held.updated_at, held.clock_device_id]
				: [matrixRev, now, peer],
		body: keepsHeld && held ? held.body_text : matrixBody,
	};
}

function matrixIncomingState(kind: MatrixArrival["kind"]): MoveState {
	if (kind === "inactive") return "inactive";
	return kind === "delete" ? "deleted" : "live";
}

function matrixRetainedDeleteWins(path: MatrixPath, order: MatrixHeld["order"]): boolean {
	// An equal-clock row that is already live must survive cleanup. A fresh
	// arrival at that clock is still a replay of a deleted version.
	return order === "older" || (order === "equal" && path !== "record move");
}

function matrixKeepsHeld({ path, kind }: MatrixArrival, held: MatrixHeld): boolean {
	const incomingLive = matrixIncomingState(kind) === "live";
	const heldLive = held.state === "live";
	if (incomingLive && held.state === "durable tombstone only")
		return matrixRetainedDeleteWins(path, held.order);
	if (heldLive && !incomingLive) return kind !== "delete" || held.order !== "newer";
	if (incomingLive && !heldLive) return held.state === "deleted" && held.order === "older";
	return held.order !== "newer";
}

function matrixState(held: MatrixHeld): MoveState {
	if (held.state === "old-side tombstone") return "retracted";
	if (held.state === "durable tombstone only") return "deleted";
	return held.state === "unclassified inactive" ? "inactive" : held.state;
}

function matrixPlanFacts(input: MatrixArrival, heldRow: MatrixRow | undefined): MoveFacts {
	const { held } = input;
	const pairedNewSide = input.kind === "reassignment" && input.path === "incremental";
	const deleteOp = input.kind === "delete" && input.path === "incremental";
	return {
		incoming: {
			scopeId: input.scope,
			origin: input.origin,
			shared: true,
			state: matrixIncomingState(input.kind),
			clock: [matrixRev, now, peer],
			kind: pairedNewSide ? "reassignment" : matrixFixtureItem(input).op_type,
			reassignmentSource: pairedNewSide ? source : undefined,
		},
		held:
			held && heldRow
				? [
						{
							id: heldRow.id,
							scopeId: held.scope,
							origin: held.origin,
							shared: held.visibility === "shared",
							state: matrixState(held),
							clock: [heldRow.rev, heldRow.updated_at, heldRow.clock_device_id],
							deleteAuthorized: deleteOp && held.origin === peer && held.visibility === "shared",
						},
					]
				: [],
		pairs: [{ source, boundary, canUseBoundary: true }],
		durableDeletion:
			held?.state === "durable tombstone only" && held.origin === input.origin
				? { clock: [heldRevs[held.order], now, held.origin], scopes: pairScopes }
				: undefined,
		cleanup: input.path === "record move",
		authorizeDelete: deleteOp,
	};
}

function matrixUsesOrdinaryOrigin(input: MatrixArrival): boolean {
	return (
		hasUnattributedOrigin(input.origin) ||
		(input.held !== null && hasUnattributedOrigin(input.held.origin))
	);
}

function matchesWinner(row: MatrixRow, expected: ReturnType<typeof matrixExpected>): boolean {
	const clock = [row.rev, row.updated_at, row.clock_device_id];
	return (
		JSON.stringify(clock) === JSON.stringify(expected.clock) &&
		(!isMatrixLive(row) || row.body_text === expected.body)
	);
}

function checkMatrixCopies(
	input: MatrixArrival,
	before: MatrixRow[],
	ordinary: MatrixRow[],
	rows: MatrixRow[],
) {
	const held = before.find((row) => row.scope_id === input.held?.scope);
	const expectState = matrixExpected(input, held);
	const issues: string[] = [];
	const protectedCopy = held && !expectState.matches ? held : null;
	const preserved = !!held && rows.some((row) => matrixBytes([row]) === matrixBytes([held]));
	const followsOrdinary = matrixBytes(rows) === matrixBytes(ordinary);
	if (protectedCopy && !preserved) {
		// A protected row may change only by the ordinary scoped rules.
		if (followsOrdinary) return { issues, losesLive: false };
		issues.push("protected copy changes outside ordinary policy");
	}

	// A protected private row can share the legacy key and origin with a
	// received shared row. It is not a candidate for this identity's winner.
	const tracked = rows.filter(
		(row) => row.origin_device_id === peer && row.id !== protectedCopy?.id,
	);
	const live = tracked.filter(isMatrixLive);
	const readable = live.length > 0 && live.every((row) => store.get(row.id) !== null);
	const losesLive = expectState.expectedLive && !readable;
	if (losesLive) issues.push("live copy lost or unreadable");
	if (tracked.length > 1 || live.length > Number(expectState.expectedLive))
		issues.push("extra copy of the arriving origin");
	if (expectState.matches && live.some((row) => row.scope_id !== expectState.scope))
		issues.push("matched live copy stays outside the expected scope");
	if (tracked.some((row) => !matchesWinner(row, expectState)))
		issues.push("wrong winning content or clock");
	return { issues, losesLive };
}

function observeMatrix(input: MatrixArrival) {
	return {
		rows: matrixRows(),
		cursor: getReplicationCursor(db(), peer, input.scope)[0],
	};
}

async function matrixOrdinaryResult(input: MatrixArrival, item: SyncMemorySnapshotItem) {
	if (input.path === "record move") {
		const before = observeMatrix(input);
		return { first: before, replay: before };
	}
	return matrixRollback("ordinary", async () => {
		await receiveMatrixItem(input, item);
		const first = observeMatrix(input);
		if (matrixUsesOrdinaryOrigin(input)) await receiveMatrixItem(input, item);
		return { first, replay: observeMatrix(input) };
	});
}

function seedMatrixArrival(input: MatrixArrival, item: SyncMemorySnapshotItem): void {
	seedMatrixHeld(input);
	if (input.path === "record move") {
		applyBootstrapSnapshot(db(), peer, [item], matrixReset(input.scope));
	}
	for (const scope of [undefined, input.scope])
		setReplicationCursor(db(), peer, { lastApplied: matrixStart, lastAcked: matrixStart }, scope);
}

async function checkMatrixScenario(input: MatrixArrival): Promise<string[]> {
	return matrixRollback("scenario", async () => {
		const item = matrixItem(input);
		seedMatrixArrival(input, item);
		const before = matrixRows();
		const ordinary = await matrixOrdinaryResult(input, item);
		if (input.path !== "record move")
			recordProjectBoundaryMigration(db(), {
				sourceScopeId: source,
				boundaryScopeId: boundary,
				state: "committed",
				generation: 1,
			});
		const ok = await receiveMatrixItem(input, item);
		const first = observeMatrix(input);
		if (input.path === "record move") reconcilePreviouslyPulledProjectMove(db(), source, boundary);
		else await receiveMatrixItem(input, item);
		return matrixScenarioIssues(input, {
			before,
			ordinary,
			first,
			replay: observeMatrix(input),
			ok,
		});
	});
}

type MatrixScenarioResult = {
	before: MatrixRow[];
	ordinary: Awaited<ReturnType<typeof matrixOrdinaryResult>>;
	first: ReturnType<typeof observeMatrix>;
	replay: ReturnType<typeof observeMatrix>;
	ok: boolean;
};

function matrixScenarioIssues(input: MatrixArrival, result: MatrixScenarioResult): string[] {
	const { before, first, ordinary } = result;
	const held = before.find((row) => row.scope_id === input.held?.scope);
	const plan = planProjectMove(matrixPlanFacts(input, held));
	const projected = projectMatrixPlan(input, plan, before, ordinary.first.rows);
	const issues = checkMatrixResult(input, result);
	if (matrixProjection(projected) !== matrixProjection(first.rows))
		issues.push("planner's projected rows differ from the arrival result");
	return issues;
}

function matrixProjection(rows: MatrixRow[]) {
	return JSON.stringify(
		rows
			.map((row) =>
				JSON.stringify([
					row.scope_id,
					row.origin_device_id,
					isMatrixLive(row),
					row.rev,
					row.updated_at,
					row.clock_device_id,
					isMatrixLive(row) ? row.body_text : null,
				]),
			)
			.sort(),
	);
}

function projectMatrixPlan(
	input: MatrixArrival,
	plan: MoveOutcome,
	before: MatrixRow[],
	ordinary: MatrixRow[],
): MatrixRow[] {
	if (plan.action === "ordinary") return ordinary;
	const alreadyStored =
		input.path === "record move" ? before.find((row) => row.scope_id === input.scope) : undefined;
	const selected = plan.copy?.id;
	const discarded = new Set(plan.discardCopyIds);
	if (plan.action === "move" || plan.action === "none") {
		const remove = selected || plan.discardStoredArrival ? alreadyStored?.id : undefined;
		return before
			.filter((row) => row.id !== remove && !discarded.has(row.id))
			.map((row) =>
				plan.action === "move" && row.id === selected ? { ...row, scope_id: plan.scopeId } : row,
			);
	}
	const remaining = before.filter((row) => row.id !== selected && !discarded.has(row.id));
	if (alreadyStored || (input.path === "incremental" && input.kind === "delete" && !selected))
		return remaining;
	const live = matrixIncomingState(input.kind) === "live";
	return [
		...remaining,
		{
			id: selected ?? -1,
			scope_id: plan.scopeId,
			origin_device_id: input.origin,
			active: live ? 1 : 0,
			deleted_at: live ? null : now,
			body_text: matrixBody,
			visibility: "shared",
			metadata_json: "{}",
			rev: matrixRev,
			updated_at: now,
			clock_device_id: peer,
		},
	];
}

function checkMatrixResult(
	input: MatrixArrival,
	{ before, ordinary, first, replay, ok }: MatrixScenarioResult,
): string[] {
	if (matrixUsesOrdinaryOrigin(input))
		return JSON.stringify({ first, replay }) === JSON.stringify(ordinary)
			? []
			: ["unattributed arrival differs from ordinary sync"];
	const { issues, losesLive } = checkMatrixCopies(input, before, ordinary.first.rows, first.rows);
	if (!ok && !losesLive) issues.push("arrival failed");
	if (losesLive && replay.cursor === matrixEnd) issues.push("cursor advanced past lost live copy");
	if (matrixBytes(replay.rows) !== matrixBytes(first.rows))
		issues.push("replay changes the result");
	return issues;
}

it.each(matrixPaths)(
	"checks move invariants across the %s input matrix",
	async (path) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(now));
		try {
			vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([self, CANONICAL_PUBLIC_KEY]);
			vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
			await announce({ listMoves: async () => ({ moves: [] }) });
			matrixProducedItems.clear();
			const scenarios = [...moveMatrix(path)];
			const failures = new Map<string, { count: number; example: string }>();
			let failingScenarios = 0;
			for (const input of scenarios) {
				const issues = await checkMatrixScenario(input);
				if (issues.length) failingScenarios++;
				for (const issue of issues) {
					const state = input.held;
					const origin = state?.origin === peer ? "same origin" : state?.origin || "empty";
					const key = `${state?.state ?? "absent"} / ${state?.order ?? "-"} / ${origin} / ${input.kind} / ${issue}`;
					const group = failures.get(key) ?? { count: 0, example: JSON.stringify(input) };
					group.count++;
					failures.set(key, group);
				}
			}
			const summary = [...failures.entries()].map(
				([key, row]) => `${row.count} ${key}: ${row.example}`,
			);
			expect(
				failingScenarios,
				`${path}: ${failingScenarios}/${scenarios.length} combinations failed\n${summary.join("\n")}`,
			).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	},
	600_000,
);

const deletionHistories = [
	{ provenance: "person", pruned: false },
	{ provenance: "person", pruned: true },
	{ provenance: "backfilled person", pruned: false },
	{ provenance: "backfilled person", pruned: true },
	{ provenance: "legacy re-filing", pruned: false },
	{ provenance: "legacy re-filing", pruned: true },
	{ provenance: "none", pruned: false },
] as const;
const heldMoveScopes = [[source], [boundary], pairScopes] as const;
const deletionProofMatrix = deletionHistories.flatMap((history) =>
	heldMoveScopes.flatMap((heldScopes) =>
		[1, 2, 3, 4].flatMap((rev) =>
			pairScopes.flatMap((scopeId) =>
				[identifiedMoveKey, matrixKey].map((key) => ({ history, heldScopes, rev, scopeId, key })),
			),
		),
	),
);
type DeletionProofCase = (typeof deletionProofMatrix)[number];

function seedDeletionProof({ history, rev, key, scopeId }: DeletionProofCase) {
	if (history.provenance === "none") return;
	if (history.provenance === "person") {
		receiveAuthorDelete(key, scopeId, rev);
	} else {
		seedMatrixDeleteEvidence(scopeId, rev, key, {
			legacy: history.provenance === "legacy re-filing",
		});
		db().exec("DROP TABLE memory_tombstones");
		ensureMemoryTombstoneSchema(db());
	}
	if (history.pruned) db().prepare("DELETE FROM replication_ops WHERE entity_id = ?").run(key);
}

function receiveAuthorDelete(key: string, scopeId: string, rev: number) {
	const result = applyReplicationOps(
		db(),
		[
			{
				op_id: "person-deletion",
				entity_type: "memory_item",
				entity_id: key,
				op_type: "delete",
				device_id: peer,
				clock_rev: rev,
				clock_updated_at: now,
				clock_device_id: peer,
				created_at: now,
				scope_id: scopeId,
				payload_json: null,
			},
		],
		self,
		undefined,
		{ inboundScopeValidation: { peerDeviceId: peer } },
	);
	expect(result).toMatchObject({ rejected: 0, errors: [] });
}

function checkDeletionProofProducer(input: DeletionProofCase, proven: boolean) {
	const { key, scopeId, rev, history } = input;
	db().exec("SAVEPOINT proof_producer");
	try {
		const id = memory({ id: key, scope: scopeId, origin: peer });
		db()
			.prepare(`UPDATE memory_items SET rev = ?, active = 0, deleted_at = ?, metadata_json = ?
			WHERE id = ?`)
			.run(rev, now, JSON.stringify({ clock_device_id: peer }), id);
		const items = producedMoveSnapshot(scopeId).filter((item) => item.entity_id === key);
		const kind =
			history.provenance === "legacy re-filing" && !history.pruned ? "retracted" : "inactive";
		expect(items).toHaveLength(1);
		expect(JSON.parse(items[0]?.payload_json ?? "{}").inactive_kind).toBe(
			proven ? "deleted" : kind,
		);
	} finally {
		db().exec("ROLLBACK TO proof_producer; RELEASE proof_producer");
	}
}

async function receiveDeletionProofCase(path: MatrixPath, key: string) {
	if (path === "record move") {
		recordMatrixMove();
		return;
	}
	const input = {
		path,
		kind: "upsert",
		scope: boundary,
		origin: peer,
		held: null,
		wire: "fixture",
	} as const;
	const item = { ...matrixFixtureItem(input), entity_id: key, clock_rev: 1 };
	expect(await receiveMatrixItem(input, item)).toBe(true);
}

function checkProofCopies(
	input: DeletionProofCase,
	proven: boolean,
	before: ReturnType<typeof liveMoveRows>,
	first: ReturnType<typeof liveMoveRows>,
) {
	const newestBefore = Math.max(...before.map((row) => row.rev));
	if (proven && input.rev > newestBefore) {
		if (input.key !== identifiedMoveKey && before.length > 1) expect(first).toEqual(before);
		else expect(first).toEqual([]);
	} else {
		const newest = before.find((row) => row.rev === newestBefore);
		expect(first.some((row) => row.rev === newest?.rev && row.body_text === newest.body_text)).toBe(
			true,
		);
		expect(first.every((row) => store.get(row.id) !== null)).toBe(true);
	}
}

async function checkDeletionProofCase(path: MatrixPath, input: DeletionProofCase) {
	const { key, heldScopes, history } = input;
	if (key === identifiedMoveKey) verifyMoveKey(key);
	seedDeletionProof(input);
	const proven =
		history.provenance === "person" ||
		(history.provenance === "backfilled person" && !history.pruned);
	checkDeletionProofProducer(input, proven);
	for (const scope of heldScopes) seedMoveLive(key, scope, scope === source ? 2 : 3);
	const before = liveMoveRows(key);
	if (path !== "record move") {
		recordProjectBoundaryMigration(db(), {
			sourceScopeId: source,
			boundaryScopeId: boundary,
			state: "committed",
			generation: 1,
		});
	}
	await receiveDeletionProofCase(path, key);
	const first = liveMoveRows(key);
	checkProofCopies(input, proven, before, first);
	if (path === "record move") reconcilePreviouslyPulledProjectMove(db(), source, boundary);
	else await receiveDeletionProofCase(path, key);
	expect(liveMoveRows(key)).toEqual(first);
}

it.each(matrixPaths)(
	"checks deletion provenance across the %s input matrix",
	async (path) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		for (const input of deletionProofMatrix) {
			await matrixRollback("scenario", async () => {
				try {
					await checkDeletionProofCase(path, input);
				} catch (error) {
					throw new Error(`${path}: ${JSON.stringify(input)}`, { cause: error });
				}
			});
		}
	},
	60_000,
);
