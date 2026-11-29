import { fsyncSync, lstatSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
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
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	recordScopeReassignment,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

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
				expect(row.get(id)).toEqual({ scope_id: source, active: 0, deleted_at: now });
		}
		expect(onlyCopyId()).toBe(id);
		expect(row.get(id)).toEqual({ scope_id: boundary, active: 1, deleted_at: null });
		expect(store.get(id)).toMatchObject({ scope_id: boundary, body_text: "Test body" });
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
	])(`${lane} keeps both copies with $label`, async ({ origin, heldPrivate, metadataPrivate }) => {
		await announce();
		const id = memory({ id: "received-copy", scope: otherScope, origin });
		if (heldPrivate) markLegacyPrivate(id);
		const row = db().prepare("SELECT * FROM memory_items WHERE id = ?");
		const before = row.get(id);
		applyTestArrival(path, scope, 3, now, { origin, metadataPrivate });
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
		for (let repeat = 0; repeat < 2; repeat++)
			expect(applyTestArrival(path, scope, 1, now, { origin }).applied).toBe(0);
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
