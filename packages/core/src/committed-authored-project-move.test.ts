import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EXPECTED_KEY_ID } from "./coordinator-ed25519-key-id-test-fixtures.js";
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
import { projectMoveBackupInfo, restampCommittedNamedAttachment } from "./project-move-device.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import {
	filterReplicationOpsForSyncWithStatus,
	recordScopeReassignment,
} from "./sync-replication.js";
import { advanceTestNamedAttachmentDevice } from "./test-named-attachment-device.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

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
	const result = await advanceTestNamedAttachmentDevice(
		{ db, dbPath: join(directory, "device.sqlite") },
		{
			groupId: request.groupId,
			coordinatorUrl: "https://coordinator.example.test",
			sourceScopeIds: new Set([request.sourceScopeId]),
		},
	);
	expect(result).toMatchObject({ moved: 1, remainingRows: 1 });
	expect(scopeOf(authored)).toBe(f.key.destinationScopeId);
	expect(scopeOf(replica)).toBe(request.sourceScopeId);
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
}: {
	projectName?: string | null;
	beforeBinding?: () => void;
	destinationMember?: boolean;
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
		for (const member of [deviceId, peer]) {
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
		participantDeviceIds: [deviceId, peer],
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
		addCopy(4, { author: peer }),
		addCopy(5, { synthetic: true }),
		addCopy(6, { verified: false }),
	];
	expect(await restampCommittedNamedAttachment(f.store, f.key, recordScopeReassignment)).toEqual({
		moved: 1,
		duplicateCopy: 0,
		conflictingName: 1,
		unverifiedAuthor: 1,
		syntheticSession: 1,
	});
	expect(scopeOf(authored)).toBe(f.key.destinationScopeId);
	expect(residual.map(scopeOf)).toEqual(residual.map(() => request.sourceScopeId));
	const backup = projectMoveBackupInfo(db);
	expect(backup?.size_bytes).toBeGreaterThan(0);
	expect(lstatSync(backup?.path ?? "").mode & 0o777).toBe(0o600);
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
		expect(projectMoveBackupInfo(db)).toBeNull();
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
