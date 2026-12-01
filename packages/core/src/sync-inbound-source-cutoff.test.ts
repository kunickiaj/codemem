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
	ensureMemoryScopeRetirementSchema,
	recordMemoryScopeRetirement,
} from "./memory-scope-retirement.js";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	applyReplicationOps,
	getReplicationCursor,
	type LegacySourceInboundWindow,
	scopesWrittenByInboundOp,
	setReplicationCursor,
} from "./sync-replication.js";
import { GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { initTestSchemaWithPeers } from "./test-utils.js";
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
	{ database = db, cursorScope = source } = {},
) {
	return database
		.transaction(() => {
			const applied = applyReplicationOps(database, ops, local, undefined, {
				activityPeerDeviceId: peer,
				inboundScopeValidation: { peerDeviceId: peer, enabled: true },
				legacySourceInbound,
			});
			if (applied.rejected === 0 && applied.errors.length === 0)
				setReplicationCursor(database, peer, { lastApplied: nextCursor }, cursorScope);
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
	expect(applyReplicationOps(db, [existing], local)).toMatchObject({ applied: 1, errors: [] });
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
	expect(applyReplicationOps(db, [existing], local)).toMatchObject({ applied: 1, errors: [] });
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
