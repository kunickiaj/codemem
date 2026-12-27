import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { captureLegacySourceGeneration } from "./legacy-source-cutoff.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	stageLegacySourceWithoutHistory,
} from "./legacy-source-history-store.js";
import {
	LEGACY_SOURCE_RECEIPT_FIELD,
	requireLegacySourceReceipt,
} from "./legacy-source-receipt.js";
import {
	ensureMemoryScopeRetirementSchema,
	recordMemoryScopeRetirement,
} from "./memory-scope-retirement.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import { projectMovePairs } from "./project-move-arrival.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	applyReplicationOps,
	getReplicationCursor,
	type LegacySourceInboundWindow,
	scopesWrittenByInboundOp,
	setReplicationCursor,
} from "./sync-replication.js";
import { GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { initTestSchemaWithPeers, insertTestPeer, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const source = "scope-source";
const unrelated = "scope-unrelated";
const peer = "peer-device";
const local = "local-device";
const time = "2026-11-27T12:00:00.000Z";
const oldCursor = `${time}|old`;
const nextCursor = `${time}|next`;
const selected = new Set([source]);
let directory: string;
let db: Database.Database;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "inbound-source-cutoff-"));
	db = new Database(join(directory, "device.sqlite"));
	db.pragma("journal_mode = WAL");
	initTestSchemaWithPeers(db, [peer]);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	for (const scopeId of [source, unrelated]) {
		insertScope(db, scopeId, GROUP_ID);
		for (const deviceId of [local, peer])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
				VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, deviceId, time);
		setReplicationCursor(db, peer, { lastApplied: oldCursor }, scopeId);
	}
	await refreshTestScopeRows(db);
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function upsert(
	opId: string,
	scopeId: string,
	{ entityId = `memory-${opId}`, revision = 1 } = {},
): ReplicationOp {
	return {
		op_id: opId,
		entity_id: entityId,
		entity_type: "memory_item",
		op_type: "upsert",
		scope_id: scopeId,
		device_id: peer,
		clock_device_id: peer,
		clock_rev: revision,
		clock_updated_at: time,
		created_at: time,
		payload_json: JSON.stringify({
			scope_id: scopeId,
			kind: "discovery",
			title: `title-${opId}`,
			body_text: "fixture body",
			visibility: "shared",
			origin_device_id: peer,
			created_at: time,
			updated_at: time,
			active: 1,
		}),
	};
}

function attempt(
	sourceGeneration: number,
	state: LegacySourceHistoryEntry["state"],
): LegacySourceHistoryEntry {
	return {
		key: {
			attemptId: `attempt-${sourceGeneration}`,
			assignmentId: `assignment-${sourceGeneration}`,
			groupId: GROUP_ID,
			sourceScopeId: source,
			destinationScopeId: `scope-destination-${sourceGeneration}`,
		},
		sourceGeneration,
		state,
		initiatorDeviceId: peer,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: [peer, local],
	};
}

function install(database: Database.Database, ...entries: LegacySourceHistoryEntry[]) {
	const request = { groupId: GROUP_ID, sourceScopeId: source, nonce: "fixture-history-request" };
	installAuthoritativeLegacySourceHistory(
		database,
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

function window(
	generation?: number,
	options: Partial<LegacySourceInboundWindow> = {},
): LegacySourceInboundWindow {
	return {
		scopeIds: selected,
		scopeId: source,
		admission: generation === undefined ? undefined : { sourceScopeId: source, generation },
		...options,
	};
}

/** Model the scoped pull caller: apply and progress share one write transaction. */
function applyAndAdvance(
	ops: ReplicationOp[],
	legacySourceInbound?: LegacySourceInboundWindow,
	{ database = db, cursorScope = source, sender = peer } = {},
) {
	return database
		.transaction(() => {
			const applied = applyReplicationOps(database, ops, local, undefined, {
				...pairedSender(database, sender),
				inboundScopeValidation: { peerDeviceId: sender, enabled: true },
				legacySourceInbound,
			});
			if (applied.rejected === 0 && applied.errors.length === 0)
				setReplicationCursor(database, sender, { lastApplied: nextCursor }, cursorScope);
			return applied;
		})
		.immediate();
}

function expectSourceRefusal(run: () => unknown) {
	const before = createHash("sha256").update(db.serialize()).digest("hex");
	expect(run).toThrow(expect.objectContaining({ name: "TransferPausedError", scopeId: source }));
	expect(createHash("sha256").update(db.serialize()).digest("hex")).toBe(before);
	expect(getReplicationCursor(db, peer, source)).toEqual([oldCursor, null]);
}

it("requires the exact generation before writing memory, a receipt, or scoped cursor", () => {
	const op = upsert("selected", source);
	stageLegacySourceWithoutHistory(db, source);
	expectSourceRefusal(() => applyAndAdvance([op], window(0)));
	install(db, attempt(1, "cancelled"));
	for (const admission of [
		window(),
		window(0),
		window(2),
		window(1, { admission: { sourceScopeId: unrelated, generation: 1 } }),
	])
		expectSourceRefusal(() => applyAndAdvance([op], admission));

	expect(applyAndAdvance([op], window(1))).toMatchObject({ applied: 1, rejected: 0, errors: [] });
	expect(
		db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").get(op.entity_id),
	).toEqual({ scope_id: source });
	expect(db.prepare("SELECT transfer_id FROM sync_transfer_receipts").pluck().all()).toEqual([
		op.op_id,
	]);
	expect(getReplicationCursor(db, peer, source)).toEqual([nextCursor, null]);
	expect(getReplicationCursor(db, peer, unrelated)).toEqual([oldCursor, null]);
});

it("checks the current source generation before skipping an already applied op", () => {
	const op = upsert("replayed-source-op", source);
	install(db, attempt(1, "cancelled"));
	expect(applyReplicationOps(db, [op], local, undefined, pairedSender(db, peer))).toMatchObject({
		applied: 1,
		errors: [],
	});
	install(db, attempt(1, "cancelled"), attempt(2, "cancelled"));
	expectSourceRefusal(() => applyAndAdvance([op], window(1)));
});

function receiptAttempt(overrides: Partial<LegacySourceHistoryEntry> = {}) {
	const first = attempt(1, "committed");
	return { ...first, key: { ...first.key, destinationScopeId: unrelated }, ...overrides };
}

function seedAuthoredCopy({ withBinding = true } = {}) {
	ensureMemorySourceIdentitySchema(db);
	const entityId = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000002`;
	if (withBinding)
		db.transaction(() =>
			verifyAuthenticatedMemorySource(db, { entityId, verifiedPeerDeviceId: peer }),
		)();
	expect(
		applyReplicationOps(
			db,
			[upsert("authored-copy", source, { entityId })],
			local,
			undefined,
			pairedSender(db, peer),
		),
	).toMatchObject({ applied: 1, errors: [] });
	return entityId;
}

const receiptScope = window(undefined, { scopeId: unrelated });

function moveWithReceipt(
	entityId: string,
	{
		opType = "upsert",
		generation = 2,
		attemptId = "attempt-1",
		assignmentId = "assignment-1",
		oldScope = source,
		origin = peer,
		sender = peer,
	}: {
		opType?: string;
		generation?: number;
		attemptId?: string;
		assignmentId?: string;
		oldScope?: string;
		origin?: string;
		sender?: string;
	} = {},
) {
	const op = upsert("authored-move", unrelated, { entityId, revision: 2 });
	if (op.payload_json === null) throw new Error("expected fixture move payload");
	const move = {
		operation_id: "fixture-move",
		memory_id: entityId,
		old_scope_id: oldScope,
		new_scope_id: unrelated,
		revision: op.clock_rev,
		side: "new",
	};
	return {
		...op,
		op_type: opType,
		device_id: sender,
		clock_device_id: sender,
		payload_json: JSON.stringify({
			...JSON.parse(op.payload_json),
			...(opType === "reassign_scope" ? move : {}),
			origin_device_id: origin,
			metadata_json: {
				last_scope_reassignment: move,
				[LEGACY_SOURCE_RECEIPT_FIELD]: {
					attempt_id: attemptId,
					assignment_id: assignmentId,
					source_generation: generation,
				},
			},
		}),
	};
}

it.each(["upsert", "reassign_scope"])(
	"replaces an authenticated author's old copy by %s with the committed receipt at the current generation",
	(opType) => {
		const entityId = seedAuthoredCopy();
		install(db, receiptAttempt(), attempt(2, "cancelled"));
		expect(projectMovePairs(db)).toEqual([]);
		expect(
			applyAndAdvance([moveWithReceipt(entityId, { opType })], receiptScope, {
				cursorScope: unrelated,
			}),
		).toMatchObject({ applied: 1, rejected: 0, errors: [] });
		expect(
			db.prepare("SELECT scope_id, rev FROM memory_items WHERE import_key = ?").all(entityId),
		).toEqual([{ scope_id: unrelated, rev: 2 }]);
		expect(getReplicationCursor(db, peer, unrelated)).toEqual([nextCursor, null]);
		expect(getReplicationCursor(db, peer, source)).toEqual([oldCursor, null]);
		expect(projectMovePairs(db)).toEqual([]);
	},
);

it("checks a destination delete against the copy moved earlier in the same window", () => {
	const entityId = seedAuthoredCopy();
	install(db, receiptAttempt(), attempt(2, "cancelled"));
	const move = moveWithReceipt(entityId);
	const deletion: ReplicationOp = {
		...upsert("destination-delete", unrelated, { entityId, revision: 3 }),
		op_type: "delete",
		payload_json: null,
	};
	const ops = [move, deletion];
	expect(
		applyAndAdvance(ops, { ...receiptScope, originalOps: ops }, { cursorScope: unrelated }),
	).toMatchObject({ applied: 2, rejected: 0, errors: [] });
	expect(
		db
			.prepare("SELECT scope_id, rev, active, deleted_at FROM memory_items WHERE import_key = ?")
			.all(entityId),
	).toEqual([{ scope_id: unrelated, rev: 3, active: 0, deleted_at: expect.any(String) }]);
	expect(getReplicationCursor(db, peer, unrelated)).toEqual([nextCursor, null]);
	expect(getReplicationCursor(db, peer, source)).toEqual([oldCursor, null]);
});

it("rolls back a receipt-backed move when a later delete still touches the legacy source", () => {
	const entityId = seedAuthoredCopy();
	const other = upsert("still-in-source", source);
	expect(applyReplicationOps(db, [other], local, undefined, pairedSender(db, peer))).toMatchObject({
		applied: 1,
		errors: [],
	});
	install(db, receiptAttempt(), attempt(2, "cancelled"));
	const move = moveWithReceipt(entityId);
	const deletion: ReplicationOp = {
		...upsert("cross-source-delete", unrelated, { entityId: other.entity_id, revision: 2 }),
		op_type: "delete",
		payload_json: null,
	};
	const ops = [move, deletion];
	expectSourceRefusal(() =>
		applyAndAdvance(ops, { ...receiptScope, originalOps: ops }, { cursorScope: unrelated }),
	);
	expectSourceRefusal(() =>
		applyAndAdvance([move], { ...receiptScope, originalOps: ops }, { cursorScope: unrelated }),
	);
	expect(getReplicationCursor(db, peer, unrelated)).toEqual([oldCursor, null]);
});

it("rejects stale, mismatched, or non-authored copies without moving the destination cursor", () => {
	const entityId = seedAuthoredCopy();
	install(db, receiptAttempt(), attempt(2, "cancelled"));
	for (const invalid of [
		{ generation: 1 },
		{ generation: 3 },
		{ attemptId: "attempt-2", assignmentId: "assignment-2" },
		{ attemptId: "unknown-attempt" },
		{ assignmentId: "different-assignment" },
		{ oldScope: "different-source" },
		{ origin: "replica-carrier" },
		{ opType: "delete" },
	]) {
		expectSourceRefusal(() =>
			applyAndAdvance([moveWithReceipt(entityId, invalid)], receiptScope, {
				cursorScope: unrelated,
			}),
		);
		expect(getReplicationCursor(db, peer, unrelated)).toEqual([oldCursor, null]);
	}
});

it.each(["destination", "cohort", "binding"] as const)(
	"rejects a receipt without the exact %s proof",
	(mismatch) => {
		const entityId = seedAuthoredCopy({ withBinding: mismatch !== "binding" });
		let first = receiptAttempt();
		if (mismatch === "destination")
			first = { ...first, key: { ...first.key, destinationScopeId: "another-destination" } };
		if (mismatch === "cohort") first = { ...first, participantDeviceIds: [local] };
		install(db, first, attempt(2, "cancelled"));
		expectSourceRefusal(() => applyAndAdvance([moveWithReceipt(entityId)], receiptScope));
	},
);

it("does not make a paired replica carrier the author, even with access to both scopes", async () => {
	const entityId = seedAuthoredCopy();
	install(db, receiptAttempt(), attempt(2, "cancelled"));
	const sender = "replica-carrier";
	insertTestPeer(db, sender);
	for (const scopeId of [source, unrelated])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, sender, time);
	await refreshTestScopeRows(db);
	const forwarded = moveWithReceipt(entityId, { sender, origin: sender });
	const stored = db.prepare("SELECT * FROM memory_items");
	const before = stored.all();
	// Refused for its author, so it is listed and doesn't pause the Space.
	expect(applyAndAdvance([forwarded], receiptScope, { sender })).toMatchObject({
		applied: 0,
		refused: 1,
	});
	expect(stored.all()).toEqual(before);
});

it("does not authorize a caller without peer validation or available current history", () => {
	const entityId = seedAuthoredCopy();
	const first = receiptAttempt();
	install(db, first, attempt(2, "prepared"));
	const move = moveWithReceipt(entityId);
	expectSourceRefusal(() => applyAndAdvance([move], receiptScope));
	install(db, first, attempt(2, "cancelled"));
	holdLegacySourcesWithoutFreshHistory(db, [source]);
	expectSourceRefusal(() => applyAndAdvance([move], receiptScope));
	install(db, first, attempt(2, "cancelled"));
	expectSourceRefusal(() =>
		applyReplicationOps(db, [move], local, undefined, {
			...pairedSender(db, peer),
			legacySourceInbound: receiptScope,
		}),
	);
});

it.each([source, unrelated])(
	"does not replace a copy without current access to %s",
	async (scopeId) => {
		const entityId = seedAuthoredCopy();
		install(db, receiptAttempt(), attempt(2, "cancelled"));
		db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
			scopeId,
			peer,
		);
		await refreshTestScopeRows(db);
		expectSourceRefusal(() => applyAndAdvance([moveWithReceipt(entityId)], receiptScope));
	},
);

it("does not treat a local-only destination as authorized by receipt history", () => {
	const entityId = seedAuthoredCopy();
	install(db, receiptAttempt(), attempt(2, "cancelled"));
	db.prepare("UPDATE replication_scopes SET authority_type = 'local' WHERE scope_id = ?").run(
		unrelated,
	);
	expectSourceRefusal(() => applyAndAdvance([moveWithReceipt(entityId)], receiptScope));
});

it("cannot validate a committed receipt outside a transaction", () => {
	const entityId = seedAuthoredCopy();
	install(db, receiptAttempt(), attempt(2, "cancelled"));
	expectSourceRefusal(() =>
		requireLegacySourceReceipt(db, {
			sourceScopeId: source,
			destinationScopeId: unrelated,
			entityId,
			authenticatedAuthor: peer,
			proof: { attempt_id: "attempt-1", assignment_id: "assignment-1", source_generation: 2 },
		}),
	);
});

it("checks a scoped empty window and original cleanup targets after visibility filtering", () => {
	install(db, attempt(1, "prepared"));
	expectSourceRefusal(() => applyAndAdvance([], window(1)));

	const cleanup: ReplicationOp = {
		...upsert("cleanup", unrelated),
		op_type: "access_cleanup",
		scope_id: null,
		payload_json: JSON.stringify({ cleanup_scope_id: source }),
	};
	const mixed = window(undefined, { scopeId: null, originalOps: [cleanup] });
	expectSourceRefusal(() => applyAndAdvance([], mixed));
	expectSourceRefusal(() => applyAndAdvance([cleanup], window(undefined, { scopeId: unrelated })));

	install(db, attempt(1, "cancelled"));
	expect(applyAndAdvance([], window(1, { originalOps: [cleanup] }))).toMatchObject({
		applied: 0,
		rejected: 0,
		errors: [],
	});
	expect(getReplicationCursor(db, peer, source)).toEqual([nextCursor, null]);
});

it("processes an unrelated scope and preserves the ordinary v1 path without opt-in", () => {
	install(db, attempt(1, "prepared"));
	const other = upsert("other", unrelated);
	expect(
		applyAndAdvance([other], window(undefined, { scopeId: unrelated }), { cursorScope: unrelated }),
	).toMatchObject({ applied: 1, rejected: 0, errors: [] });
	expect(getReplicationCursor(db, peer, unrelated)).toEqual([nextCursor, null]);
	expect(getReplicationCursor(db, peer, source)).toEqual([oldCursor, null]);
	expect(applyAndAdvance([upsert("v1", source)])).toMatchObject({
		applied: 1,
		rejected: 0,
		errors: [],
	});
});

it("refuses to authorize a cross-source write with a source-only admission", () => {
	install(db, attempt(1, "cancelled"));
	const existing = upsert("original", source);
	expect(
		applyReplicationOps(db, [existing], local, undefined, pairedSender(db, peer)),
	).toMatchObject({ applied: 1, errors: [] });
	const moved = upsert("wrong-destination", unrelated, {
		entityId: existing.entity_id,
		revision: 2,
	});
	expectSourceRefusal(() => applyAndAdvance([moved], window(1, { scopeId: unrelated })));
	expectSourceRefusal(() => applyAndAdvance([moved], window(1, { scopeId: null })));
});

it("does not treat a v1 retirement record as a v2 cross-source receipt", () => {
	install(db, attempt(1, "cancelled"));
	ensureMemorySourceIdentitySchema(db);
	ensureMemoryScopeRetirementSchema(db);
	const entityId = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000001`;
	const existing = upsert("retired-copy", source, { entityId });
	expect(
		applyReplicationOps(db, [existing], local, undefined, pairedSender(db, peer)),
	).toMatchObject({ applied: 1, errors: [] });
	db.transaction(() =>
		recordMemoryScopeRetirement(
			db,
			{ entityId, sourceDeviceId: peer, retiredScopeId: source },
			{ authenticatedSourceDeviceId: peer, now: time },
		),
	)();
	const moved = upsert("other-target", unrelated, { entityId, revision: 2 });
	expect(scopesWrittenByInboundOp(db, moved, peer)).toEqual([unrelated]);
	expectSourceRefusal(() => applyAndAdvance([moved], window(1, { scopeId: unrelated })));
});

it("rolls back earlier content and receipts if a later op touches the newly created source copy", () => {
	install(db, attempt(1, "cancelled"));
	const first = upsert("first", source);
	const later = upsert("later", unrelated, { entityId: first.entity_id, revision: 2 });
	expectSourceRefusal(() => applyAndAdvance([first, later], window(1, { scopeId: null })));
	expect(
		db.prepare("SELECT op_id FROM replication_ops WHERE op_id = ?").get(first.op_id),
	).toBeUndefined();
	expect(
		db.prepare("SELECT id FROM memory_items WHERE import_key = ?").get(first.entity_id),
	).toBeUndefined();
});

it("sees a concurrent pause before applying a previously admitted window and keeps it after restart", () => {
	const first = attempt(1, "cancelled");
	install(db, first);
	const admitted = captureLegacySourceGeneration(db, source);
	expect(admitted).toBe(1);
	const inFlight = window(admitted ?? undefined);
	const pending = attempt(2, "prepared");
	const filename = db.name;
	const writer = new Database(filename, { fileMustExist: true });
	try {
		install(writer, first, pending);
	} finally {
		writer.close();
	}
	const op = upsert("stale-window", source);
	expectSourceRefusal(() => applyAndAdvance([op], inFlight));
	db.close();
	db = new Database(filename, { fileMustExist: true });
	expectSourceRefusal(() => applyAndAdvance([op], window(2)));
	install(db, first, { ...pending, state: "cancelled" });
	expectSourceRefusal(() => applyAndAdvance([op], inFlight));
	holdLegacySourcesWithoutFreshHistory(db, [source]);
	expectSourceRefusal(() => applyAndAdvance([op], window(2)));
	install(db, first, { ...pending, state: "cancelled" });
	expect(applyAndAdvance([op], window(2))).toMatchObject({ applied: 1, errors: [] });
	expect(getReplicationCursor(db, peer, source)).toEqual([nextCursor, null]);
});

it("makes the successful apply and cursor visible to another SQLite connection together", () => {
	install(db, attempt(1, "cancelled"));
	const op = upsert("atomic-progress", source);
	const reader = new Database(db.name, { readonly: true, fileMustExist: true });
	try {
		const snapshot = () => ({
			cursor: reader
				.prepare(
					"SELECT last_applied_cursor FROM replication_cursors_v2 WHERE peer_device_id = ? AND scope_id = ?",
				)
				.pluck()
				.get(peer, source),
			applied: reader
				.prepare("SELECT op_id FROM replication_ops WHERE op_id = ?")
				.pluck()
				.get(op.op_id),
		});
		db.transaction(() => {
			expect(applyAndAdvance([op], window(1))).toMatchObject({ applied: 1, errors: [] });
			expect(snapshot()).toEqual({ cursor: oldCursor, applied: undefined });
		}).immediate();
		expect(snapshot()).toEqual({ cursor: nextCursor, applied: op.op_id });
	} finally {
		reader.close();
	}
});
