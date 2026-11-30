import assert from "node:assert/strict";
import { copyFileSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { connect, connectReadOnly } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { verifyAuthenticatedMemorySource } from "./memory-source-identity.js";
import { ensureMemoryTombstoneSchema } from "./memory-tombstones.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { reconcilePreviouslyPulledProjectMove } from "./project-move-arrival.js";
import {
	compareMoveClock,
	type HeldMoveVersion,
	type MoveClock,
	type MoveFacts,
	type MoveOutcome,
	type MoveState,
	planProjectMove,
} from "./project-move-arrival-plan.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { projectMoveSourceCounts, restampLocalProjectMoves } from "./project-move-device.js";
import * as repositoryEvidence from "./repository-mapping-aliases.js";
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
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	recordReplicationOp,
	recordScopeReassignment,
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
let seedDbPath: string | undefined;
const db = () => store.db;
const options = { groupIds: [groupId], coordinatorId };
const signingKey = { runtimeSigningKey: { deviceId: self, publicKey: CANONICAL_PUBLIC_KEY } };
const plannerMatrixName = "checks the pure planner against the fact matrix";

beforeEach(({ task }) => {
	if (task.name === plannerMatrixName) return;
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	dbPath = join(String(process.env.CODEMEM_KEYS_DIR), `project-moves-${++sequence}.sqlite`);
	copyFileSync(seededMoveStore(), dbPath);
	store = new MemoryStore(dbPath, signingKey);
});

function seededMoveStore(): string {
	if (seedDbPath) return seedDbPath;
	const path = join(String(process.env.CODEMEM_KEYS_DIR), "project-moves-seed.sqlite");
	const seed = new MemoryStore(path, signingKey);
	try {
		recordTestLocalIdentity(seed.db, self);
		seed.db
			.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		 VALUES (?, ?, ?, ?)`)
			.run(peer, CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), now);
	} finally {
		seed.close();
	}
	seedDbPath = path;
	return path;
}

afterEach(({ task }) => {
	if (task.name === plannerMatrixName) return;
	store.close();
	vi.restoreAllMocks();
	vi.mocked(openSync).mockClear();
	vi.mocked(fsyncSync).mockClear();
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
		boundaryMembershipEpoch?: number;
		listMoves?: () => Promise<unknown>;
		onlyBoundary?: boolean;
		onlySource?: boolean;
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
	const ownMemberships = [
		cacheMember(scope, self),
		{
			...cacheMember(target, self),
			membership_epoch: overrides.boundaryMembershipEpoch ?? target.membership_epoch,
		},
	].filter(({ scope_id }) => scope_id === source || overrides.proof !== false);
	return refreshScopeMembershipCache(db(), {
		...options,
		syncBoundaryMigrationEnabled: overrides.remapProjects ?? true,
		fetchers: {
			async listScopes() {
				const items = overrides.onlySource ? [scope] : [scope, target];
				return { version: 1, items: overrides.onlyBoundary ? [target] : items };
			},
			async getScopeSnapshot(_group, id) {
				const selected = id === source ? scope : target;
				const members = [
					cacheMember(selected, peer),
					...ownMemberships.filter(({ scope_id }) => scope_id === id),
				];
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
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toMatchObject({
		held: true,
	});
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

it("records the move while disabled but does not remap or restamp", async () => {
	mapping();
	const id = memory();
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "off");
	await announce({ remapProjects: false });
	expect(getProjectBoundaryMigrationHold(db(), boundary)).toMatchObject({ held: true });
	expect(mappedScope()).toBe(source);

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

it.each(["remapped", "remapped then disabled", "receive-only", "no move"])(
	"serves an offline write only at its current Project boundary (%s)",
	async (state) => {
		const moved = state.startsWith("remapped");
		mapping();
		if (state === "receive-only") vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "off");
		if (state === "remapped then disabled") {
			await announce();
			vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "off");
		}
		const id = memory({ id: "offline-write" });
		recordReplicationOp(db(), { memoryId: id, opType: "upsert", deviceId: self, scopeId: source });
		if (state !== "remapped then disabled")
			await announce(
				state === "no move" ? { listMoves: async () => ({ moves: [] }) } : { remapProjects: moved },
			);
		const read = (scopeId: string) => {
			const ops = db()
				.prepare("SELECT * FROM replication_ops WHERE scope_id = ?")
				.all(scopeId) as ReplicationOp[];
			return filterReplicationOpsForSync(db(), ops, peer, { localDeviceId: self, scopeId })[0];
		};
		const reset = getSyncResetState(db(), source);
		const older = loadMemorySnapshotPageForPeer(db(), {
			peerDeviceId: peer,
			scopeId: source,
			snapshotId: reset.snapshot_id,
			baselineCursor: reset.baseline_cursor,
			generation: reset.generation,
		});
		expect.soft(read(source)).toHaveLength(moved ? 0 : 1);
		expect(older.items).toHaveLength(moved ? 0 : 1);
		if (!moved) return;

		await restampLocalProjectMoves(store);
		const sent = read(boundary);
		expect(sent).toHaveLength(1);
		const receiver = connect(":memory:");
		try {
			for (let retry = 0; retry < 2; retry++)
				expect(applyReplicationOps(receiver, sent, peer).errors).toEqual([]);
			expect(
				receiver
					.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'offline-write'")
					.pluck()
					.all(),
			).toEqual([boundary]);
		} finally {
			receiver.close();
		}
	},
);

function outboundSnapshot(scopeId: string, database = db(), limit?: number) {
	const reset = getSyncResetState(database, scopeId);
	return loadMemorySnapshotPageForPeer(database, {
		peerDeviceId: peer,
		scopeId,
		snapshotId: reset.snapshot_id,
		baselineCursor: reset.baseline_cursor,
		generation: reset.generation,
		limit,
	}).items;
}

function opsIn(scopeId: string) {
	return db()
		.prepare("SELECT * FROM replication_ops WHERE scope_id = ?")
		.all(scopeId) as ReplicationOp[];
}

const movePageTransports = ["incremental pull", "snapshot", "push recheck"] as const;
type MovePageTransport = (typeof movePageTransports)[number];

function movePageKeys(transport: MovePageTransport) {
	if (transport === "snapshot")
		return outboundSnapshot(source, db(), 3).map(({ entity_id }) => entity_id);
	const ops = opsIn(source);
	const allowed =
		transport === "push recheck"
			? opsStillSendableToPeer(db(), ops, peer, self)
			: filterReplicationOpsForSync(db(), ops, peer, { localDeviceId: self, scopeId: source })[0];
	return allowed
		.filter(({ op_type }) => op_type === "upsert")
		.map(({ entity_id }) => entity_id)
		.sort();
}

function recordOlderCopies(ids: number[]) {
	for (const memoryId of ids)
		recordReplicationOp(db(), { memoryId, opType: "upsert", deviceId: self, scopeId: source });
}

it.each(["destination access is revoked", "the daemon needs attention"])(
	"keeps adopted copies off the older setup while %s",
	async (blocker) => {
		mapping();
		const moving = memory({ id: "moving-copy" });
		recordOlderCopies([
			moving,
			memory({ id: "unmoved-copy", project: "https://git.example.test/org/unmoved.git" }),
		]);
		expect((await announce()).status).toBe("refreshed");
		expect(mappedScope()).toBe(boundary);
		vi.spyOn(db(), "backup").mockRejectedValueOnce(new Error("backup write failed"));
		await expect(restampLocalProjectMoves(store)).rejects.toThrow("backup");

		if (blocker === "destination access is revoked") {
			expect((await announce({ proof: false })).status).toBe("refreshed");
			expect(
				getEffectiveCachedScopeAuthorization(db(), { deviceId: self, scopeId: boundary })
					.authorized,
			).toBe(false);
		} else {
			db().exec("INSERT INTO sync_daemon_state(id, phase) VALUES (1, 'needs_attention')");
		}
		await restampLocalProjectMoves(store);
		expect(scopeOf(moving)).toBe(source);
		for (const transport of movePageTransports) {
			expect(movePageKeys(transport)).toEqual(["unmoved-copy"]);
		}

		if (blocker === "destination access is revoked")
			expect((await announce({ boundaryMembershipEpoch: 2 })).status).toBe("refreshed");
		else db().exec("UPDATE sync_daemon_state SET phase = NULL");
		await restampLocalProjectMoves(store);
		expect(scopeOf(moving)).toBe(boundary);
		expect(outboundSnapshot(boundary).map(({ entity_id }) => entity_id)).toEqual(["moving-copy"]);
		for (const transport of movePageTransports) {
			expect(movePageKeys(transport)).toEqual(["unmoved-copy"]);
		}
	},
);

it.each(movePageTransports)(
	"reads repository evidence once for a mixed page with 24 pending moves (%s)",
	async (transport) => {
		mapping();
		const moving = Array.from({ length: 24 }, (_, index) =>
			memory({ id: `moving-${index}`, origin: index % 2 === 0 ? self : "local" }),
		);
		recordOlderCopies([
			...moving,
			memory({ id: "received", origin: peer }),
			memory({ id: "unrelated", project: "https://git.example.test/org/unrelated.git" }),
		]);
		await announce();
		const read = vi.spyOn(repositoryEvidence, "readRepositoryIdentitySnapshot");

		expect(movePageKeys(transport)).toEqual(["received", "unrelated"]);
		expect(read).toHaveBeenCalledOnce();
		read.mockClear();
		db()
			.prepare(`UPDATE sessions SET git_remote = ?
		WHERE id = (SELECT session_id FROM memory_items WHERE id = ?)`)
			.run("https://git.example.test/org/unrelated.git", moving[0]);
		expect(movePageKeys(transport)).toEqual(["moving-0", "received", "unrelated"]);
		expect(read).toHaveBeenCalledOnce();
	},
);

it.each(movePageTransports)(
	"skips repository evidence before adoption and after restamping (%s)",
	async (transport) => {
		mapping();
		recordOlderCopies([memory({ id: "local-copy" }), memory({ id: "received", origin: peer })]);
		await announce({ onlySource: true });
		const read = vi.spyOn(repositoryEvidence, "readRepositoryIdentitySnapshot");
		expect(movePageKeys(transport)).toEqual(["local-copy", "received"]);
		expect(read).not.toHaveBeenCalled();

		await announce();
		await restampLocalProjectMoves(store);
		read.mockClear();
		expect(movePageKeys(transport)).toEqual(["received"]);
		expect(read).not.toHaveBeenCalled();
	},
);

it.each(["incremental pull", "snapshot", "push"] as const)(
	"holds a claimable local write without stalling received copies (%s)",
	async (transport) => {
		mapping();
		const id = memory({ id: "startup-offline-write", origin: "local" });
		const received = memory({ id: "received-while-moving", origin: peer });
		for (const [index, memoryId] of [id, received].entries())
			recordReplicationOp(db(), {
				memoryId,
				opType: "upsert",
				deviceId: self,
				scopeId: source,
				createdAt: `2026-11-28T00:00:0${index}.000Z`,
			});
		await announce();
		const held = vi.fn();
		const outbound = (scopeId: string) => {
			if (transport === "snapshot") return outboundSnapshot(scopeId);
			const ops = opsIn(scopeId);
			if (transport === "push")
				return opsStillSendableToPeer(db(), ops, peer, self, { onProjectMoveHeld: held });
			return filterReplicationOpsForSync(db(), ops, peer, {
				localDeviceId: self,
				scopeId,
				onProjectMoveHeld: held,
			})[0];
		};
		expect(outbound(source).map(({ entity_id }) => entity_id)).toEqual(["received-while-moving"]);
		if (transport !== "snapshot")
			expect(held).toHaveBeenCalledWith(
				expect.objectContaining({ entity_id: "startup-offline-write" }),
				null,
			);
		await restampLocalProjectMoves(store);
		expect(outbound(boundary)).toHaveLength(1);
		const [sent] = filterReplicationOpsForSync(db(), opsIn(boundary), peer, {
			localDeviceId: self,
			scopeId: boundary,
		});
		const receiver = connect(":memory:");
		try {
			for (let retry = 0; retry < 2; retry++)
				expect(applyReplicationOps(receiver, sent, peer).errors).toEqual([]);
			expect(
				receiver
					.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'startup-offline-write'")
					.pluck()
					.all(),
			).toEqual([boundary]);
		} finally {
			receiver.close();
		}
	},
);

it("serves older copies when the refresh failed before adopting a move", async () => {
	mapping();
	await announce({ remapProjects: false, onlySource: true });
	memory({ id: "received-at-start", origin: peer });
	memory({ id: "own-at-start" });
	const refresh = await announce({
		listMoves: async () => {
			throw new Error("coordinator offline");
		},
	});
	expect(refresh.status).toBe("stale");
	expect(outboundSnapshot(source).map(({ entity_id }) => entity_id)).toEqual([
		"own-at-start",
		"received-at-start",
	]);
});

it("continues snapshot pagination past a held copy without sending it", async () => {
	mapping();
	memory({ id: "a-received", origin: peer });
	memory({ id: "b-held", origin: "" });
	memory({ id: "c-received", origin: peer });
	await announce();
	const reset = getSyncResetState(db(), source);
	const options = {
		peerDeviceId: peer,
		scopeId: source,
		snapshotId: reset.snapshot_id,
		baselineCursor: reset.baseline_cursor,
		generation: reset.generation,
		limit: 1,
	};
	const first = loadMemorySnapshotPageForPeer(db(), options);
	expect(first.items.map(({ entity_id }) => entity_id)).toEqual(["a-received"]);
	expect(first.nextPageToken).toBeTruthy();
	const last = loadMemorySnapshotPageForPeer(db(), { ...options, pageToken: first.nextPageToken });
	expect(last.items.map(({ entity_id }) => entity_id)).toEqual(["c-received"]);
	expect(last.nextPageToken).toBeNull();
});

it("releases old writes after a successful empty move-log read", async () => {
	mapping();
	await announce({ remapProjects: false, onlySource: true });
	memory({ id: "still-older" });
	const listMoves = vi.fn(async () => ({ moves: [] }));
	await announce({ onlySource: true, listMoves });
	expect(listMoves).toHaveBeenCalledOnce();
	getSyncResetState(db(), source);
	const reopened = connectReadOnly(dbPath);
	try {
		expect(outboundSnapshot(source, reopened).map(({ entity_id }) => entity_id)).toEqual([
			"still-older",
		]);
	} finally {
		reopened.close();
	}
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

function seedRetainedPersonDelete(key: string, scopeId: string, rev: number, author = peer): void {
	retainPersonMoveDelete(db(), { key, scopeId, author, clock: [rev, now, author], verified: true });
}

function seedMatrixDeleteEvidence(
	scopeId: string,
	rev: number,
	key: string,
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

function matrixReset(scope: string) {
	return {
		...getSyncResetState(db(), scope),
		scope_id: scope,
		baseline_cursor: `${now}|matrix-arrival`,
		reset_required: true as const,
		reason: "generation_mismatch" as const,
	};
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

const matrixPaths = ["ops", "snapshot merge", "snapshot", "record move"] as const;
const arrivalKinds = ["upsert", "delete", "reassignment", "inactive"] as const;
const pairScopes = [source, boundary] as const;
type MatrixPath = (typeof matrixPaths)[number];
type ArrivalKind = (typeof arrivalKinds)[number];

// These are runtime cases, one for each caller and kind. The named tests above
// also exercise the Codex findings and the inactive and durable-delete reviews.
const callerCases = matrixPaths.flatMap((path) => arrivalKinds.map((kind) => ({ path, kind })));

it.each(callerCases)("$path gathers facts for $kind", async ({ path, kind }) => {
	await seedRecordedMove(path);
	seedMoveLive("received-copy", source, 1);
	await deliverMoveCase(path, kind);
	const live = liveMoveRows("received-copy");
	if (kind === "delete") {
		expect(live).toEqual([]);
	} else {
		expect(live).toMatchObject([
			{ scope_id: boundary, body_text: kind === "inactive" ? "Test body" : "Incoming version" },
		]);
	}
});

type HistoricalCase = {
	name: string;
	path: MatrixPath;
	kind: ArrivalKind;
	state: "live" | "deleted" | "retracted";
	rev: number;
	scope?: string;
	origin?: string;
};

// Representatives of the failure groups in the original database matrix.
// Blank and "local" live, deleted, and retracted copies must defer to ordinary
// sync. Attributed arrivals exercise the separate clock and re-filing rules.
const legacyCases: HistoricalCase[] = [
	{
		name: "blank origin with a newer live row",
		path: "ops",
		kind: "upsert",
		state: "live",
		rev: 3,
		scope: boundary,
		origin: "",
	},
	{
		name: "local origin with an equal-clock delete",
		path: "snapshot merge",
		kind: "upsert",
		state: "deleted",
		rev: 2,
		scope: boundary,
		origin: "local",
	},
	{
		name: "blank origin with a newer delete",
		path: "ops",
		kind: "upsert",
		state: "deleted",
		rev: 3,
		scope: boundary,
		origin: "",
	},
	{
		name: "blank origin with an equal-clock retraction",
		path: "snapshot",
		kind: "upsert",
		state: "retracted",
		rev: 2,
		scope: boundary,
		origin: "",
	},
	{
		name: "local origin with a newer retraction",
		path: "snapshot merge",
		kind: "upsert",
		state: "retracted",
		rev: 3,
		scope: boundary,
		origin: "local",
	},
	{
		name: "paired reassignment over an unattributed live row",
		path: "ops",
		kind: "reassignment",
		state: "live",
		rev: 3,
		scope: boundary,
		origin: "",
	},
	{
		name: "paired reassignment over an unattributed deleted row",
		path: "snapshot",
		kind: "reassignment",
		state: "deleted",
		rev: 2,
		scope: boundary,
		origin: "local",
	},
	{
		name: "paired reassignment over an unattributed retraction",
		path: "snapshot merge",
		kind: "reassignment",
		state: "retracted",
		rev: 3,
		scope: boundary,
		origin: "",
	},
];

it.each(legacyCases)("preserves ordinary sync for $name ($path)", async (input) => {
	await announce({ listMoves: async () => ({ moves: [] }) });
	seedHistoricalMoveCase(input);
	db().exec("SAVEPOINT ordinary_arrival");
	await deliverMoveCase(input.path, input.kind);
	const rows = receiveCaseRows();
	db().exec("ROLLBACK TO ordinary_arrival; RELEASE ordinary_arrival");
	await announce();
	await deliverMoveCase(input.path, input.kind);
	expect(receiveCaseRows()).toEqual(rows);
});

const attributedCases: HistoricalCase[] = [
	{ name: "upsert tied with a delete", path: "ops", kind: "upsert", state: "deleted", rev: 2 },
	{
		name: "upsert tied with an old-side retraction",
		path: "snapshot merge",
		kind: "upsert",
		state: "retracted",
		rev: 2,
	},
	{
		name: "upsert older than an old-side retraction",
		path: "snapshot",
		kind: "upsert",
		state: "retracted",
		rev: 3,
	},
	{
		name: "equal-clock delete leaves the live source winner readable",
		path: "ops",
		kind: "delete",
		state: "live",
		rev: 2,
	},
	{
		name: "older delete leaves the newer source winner readable",
		path: "ops",
		kind: "delete",
		state: "live",
		rev: 3,
	},
	{
		name: "paired reassignment tied with a delete",
		path: "snapshot merge",
		kind: "reassignment",
		state: "deleted",
		rev: 2,
	},
	{
		name: "paired reassignment tied with an old-side retraction",
		path: "snapshot",
		kind: "reassignment",
		state: "retracted",
		rev: 2,
	},
	{
		name: "paired reassignment older than an old-side retraction",
		path: "ops",
		kind: "reassignment",
		state: "retracted",
		rev: 3,
	},
	{
		name: "recording a move with an upsert tied with a delete",
		path: "record move",
		kind: "upsert",
		state: "deleted",
		rev: 2,
	},
	{
		name: "recording a move with a retraction newer than the boundary arrival",
		path: "record move",
		kind: "upsert",
		state: "retracted",
		rev: 3,
	},
	{
		name: "recording a move with a paired reassignment tied with a delete",
		path: "record move",
		kind: "reassignment",
		state: "deleted",
		rev: 2,
	},
	{
		name: "recording a move with a paired reassignment tied with an old-side retraction",
		path: "record move",
		kind: "reassignment",
		state: "retracted",
		rev: 2,
	},
];

it.each(attributedCases)("keeps live content for $name ($path)", async (input) => {
	await seedRecordedMove(input.path);
	seedHistoricalMoveCase(input);
	await deliverMoveCase(input.path, input.kind);
	expect(liveMoveRows("received-copy")).toMatchObject([
		{ scope_id: boundary, body_text: input.kind === "delete" ? "Test body" : "Incoming version" },
	]);
});

function seedRecordedMove(path: MatrixPath) {
	return path === "record move" ? announce({ listMoves: async () => ({ moves: [] }) }) : announce();
}

function receiveCaseRows() {
	return db()
		.prepare(`SELECT scope_id, origin_device_id, active, deleted_at, rev, body_text
		FROM memory_items WHERE import_key = 'received-copy' ORDER BY scope_id, id`)
		.all();
}

function pairedCaseMetadata(side: "old" | "new", revision: number) {
	return {
		operation_id: "caller-reassignment",
		memory_id: "received-copy",
		old_scope_id: source,
		new_scope_id: boundary,
		revision,
		side,
	};
}

function seedHistoricalMoveCase(input: HistoricalCase) {
	const { scope = source, origin = peer, state, rev } = input;
	const key = "received-copy";
	const id = memory({ id: key, scope, origin });
	const marker = state === "retracted" ? pairedCaseMetadata("old", rev) : undefined;
	db()
		.prepare(`UPDATE memory_items SET rev = ?, active = ?, deleted_at = ?, metadata_json = ?
		WHERE id = ?`)
		.run(
			rev,
			Number(state === "live"),
			state === "live" ? null : now,
			JSON.stringify({ clock_device_id: peer, last_scope_reassignment: marker }),
			id,
		);
	if (state === "deleted") seedMatrixDeleteEvidence(scope, rev, key);
}

function callerSnapshot(kind: ArrivalKind): SyncMemorySnapshotItem {
	const active = kind !== "delete" && kind !== "inactive";
	const reassignment = kind === "reassignment" ? pairedCaseMetadata("new", 2) : undefined;
	const inactiveKind = { delete: "deleted", inactive: "inactive" } as const;
	return {
		entity_id: "received-copy",
		op_type: active ? "upsert" : "delete",
		clock_rev: 2,
		clock_updated_at: now,
		clock_device_id: peer,
		payload_json: JSON.stringify({
			scope_id: boundary,
			origin_device_id: peer,
			visibility: "shared",
			title: "Move caller",
			body_text: active ? "Incoming version" : "",
			active: Number(active),
			deleted_at: active ? null : now,
			inactive_kind: kind === "delete" || kind === "inactive" ? inactiveKind[kind] : undefined,
			metadata_json: { last_scope_reassignment: reassignment },
			...reassignment,
		}),
	};
}

async function deliverMoveCase(path: MatrixPath, kind: ArrivalKind): Promise<void> {
	const item = callerSnapshot(kind);
	if (path === "ops") {
		const opTypes = {
			upsert: "upsert",
			delete: "delete",
			reassignment: "reassign_scope",
			inactive: "upsert",
		} as const;
		const result = applyReplicationOps(
			db(),
			[
				{
					...item,
					op_id: "caller-arrival",
					entity_type: "memory_item",
					op_type: opTypes[kind],
					scope_id: boundary,
					device_id: peer,
					created_at: now,
					payload_json: kind === "delete" ? null : item.payload_json,
				},
			],
			self,
			undefined,
			{ inboundScopeValidation: { peerDeviceId: peer } },
		);
		expect(result).toMatchObject({ errors: [], rejections: [] });
		return;
	}
	const apply = path === "snapshot merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
	expect(apply(db(), peer, [item], matrixReset(boundary)).ok).toBe(true);
	if (path === "record move") await announce();
}

const heldStates = ["live", "deleted", "retracted", "inactive", "retained deletion"] as const;
const modeledOrigins = [peer, "another-origin", "", "local"] as const;
const modeledRevs = [1, 2, 3] as const;
const modeledStates: Record<ArrivalKind, MoveState> = {
	upsert: "live",
	delete: "deleted",
	reassignment: "live",
	inactive: "inactive",
};

type ModeledCopy = {
	copy?: HeldMoveVersion;
	provenClock?: MoveClock;
};

function* modeledCopies(path: MatrixPath): Generator<ModeledCopy> {
	yield {};
	for (const scopeId of path === "record move" ? [source] : pairScopes) {
		for (const state of heldStates) yield* copiesInScope(scopeId, state);
	}
}

function* copiesInScope(
	scopeId: string,
	state: (typeof heldStates)[number],
): Generator<ModeledCopy> {
	const retained = state === "retained deletion";
	const origins = retained ? [peer, "another-origin"] : modeledOrigins;
	const copyState = retained ? "deleted" : state;
	for (const origin of origins) {
		for (const rev of modeledRevs) {
			const clock = [rev, now, origin || peer] as const;
			const provenClock = retained ? clock : undefined;
			for (const shared of [true, false]) {
				yield {
					copy: { id: 1, scopeId, shared, origin, clock, state: copyState },
					provenClock,
				};
			}
		}
	}
}

type ModeledKind = ArrivalKind | "old side";

function modeledArrivals(path: MatrixPath, kind: ModeledKind) {
	const cleanup = path === "record move";
	const authorizeDelete = path === "ops" && kind === "delete";
	const authored = kind === "reassignment" || kind === "old side" || authorizeDelete;
	const origins = authored ? [peer] : [peer, "", "local"];
	const scopes = cleanup || kind === "reassignment" ? [boundary] : pairScopes;
	return scopes.flatMap((scopeId) =>
		origins.map((origin) => ({
			scopeId,
			origin,
			kind,
			cleanup,
			authorizeDelete,
		})),
	);
}

function* arrivalFacts(): Generator<MoveFacts> {
	for (const path of matrixPaths) {
		for (const kind of [...arrivalKinds, "old side"] as const) {
			for (const arrival of modeledArrivals(path, kind)) yield* factsForArrival(path, arrival);
		}
	}
}

const modeledKinds: Record<ModeledKind, MoveFacts["incoming"]["kind"]> = {
	upsert: "upsert",
	delete: "delete",
	reassignment: "reassignment",
	inactive: "upsert",
	"old side": "reassignment",
};

function* factsForArrival(
	path: MatrixPath,
	{ scopeId, origin, kind, cleanup, authorizeDelete }: ReturnType<typeof modeledArrivals>[number],
): Generator<MoveFacts> {
	const incoming: MoveFacts["incoming"] = {
		scopeId,
		origin,
		shared: true,
		clock: [2, now, peer],
		kind: modeledKinds[kind],
		state: kind === "old side" ? "retracted" : modeledStates[kind],
		reassignmentSource: kind === "reassignment" ? source : undefined,
		reassignmentBoundary: kind === "old side" ? boundary : undefined,
	};
	for (const { copy, provenClock } of modeledCopies(path)) {
		for (const canUseBoundary of [true, false]) {
			const held = copy
				? [{ ...copy, deleteAuthorized: authorizeDelete && copy.origin === peer && copy.shared }]
				: [];
			const scopes = canUseBoundary ? pairScopes : [scopeId];
			yield {
				incoming,
				held,
				cleanup,
				authorizeDelete,
				durableDeletion: modeledDeletion({ copy, provenClock }, origin, scopes),
				pairs: [{ source, boundary, canUseBoundary }],
			};
		}
	}
}

function modeledDeletion(
	{ copy, provenClock }: ModeledCopy,
	origin: string,
	scopes: readonly string[],
): MoveFacts["durableDeletion"] {
	if (!provenClock || copy?.origin !== origin || !scopes.includes(copy.scopeId)) return undefined;
	return { clock: provenClock, scopes };
}

function keepsHeld(plan: Exclude<MoveOutcome, { action: "ordinary" }>, row: HeldMoveVersion) {
	if (plan.discardCopyIds?.includes(row.id)) return false;
	return plan.copy?.id !== row.id || plan.action === "move" || plan.action === "none";
}

function keepsStoredArrival(plan: Exclude<MoveOutcome, { action: "ordinary" }>) {
	return (
		!plan.discardStoredArrival && !(plan.copy && (plan.action === "move" || plan.action === "none"))
	);
}

function checkPlannerOutcome(facts: MoveFacts) {
	const plan = planProjectMove(facts);
	const { incoming, held } = facts;
	if (
		hasUnattributedOrigin(incoming.origin) ||
		held.some((row) => hasUnattributedOrigin(row.origin))
	) {
		assert.equal(plan.action, "ordinary");
		return;
	}
	assert(plan.action !== "ordinary");
	checkSelectedCopies(facts, plan);
	checkFreshLiveArrival(facts, plan);
	for (const row of held) {
		if (row.state === "live" && !keepsHeld(plan, row)) checkLiveCopyRemoved(facts, plan, row);
	}
	if (facts.cleanup && incoming.state === "live" && !keepsStoredArrival(plan)) {
		checkStoredArrivalRemoved(facts, plan);
	}
}

type PlannedMove = Exclude<MoveOutcome, { action: "ordinary" }>;

function checkFreshLiveArrival(
	{ cleanup, incoming, durableDeletion }: MoveFacts,
	plan: PlannedMove,
) {
	if (cleanup || incoming.state !== "live") return;
	const writes = plan.action === "apply" || plan.action === "both";
	if (durableDeletion && compareMoveClock(durableDeletion.clock, incoming.clock) >= 0) {
		assert(!writes, "retained deletion allowed stale or equal-clock content to reappear");
		return;
	}
	if (writes) return;
	assert(
		plan.copy && ["live", "deleted"].includes(plan.copy.state),
		"live arrival has no surviving candidate",
	);
	const order = compareMoveClock(plan.copy.clock, incoming.clock);
	assert(plan.copy.state === "live" ? order >= 0 : order > 0);
}

function checkLiveCopyRemoved(facts: MoveFacts, plan: PlannedMove, row: HeldMoveVersion) {
	const { incoming, durableDeletion } = facts;
	if (incoming.state === "live" && plan.copy?.id === row.id) {
		assert(
			compareMoveClock(incoming.clock, row.clock) >= 0,
			"older live arrival replaced a newer row",
		);
		return;
	}
	const deletion = plan.discardCopyIds?.includes(row.id) ? durableDeletion?.clock : undefined;
	const proven = deletion ?? (incoming.state === "deleted" ? incoming.clock : undefined);
	assert(proven, "live row lost without deletion proof");
	assert(compareMoveClock(proven, row.clock) > 0, "live row lost to an equal or older deletion");
}

function checkStoredArrivalRemoved({ incoming, durableDeletion }: MoveFacts, plan: PlannedMove) {
	if (plan.discardStoredArrival) {
		assert(durableDeletion && compareMoveClock(durableDeletion.clock, incoming.clock) > 0);
		return;
	}
	assert(plan.copy && ["live", "deleted"].includes(plan.copy.state));
	const order = compareMoveClock(plan.copy.clock, incoming.clock);
	assert(plan.copy.state === "live" ? order >= 0 : order > 0);
}

function checkSelectedCopies(facts: MoveFacts, plan: Exclude<MoveOutcome, { action: "ordinary" }>) {
	const ids = [...(plan.discardCopyIds ?? []), ...(plan.copy ? [plan.copy.id] : [])];
	for (const id of ids) {
		const row = facts.held.find((copy) => copy.id === id);
		assert(row?.shared, "planner selected a private or absent copy");
		assert(facts.authorizeDelete ? row.deleteAuthorized : row.origin === facts.incoming.origin);
	}
	if (plan.action === "move" || plan.action === "both") {
		assert(facts.pairs.some((pair) => pair.canUseBoundary && pair.boundary === plan.scopeId));
	}
}

function* retainedDeleteFacts(): Generator<{ facts: MoveFacts; ranks: number[] }> {
	const newestScopes = [[source], [boundary], pairScopes] as const;
	for (const path of matrixPaths) {
		for (const scopes of newestScopes) {
			for (const rev of [undefined, 1, 2, 3, 4]) {
				yield* [undefined, peer].map((verifiedOrigin) =>
					modelRetainedDeletion(path, scopes, rev, verifiedOrigin),
				);
			}
		}
	}
}

function modelRetainedDeletion(
	path: MatrixPath,
	scopes: readonly string[],
	rev: number | undefined,
	verifiedOrigin: string | undefined,
): { facts: MoveFacts; ranks: number[] } {
	const live = scopes.map(
		(scopeId, id): HeldMoveVersion => ({
			id,
			scopeId,
			origin: peer,
			shared: true,
			state: "live",
			clock: [scopeId === source ? 2 : 3, now, peer],
		}),
	);
	const ranks = live.map((copy) => copy.clock[0]);
	const cleanup = path === "record move";
	const stored = cleanup ? live.pop() : undefined;
	return {
		ranks,
		facts: {
			incoming: {
				scopeId: stored?.scopeId ?? boundary,
				origin: peer,
				shared: true,
				state: "live",
				clock: stored?.clock ?? [1, now, peer],
				kind: "upsert",
			},
			held: live,
			cleanup,
			verifiedOrigin,
			pairs: [{ source, boundary, canUseBoundary: true }],
			durableDeletion:
				rev === undefined ? undefined : { clock: [rev, now, peer], scopes: pairScopes },
		},
	};
}

function checkRetainedDeleteOutcome({ facts, ranks }: { facts: MoveFacts; ranks: number[] }) {
	const plan = planProjectMove(facts);
	assert(plan.action !== "ordinary");
	const newest = Math.max(...ranks);
	const proven = facts.durableDeletion?.clock[0] ?? 0;
	const preservesAmbiguity = !facts.verifiedOrigin && ranks.length > 1;
	const live = facts.held.filter((row) => keepsHeld(plan, row)).map((row) => row.clock[0]);
	if (facts.cleanup && keepsStoredArrival(plan)) live.push(facts.incoming.clock[0]);
	if (proven > newest && !preservesAmbiguity) {
		assert.equal(live.length, 0);
		assert.equal(plan.action, "none");
	} else if (proven > newest) {
		assert.deepEqual(live, ranks);
	} else {
		assert(live.includes(newest), "a non-winning deletion hid the newest stored row");
	}
}

it(plannerMatrixName, () => {
	let count = 0;
	for (const facts of arrivalFacts()) {
		try {
			checkPlannerOutcome(facts);
		} catch (cause) {
			throw new Error(`Planner arrival: ${JSON.stringify(facts)}`, { cause });
		}
		count++;
	}
	for (const input of retainedDeleteFacts()) {
		try {
			checkRetainedDeleteOutcome(input);
		} catch (cause) {
			throw new Error(`Planner retained delete: ${JSON.stringify(input)}`, { cause });
		}
		count++;
	}
	expect(count).toBe(28_124);
});
