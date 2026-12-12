import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXPECTED_KEY_ID } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "./legacy-source-history-store.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import {
	getOrCreateOpaqueProjectAssignment,
	persistPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { advanceSpaceMigrationDevice } from "./space-migration-device.js";
import { restampCommittedNamedAttachment } from "./space-migration-restamp.js";
import { applyReplicationOps, recordScopeReassignment } from "./sync-replication.js";
import {
	ensureSyncTransferActivitySchema,
	recordSyncTransferReceipts,
} from "./sync-transfer-activity.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";

/*
 * A receiver that skipped the author's old-side move before it could apply it holds the
 * author's copy in the Space beside the copy the author moved into the Project. The restamp
 * sweep retires the Space copy when the Project copy proves the author moved it.
 */

const request = { groupId: "group-a", sourceScopeId: "space-home", nonce: "fixture-history" };
const LOCAL = "device-receiver";
const AUTHOR = "device-author";
const OTHER = "device-other";
const PROJECT = "garden";
const SPACE_TIME = "2026-12-01T10:00:00.000Z";
const MOVE_TIME = "2026-12-01T10:05:00.000Z";
const KEY = keyOf(AUTHOR, 1);

let directory: string;
let db: Database.Database;

function keyOf(author: string, index: number) {
	return `memory-source-v1:${Buffer.from(author).toString("base64url")}:00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "space-duplicate-repair-"));
	db = new Database(join(directory, "device.sqlite"));
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	insertTestPeer(db, AUTHOR);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	ensureMemorySourceIdentitySchema(db);
	// A device that has synced holds this table, so a missing receipt is a real absence.
	ensureSyncTransferActivitySchema(db);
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

/** This device holds a committed move of the Space's garden Project, with the author in both. */
async function committedMove({ authorInProject = true } = {}): Promise<AttachmentKey> {
	install([]);
	const { key } = getOrCreateOpaqueProjectAssignment(db, { ...request, projectName: PROJECT });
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
			SPACE_TIME,
			SPACE_TIME,
		);
		const members =
			scopeId === key.destinationScopeId && !authorInProject ? [LOCAL] : [LOCAL, AUTHOR];
		for (const member of members)
			db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
				VALUES (?,?,'member','active',1,?)`).run(scopeId, member, SPACE_TIME);
	}
	await refreshTestScopeRows(db);
	const prepared: LegacySourceHistoryEntry = {
		key,
		sourceGeneration: 1,
		state: "prepared",
		initiatorDeviceId: LOCAL,
		initiatorKeyId: EXPECTED_KEY_ID,
		participantDeviceIds: [LOCAL, AUTHOR],
		createsDestination: true,
	};
	install([prepared]);
	persistPrivateProjectAssignment(db, key, {
		localDeviceId: LOCAL,
		initiatorDeviceId: LOCAL,
		initiatorKeyId: EXPECTED_KEY_ID,
		sourceGeneration: 1,
		projectName: PROJECT,
	});
	install([{ ...prepared, state: "committed" }]);
	return key;
}

interface CopyFields {
	importKey?: string;
	scopeId: string;
	origin?: string;
	clockDevice?: string;
	rev: number;
	updatedAt: string;
	title?: string;
	active?: boolean;
	metadata?: Record<string, unknown>;
}

function holdCopy(fields: CopyFields): number {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project, user) VALUES (?, ?, 'sync')")
		.run(SPACE_TIME, PROJECT);
	const metadata = { clock_device_id: fields.clockDevice ?? AUTHOR, ...fields.metadata };
	return Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, deleted_at,
				created_at, updated_at, scope_id, import_key, project, origin_device_id, visibility, rev,
				metadata_json) VALUES (?, 'discovery', ?, 'body', ?, ?, ?, ?, ?, ?, ?, ?, 'shared', ?, ?)`)
			.run(
				session.lastInsertRowid,
				fields.title ?? "garden-b",
				fields.active === false ? 0 : 1,
				fields.active === false ? fields.updatedAt : null,
				SPACE_TIME,
				fields.updatedAt,
				fields.scopeId,
				fields.importKey ?? KEY,
				PROJECT,
				fields.origin ?? AUTHOR,
				fields.rev,
				JSON.stringify(metadata),
			).lastInsertRowid,
	);
}

/** What the author's move leaves on the Project copy: the move and the receipt for it. */
function moveEvidence(key: AttachmentKey) {
	return {
		last_scope_reassignment: {
			operation_id: key.attemptId,
			old_scope_id: key.sourceScopeId,
			new_scope_id: key.destinationScopeId,
			revision: 2,
		},
		legacy_source_receipt: {
			attempt_id: key.attemptId,
			assignment_id: key.assignmentId,
			source_generation: 1,
		},
	};
}

/** How the Project copy reached this device, and from which peer. Null records nothing. */
type Delivery = {
	via: "snapshot" | "op";
	peer?: string;
	clockDevice?: string;
	rev?: number;
	updatedAt?: string;
	/** An op the apply refused is stored too, but gets no applied-op receipt. */
	applied?: boolean;
	/** The peer the applied-op receipt names, when not the sender. */
	receiptPeer?: string;
} | null;

/**
 * Records the delivery as sync does: a snapshot receipt from the serving peer, or the op the
 * peer sent for the memory in the Project. It defaults to the Project copy's own clock.
 */
function recordDelivery(
	key: AttachmentKey,
	copy: { importKey: string; rev: number; updatedAt: string },
	delivery: Delivery,
) {
	if (!delivery) return;
	const peer = delivery.peer ?? AUTHOR;
	const rev = delivery.rev ?? copy.rev;
	const at = delivery.updatedAt ?? copy.updatedAt;
	const clockDevice = delivery.clockDevice ?? peer;
	if (delivery.via === "snapshot") {
		const id = JSON.stringify([
			key.destinationScopeId,
			copy.importKey,
			"upsert",
			rev,
			at,
			clockDevice,
		]);
		recordSyncTransferReceipts(db, peer, "receive", [id], { kind: "snapshot" });
		return;
	}
	const opId = `delivered-${peer}-${rev}`;
	db.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json,
		clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
		VALUES (?, 'memory_item', ?, 'upsert', NULL, ?, ?, ?, ?, ?, ?)`).run(
		opId,
		copy.importKey,
		rev,
		at,
		clockDevice,
		peer,
		at,
		key.destinationScopeId,
	);
	if (delivery.applied !== false)
		recordSyncTransferReceipts(db, delivery.receiptPeer ?? peer, "receive", [opId]);
}

/**
 * The captured duplicate: the Space copy at rev 1, and the moved Project copy at rev 2 that the
 * author served in a snapshot of the Project.
 */
function holdDuplicate(
	key: AttachmentKey,
	{
		space = {},
		project = {},
		delivery = { via: "snapshot" },
	}: { space?: Partial<CopyFields>; project?: Partial<CopyFields>; delivery?: Delivery } = {},
) {
	const spaceCopy = holdCopy({
		scopeId: key.sourceScopeId,
		rev: 1,
		updatedAt: SPACE_TIME,
		...space,
	});
	const projectFields = {
		scopeId: key.destinationScopeId,
		rev: 2,
		updatedAt: MOVE_TIME,
		metadata: moveEvidence(key),
		...project,
	};
	const projectCopy = holdCopy(projectFields);
	recordDelivery(
		key,
		{
			importKey: projectFields.importKey ?? KEY,
			rev: projectFields.rev,
			updatedAt: projectFields.updatedAt,
		},
		delivery,
	);
	return { spaceCopy, projectCopy };
}

function row(id: number) {
	return db
		.prepare(
			"SELECT scope_id, active, deleted_at, updated_at, rev, metadata_json FROM memory_items WHERE id = ?",
		)
		.get(id) as {
		scope_id: string;
		active: number;
		deleted_at: string | null;
		updated_at: string;
		rev: number;
		metadata_json: string;
	};
}

function opCount() {
	return db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();
}

function sweep(key: AttachmentKey) {
	return restampCommittedNamedAttachment({ db, deviceId: LOCAL }, key, recordScopeReassignment);
}

describe("repairing a Space copy left beside its moved Project copy", () => {
	it("retires the Space copy as the author's old-side move would, without an op", async () => {
		const key = await committedMove();
		const { spaceCopy, projectCopy } = holdDuplicate(key);
		const project = row(projectCopy);

		const counts = await sweep(key);

		expect(counts).toMatchObject({ repaired: 1, duplicateCopy: 0, moved: 0, relabeled: 0 });
		const retired = row(spaceCopy);
		expect(retired).toMatchObject({
			scope_id: key.sourceScopeId,
			active: 0,
			deleted_at: MOVE_TIME,
			updated_at: MOVE_TIME,
			rev: 2,
		});
		expect(JSON.parse(retired.metadata_json)).toMatchObject({
			clock_device_id: AUTHOR,
			last_scope_reassignment: {
				operation_id: key.attemptId,
				memory_id: KEY,
				old_scope_id: key.sourceScopeId,
				new_scope_id: key.destinationScopeId,
				revision: 2,
				side: "old",
			},
		});
		expect(row(projectCopy)).toEqual(project);
		expect(opCount()).toBe(0);
	});

	it("accepts the author's own op as proof it delivered the Project copy", async () => {
		const key = await committedMove();
		const { spaceCopy } = holdDuplicate(key, { delivery: { via: "op" } });

		const counts = await sweep(key);

		expect(counts.repaired).toBe(1);
		expect(row(spaceCopy).active).toBe(0);
	});

	it("repairs beside a Project copy the author edited after the move", async () => {
		const key = await committedMove();
		const edited = "2026-12-01T10:07:00.000Z";
		const { spaceCopy, projectCopy } = holdDuplicate(key, {
			project: { rev: 3, updatedAt: edited, title: "edited" },
		});

		const counts = await sweep(key);

		expect(counts.repaired).toBe(1);
		expect(row(spaceCopy)).toMatchObject({ active: 0, rev: 3, deleted_at: edited });
		const later = authorOp(key, {
			op_id: "later-edit",
			clock_rev: 4,
			payload_json: JSON.stringify(editPayload(key, "edited again")),
		});
		expect(receive(later)).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(titleOf(projectCopy)).toBe("edited again");
	});

	it("queues the retired copy's vectors for deletion", async () => {
		const key = await committedMove();
		const { spaceCopy } = holdDuplicate(key);

		await sweep(key);

		const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		expect(job?.metadata?.pending_delete_memory_ids).toEqual([spaceCopy]);
	});

	it("reports the repair through the device's move pass", async () => {
		const key = await committedMove();
		holdDuplicate(key);

		const result = await advanceSpaceMigrationDevice(
			{ db, dbPath: join(directory, "device.sqlite") },
			{
				groupId: key.groupId,
				coordinatorUrl: "https://coordinator.example.test",
				sourceScopeIds: new Set([key.sourceScopeId]),
			},
		);

		expect(result).toMatchObject({ moved: 0, repaired: 1 });
	});

	it("changes nothing on a second sweep", async () => {
		const key = await committedMove();
		const { spaceCopy, projectCopy } = holdDuplicate(key);
		await sweep(key);
		const after = [row(spaceCopy), row(projectCopy)];

		const counts = await sweep(key);

		expect(counts).toMatchObject({ repaired: 0, duplicateCopy: 0 });
		expect([row(spaceCopy), row(projectCopy)]).toEqual(after);
	});
});

type Variant = (key: AttachmentKey) => {
	space?: Partial<CopyFields>;
	project?: Partial<CopyFields>;
	delivery?: Delivery;
	extra?: Partial<CopyFields> & { scopeId: string };
};

const withoutMove = (key: AttachmentKey) => {
	const { legacy_source_receipt } = moveEvidence(key);
	return { legacy_source_receipt };
};
const withoutReceipt = (key: AttachmentKey) => {
	const { last_scope_reassignment } = moveEvidence(key);
	return { last_scope_reassignment };
};
const withMove = (key: AttachmentKey, change: Record<string, unknown>) => ({
	...moveEvidence(key),
	last_scope_reassignment: { ...moveEvidence(key).last_scope_reassignment, ...change },
});
const withReceipt = (key: AttachmentKey, change: Record<string, unknown>) => ({
	...moveEvidence(key),
	legacy_source_receipt: { ...moveEvidence(key).legacy_source_receipt, ...change },
});

const MISSING_EVIDENCE: Array<[string, Variant]> = [
	["no move recorded on the Project copy", (key) => ({ project: { metadata: withoutMove(key) } })],
	[
		"a move out of another scope",
		(key) => ({ project: { metadata: withMove(key, { old_scope_id: "other-space" }) } }),
	],
	[
		"a move into another scope",
		(key) => ({ project: { metadata: withMove(key, { new_scope_id: "managed-project:other" }) } }),
	],
	["no receipt", (key) => ({ project: { metadata: withoutReceipt(key) } })],
	[
		"a receipt for another attempt",
		(key) => ({ project: { metadata: withReceipt(key, { attempt_id: "other-attempt" }) } }),
	],
	[
		"a receipt for another assignment",
		(key) => ({ project: { metadata: withReceipt(key, { assignment_id: "other-assignment" }) } }),
	],
	[
		"a receipt for another generation",
		(key) => ({ project: { metadata: withReceipt(key, { source_generation: 2 }) } }),
	],
	["a Space copy from another origin", () => ({ space: { origin: OTHER } })],
	["a Project copy from another origin", () => ({ project: { origin: OTHER } })],
	["a Space copy with another clock device", () => ({ space: { clockDevice: OTHER } })],
	["a Project copy with another clock device", () => ({ project: { clockDevice: OTHER } })],
	[
		"a key without a source namespace",
		() => ({ space: { importKey: "legacy:key" }, project: { importKey: "legacy:key" } }),
	],
	[
		"a key naming another author",
		() => ({ space: { importKey: keyOf(OTHER, 1) }, project: { importKey: keyOf(OTHER, 1) } }),
	],
	["an older Project copy", () => ({ project: { rev: 1, updatedAt: "2026-11-30T10:00:00.000Z" } })],
	["a Space copy at a later revision", () => ({ space: { rev: 3 } })],
	[
		"the same clock and different content",
		() => ({ project: { rev: 1, updatedAt: SPACE_TIME, title: "edited" } }),
	],
	["a deleted Project copy", () => ({ project: { active: false } })],
	[
		"a second Project copy",
		(key) => ({
			extra: {
				scopeId: key.destinationScopeId,
				rev: 2,
				updatedAt: MOVE_TIME,
				metadata: moveEvidence(key),
			},
		}),
	],
	[
		"a second Space copy",
		(key) => ({ extra: { scopeId: key.sourceScopeId, rev: 1, updatedAt: SPACE_TIME } }),
	],
	["no record of who delivered the Project copy", () => ({ delivery: null })],
	["a snapshot from another device", () => ({ delivery: { via: "snapshot", peer: OTHER } })],
	["an op from another device", () => ({ delivery: { via: "op", peer: OTHER } })],
	[
		"a snapshot item claiming the author's clock, served by another device",
		() => ({ delivery: { via: "snapshot", peer: OTHER, clockDevice: AUTHOR } }),
	],
	[
		"an op claiming the author's clock, sent by another device",
		() => ({ delivery: { via: "op", peer: OTHER, clockDevice: AUTHOR } }),
	],
	[
		"a snapshot from the author of an item another device last changed",
		() => ({ delivery: { via: "snapshot", clockDevice: OTHER } }),
	],
	[
		"a snapshot from the author at a lower revision but a later time",
		() => ({ delivery: { via: "snapshot", rev: 1, updatedAt: "2026-12-01T11:00:00.000Z" } }),
	],
	[
		"a snapshot from the author at an older clock",
		() => ({ delivery: { via: "snapshot", rev: 1, updatedAt: SPACE_TIME } }),
	],
	[
		"an op from the author at an older clock",
		() => ({ delivery: { via: "op", rev: 1, updatedAt: SPACE_TIME } }),
	],
	[
		"an op from the author the apply refused at the copy's clock",
		() => ({ delivery: { via: "op", applied: false } }),
	],
	[
		"an op from the author the apply refused at a newer clock",
		() => ({
			delivery: { via: "op", applied: false, rev: 3, updatedAt: "2026-12-01T11:00:00.000Z" },
		}),
	],
	[
		"an op from the author whose applied receipt names another device",
		() => ({ delivery: { via: "op", receiptPeer: OTHER } }),
	],
	[
		"an applied op from the author at a newer clock than the copy",
		() => ({ delivery: { via: "op", rev: 3, updatedAt: "2026-12-01T11:00:00.000Z" } }),
	],
];

describe("Space copies the repair leaves alone", () => {
	it.each(MISSING_EVIDENCE)("with %s", async (_name, variant) => {
		const key = await committedMove();
		const { space, project, extra, delivery } = variant(key);
		const { spaceCopy, projectCopy } = holdDuplicate(key, {
			space,
			project,
			...(delivery !== undefined && { delivery }),
		});
		if (extra) holdCopy({ rev: 1, updatedAt: SPACE_TIME, ...extra });
		const before = [row(spaceCopy), row(projectCopy)];
		const ops = opCount();

		const counts = await sweep(key);

		expect(counts.repaired).toBe(0);
		expect([row(spaceCopy), row(projectCopy)]).toEqual(before);
		expect(opCount()).toBe(ops);
	});

	it("with an author the Project left out", async () => {
		const key = await committedMove({ authorInProject: false });
		const { spaceCopy, projectCopy } = holdDuplicate(key);
		const before = [row(spaceCopy), row(projectCopy)];

		const counts = await sweep(key);

		expect(counts.repaired).toBe(0);
		expect([row(spaceCopy), row(projectCopy)]).toEqual(before);
	});

	it("with a copy this device wrote, even with this device's key pinned as a peer", async () => {
		insertTestPeer(db, LOCAL);
		const key = await committedMove();
		const own = keyOf(LOCAL, 1);
		const { spaceCopy } = holdDuplicate(key, {
			space: { importKey: own, origin: LOCAL, clockDevice: LOCAL },
			project: { importKey: own, origin: LOCAL, clockDevice: LOCAL },
		});
		const before = row(spaceCopy);

		const counts = await sweep(key);

		expect(counts.repaired).toBe(0);
		expect(row(spaceCopy)).toEqual(before);
	});
});

function receive(op: ReplicationOp) {
	return applyReplicationOps(db, [op], LOCAL, undefined, { activityPeerDeviceId: AUTHOR });
}

function stored(op: ReplicationOp) {
	return db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(op.op_id) !== undefined;
}

function titleOf(id: number) {
	return db.prepare("SELECT title FROM memory_items WHERE id = ?").pluck().get(id);
}

function editPayload(key: AttachmentKey, title: string) {
	return {
		kind: "discovery",
		title,
		body_text: "body",
		visibility: "shared",
		project: PROJECT,
		origin_device_id: AUTHOR,
		scope_id: key.destinationScopeId,
		metadata_json: { clock_device_id: AUTHOR },
	};
}

function authorOp(key: AttachmentKey, fields: Partial<ReplicationOp>): ReplicationOp {
	return {
		op_id: "author-op",
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: "upsert",
		payload_json: null,
		clock_rev: 3,
		clock_updated_at: "2026-12-01T10:10:00.000Z",
		clock_device_id: AUTHOR,
		device_id: AUTHOR,
		created_at: "2026-12-01T10:10:00.000Z",
		scope_id: key.destinationScopeId,
		...fields,
	};
}

describe("later ops after the repair", () => {
	it("applies the author's later edit and delete to the Project copy", async () => {
		const key = await committedMove();
		const { spaceCopy, projectCopy } = holdDuplicate(key);
		await sweep(key);
		const retired = row(spaceCopy);
		const payload = {
			kind: "discovery",
			title: "edited",
			body_text: "body",
			visibility: "shared",
			project: PROJECT,
			origin_device_id: AUTHOR,
			scope_id: key.destinationScopeId,
			metadata_json: { clock_device_id: AUTHOR },
		};
		const edit = authorOp(key, { op_id: "edit", payload_json: JSON.stringify(payload) });
		const deletion = authorOp(key, {
			op_id: "delete",
			op_type: "delete",
			clock_rev: 4,
			clock_updated_at: "2026-12-01T10:20:00.000Z",
		});

		expect(receive(edit)).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(db.prepare("SELECT title FROM memory_items WHERE id = ?").pluck().get(projectCopy)).toBe(
			"edited",
		);
		expect(receive(deletion)).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(row(projectCopy).active).toBe(0);
		expect([stored(edit), stored(deletion)]).toEqual([true, true]);
		expect(row(spaceCopy)).toEqual(retired);
	});

	it("lets the author's next move file the Project copy after a repair", async () => {
		const key = await committedMove();
		const { spaceCopy, projectCopy } = holdDuplicate(key);
		await sweep(key);
		const next = "managed-project:orchard";
		const move = {
			operation_id: "second-move",
			memory_id: KEY,
			old_scope_id: key.destinationScopeId,
			new_scope_id: next,
			revision: 3,
		};
		const oldSide = authorOp(key, {
			op_id: "second-move-old",
			op_type: "reassign_scope",
			scope_id: key.destinationScopeId,
			payload_json: JSON.stringify({ ...move, side: "old" }),
		});
		const newSide = authorOp(key, {
			op_id: "second-move-new",
			op_type: "reassign_scope",
			scope_id: next,
			payload_json: JSON.stringify({
				...editPayload(key, "garden-b"),
				...move,
				// A new side carries the whole row, live, as recordScopeReassignment writes it.
				active: 1,
				deleted_at: null,
				scope_id: next,
				side: "new",
			}),
		});

		for (const op of [oldSide, newSide]) expect(receive(op).errors).toEqual([]);

		expect([row(spaceCopy), row(projectCopy)]).toEqual([
			expect.objectContaining({ scope_id: key.sourceScopeId, active: 0 }),
			expect.objectContaining({ scope_id: next, active: 1 }),
		]);
		expect([stored(oldSide), stored(newSide)]).toEqual([true, true]);
	});

	it("stores the old-side move if it arrives late, without changing either copy", async () => {
		const key = await committedMove();
		const { spaceCopy, projectCopy } = holdDuplicate(key);
		await sweep(key);
		const before = [row(spaceCopy), row(projectCopy)];
		const oldSide = authorOp(key, {
			op_id: "late-old-side",
			op_type: "reassign_scope",
			clock_rev: 2,
			clock_updated_at: MOVE_TIME,
			scope_id: key.sourceScopeId,
			payload_json: JSON.stringify({
				operation_id: key.attemptId,
				memory_id: KEY,
				old_scope_id: key.sourceScopeId,
				new_scope_id: key.destinationScopeId,
				revision: 2,
				side: "old",
			}),
		});

		const result = receive(oldSide);

		expect(result.errors).toEqual([]);
		expect(stored(oldSide)).toBe(true);
		expect([row(spaceCopy), row(projectCopy)]).toEqual(before);
	});
});
