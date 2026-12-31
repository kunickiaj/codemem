import assert from "node:assert/strict";
import { copyFileSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { verifyAuthenticatedMemorySource } from "./memory-source-identity.js";
import { ensureMemoryTombstoneSchema } from "./memory-tombstones.js";
import {
	listProjectBoundaryMigrationRecords,
	recordProjectBoundaryMigration,
} from "./project-boundary-migration-records.js";
import {
	type HeldMoveVersion,
	type MoveClock,
	type MoveFacts,
	type MoveOutcome,
	type MoveState,
	planProjectMove,
} from "./project-move-arrival-plan.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { readBackfillState } from "./replication-backfill-state.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import {
	applyBootstrapSnapshot as applySnapshot,
	mergeBootstrapSnapshot as mergeSnapshot,
	SnapshotRecordsOutdatedError,
} from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	getSyncResetState,
	hasUnsyncedSharedMemoryChanges,
	loadMemorySnapshotPageForPeer,
	recordScopeReassignment,
} from "./sync-replication.js";
import { failUnappliedRecording, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";
import { compareVersions } from "./version-clock.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/** Each snapshot names the paired peer that sends it, as a sync pass does. */
const fromPairedPeer =
	(apply: typeof applySnapshot): typeof applySnapshot =>
	(target, sender, items, info, scanner, options) =>
		apply(target, sender, items, info, scanner, {
			...pairedSnapshotSender(target, self, sender),
			...options,
		});
const applyBootstrapSnapshot = fromPairedPeer(applySnapshot);
const mergeBootstrapSnapshot = fromPairedPeer(mergeSnapshot);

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

/** The options that name the paired peer as the sender of changes. */
const asPeer = () => pairedSender(db(), peer);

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

/**
 * Caches the older scope and the boundary, then records the move as an earlier release's
 * adoption did: a committed local record and, unless `remapProjects` is false, the Project's
 * mapping on the boundary. Devices no longer adopt moves, so stores only keep records they had.
 * `listMoves` returning no moves caches the scopes and records nothing.
 */
async function announce(
	overrides: {
		boundary?: string;
		proof?: boolean;
		boundaryMembershipEpoch?: number;
		listMoves?: () => Promise<{ moves: unknown[] }>;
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
	const refreshed = await refreshScopeMembershipCache(db(), {
		...options,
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
		},
	});
	const listed = overrides.listMoves ? (await overrides.listMoves()).moves : [target.scope_id];
	if (refreshed.status === "refreshed" && listed.length && overrides.proof !== false)
		recordMove(target.scope_id, { remap: overrides.remapProjects ?? true });
	return refreshed;
}

/** The committed record, and the boundary mapping, an earlier release's adoption wrote. */
function recordMove(to = boundary, { remap = true }: { remap?: boolean } = {}) {
	if (
		listProjectBoundaryMigrationRecords(db()).some(({ boundaryScopeId }) => boundaryScopeId === to)
	)
		return;
	recordProjectBoundaryMigration(db(), {
		sourceScopeId: source,
		boundaryScopeId: to,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});
	if (remap)
		db()
			.prepare(`UPDATE project_scope_mappings SET scope_id = ?, source = 'project_boundary_migration'
			WHERE workspace_identity = ? AND scope_id = ?`)
			.run(to, project, source);
}

const scopeOf = (id: number) =>
	db().prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(id);
const mappedScope = () =>
	db()
		.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
		.pluck()
		.get(project);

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

describe.each([
	["a merged snapshot", mergeBootstrapSnapshot],
	["a replacing snapshot", applyBootstrapSnapshot],
])("a moved copy that %s changes with a version older than the last check", (_, apply) => {
	const catchUp = () => runReplicationBackfillSlice(db(), { maxRuntimeMs: 60_000 });

	it.each([
		["upsert", 1],
		["delete", 0],
	] as const)("gets its %s logged in the new Space", async (op_type, active) => {
		await announce();
		const id = memory({ id: "received-copy", origin: peer });
		const items = active
			? [arrivingItem("received-copy", boundary, 4, now)]
			: producerInactiveCopy("deleted");
		expect(catchUp().complete).toBe(true);
		expect(readBackfillState(db())?.updatedAt > now).toBe(true);

		const reset = { ...matrixReset(boundary), generation: 7, snapshot_id: "theirs" };
		expect(apply(db(), peer, items, reset).ok).toBe(true);

		const vectors = getMaintenanceJob(db(), VECTOR_MODEL_MIGRATION_JOB)?.metadata;
		expect(vectors).toMatchObject({ trigger: "sync_bootstrap", last_cursor_id: 0 });
		expect(vectors?.pending_upsert_memory_ids ?? []).toEqual(active ? [id] : []);
		if (apply === applyBootstrapSnapshot)
			expect(getSyncResetState(db(), boundary)).toMatchObject({
				generation: 7,
				snapshot_id: "theirs",
			});
		catchUp();
		const copy = db().prepare(
			"SELECT scope_id, rev, active FROM memory_items WHERE import_key = ?",
		);
		expect(copy.all("received-copy")).toEqual([{ scope_id: boundary, rev: 4, active }]);
		const logged = db().prepare(`SELECT op_type, scope_id FROM replication_ops
			WHERE clock_rev = 4 AND op_id LIKE 'backfill:%'`);
		expect(logged.all()).toEqual([{ op_type, scope_id: boundary }]);
		expect(hasUnsyncedSharedMemoryChanges(db()).dirty).toBe(false);
	});
});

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

describe.each([
	["a merged snapshot", mergeBootstrapSnapshot],
	["a replacing snapshot", applyBootstrapSnapshot],
])("an update with an unreadable time in %s, for a moved memory", (_path, apply) => {
	const update = (key: string, rev: number, updatedAt = "zzzz"): SyncMemorySnapshotItem => ({
		entity_id: key,
		op_type: "upsert",
		clock_rev: rev,
		clock_updated_at: updatedAt,
		clock_device_id: peer,
		payload_json: JSON.stringify({
			scope_id: boundary,
			kind: "discovery",
			title: "Moved",
			body_text: "incoming",
			visibility: "shared",
			origin_device_id: peer,
		}),
	});
	const receive = (...items: SyncMemorySnapshotItem[]) =>
		apply(db(), peer, items, matrixReset(boundary));

	it("removes the copies that a recorded deletion covers, and stores nothing", async () => {
		await announce();
		const key = identifiedMoveKey;
		verifyMoveKey(key);
		seedMoveLive(key, source, 2);
		seedMoveLive(key, boundary, 2);
		seedRetainedPersonDelete(key, source, 5);
		expect(receive(update(key, 3))).toMatchObject({ ok: true, applied: 0, deleted: 2 });
		expect(liveMoveRows(key)).toEqual([]);
	});

	it("removes them also when a readable update follows in the same page", async () => {
		await announce();
		const key = identifiedMoveKey;
		verifyMoveKey(key);
		seedMoveLive(key, source, 2);
		seedMoveLive(key, boundary, 2);
		seedRetainedPersonDelete(key, source, 5);
		expect(receive(update(key, 3), update(key, 6, now)).ok).toBe(true);
		expect(liveMoveRows(key)).toMatchObject([{ scope_id: boundary, rev: 6 }]);
	});

	it.each([
		["a copy in its own Space", "destination", 3],
		["an older copy in the other Space", "source", 3],
		["a newer copy in the other Space", "source", 1],
	] as const)("leaves %s as it was without a deletion", async (_case, space, rev) => {
		await announce();
		const key = identifiedMoveKey;
		verifyMoveKey(key);
		seedMoveLive(key, space === "source" ? source : boundary, 2);
		const before = liveMoveRows(key);
		expect(receive(update(key, rev))).toMatchObject({ ok: true, applied: 0, deleted: 0 });
		expect(liveMoveRows(key)).toEqual(before);
	});
});

it("does not use a durable deletion from outside the recorded pair", async () => {
	await announce();
	seedRetainedPersonDelete("received-copy", "unrelated-scope", 4);
	applyTestArrival("snapshot", boundary, 3, now);
	expect(store.get(onlyCopyId())).toMatchObject({ scope_id: boundary, active: 1 });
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

function arrivingItem(
	key: string,
	scope: string,
	rev: number,
	time: string,
	{ clock = peer, origin = peer, metadataPrivate = false } = {},
) {
	return {
		entity_id: key,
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
}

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
		replaces = true,
		key = "received-copy",
	}: {
		clock?: string;
		origin?: string;
		metadataPrivate?: boolean;
		opId?: string;
		validateScope?: boolean;
		/** False when a refused item keeps a snapshot from replacing what is held. */
		replaces?: boolean;
		key?: string;
	} = {},
) {
	const item = arrivingItem(key, scope, rev, time, { clock, origin, metadataPrivate });
	if (path !== "ops") {
		const apply = path === "snapshot" ? applyBootstrapSnapshot : mergeBootstrapSnapshot;
		const result = apply(db(), peer, [item], {
			...getSyncResetState(db(), scope),
			scope_id: scope,
			reset_required: true,
			reason: "generation_mismatch",
		});
		expect(result.ok).toBe(replaces);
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
			...asPeer(),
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
			// Merge considers this newer same-key row too.
			const newer = memory({ id: "received-copy", scope: source, origin: "third-author" });
			db().prepare("UPDATE memory_items SET rev = 4 WHERE id = ?").run(newer);
		}
		const before = receivedCopies();
		const heldRow = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const original = heldRow.get(held);
		const receive = () => {
			const replaces = path !== "snapshot";
			applyTestArrival(path, source, rev, now, { origin, validateScope: true, replaces });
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

		// Nobody vouches for a change to copies that name no author or several.
		expect(ordinary.rows).toEqual(before);
		expect(ordinary.opRecorded).toBe(false);
		expect(receive()).toEqual(ordinary);
		expect(heldRow.get(held)).toEqual(original);
	},
);

it.each([
	["ops", 3, 2],
	["ops", 5, 1],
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
				...asPeer(),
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

describe("a move beside a Project move, from a Space that the held copy is not in", () => {
	const removed = "active = 0, deleted_at = '2026-01-01T00:00:00.000Z'";
	const live = "active = 1, deleted_at = NULL";
	it.each([
		["newer than", "live", live, 4, peer, true],
		["newer than", "removed", removed, 4, peer, true],
		["older than", "removed", removed, 2, "another-device", true],
		["older than", "removed", removed, 2, peer, false],
	])("changes nothing when it is %s a %s copy", async (_, _state, state, rev, writer, isListed) => {
		await announce();
		const id = memory({ id: "received-copy", origin: peer });
		const { newSide } = peerReassignment(id);
		const payload = JSON.parse(newSide.payload_json ?? "{}");
		const throughOtherSpace = {
			...newSide,
			clock_rev: rev,
			payload_json: JSON.stringify({ ...payload, revision: rev, old_scope_id: "space-in-between" }),
		};
		db()
			.prepare(`UPDATE memory_items SET ${state}, rev = 3, metadata_json = ? WHERE id = ?`)
			.run(JSON.stringify({ clock_device_id: writer }), id);
		const row = db().prepare("SELECT * FROM memory_items WHERE import_key = 'received-copy'");
		const before = row.all();

		const result = applyReplicationOps(db(), [throughOtherSpace], self, undefined, {
			...asPeer(),
			inboundScopeValidation: { peerDeviceId: peer },
		});
		expect(result.errors).toEqual([]);
		expect(row.all()).toEqual(before);
		const reasons = db().prepare("SELECT reason FROM unapplied_changes").pluck().all();
		expect(reasons).toEqual(isListed ? ["unclear_move"] : []);
	});
});

it.each(["merge", "replace"] as const)(
	"keeps live boundary content when a %s snapshot carries a newer old-side marker",
	async (mode) => {
		await announce({ listMoves: async () => ({ moves: [] }) });
		const id = memory({ id: "received-copy", origin: peer });
		const { oldSide } = peerReassignment(id);
		db().exec("SAVEPOINT serving_copy");
		expect(applyReplicationOps(db(), [oldSide], self, undefined, asPeer()).applied).toBe(1);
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
						...asPeer(),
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
			...asPeer(),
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
		...(path === "ops"
			? [{ label: "incoming metadata-only private copy", origin: peer, metadataPrivate: true }]
			: []),
	])(`${lane} handles $label`, async ({ origin, heldPrivate, metadataPrivate }) => {
		await announce();
		const id = memory({ id: "received-copy", scope: otherScope, origin });
		if (heldPrivate) markLegacyPrivate(id);
		const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const before = row.get(id);
		applyTestArrival(path, scope, 3, now, { origin, metadataPrivate });
		expect(row.get(id)).toEqual(before);
		const incoming = { scope_id: scope, origin_device_id: origin, body_text: "incoming" };
		expect(receivedCopies()).toEqual([
			{ scope_id: otherScope, origin_device_id: origin, body_text: "Test body" },
			// A copy that names no author keeps a change by anybody out.
			...(hasUnattributedOrigin(origin) ? [] : [incoming]),
		]);
	});

	if (path !== "ops")
		it(`${lane} refuses an incoming metadata-only private copy`, async () => {
			await announce();
			const id = memory({ id: "received-copy", scope: otherScope, origin: peer });
			const before = db().prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
			// A private memory reaches a device only through its author's personal Space.
			expect(() =>
				applyTestArrival(path, scope, 3, now, { origin: peer, metadataPrivate: true }),
			).toThrow("scope_mismatch");
			expect(db().prepare("SELECT * FROM memory_items WHERE id = ?").get(id)).toEqual(before);
			expect(receivedCopies()).toEqual([
				{ scope_id: otherScope, origin_device_id: peer, body_text: "Test body" },
			]);
		});

	it.each(["", "local"])(`${lane} refuses origin %j`, async (origin) => {
		await announce();
		expect(applyTestArrival(path, scope, 1, now, { origin }).applied).toBe(0);
		expect(receivedCopies()).toEqual([]);
	});

	it(`${lane} replays the sender's own memory in place`, async () => {
		await announce();
		expect(applyTestArrival(path, scope, 1, now).applied).toBe(1);
		for (let repeat = 0; repeat < 2; repeat++)
			expect(applyTestArrival(path, scope, 1, now).applied).toBe(0);
		// The same op ID is acknowledged only once. A new ID with the same clock
		// also has to find the copy already held in this scope.
		if (path === "ops")
			expect(applyTestArrival(path, scope, 1, now, { opId: "same-clock" }).applied).toBe(0);
		expect(receivedCopies()).toEqual([
			{ scope_id: scope, origin_device_id: peer, body_text: "incoming" },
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
			if (test.origin !== peer || test.conflictingProof) {
				// The held copy or a stored proof says that the sender didn't write the memory.
				expect(rows()).toEqual(before);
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

it("does not change the ordinary key-only op path before recording a move", async () => {
	await announce({ listMoves: async () => ({ moves: [] }) });
	const id = memory({ id: "received-copy", scope: source, origin: peer });
	applyTestArrival("ops", boundary, 3, now);
	expect(scopeOf(id)).toBe(boundary);
	expect(onlyCopyId()).toBe(id);
});

it("refuses a boundary op for a memory that this device keeps in a local-only scope", async () => {
	await announce();
	const id = memory({ id: "received-copy", scope: "local-default", origin: self });
	const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
	const before = row.get(id);
	applyTestArrival("ops", boundary, 3, now);
	expect(row.get(id)).toEqual(before);
	expect(
		db().prepare("SELECT scope_id, body_text FROM memory_items WHERE id <> ?").all(id),
	).toEqual([]);
});

it("refuses a move of a local-only copy, also when another device has used the change's ID", async () => {
	await announce();
	const id = memory({ id: "received-copy", scope: source, origin: peer });
	db()
		.prepare(`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
			VALUES ('received-copy', ?, 'local_creation', ?)`)
		.run(peer, now);
	db()
		.prepare("UPDATE replication_scopes SET authority_type = 'local' WHERE scope_id = ?")
		.run(source);
	const change: ReplicationOp = {
		op_id: "arrived",
		entity_type: "memory_item",
		entity_id: "received-copy",
		op_type: "upsert",
		payload_json: JSON.stringify({
			scope_id: boundary,
			kind: "discovery",
			title: "Incoming",
			body_text: "incoming",
			visibility: "shared",
			origin_device_id: peer,
		}),
		clock_rev: 3,
		clock_updated_at: now,
		clock_device_id: peer,
		device_id: peer,
		created_at: now,
		scope_id: boundary,
	};
	const arrive = () => applyReplicationOps(db(), [change], self, undefined, asPeer());
	const refused = arrive();
	expect(refused).toMatchObject({ applied: 0, rejected: 1 });
	db()
		.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, clock_rev,
			clock_updated_at, clock_device_id, device_id, created_at)
			VALUES (?, 'memory_item', 'memory:other', 'upsert', 1, ?, ?, ?, ?)`)
		.run(change.op_id, now, "device-other", "device-other", now);

	expect(arrive()).toEqual(refused);
	expect(scopeOf(id)).toBe(source);
});

it.each(["ops", "snapshot merge"])(
	"removes the moved copies with a deletion, except one that is local only (%s)",
	async (path) => {
		await announce();
		const [kept, moved] = [source, boundary].map((scope) =>
			memory({ id: "received-copy", scope, origin: peer }),
		);
		db()
			.prepare(`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
				VALUES ('received-copy', ?, 'local_creation', ?)`)
			.run(peer, now);
		db()
			.prepare("UPDATE replication_scopes SET authority_type = 'local' WHERE scope_id = ?")
			.run(source);
		const said = { origin_device_id: peer, visibility: "shared", inactive_kind: "deleted" };
		const payload_json = JSON.stringify(said);
		const clock = { clock_rev: 3, clock_updated_at: now, clock_device_id: peer };
		const item = { entity_id: "received-copy", op_type: "delete" as const, payload_json, ...clock };
		if (path === "ops") {
			const envelope = { op_id: "deleted", entity_type: "memory_item", device_id: peer };
			const op = { ...item, ...envelope, created_at: now, scope_id: boundary };
			applyReplicationOps(db(), [op], self, undefined, asPeer());
		} else {
			const reset = { ...getSyncResetState(db(), boundary), scope_id: boundary };
			const required = { reset_required: true, reason: "generation_mismatch" } as const;
			mergeBootstrapSnapshot(db(), peer, [item], { ...reset, ...required });
		}
		const live = db().prepare("SELECT id FROM memory_items WHERE active = 1").pluck().all();
		expect({ live, moved: live.includes(moved) }).toEqual({ live: [kept], moved: false });
	},
);

it("applies the creator's boundary op beside a same-key row in a local-only scope", async () => {
	await announce();
	const id = memory({ id: identifiedMoveKey, scope: "local-default", origin: self });
	const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
	const before = row.get(id);
	applyTestArrival("ops", boundary, 3, now, { key: identifiedMoveKey });
	expect(row.get(id)).toEqual(before);
	expect(
		db().prepare("SELECT scope_id, body_text FROM memory_items WHERE id <> ?").all(id),
	).toEqual([{ scope_id: boundary, body_text: "incoming" }]);
});

it.each([
	["ops", false],
	["snapshot merge", false],
	["snapshot", false],
	["ops", true],
	["snapshot merge", true],
	["snapshot", true],
] as const)(
	"records a deletion that a move leaves unapplied because two copies could be meant, by %s (record broken: %s)",
	async (path, broken) => {
		if (broken) {
			failUnappliedRecording(db());
			vi.spyOn(console, "warn").mockImplementation(() => {});
		}
		await announce();
		const key = "received-copy";
		const items = producerInactiveCopy("deleted", key);
		for (const rev of [2, 3]) seedMoveLive(key, boundary, rev);
		const before = liveMoveRows(key);

		if (path === "ops") receiveAuthorDelete(key, boundary, 4);
		else {
			const apply = path === "snapshot merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
			expect(apply(db(), peer, items, matrixReset(boundary)).ok).toBe(true);
		}

		if (path !== "snapshot") expect(liveMoveRows(key)).toEqual(before);
		expect(
			db().prepare("SELECT kind, reason, path, peer_device_id FROM unapplied_changes").all(),
		).toEqual(
			broken
				? []
				: [
						{
							kind: "deletion",
							reason: "copies_not_settled",
							path: path === "ops" ? "pull" : "snapshot",
							peer_device_id: peer,
						},
					],
		);
	},
);

it("refuses another copy of a memory that names no author", async () => {
	await announce();
	const id = memory({ id: "received-copy", scope: source, origin: "" });
	applyTestArrival("snapshot", boundary, 3, now, { origin: "" });
	expect(scopeOf(id)).toBe(source);
	expect(db().prepare("SELECT scope_id FROM memory_items").pluck().all()).toEqual([source]);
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
		{ ...asPeer(), inboundScopeValidation: { peerDeviceId: peer } },
	);
	expect(result).toMatchObject({ rejected: 0, errors: [] });
}

const matrixPaths = ["ops", "snapshot merge", "snapshot"] as const;
const arrivalKinds = ["upsert", "delete", "reassignment", "inactive"] as const;
const pairScopes = [source, boundary] as const;
type MatrixPath = (typeof matrixPaths)[number];
type ArrivalKind = (typeof arrivalKinds)[number];

// These are runtime cases, one for each caller and kind. The named tests above
// also exercise the Codex findings and the inactive and durable-delete reviews.
const callerCases = matrixPaths.flatMap((path) => arrivalKinds.map((kind) => ({ path, kind })));

it.each(callerCases)("$path gathers facts for $kind", async ({ path, kind }) => {
	await announce();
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
	// A snapshot with a refused item replaces nothing.
	const replaces = input.path !== "snapshot";
	await deliverMoveCase(input.path, input.kind, { replaces });
	const rows = receiveCaseRows();
	db().exec("ROLLBACK TO ordinary_arrival; RELEASE ordinary_arrival");
	await announce();
	await deliverMoveCase(input.path, input.kind, { replaces });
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
];

it.each(attributedCases)("keeps live content for $name ($path)", async (input) => {
	await announce();
	seedHistoricalMoveCase(input);
	await deliverMoveCase(input.path, input.kind);
	expect(liveMoveRows("received-copy")).toMatchObject([
		{ scope_id: boundary, body_text: input.kind === "delete" ? "Test body" : "Incoming version" },
	]);
});

it.each<HistoricalCase>([
	{
		name: "equal-clock delete leaves the live copy in its Space",
		path: "ops",
		kind: "delete",
		state: "live",
		rev: 2,
	},
	{
		name: "older delete leaves the newer copy in its Space",
		path: "ops",
		kind: "delete",
		state: "live",
		rev: 3,
	},
])("a losing deletion changes nothing: $name", async (input) => {
	await announce();
	seedHistoricalMoveCase(input);
	const before = receiveCaseRows();
	await deliverMoveCase(input.path, input.kind);
	expect(receiveCaseRows()).toEqual(before);
});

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

async function deliverMoveCase(
	path: MatrixPath,
	kind: ArrivalKind,
	{ replaces = true } = {},
): Promise<void> {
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
			{ ...asPeer(), inboundScopeValidation: { peerDeviceId: peer } },
		);
		expect(result).toMatchObject({ errors: [], rejections: [] });
		return;
	}
	const apply = path === "snapshot merge" ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
	expect(apply(db(), peer, [item], matrixReset(boundary)).ok).toBe(replaces);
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

function* modeledCopies(): Generator<ModeledCopy> {
	yield {};
	for (const scopeId of pairScopes) {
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
	const authorizeDelete = path === "ops" && kind === "delete";
	const authored = kind === "reassignment" || kind === "old side" || authorizeDelete;
	const origins = authored ? [peer] : [peer, "", "local"];
	const scopes = kind === "reassignment" ? [boundary] : pairScopes;
	return scopes.flatMap((scopeId) =>
		origins.map((origin) => ({ scopeId, origin, kind, authorizeDelete })),
	);
}

function* arrivalFacts(): Generator<MoveFacts> {
	for (const path of matrixPaths) {
		for (const kind of [...arrivalKinds, "old side"] as const) {
			for (const arrival of modeledArrivals(path, kind)) yield* factsForArrival(arrival);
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

function* factsForArrival({
	scopeId,
	origin,
	kind,
	authorizeDelete,
}: ReturnType<typeof modeledArrivals>[number]): Generator<MoveFacts> {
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
	for (const { copy, provenClock } of modeledCopies()) {
		for (const canUseBoundary of [true, false]) {
			const held = copy
				? [{ ...copy, deleteAuthorized: authorizeDelete && copy.origin === peer && copy.shared }]
				: [];
			const scopes = canUseBoundary ? pairScopes : [scopeId];
			yield {
				incoming,
				held,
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
}

type PlannedMove = Exclude<MoveOutcome, { action: "ordinary" }>;

function checkFreshLiveArrival({ incoming, durableDeletion }: MoveFacts, plan: PlannedMove) {
	if (incoming.state !== "live") return;
	const writes = plan.action === "apply" || plan.action === "both";
	if (durableDeletion && compareVersions(durableDeletion.clock, incoming.clock) >= 0) {
		assert(!writes, "retained deletion allowed stale or equal-clock content to reappear");
		return;
	}
	if (writes) return;
	assert(
		plan.copy && ["live", "deleted"].includes(plan.copy.state),
		"live arrival has no surviving candidate",
	);
	const order = compareVersions(plan.copy.clock, incoming.clock);
	assert(plan.copy.state === "live" ? order >= 0 : order > 0);
}

function checkLiveCopyRemoved(facts: MoveFacts, plan: PlannedMove, row: HeldMoveVersion) {
	const { incoming, durableDeletion } = facts;
	if (incoming.state === "live" && plan.copy?.id === row.id) {
		assert(
			compareVersions(incoming.clock, row.clock) >= 0,
			"older live arrival replaced a newer row",
		);
		return;
	}
	const deletion = plan.discardCopyIds?.includes(row.id) ? durableDeletion?.clock : undefined;
	const proven = deletion ?? (incoming.state === "deleted" ? incoming.clock : undefined);
	assert(proven, "live row lost without deletion proof");
	assert(compareVersions(proven, row.clock) > 0, "live row lost to an equal or older deletion");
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
	for (const scopes of newestScopes) {
		for (const rev of [undefined, 1, 2, 3, 4]) {
			yield* [undefined, peer].map((verifiedOrigin) =>
				modelRetainedDeletion(scopes, rev, verifiedOrigin),
			);
		}
	}
}

function modelRetainedDeletion(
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
	return {
		ranks,
		facts: {
			incoming: {
				scopeId: boundary,
				origin: peer,
				shared: true,
				state: "live",
				clock: [1, now, peer],
				kind: "upsert",
			},
			held: live,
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
	expect(count).toBe(25_636);
});

describe("a retained move plan with Project records", () => {
	it("checks the record before keeping a newer stored copy by moving it", async () => {
		await announce();
		const id = memory({ id: "received-copy", origin: peer });
		db()
			.prepare("UPDATE memory_items SET rev = 5, metadata_json = ? WHERE id = ?")
			.run(JSON.stringify({ clock_device_id: peer }), id);
		seedRetainedPersonDelete("received-copy", source, 3);
		const config = join(String(process.env.CODEMEM_KEYS_DIR), `records-${sequence}.json`);
		writeFileSync(
			config,
			JSON.stringify({ sync_coordinator_url: coordinatorId, sync_coordinator_group: groupId }),
		);
		vi.stubEnv("CODEMEM_CONFIG", config);
		await confirmTestProjectSpaces(db(), { coordinatorUrl: coordinatorId, groupId, records: {} });

		const op = {
			op_id: "arrived:3",
			entity_type: "memory_item",
			entity_id: "received-copy",
			op_type: "upsert" as const,
			clock_rev: 3,
			clock_updated_at: now,
			clock_device_id: peer,
			device_id: peer,
			scope_id: boundary,
			created_at: now,
			payload_json: JSON.stringify({
				scope_id: boundary,
				kind: "discovery",
				title: "Moved",
				body_text: "incoming",
				visibility: "shared",
				origin_device_id: peer,
			}),
		};
		applyReplicationOps(db(), [op], self, undefined, asPeer());

		expect(scopeOf(id)).toBe(source);
		expect(
			db().prepare("SELECT count(*) FROM replication_ops WHERE op_id = 'arrived:3'").pluck().get(),
		).toBe(0);
	});
});

describe("a retained move plan that redirects a snapshot item", () => {
	it.each(["snapshot", "snapshot merge"] as const)(
		"%s leaves the item out when the record names the snapshot's Space, not the plan's",
		async (path) => {
			await announce();
			const moved = memory({ id: "received-copy", scope: boundary, origin: peer });
			const before = db().prepare("SELECT * FROM memory_items WHERE id = ?").get(moved);
			const config = join(String(process.env.CODEMEM_KEYS_DIR), `records-${sequence}.json`);
			writeFileSync(
				config,
				JSON.stringify({ sync_coordinator_url: coordinatorId, sync_coordinator_group: groupId }),
			);
			vi.stubEnv("CODEMEM_CONFIG", config);
			// The record keeps garden in the older Space. The committed move would file it in the boundary.
			await confirmTestProjectSpaces(db(), {
				coordinatorUrl: coordinatorId,
				groupId,
				records: { garden: source },
			});
			const item = {
				entity_id: "received-copy",
				op_type: "upsert" as const,
				clock_rev: 3,
				clock_updated_at: now,
				clock_device_id: peer,
				payload_json: JSON.stringify({
					scope_id: source,
					project: "garden",
					kind: "discovery",
					title: "Moved",
					body_text: "incoming",
					visibility: "shared",
					origin_device_id: peer,
				}),
			};

			const apply = path === "snapshot" ? applyBootstrapSnapshot : mergeBootstrapSnapshot;
			// Records that may predate the snapshot hold it, since the sender's may be newer.
			expect(() => apply(db(), peer, [item], matrixReset(source))).toThrow(
				SnapshotRecordsOutdatedError,
			);
			const applied = apply(db(), peer, [item], matrixReset(source), undefined, {
				recordsReadSinceArrival: () => true,
			});
			expect(applied.ok).toBe(true);

			expect(db().prepare("SELECT * FROM memory_items WHERE id = ?").get(moved)).toEqual(before);
			expect(receivedCopies()).toEqual([
				{ scope_id: boundary, origin_device_id: peer, body_text: "Test body" },
			]);
		},
	);
});
