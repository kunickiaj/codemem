import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EXPECTED_KEY_ID } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { legacySourceSendRefusal } from "./legacy-source-cutoff.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "./legacy-source-history-store.js";
import { LEGACY_SOURCE_RECEIPT_FIELD } from "./legacy-source-receipt.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import {
	getOrCreateOpaqueProjectAssignment,
	persistPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { advanceSpaceMigrationDevice } from "./space-migration-device.js";
import {
	restampAllCommittedNamedAttachments,
	restampCommittedNamedAttachment,
} from "./space-migration-restamp.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	getSyncResetState,
	recordReplicationOp,
	recordScopeReassignment,
	setReplicationCursor,
} from "./sync-replication.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

/** The backup a device writes beside its store before it moves any memory. */
const backupPath = (db: { name: string }) => `${db.name}.before-project-moves.sqlite`;
const request = {
	groupId: "group-a",
	sourceScopeId: "fixture-legacy-source",
	nonce: "fixture-history",
};
const deviceId = "fixture-local-device";
const peer = "fixture-peer";
const name = "Café";
const now = "2026-11-28T00:00:00.000Z";

it("advances a committed assignment and counts the rows left at the selected source", async () => {
	const f = await committedFixture();
	const authored = addCopy(1);
	const replica = addCopy(2, { author: peer });
	const otherProject = addCopy(3, { memoryProject: "Other", sessionProject: "Other" });
	const result = await advanceSpaceMigrationDevice(
		{ db, dbPath: join(directory, "device.sqlite") },
		{
			groupId: request.groupId,
			coordinatorUrl: "https://coordinator.example.test",
			sourceScopeIds: new Set([request.sourceScopeId]),
		},
	);
	expect(result).toMatchObject({ moved: 2, remainingRows: 1 });
	expect(scopeOf(authored)).toBe(f.key.destinationScopeId);
	expect(scopeOf(replica)).toBe(f.key.destinationScopeId);
	expect(scopeOf(otherProject)).toBe(request.sourceScopeId);
});
let directory: string;
let db: Database.Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "named-author-move-"));
	db = new Database(join(directory, "device.sqlite"));
	initTestSchema(db);
	recordTestLocalIdentity(db, deviceId);
	insertTestPeer(db, peer);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	ensureMemorySourceIdentitySchema(db);
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function install(entries: LegacySourceHistoryEntry[]) {
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			version: 2,
			complete: true,
			sourceGeneration: entries.length,
			entries,
		},
		request,
	);
}

function laterAttempt(
	first: LegacySourceHistoryEntry,
	state: "cancelled" | "prepared",
): LegacySourceHistoryEntry {
	return {
		...first,
		sourceGeneration: 2,
		state,
		key: {
			...first.key,
			attemptId: "later-attempt",
			assignmentId: "later-assignment",
			destinationScopeId: "later-destination",
		},
	};
}

async function committedFixture({
	projectName = name,
	beforeBinding,
	destinationMember = true,
	sourceOnly = [],
}: {
	projectName?: string | null;
	beforeBinding?: () => void;
	destinationMember?: boolean;
	sourceOnly?: string[];
} = {}) {
	install([]);
	const { key } = getOrCreateOpaqueProjectAssignment(db, { ...request, projectName });
	for (const [scopeId, kind] of [
		[key.sourceScopeId, "team"],
		[key.destinationScopeId, "managed_project"],
	]) {
		db.prepare(`INSERT INTO replication_scopes
			(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
			VALUES (?, ?, ?, 'coordinator', 'https://coordinator.example.test', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			kind,
			key.groupId,
			now,
			now,
		);
		const members =
			scopeId === key.sourceScopeId ? [deviceId, peer, ...sourceOnly] : [deviceId, peer];
		for (const member of members) {
			if (scopeId === key.destinationScopeId && member === deviceId && !destinationMember) continue;
			db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
				VALUES (?,?,'member','active',1,?)`).run(scopeId, member, now);
		}
	}
	await refreshTestScopeRows(db);
	const prepared: LegacySourceHistoryEntry = {
		key,
		sourceGeneration: 1,
		state: "prepared",
		initiatorDeviceId: deviceId,
		initiatorKeyId: EXPECTED_KEY_ID,
		// The coordinator lists every member of the Space, including ones the Project leaves out.
		participantDeviceIds: [deviceId, peer, ...sourceOnly],
		createsDestination: true,
	};
	install([prepared]);
	beforeBinding?.();
	expect(
		persistPrivateProjectAssignment(db, key, {
			localDeviceId: deviceId,
			initiatorDeviceId: deviceId,
			initiatorKeyId: EXPECTED_KEY_ID,
			sourceGeneration: 1,
			projectName,
		}),
	).toBe(true);
	const committed = { ...prepared, state: "committed" as const };
	install([committed]);
	return { key, committed, store: { db, deviceId } };
}

function addCopy(
	index: number,
	{
		memoryProject = name,
		sessionProject = name,
		author = deviceId,
		synthetic = false,
		verified = true,
	}: {
		memoryProject?: string | null;
		sessionProject?: string | null;
		author?: string;
		synthetic?: boolean;
		verified?: boolean;
	} = {},
) {
	const entityId = `memory-source-v1:${Buffer.from(author).toString("base64url")}:00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
	const session = db
		.prepare("INSERT INTO sessions(started_at,project,user) VALUES (?,?,?)")
		.run(now, sessionProject, synthetic ? "sync" : "fixture-author");
	if (verified)
		db.transaction(() =>
			verifyAuthenticatedMemorySource(db, { entityId, verifiedPeerDeviceId: author }),
		)();
	db.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id,import_key,project,origin_device_id,visibility,rev)
		VALUES (?,'discovery','fixture','body',?,?,?,?,?,?,'shared',1)`).run(
		session.lastInsertRowid,
		now,
		now,
		request.sourceScopeId,
		entityId,
		memoryProject,
		author,
	);
	return entityId;
}

/** A copy filed in the Project before this Space gained a member the Project leaves out. */
function fileInProject(key: { destinationScopeId: string }, importKey: string) {
	db.prepare("UPDATE memory_items SET scope_id = ? WHERE import_key = ?").run(
		key.destinationScopeId,
		importKey,
	);
}

function scopeOf(key: string) {
	return db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").pluck().get(key);
}

function ops() {
	return db
		.prepare<[], ReplicationOp>("SELECT * FROM replication_ops ORDER BY created_at, op_id")
		.all();
}

it("moves verified authored rows once, preserves opaque-name evidence and stamps current receipt generation", async () => {
	const f = await committedFixture();
	install([f.committed, laterAttempt(f.committed, "cancelled")]);
	const authored = addCopy(1, { memoryProject: "Cafe\u0301", sessionProject: name });
	const residual = [
		addCopy(2, { memoryProject: "CAFÉ", sessionProject: "CAFÉ" }),
		addCopy(3, { memoryProject: "Ambiguous source" }),
	];
	const relabeled = [
		addCopy(4, { author: peer }),
		addCopy(5, { synthetic: true }),
		addCopy(6, { verified: false }),
		addCopy(7, { author: peer, synthetic: true, sessionProject: null }),
	];
	expect(await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment)).toEqual({
		moved: 1,
		relabeled: 4,
		duplicateCopy: 0,
		conflictingName: 1,
		repaired: 0,
	});
	expect(scopeOf(authored)).toBe(f.key.destinationScopeId);
	expect(residual.map(scopeOf)).toEqual(residual.map(() => request.sourceScopeId));
	expect(relabeled.map(scopeOf)).toEqual(relabeled.map(() => f.key.destinationScopeId));
	const backup = lstatSync(backupPath(db));
	expect(backup.isFile() && backup.size).toBeGreaterThan(0);
	expect(backup.mode & 0o777).toBe(0o600);
	expect(ops()).toHaveLength(2);
	const [wire] = filterReplicationOpsForSyncWithStatus(
		db,
		ops().filter((op) => op.scope_id === f.key.destinationScopeId),
		peer,
		{ localDeviceId: deviceId, supportsReassignScope: true },
	);
	expect(wire).toHaveLength(1);
	expect(JSON.parse(wire[0]?.payload_json ?? "{}")).toMatchObject({
		project: name,
		metadata_json: {
			[LEGACY_SOURCE_RECEIPT_FIELD]: {
				attempt_id: f.key.attemptId,
				assignment_id: f.key.assignmentId,
				source_generation: 2,
			},
		},
	});
	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ moved: 0 });
	expect(ops()).toHaveLength(2);
});

function copyRow(key: string) {
	return db
		.prepare(
			`SELECT scope_id, rev, updated_at, origin_device_id, metadata_json, title, active, deleted_at
			FROM memory_items WHERE import_key = ?`,
		)
		.all(key);
}

/** An op from a client that still files this memory under the old Space. */
function lateSpaceOp(
	opId: string,
	entityId: string,
	{
		revision = 2,
		project = name,
		opType = "upsert",
		sender = peer,
		omitProject = false,
	}: {
		revision?: number;
		project?: string;
		opType?: "upsert" | "delete";
		sender?: string;
		omitProject?: boolean;
	} = {},
): ReplicationOp {
	const updatedAt = `2026-11-28T00:00:0${revision}.000Z`;
	return {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: entityId,
		op_type: opType,
		scope_id: request.sourceScopeId,
		device_id: sender,
		clock_device_id: sender,
		clock_rev: revision,
		clock_updated_at: updatedAt,
		created_at: updatedAt,
		payload_json: JSON.stringify({
			scope_id: request.sourceScopeId,
			kind: "discovery",
			title: `title-${opId}`,
			body_text: "late body",
			visibility: "shared",
			origin_device_id: sender,
			...(!omitProject && { project }),
			created_at: now,
			updated_at: updatedAt,
			active: opType === "delete" ? 0 : 1,
			...(opType === "delete" && { deleted_at: updatedAt }),
		}),
	};
}

it("files received copies in place without new ops, keeping revision and attribution", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	const before = copyRow(received);

	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ moved: 0, relabeled: 1 });

	expect(copyRow(received)).toEqual(
		before.map((row) => ({ ...(row as object), scope_id: f.key.destinationScopeId })),
	);
	expect(ops()).toEqual([]);
});

it("leaves private and deleted received copies where they are", async () => {
	const f = await committedFixture();
	const privateCopy = addCopy(1, { author: peer });
	const deletedCopy = addCopy(2, { author: peer });
	db.prepare("UPDATE memory_items SET visibility = 'private' WHERE import_key = ?").run(
		privateCopy,
	);
	db.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE import_key = ?").run(
		now,
		deletedCopy,
	);

	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ moved: 0, relabeled: 0 });
	expect([privateCopy, deletedCopy].map(scopeOf)).toEqual([
		request.sourceScopeId,
		request.sourceScopeId,
	]);
});

it("files a late arrival under the old Space into the committed Project", async () => {
	const f = await committedFixture();
	const arriving = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000009`;
	const elsewhere = `${arriving}-other`;

	expect(
		applyReplicationOps(
			db,
			[
				lateSpaceOp("late-new", arriving),
				lateSpaceOp("late-other", elsewhere, { project: "Other" }),
			],
			deviceId,
		),
	).toMatchObject({ applied: 2, errors: [] });

	expect(scopeOf(arriving)).toBe(f.key.destinationScopeId);
	expect(scopeOf(elsewhere)).toBe(request.sourceScopeId);
});

it("keeps one copy in the Project through late edits and deletes from the old Space", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);

	expect(applyReplicationOps(db, [lateSpaceOp("late-edit", received)], deviceId)).toMatchObject({
		applied: 1,
		errors: [],
	});
	expect(copyRow(received)).toMatchObject([
		{ scope_id: f.key.destinationScopeId, rev: 2, title: "title-late-edit", active: 1 },
	]);

	const remove = lateSpaceOp("late-delete", received, { revision: 3, opType: "delete" });
	expect(applyReplicationOps(db, [remove], deviceId)).toMatchObject({ applied: 1, errors: [] });
	const stale = lateSpaceOp("late-stale-edit", received, { revision: 2 });
	applyReplicationOps(db, [stale], deviceId);

	expect(copyRow(received)).toMatchObject([
		{ scope_id: f.key.destinationScopeId, rev: 3, active: 0 },
	]);
	expect(copyRow(received)[0]).toHaveProperty("deleted_at", expect.any(String));
});

it("refiles every committed Project on each pass and waits while the Space is paused", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	install([f.committed, laterAttempt(f.committed, "prepared")]);

	expect(await restampAllCommittedNamedAttachments(f.store, recordScopeReassignment)).toMatchObject(
		{ moved: 0, relabeled: 0 },
	);
	expect(scopeOf(received)).toBe(request.sourceScopeId);

	install([f.committed, laterAttempt(f.committed, "cancelled")]);
	expect(await restampAllCommittedNamedAttachments(f.store, recordScopeReassignment)).toMatchObject(
		{ relabeled: 1 },
	);
	expect(scopeOf(received)).toBe(f.key.destinationScopeId);
});

it("rechecks only rows added since its last full sweep while the process runs", async () => {
	const f = await committedFixture();
	const swept = addCopy(1, { author: peer });
	expect(await restampAllCommittedNamedAttachments(f.store, recordScopeReassignment)).toMatchObject(
		{ relabeled: 1 },
	);
	// An older row back in the Space waits for the next process's full sweep.
	db.prepare("UPDATE memory_items SET scope_id = ? WHERE import_key = ?").run(
		request.sourceScopeId,
		swept,
	);
	const arrived = addCopy(2, { author: peer });

	// The daemon opens a new handle on every tick. The cursor still holds.
	const reopened = new Database(db.name);
	try {
		expect(
			await restampAllCommittedNamedAttachments(
				{ db: reopened, deviceId },
				recordScopeReassignment,
			),
		).toMatchObject({ relabeled: 1 });
	} finally {
		reopened.close();
	}
	expect(scopeOf(arrived)).toBe(f.key.destinationScopeId);
	expect(scopeOf(swept)).toBe(request.sourceScopeId);
	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ relabeled: 1 });
});

it("sweeps a row that reuses the ID of a deleted row it already passed", async () => {
	const f = await committedFixture();
	const unrelated = addCopy(1, { author: peer, memoryProject: "Other", sessionProject: "Other" });
	await restampAllCommittedNamedAttachments(f.store, recordScopeReassignment);
	const passedId = db
		.prepare("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(unrelated);
	db.prepare("DELETE FROM memory_items WHERE import_key = ?").run(unrelated);

	const arrived = addCopy(2, { author: peer });
	expect(db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(arrived)).toBe(
		passedId,
	);
	expect(await restampAllCommittedNamedAttachments(f.store, recordScopeReassignment)).toMatchObject(
		{ relabeled: 1 },
	);
	expect(scopeOf(arrived)).toBe(f.key.destinationScopeId);
});

it("files other devices' copies only when everyone in the Space is in the Project", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	// A copy the outsider delivered before this device installed the move, claiming a member
	// wrote it. Nothing records who delivered a copy, so it looks like the member's own.
	const claimed = addCopy(9, { author: peer, verified: false });
	const shared = addCopy(2, { author: peer });
	const mine = addCopy(3);

	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ moved: 1, relabeled: 0 });
	expect(scopeOf(claimed)).toBe(request.sourceScopeId);
	expect(scopeOf(shared)).toBe(request.sourceScopeId);
	expect(scopeOf(mine)).toBe(f.key.destinationScopeId);

	// The outsider leaving the Space later doesn't let a full sweep file its earlier copy.
	db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
		request.sourceScopeId,
		outsider,
	);
	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ relabeled: 0 });
	expect(scopeOf(claimed)).toBe(request.sourceScopeId);
});

it("keeps other devices' copies in the Space after a later member outside the Project leaves", async () => {
	const f = await committedFixture();
	const late = "fixture-late-joiner";
	insertTestPeer(db, late);
	db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
		VALUES (?,?,'member','active',1,?)`).run(request.sourceScopeId, late, now);
	const delivered = addCopy(1, { author: peer, verified: false });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);
	expect(scopeOf(delivered)).toBe(request.sourceScopeId);

	db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
		request.sourceScopeId,
		late,
	);
	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ relabeled: 0 });
	expect(scopeOf(delivered)).toBe(request.sourceScopeId);
});

it("counts a member the move listed even if it left before this device's first sweep", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	const delivered = addCopy(1, { author: peer, verified: false });
	db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
		request.sourceScopeId,
		outsider,
	);

	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ relabeled: 0 });
	expect(scopeOf(delivered)).toBe(request.sourceScopeId);
});

it("sends a copy still in the Space only to the moved Project's members", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	const received = addCopy(1, { author: peer });
	const unrelated = addCopy(2, { author: peer, memoryProject: "Other", sessionProject: "Other" });
	// Its memory names another Project, but its session, which the wire can carry, names the moved one.
	const conflicting = addCopy(3, { author: peer, memoryProject: "Other", sessionProject: name });
	const memoryIds = db
		.prepare("SELECT id FROM memory_items WHERE import_key IN (?, ?, ?) ORDER BY id")
		.pluck()
		.all(received, unrelated, conflicting) as number[];
	for (const [index, memoryId] of memoryIds.entries())
		recordReplicationOp(db, {
			memoryId,
			scopeId: request.sourceScopeId,
			opId: `still-in-space-${index}`,
			deviceId,
			opType: "upsert",
			createdAt: now,
		});
	const sent = (target: string) =>
		filterReplicationOpsForSyncWithStatus(
			db,
			ops().filter((op) => op.scope_id === request.sourceScopeId),
			target,
			{ localDeviceId: deviceId, supportsReassignScope: true },
		)[0].map((op) => op.entity_id);

	expect(sent(peer)).toEqual([received, unrelated, conflicting]);
	expect(sent(outsider)).toEqual([unrelated]);
	expect(f.key.destinationScopeId).toBeTruthy();
});

it("sends a copy still in the Space only to a peer with a Project proof for its key", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	const unproven = "fixture-unproven";
	insertTestPeer(db, unproven);
	// Membership rows with no coordinator proof behind them, as a stale cache can hold.
	for (const scopeId of [request.sourceScopeId, f.key.destinationScopeId])
		db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
			VALUES (?,?,'member','active',1,?)`).run(scopeId, unproven, now);
	const memoryId = db
		.prepare("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(received) as number;
	recordReplicationOp(db, {
		memoryId,
		scopeId: request.sourceScopeId,
		opId: "still-in-space-unproven",
		deviceId,
		opType: "upsert",
		createdAt: now,
	});
	const sent = (target: string) =>
		filterReplicationOpsForSyncWithStatus(
			db,
			ops().filter((op) => op.scope_id === request.sourceScopeId),
			target,
			{ localDeviceId: deviceId, supportsReassignScope: true },
		)[0].map((op) => op.entity_id);

	expect(sent(peer)).toEqual([received]);
	expect(sent(unproven)).toEqual([]);
});

it("keeps a participant's copy syncing in the Space once its named move commits", async () => {
	await committedFixture();
	const received = addCopy(1, { author: peer });
	const id = db
		.prepare<[string], number>("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(received);
	if (id === undefined) throw new Error("fixture copy missing");
	expect(
		legacySourceSendRefusal(db, {
			sourceScopeId: request.sourceScopeId,
			localDeviceId: deviceId,
			copy: { memoryId: id, importKey: received },
		}),
	).toBeNull();
});

it("resolves a committed move on a participant that holds only the pulled name", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	// A participant never has the admin's local intent, only the name it pulled.
	db.prepare("DELETE FROM legacy_source_local_assignment_ids").run();
	const received = addCopy(1, { author: peer });
	const memoryId = db
		.prepare<[string], number>("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(received);
	if (memoryId === undefined) throw new Error("fixture copy missing");
	recordReplicationOp(db, {
		memoryId,
		scopeId: request.sourceScopeId,
		opId: "participant-held",
		deviceId,
		opType: "upsert",
		createdAt: now,
	});
	const sent = (target: string) =>
		filterReplicationOpsForSyncWithStatus(db, ops(), target, {
			localDeviceId: deviceId,
			supportsReassignScope: true,
		})[0].map((op) => op.entity_id);
	expect(sent(peer)).toEqual([received]);
	expect(sent(outsider)).toEqual([]);

	const arriving = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000077`;
	applyReplicationOps(db, [lateSpaceOp("participant-late", arriving)], deviceId);
	expect(scopeOf(arriving)).toBe(f.key.destinationScopeId);
});

it("keeps a late edit without a Project name in the Project", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);

	const edit = lateSpaceOp("late-nameless-edit", received, { omitProject: true });
	expect(applyReplicationOps(db, [edit], deviceId)).toMatchObject({ applied: 1, errors: [] });

	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 2 }]);
});

it("skips a late write into a moved Project from a Space member outside it", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	const received = addCopy(1, { author: peer });
	fileInProject(f.key, received);
	const injected = `memory-source-v1:${Buffer.from(outsider).toString("base64url")}:00000000-0000-4000-8000-000000000088`;
	const unrelated = `${injected}-other`;

	expect(
		applyReplicationOps(
			db,
			[
				lateSpaceOp("outsider-new", injected, { sender: outsider }),
				lateSpaceOp("outsider-edit", received, { sender: outsider, revision: 5 }),
				lateSpaceOp("outsider-other", unrelated, { sender: outsider, project: "Other" }),
			],
			deviceId,
		),
	).toMatchObject({ applied: 1, skipped: 2, errors: [] });

	expect(scopeOf(injected)).toBeUndefined();
	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 1 }]);
	expect(scopeOf(unrelated)).toBe(request.sourceScopeId);
});

it("keeps late edits to a copy filed into the Unassigned Project there", async () => {
	const unnamed = { author: peer, memoryProject: null, sessionProject: null };
	const f = await committedFixture({ projectName: null });
	const received = addCopy(1, unnamed);
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);
	expect(scopeOf(received)).toBe(f.key.destinationScopeId);
	const fresh = `${received}-fresh`;

	expect(
		applyReplicationOps(
			db,
			[
				lateSpaceOp("unassigned-edit", received, { omitProject: true }),
				lateSpaceOp("unassigned-new", fresh, { omitProject: true }),
			],
			deviceId,
		),
	).toMatchObject({ applied: 2, errors: [] });

	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 2 }]);
	expect(scopeOf(fresh)).toBe(request.sourceScopeId);
});

function spaceSnapshotItem(
	entityId: string,
	revision: number,
	{ omitProject = false } = {},
): SyncMemorySnapshotItem {
	const op = lateSpaceOp(`snapshot-${revision}`, entityId, { revision, omitProject });
	return {
		entity_id: entityId,
		op_type: "upsert",
		payload_json: op.payload_json ?? "{}",
		clock_rev: revision,
		clock_updated_at: op.clock_updated_at,
		clock_device_id: peer,
	};
}

function spaceReset(): SyncResetRequired {
	return {
		...getSyncResetState(db, request.sourceScopeId),
		scope_id: request.sourceScopeId,
		baseline_cursor: `${now}|space-snapshot`,
		reset_required: true,
		reason: "generation_mismatch",
	};
}

it.each([
	["merging", mergeBootstrapSnapshot],
	["replacing", applyBootstrapSnapshot],
])("updates the moved copy from an older device's %s Space snapshot", async (_kind, apply) => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);

	expect(apply(db, peer, [spaceSnapshotItem(received, 3)], spaceReset()).ok).toBe(true);
	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 3 }]);
	expect(apply(db, peer, [spaceSnapshotItem(received, 2)], spaceReset()).ok).toBe(true);
	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 3 }]);
});

it("keeps the moved copy live when a Space snapshot retracts the memory's move", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);
	const live = spaceSnapshotItem(received, 3);
	const retraction: SyncMemorySnapshotItem = {
		...live,
		op_type: "delete",
		payload_json: JSON.stringify({
			...JSON.parse(live.payload_json),
			active: 0,
			deleted_at: live.clock_updated_at,
			inactive_kind: "retracted",
		}),
	};

	expect(mergeBootstrapSnapshot(db, peer, [retraction], spaceReset()).ok).toBe(true);
	expect(copyRow(received)).toMatchObject([
		{ scope_id: f.key.destinationScopeId, rev: 1, active: 1, deleted_at: null },
	]);
	expect(scopeOf(received)).toBe(f.key.destinationScopeId);
});

it("keeps a Space snapshot from a device outside the Project off the moved copy", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	const received = addCopy(1, { author: peer });
	fileInProject(f.key, received);

	expect(
		mergeBootstrapSnapshot(db, outsider, [spaceSnapshotItem(received, 4)], spaceReset()).ok,
	).toBe(true);
	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 1 }]);
});

it("takes a new memory for a moved Project from a Space snapshot only from its members", async () => {
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	const f = await committedFixture({ sourceOnly: [outsider] });
	const injected = `memory-source-v1:${Buffer.from(outsider).toString("base64url")}:00000000-0000-4000-8000-000000000077`;
	const shared = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000078`;

	expect(
		mergeBootstrapSnapshot(db, outsider, [spaceSnapshotItem(injected, 2)], spaceReset()).ok,
	).toBe(true);
	expect(mergeBootstrapSnapshot(db, peer, [spaceSnapshotItem(shared, 2)], spaceReset()).ok).toBe(
		true,
	);
	await restampAllCommittedNamedAttachments(f.store, recordScopeReassignment);

	expect(scopeOf(injected)).toBeUndefined();
	// With a member outside the Project, other devices' copies stay in the Space.
	expect(scopeOf(shared)).toBe(request.sourceScopeId);
});

it("keeps the Project name when an older device's snapshot omits it", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);

	const item = spaceSnapshotItem(received, 3, { omitProject: true });
	expect(mergeBootstrapSnapshot(db, peer, [item], spaceReset()).ok).toBe(true);
	expect(
		db
			.prepare(`SELECT m.scope_id, m.rev, COALESCE(s.project, m.project) AS project FROM memory_items m
			LEFT JOIN sessions s ON s.id = m.session_id WHERE m.import_key = ?`)
			.all(received),
	).toEqual([{ scope_id: f.key.destinationScopeId, rev: 3, project: name }]);
});

it("stops late Space edits and snapshots once this device withdraws from the Project", async () => {
	const f = await committedFixture();
	const received = addCopy(1, { author: peer });
	await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment);
	recordProjectScopeWithdrawal(db, {
		scopeId: f.key.destinationScopeId,
		canonicalProjectIdentity: "fixture-project",
		groupId: request.groupId,
		now,
	});

	expect(
		applyReplicationOps(
			db,
			[
				lateSpaceOp("withdrawn-edit", received, { revision: 4 }),
				lateSpaceOp("withdrawn-delete", received, { revision: 5, opType: "delete" }),
			],
			deviceId,
		),
	).toMatchObject({ applied: 0, skipped: 2, errors: [] });
	expect(mergeBootstrapSnapshot(db, peer, [spaceSnapshotItem(received, 6)], spaceReset()).ok).toBe(
		true,
	);
	expect(copyRow(received)).toMatchObject([
		{ scope_id: f.key.destinationScopeId, rev: 1, active: 1 },
	]);

	// Resuming fetches the Space again from the start, and the skipped edit then applies.
	setReplicationCursor(db, peer, { lastApplied: `${now}|space-cursor` }, request.sourceScopeId);
	resumeProjectScopeSync(db, { scopeId: f.key.destinationScopeId, deviceId, now });
	expect(getReplicationCursor(db, peer, request.sourceScopeId)[0]).toBeNull();
	expect(
		applyReplicationOps(db, [lateSpaceOp("withdrawn-edit", received, { revision: 4 })], deviceId),
	).toMatchObject({ applied: 1, errors: [] });
	expect(copyRow(received)).toMatchObject([{ scope_id: f.key.destinationScopeId, rev: 4 }]);
});

it("leaves late arrivals in the old Space on a device outside the Project", async () => {
	await committedFixture({ destinationMember: false });
	const arriving = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000010`;

	applyReplicationOps(db, [lateSpaceOp("late-outside", arriving)], deviceId);

	expect(scopeOf(arriving)).toBe(request.sourceScopeId);
});

it.each(["shared", "private"] as const)(
	"leaves duplicate source copies alone when the sibling is %s",
	async (siblingVisibility) => {
		const f = await committedFixture();
		const authored = addCopy(1);
		const ambiguous = addCopy(2);
		addCopy(2);
		db.prepare(
			"UPDATE memory_items SET visibility = ? WHERE id = (SELECT MAX(id) FROM memory_items)",
		).run(siblingVisibility);

		const duplicateRows = db.prepare(
			"SELECT id, import_key, scope_id, rev, metadata_json FROM memory_items WHERE import_key = ? ORDER BY id",
		);
		const before = duplicateRows.all(ambiguous);
		expect(before).toHaveLength(2);
		expect(
			await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
		).toMatchObject({ moved: 1, duplicateCopy: siblingVisibility === "shared" ? 2 : 1 });
		expect(duplicateRows.all(ambiguous)).toEqual(before);
		expect(scopeOf(authored)).toBe(f.key.destinationScopeId);
		expect(ops().map(({ entity_id, scope_id }) => [entity_id, scope_id])).toEqual([
			[authored, f.key.sourceScopeId],
			[authored, f.key.destinationScopeId],
		]);
		const receiptCount = db.prepare(
			"SELECT COUNT(*) FROM memory_items WHERE json_extract(metadata_json, '$.legacy_source_receipt') IS NOT NULL",
		);
		expect(receiptCount.pluck().get()).toBe(1);
	},
);

it.each(["shared", "private"] as const)(
	"preserves both copies when the destination already has a %s copy",
	async (visibility) => {
		const f = await committedFixture();
		const occupied = addCopy(1);
		addCopy(1);
		db.prepare(
			"UPDATE memory_items SET scope_id = ?, visibility = ? WHERE id = (SELECT MAX(id) FROM memory_items)",
		).run(f.key.destinationScopeId, visibility);
		const unrelated = addCopy(2);
		const copies = db.prepare("SELECT * FROM memory_items WHERE import_key = ? ORDER BY id");
		const before = copies.all(occupied);

		expect(
			await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
		).toMatchObject({ moved: 1, duplicateCopy: 1 });
		expect(copies.all(occupied)).toEqual(before);
		expect(scopeOf(unrelated)).toBe(f.key.destinationScopeId);
		expect(ops().map(({ entity_id }) => entity_id)).toEqual([unrelated, unrelated]);
		expect(
			await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
		).toMatchObject({ moved: 0, duplicateCopy: 1 });
		expect(copies.all(occupied)).toEqual(before);
	},
);

it.each(["wrong key", "paused", "stale history", "denied destination"] as const)(
	"does not back up or write a move with %s",
	async (kind) => {
		const f = await committedFixture({ destinationMember: kind !== "denied destination" });
		const authored = addCopy(1);
		if (kind === "paused") install([f.committed, laterAttempt(f.committed, "prepared")]);
		if (kind === "stale history") holdLegacySourcesWithoutFreshHistory(db, [request.sourceScopeId]);
		const key = kind === "wrong key" ? { ...f.key, assignmentId: "wrong" } : f.key;
		await expect(
			restampCommittedNamedAttachment(f.store, key, recordScopeReassignment),
		).rejects.toThrow("named_attachment_unavailable");
		expect(scopeOf(authored)).toBe(request.sourceScopeId);
		expect(ops()).toEqual([]);
		expect(lstatSync(backupPath(db), { throwIfNoEntry: false })).toBeUndefined();
	},
);

it("moves only unnamed copies bound before the private assignment was installed", async () => {
	const unnamed = { memoryProject: null, sessionProject: null };
	let earlier = "";
	const f = await committedFixture({
		projectName: null,
		beforeBinding: () => {
			earlier = addCopy(1, unnamed);
		},
	});
	const later = addCopy(2, unnamed);
	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ moved: 1 });
	expect(scopeOf(earlier)).toBe(f.key.destinationScopeId);
	expect(scopeOf(later)).toBe(request.sourceScopeId);
});

it("rolls back the receipt and both sides of a failed writer before retrying", async () => {
	const f = await committedFixture();
	const authored = addCopy(1);
	await expect(
		restampCommittedNamedAttachment(f.store, f.key, (database, input) => {
			recordScopeReassignment(database, input);
			throw new Error("fixture abort after both operations");
		}),
	).rejects.toThrow("fixture abort");
	expect(scopeOf(authored)).toBe(request.sourceScopeId);
	expect(
		db.prepare("SELECT metadata_json FROM memory_items WHERE import_key = ?").pluck().get(authored),
	).toBeNull();
	expect(ops()).toEqual([]);
	expect(
		await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment),
	).toMatchObject({ moved: 1 });
});

/** A copy this device created in a scope that never syncs, which a peer's op must leave alone. */
function addProtectedLocalCopy(entityId: string, project: string) {
	db.prepare(`INSERT OR IGNORE INTO replication_scopes(scope_id, label, kind, authority_type,
		membership_epoch, status, created_at, updated_at)
		VALUES ('fixture-local-notes', 'fixture-local-notes', 'user', 'local', 1, 'active', ?, ?)`).run(
		now,
		now,
	);
	const session = db
		.prepare("INSERT INTO sessions(started_at,project,user) VALUES (?,?,'fixture-author')")
		.run(now, project);
	db.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id,import_key,project,origin_device_id,visibility,rev)
		VALUES (?,'discovery','local','local body',?,?,'fixture-local-notes',?,?,?,'shared',1)`).run(
		session.lastInsertRowid,
		now,
		now,
		entityId,
		project,
		deviceId,
	);
}

function localCopy(entityId: string) {
	return db
		.prepare(
			"SELECT title, project, rev, active FROM memory_items WHERE import_key = ? AND scope_id = 'fixture-local-notes'",
		)
		.get(entityId);
}

it.each([name, "Other"])(
	"answers a nameless op the same whichever Project a protected local copy names (%s)",
	async (localProject) => {
		// Arrange: a Space member outside the moved Project, and a key this device holds only locally.
		const outsider = "fixture-outsider";
		insertTestPeer(db, outsider);
		await committedFixture({ sourceOnly: [outsider] });
		const key = `memory-source-v1:${Buffer.from(outsider).toString("base64url")}:00000000-0000-4000-8000-000000000099`;
		addProtectedLocalCopy(key, localProject);

		// Act
		const op = lateSpaceOp("nameless", key, { sender: outsider, omitProject: true });
		const result = applyReplicationOps(db, [op], deviceId, undefined, {
			activityPeerDeviceId: outsider,
		});

		// Assert: the local copy's Project never decides the outcome the peer sees.
		expect(result).toMatchObject({ applied: 1, skipped: 0, rejected: 0 });
		expect(localCopy(key)).toEqual({ title: "local", project: localProject, rev: 1, active: 1 });
		expect(
			db
				.prepare(
					"SELECT scope_id FROM memory_items WHERE import_key = ? AND scope_id != 'fixture-local-notes'",
				)
				.pluck()
				.all(key),
		).toEqual([request.sourceScopeId]);
	},
);

it("routes a nameless op by the shared copy the sender may change, not a protected local copy", async () => {
	// Arrange: the protected copy names the moved Project, the sender's Space copy another one.
	const outsider = "fixture-outsider";
	insertTestPeer(db, outsider);
	await committedFixture({ sourceOnly: [outsider] });
	const key = `memory-source-v1:${Buffer.from(outsider).toString("base64url")}:00000000-0000-4000-8000-000000000098`;
	addProtectedLocalCopy(key, name);
	db.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id,import_key,project,origin_device_id,visibility,rev)
		SELECT session_id,'discovery','shared','body',?,?,?,import_key,'Other',?,'shared',1
		FROM memory_items WHERE import_key = ?`).run(now, now, request.sourceScopeId, outsider, key);

	// Act
	const op = lateSpaceOp("nameless-edit", key, {
		sender: outsider,
		omitProject: true,
		revision: 3,
	});
	const result = applyReplicationOps(db, [op], deviceId, undefined, {
		activityPeerDeviceId: outsider,
	});

	// Assert: the Space copy takes the edit and the local copy is untouched.
	expect(result).toMatchObject({ applied: 1, skipped: 0, rejected: 0 });
	expect(localCopy(key)).toEqual({ title: "local", project: name, rev: 1, active: 1 });
	expect(
		db
			.prepare("SELECT scope_id, rev FROM memory_items WHERE import_key = ? AND scope_id = ?")
			.get(key, request.sourceScopeId),
	).toEqual({ scope_id: request.sourceScopeId, rev: 3 });
});
