import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LegacySourceCutoffSelection } from "./legacy-source-cutoff.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "./legacy-source-history-store.js";
import {
	LEGACY_SOURCE_RECEIPT_FIELD,
	requireLegacySourceReceipt,
} from "./legacy-source-receipt.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	type FilterReplicationOpsForSyncOptions,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	type LoadMemorySnapshotPageForPeerOptions,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	recordReplicationOp,
	recordScopeReassignment,
} from "./sync-replication.js";
import { GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const now = "2026-11-27T12:00:00.000Z";
const source = "scope-source";
const unrelated = "scope-unrelated";
const local = "local-device";
const peer = "peer-device";
const replicaAuthor = "replica-author";
const otherAuthor = "other-author";
const target = "scope-destination";
const ordinary = { localDeviceId: local, supportsReassignScope: true };
let db: Database.Database;

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	ensureMemorySourceIdentitySchema(db);
	insertTestPeer(db, peer);
	for (const scopeId of [source, unrelated, target]) {
		insertScope(db, scopeId, GROUP_ID);
		for (const deviceId of [local, peer])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
				VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, deviceId, now);
	}
	await refreshTestScopeRows(db);
});
afterEach(() => db.close());

function addOp(
	opId: string,
	scopeId: string,
	author: string,
	metadata: Record<string, unknown> = {},
): ReplicationOp {
	return db.transaction(() => {
		const session = db
			.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'fixture')")
			.run(now);
		const entityId = `memory-source-v1:${Buffer.from(author).toString("base64url")}:00000000-0000-4000-8000-${String(session.lastInsertRowid).padStart(12, "0")}`;
		verifyAuthenticatedMemorySource(db, { entityId, verifiedPeerDeviceId: author });
		const memory = db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
			updated_at, visibility, origin_device_id, scope_id, import_key, metadata_json, rev)
			VALUES (?, 'discovery', 'title', 'body', ?, ?, 'shared', ?, ?, ?, ?, 1)`)
			.run(session.lastInsertRowid, now, now, author, scopeId, entityId, JSON.stringify(metadata));
		recordReplicationOp(db, {
			memoryId: Number(memory.lastInsertRowid),
			scopeId,
			opId,
			deviceId: local,
			opType: "upsert",
			createdAt: now,
		});
		const saved = db
			.prepare<[string], ReplicationOp>("SELECT * FROM replication_ops WHERE op_id = ?")
			.get(opId);
		if (!saved) throw new Error("expected fixture replication op");
		return saved;
	})();
}

function attempt(
	sourceGeneration: number,
	state: LegacySourceHistoryEntry["state"],
	participantDeviceIds = [local, replicaAuthor],
): LegacySourceHistoryEntry {
	return {
		key: {
			attemptId: `attempt-${sourceGeneration}`,
			assignmentId: `assignment-${sourceGeneration}`,
			groupId: GROUP_ID,
			sourceScopeId: source,
			destinationScopeId: sourceGeneration === 1 ? target : `${target}-${sourceGeneration}`,
		},
		sourceGeneration,
		state,
		initiatorDeviceId: local,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds,
	};
}

function install(...entries: LegacySourceHistoryEntry[]) {
	const request = { groupId: GROUP_ID, sourceScopeId: source, nonce: "fixture-request" };
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			sourceGeneration: entries.length,
			version: 2,
			complete: true,
			entries,
		},
		request,
	);
}

function selection(generation: number, sourceScopeId = source): LegacySourceCutoffSelection {
	return { scopeIds: new Set([source]), admission: { sourceScopeId, generation } };
}

function ids(ops: readonly ReplicationOp[]) {
	return ops.map(({ op_id }) => op_id);
}

const receipt = { attempt_id: "attempt-1", assignment_id: "assignment-1", source_generation: 1 };
const attachedMetadata = {
	[LEGACY_SOURCE_RECEIPT_FIELD]: receipt,
	last_scope_reassignment: { old_scope_id: source, new_scope_id: target },
};

function payloadReceipt(op: ReplicationOp | undefined): unknown {
	const payload = JSON.parse(op?.payload_json ?? "{}") as {
		metadata_json?: Record<string, unknown>;
	};
	return payload.metadata_json?.[LEGACY_SOURCE_RECEIPT_FIELD];
}

it.each(["upsert", "reassign_scope"])(
	"rebuilds a current receipt on %s without mutating the stored op or changing v1",
	(opType) => {
		const moved =
			opType === "upsert"
				? addOp("moved", target, local, attachedMetadata)
				: reassignOp(addOp("before-move", source, local, attachedMetadata), source, target);
		install(attempt(1, "committed"), attempt(2, "cancelled"));
		const options = { ...ordinary, legacySourceCutoff: selection(2) };
		const [selected] = filter([moved], options);
		const expected = { ...receipt, source_generation: 2 };
		expect(payloadReceipt(selected[0])).toEqual(expected);
		const [serialized] = opsStillSendableToPeer(db, selected, peer, local, options);
		expect(payloadReceipt(serialized)).toEqual(expected);
		const admit = db.transaction((proof: unknown) =>
			requireLegacySourceReceipt(db, {
				sourceScopeId: source,
				destinationScopeId: target,
				entityId: moved.entity_id,
				authenticatedAuthor: local,
				proof,
			}),
		);
		expect(() => admit(payloadReceipt(moved))).toThrow(TransferPausedError);
		expect(admit(payloadReceipt(serialized))).toEqual({ source, boundary: target });
		expect(payloadReceipt(filter([moved])[0][0])).toEqual(receipt);
		expect(
			payloadReceipt(
				db
					.prepare<[string], ReplicationOp>("SELECT * FROM replication_ops WHERE op_id = ?")
					.get(moved.op_id),
			),
		).toEqual(receipt);
	},
);

function reassignOp(memory: ReplicationOp, oldScopeId: string, newScopeId: string): ReplicationOp {
	const memoryId = db
		.prepare<[string], number>("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(memory.entity_id);
	if (memoryId === undefined) throw new Error("expected fixture memory");
	const { newOpId } = recordScopeReassignment(db, {
		operationId: `move-${memoryId}-${newScopeId}`,
		memoryId,
		oldScopeId,
		newScopeId,
		deviceId: local,
		createdAt: now,
	});
	const op = db
		.prepare<[string], ReplicationOp>("SELECT * FROM replication_ops WHERE op_id = ?")
		.get(newOpId);
	if (!op) throw new Error("expected fixture reassignment");
	return op;
}

it("sends an ordinary reassignment to a later destination without its retained attachment receipt", () => {
	const attached = addOp("attached", target, local, attachedMetadata);
	const ordinaryMove = reassignOp(attached, target, unrelated);
	const other = addOp("other", unrelated, local);
	const first = attempt(1, "committed");
	install(first, attempt(2, "prepared"));
	const options = { ...ordinary, legacySourceCutoff: selection(2) };
	const [selected, cursor, skipped] = filter([other, ordinaryMove], options);
	expect(ids(selected)).toEqual([other.op_id, ordinaryMove.op_id]);
	expect(cursor).toBe(filter([ordinaryMove])[1]);
	expect(skipped).toBeNull();
	expect(payloadReceipt(selected[1])).toBeUndefined();
	expect(payloadReceipt(ordinaryMove)).toEqual(receipt);
	for (const batch of [selected, [other, ordinaryMove]]) {
		const serialized = opsStillSendableToPeer(db, batch, peer, local, options);
		expect(ids(serialized)).toEqual([other.op_id, ordinaryMove.op_id]);
		expect(payloadReceipt(serialized[1])).toBeUndefined();
	}
});

it("does not label another move or an upsert as the prior attachment at its old destination", () => {
	const attached = addOp("attached", target, local, attachedMetadata);
	const elsewhere = reassignOp(attached, target, unrelated);
	const returned = reassignOp(elsewhere, unrelated, target);
	const plain = addOp("plain", target, local, { [LEGACY_SOURCE_RECEIPT_FIELD]: receipt });
	install(attempt(1, "committed"), attempt(2, "cancelled"));
	const options = { ...ordinary, legacySourceCutoff: selection(2) };
	const [selected] = filter([returned, plain], options);
	expect(ids(selected)).toEqual([returned.op_id, plain.op_id]);
	expect(selected.map(payloadReceipt)).toEqual([undefined, undefined]);
});

it("holds an admitted receipt across a pause or later generation without holding unrelated copies", () => {
	const moved = addOp("moved", target, local, attachedMetadata);
	const plain = addOp("plain", target, local);
	const first = attempt(1, "committed");
	const held: string[] = [];
	const options = {
		...ordinary,
		legacySourceCutoff: selection(1),
		onProjectMoveHeld: (op: ReplicationOp) => held.push(op.op_id),
	};
	install(first);
	const [selected] = filter([moved, plain], options);
	expect(ids(selected)).toEqual(["moved", "plain"]);
	install(first, attempt(2, "prepared"));
	expect(ids(filter([moved, plain], options)[0])).toEqual(["plain"]);
	expect(ids(opsStillSendableToPeer(db, selected, peer, local, options))).toEqual(["plain"]);
	install(first, attempt(2, "cancelled"));
	expect(ids(opsStillSendableToPeer(db, selected, peer, local, options))).toEqual(["plain"]);
	expect(held).toEqual(["moved", "moved", "moved"]);
	expect(payloadReceipt(filter([moved], options)[0][0])).toEqual({
		...receipt,
		source_generation: 2,
	});
});

function filter(ops: ReplicationOp[], options: FilterReplicationOpsForSyncOptions = ordinary) {
	return filterReplicationOpsForSyncWithStatus(db, ops, peer, options);
}

function snapshot(
	scopeId: string,
	options: Partial<LoadMemorySnapshotPageForPeerOptions> = {},
	limit?: number,
) {
	const boundary = getSyncResetState(db, scopeId);
	return loadMemorySnapshotPageForPeer(db, {
		scopeId,
		peerDeviceId: peer,
		localDeviceId: local,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
		limit,
		...options,
	});
}

it("does not forward a replica's move receipt on an opted-in snapshot that has no source filter", () => {
	const { entity_id: replica } = addOp("receipt-replica", target, replicaAuthor, {
		[LEGACY_SOURCE_RECEIPT_FIELD]: receipt,
	});
	const { entity_id: plain } = addOp("authored-plain", target, local);
	install(attempt(1, "committed"), attempt(2, "prepared"));
	expect(snapshot(target).items.map(({ entity_id }) => entity_id)).toContain(replica);
	expect(
		snapshot(target, { legacySourceCutoff: selection(2) }).items.map(({ entity_id }) => entity_id),
	).toEqual([plain]);
});

function earlyExitOps(current: ReplicationOp): ReplicationOp[] {
	return [
		{
			...current,
			op_id: "cleanup",
			scope_id: null,
			op_type: "access_cleanup",
			payload_json: JSON.stringify({ cleanup_scope_id: source }),
		},
		{
			...current,
			op_id: "old-move",
			op_type: "reassign_scope",
			payload_json: JSON.stringify({
				operation_id: "old-move",
				memory_id: current.entity_id,
				old_scope_id: source,
				new_scope_id: target,
				revision: current.clock_rev,
				side: "old",
			}),
		},
		{ ...current, op_id: "delete", op_type: "delete", payload_json: null },
	];
}

it("holds selected ops before early exits and before serialization without suppressing unrelated ops", () => {
	const current = addOp("legacy-upsert", source, local);
	const unrelatedOp = addOp("unrelated-upsert", unrelated, local);
	const ops = [unrelatedOp, current, ...earlyExitOps(current)];
	const held: Array<{ id: string; cursor: string | null }> = [];
	const options = {
		...ordinary,
		legacySourceCutoff: selection(1),
		onProjectMoveHeld: (op: ReplicationOp, cursor: string | null) =>
			held.push({ id: op.op_id, cursor }),
	};
	install(attempt(1, "prepared"));

	const [v1, cursor] = filter(ops);
	expect(ids(v1)).toEqual(ids(ops));
	expect(ids(opsStillSendableToPeer(db, v1, peer, local))).toEqual(ids(ops));
	const [filtered, next, skipped] = filter(ops, options);
	expect(ids(filtered)).toEqual(["unrelated-upsert"]);
	expect(next).toBe(cursor);
	expect(skipped).toMatchObject({ reason: "scope_filter", scope_id: source, skipped_count: 4 });
	expect(held.at(0)?.cursor).toBe(filter([unrelatedOp])[1]);
	expect(held.splice(0).map(({ id }) => id)).toEqual(ids(ops).slice(1));
	expect(ids(opsStillSendableToPeer(db, v1, peer, local, options))).toEqual(["unrelated-upsert"]);
	expect(held).toEqual(
		ids(ops)
			.slice(1)
			.map((id) => ({ id, cursor: null })),
	);
	held.length = 0;
	install(attempt(1, "committed"));
	expect(ids(filter(ops, options)[0])).toEqual(["unrelated-upsert"]);
	expect(held.splice(0).map(({ id }) => id)).toEqual([current.op_id]);
	expect(ids(opsStillSendableToPeer(db, v1, peer, local, options))).toEqual(["unrelated-upsert"]);
	expect(held).toEqual([{ id: current.op_id, cursor: null }]);
});

it("rechecks the selected generation after selection and rejects an admission for another source", () => {
	const ops = [
		addOp("legacy-upsert", source, otherAuthor),
		addOp("unrelated-upsert", unrelated, local),
	];
	const first = attempt(1, "cancelled");
	const options = { ...ordinary, legacySourceCutoff: selection(1) };
	install(first);
	const [selected] = filter(ops, options);
	expect(ids(selected)).toEqual(ids(ops));
	expect(ids(filter(ops, { ...ordinary, legacySourceCutoff: selection(1, unrelated) })[0])).toEqual(
		["unrelated-upsert"],
	);
	install(first, attempt(2, "prepared"));
	expect(ids(opsStillSendableToPeer(db, selected, peer, local, options))).toEqual([
		"unrelated-upsert",
	]);
	install(first, attempt(2, "cancelled"));
	expect(() => snapshot(source, { legacySourceCutoff: selection(1) })).toThrow(TransferPausedError);
	expect(ids(opsStillSendableToPeer(db, selected, peer, local, options))).toEqual([
		"unrelated-upsert",
	]);
	expect(
		ids(
			opsStillSendableToPeer(db, selected, peer, local, {
				legacySourceCutoff: selection(2),
			}),
		),
	).toEqual(ids(ops));
});

it("filters snapshot and op copies individually by their verified committed cohort", () => {
	const own = addOp("own", source, local);
	const replica = addOp("replica", source, replicaAuthor);
	const outside = addOp("outside", source, otherAuthor);
	const unrelatedOp = addOp("unrelated", unrelated, local);
	const ops = [own, replica, outside, unrelatedOp];
	const observed: string[] = [];
	const held: string[] = [];
	const cutoff = {
		...selection(1),
		onRefusal: (_scope: string, reason: string) => observed.push(reason),
	};
	const options = {
		...ordinary,
		legacySourceCutoff: cutoff,
		onProjectMoveHeld: (op: ReplicationOp) => held.push(op.op_id),
	};
	const prepared = attempt(1, "prepared");
	install(prepared);
	expect(() => snapshot(source, { legacySourceCutoff: cutoff })).toThrow(TransferPausedError);
	expect(snapshot(source).items).toHaveLength(3);
	expect(
		snapshot(unrelated, { legacySourceCutoff: cutoff }).items.map(({ entity_id }) => entity_id),
	).toEqual([unrelatedOp.entity_id]);
	install({ ...prepared, state: "committed" });
	expect(ids(filter(ops, options)[0])).toEqual(["outside", "unrelated"]);
	expect(observed.splice(0)).toEqual(["participant_author_unclassified", "participant_origin"]);
	expect(held.splice(0)).toEqual(["own"]);
	expect(ids(opsStillSendableToPeer(db, ops, peer, local, options))).toEqual([
		"outside",
		"unrelated",
	]);
	expect(observed.splice(0)).toEqual(["participant_author_unclassified", "participant_origin"]);
	expect(held.splice(0)).toEqual(["own"]);
	expect(
		snapshot(source, { legacySourceCutoff: cutoff }, 1).items.map(({ entity_id }) => entity_id),
	).toEqual([outside.entity_id]);
	expect(snapshot(source, { sourceDeviceId: local, legacySourceCutoff: cutoff }).items).toEqual([]);
});

it("does not use the outgoing cutoff for inbound validation", () => {
	const op = addOp("peer-upsert", source, replicaAuthor);
	install(attempt(1, "prepared"));
	const [inbound] = filter([op], {
		...ordinary,
		applyScopeFilter: false,
		legacySourceCutoff: selection(1),
	});
	expect(ids(inbound)).toEqual([op.op_id]);
});
