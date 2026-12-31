import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJson } from "./db.js";
import { backfillMemoryDedupKeys } from "./maintenance/dedup-keys.js";
import { newId } from "./memory-author-test-fixtures.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	bulkPruneReplicationOpsByAgeCutoff,
	chunkOpsBySize,
	clearReplicationCursorLastApplied,
	clockTuple,
	DEFAULT_SYNC_SCOPE_ID,
	diagnoseStalePeerReceivedRows,
	extractReplicationOps,
	filterReplicationOpsForSync,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	getSyncResetState,
	hasUnsyncedSharedMemoryChanges,
	isNewerClock,
	listInboundScopeRejections,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsForPeer,
	loadReplicationOpsSince,
	migrateLegacyImportKeys,
	planReplicationOpsAgePrune,
	pruneReplicationOps,
	pruneReplicationOpsUntilCaughtUp,
	reconcileStalePeerReceivedRows,
	recordAccessCleanupOp,
	recordReplicationOp,
	SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
	setReplicationCursor,
	setSyncResetState,
	summarizeInboundScopeRejections,
} from "./sync-replication.js";
import {
	initTestSchema,
	initTestSchemaWithPeers,
	insertTestMemoryForOp,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/** Grants a coordinator scope to the devices with retained proofs, as a trusted refresh would. */
async function grantProvenScope(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceIds: string[],
): Promise<void> {
	const now = "2026-01-01T00:00:00Z";
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id,
		 membership_epoch, status, created_at, updated_at)
		 VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`,
	).run(scopeId, scopeId, now, now);
	for (const deviceId of deviceIds) {
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES (?, ?, 'member', 'active', 1, ?)`,
		).run(scopeId, deviceId, now);
	}
	await refreshTestScopeRows(db);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeOp(id: string, payloadSize = 10): ReplicationOp {
	return {
		op_id: id,
		entity_type: "memory",
		entity_id: `ent-${id}`,
		op_type: "upsert",
		payload_json: "x".repeat(payloadSize),
		clock_rev: 1,
		clock_updated_at: "2026-01-01T00:00:00Z",
		clock_device_id: "dev-a",
		device_id: "dev-a",
		created_at: "2026-01-01T00:00:00Z",
		scope_id: null,
	};
}

// ---------------------------------------------------------------------------
// chunkOpsBySize
// ---------------------------------------------------------------------------

/** Applies ops as the paired device that sent the first of them, which created their memories. */
function applyFromSender(
	db: InstanceType<typeof Database>,
	ops: ReplicationOp[],
	localDeviceId: string,
	scanner?: SecretScanner,
) {
	const sender = ops[0]?.device_id ?? "";
	// A held copy came from that device, which may change no other rows.
	const held = db.prepare(`UPDATE memory_items SET origin_device_id = ?
		WHERE import_key = ? AND origin_device_id IS NULL`);
	for (const op of ops) held.run(sender, op.entity_id);
	const sent = ops.map((op) => namingOrigin(op, sender));
	return applyReplicationOps(db, sent, localDeviceId, scanner, pairedSender(db, sender));
}

/** An ID from before IDs named their creator needs the origin that a sender's payload names. */
function namingOrigin(op: ReplicationOp, deviceId: string): ReplicationOp {
	if (!op.payload_json?.startsWith("{")) return op;
	const payload = JSON.parse(op.payload_json);
	const origin_device_id = payload.origin_device_id || deviceId;
	return { ...op, payload_json: toJson({ ...payload, origin_device_id }) };
}

/** Applies an op from the paired peer with inbound scope validation turned off. */
function applyUnvalidated(db: InstanceType<typeof Database>, op: ReplicationOp) {
	return applyReplicationOps(db, [namingOrigin(op, "dev-remote")], "dev-local", undefined, {
		...pairedSender(db, "dev-remote"),
		inboundScopeValidation: { peerDeviceId: "dev-remote", enabled: false },
	});
}

/** Applies an empty snapshot as the paired target peer sends it. The tests import `apply` late. */
function applyEmptySnapshot(
	apply: typeof import("./sync-bootstrap.js").applyBootstrapSnapshot,
	db: InstanceType<typeof Database>,
	resetInfo: Parameters<typeof import("./sync-bootstrap.js").applyBootstrapSnapshot>[3],
) {
	const sender = pairedSnapshotSender(db, "dev-local", "target-peer");
	return apply(db, "target-peer", [], resetInfo, undefined, sender);
}

describe("chunkOpsBySize", () => {
	it("returns a single batch when all ops fit", () => {
		const ops = [makeOp("1"), makeOp("2")];
		const batches = chunkOpsBySize(ops, 100_000);
		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(2);
	});

	it("splits into multiple batches when ops exceed limit", () => {
		const ops = [makeOp("1", 200), makeOp("2", 200), makeOp("3", 200)];
		// Choose a limit that fits ~1-2 ops but not all 3
		const singleSize = new TextEncoder().encode(JSON.stringify({ ops: [ops[0]] })).byteLength;
		const batches = chunkOpsBySize(ops, singleSize * 2);
		expect(batches.length).toBeGreaterThan(1);
		// All ops should be present across batches
		const allOps = batches.flat();
		expect(allOps).toHaveLength(3);
	});

	it("throws when a single op exceeds the limit", () => {
		const ops = [makeOp("big", 10_000)];
		expect(() => chunkOpsBySize(ops, 100)).toThrow("single op exceeds size limit");
	});

	it("returns empty array for empty input", () => {
		expect(chunkOpsBySize([], 1000)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Cursor operations (require DB)
// ---------------------------------------------------------------------------

const CURSOR_TEST_PEERS = ["peer-1", "peer-2", "peer-3", "peer-scoped", "peer-legacy"];

describe("replication cursors", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchemaWithPeers(db, CURSOR_TEST_PEERS);
	});

	afterEach(() => {
		db.close();
	});

	it("returns [null, null] for unknown peer", () => {
		const [applied, acked] = getReplicationCursor(db, "unknown-peer");
		expect(applied).toBeNull();
		expect(acked).toBeNull();
	});

	it("round-trips cursor values after set", () => {
		setReplicationCursor(db, "peer-1", {
			lastApplied: "cursor-a",
			lastAcked: "cursor-b",
		});
		const [applied, acked] = getReplicationCursor(db, "peer-1");
		expect(applied).toBe("cursor-a");
		expect(acked).toBe("cursor-b");
	});

	it("updates only the specified cursor field via COALESCE", () => {
		setReplicationCursor(db, "peer-2", { lastApplied: "v1" });
		setReplicationCursor(db, "peer-2", { lastAcked: "ack-1" });

		const [applied, acked] = getReplicationCursor(db, "peer-2");
		expect(applied).toBe("v1"); // preserved via COALESCE
		expect(acked).toBe("ack-1");
	});

	it("overwrites cursor on subsequent set", () => {
		setReplicationCursor(db, "peer-3", { lastApplied: "old" });
		setReplicationCursor(db, "peer-3", { lastApplied: "new" });
		const [applied] = getReplicationCursor(db, "peer-3");
		expect(applied).toBe("new");
	});

	it("keeps cursor values independent per scope", () => {
		setReplicationCursor(db, "peer-scoped", { lastApplied: "default-applied" });
		setReplicationCursor(
			db,
			"peer-scoped",
			{ lastApplied: "work-applied", lastAcked: "work-acked" },
			"work-scope",
		);

		expect(getReplicationCursor(db, "peer-scoped")).toEqual(["default-applied", null]);
		expect(getReplicationCursor(db, "peer-scoped", "work-scope")).toEqual([
			"work-applied",
			"work-acked",
		]);
	});

	it("seeds legacy default cursor before a partial v2 update", () => {
		db.prepare("DELETE FROM replication_cursors_v2").run();
		db.prepare(
			`INSERT INTO replication_cursors(
				peer_device_id, last_applied_cursor, last_acked_cursor, updated_at
			 ) VALUES (?, ?, ?, ?)`,
		).run("peer-legacy", "legacy-applied", "legacy-acked", "2026-01-01T00:00:00Z");

		setReplicationCursor(db, "peer-legacy", { lastApplied: "new-applied" });

		expect(getReplicationCursor(db, "peer-legacy")).toEqual(["new-applied", "legacy-acked"]);
	});
});

// ---------------------------------------------------------------------------
// extractReplicationOps
// ---------------------------------------------------------------------------

describe("extractReplicationOps", () => {
	it("extracts ops from a valid payload", () => {
		const ops = [makeOp("1"), makeOp("2")];
		const result = extractReplicationOps({ ops });
		expect(result).toEqual(ops);
	});

	it("returns empty array for non-object payload", () => {
		expect(extractReplicationOps("not-an-object")).toEqual([]);
		expect(extractReplicationOps(null)).toEqual([]);
		expect(extractReplicationOps(42)).toEqual([]);
	});

	it("returns empty array when ops is missing", () => {
		expect(extractReplicationOps({ other: "data" })).toEqual([]);
	});

	it("returns empty array when ops is not an array", () => {
		expect(extractReplicationOps({ ops: "not-array" })).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// clockTuple
// ---------------------------------------------------------------------------

describe("clockTuple", () => {
	it("builds a 3-element tuple", () => {
		const t = clockTuple(3, "2026-01-01T00:00:00Z", "dev-a");
		expect(t).toEqual([3, "2026-01-01T00:00:00Z", "dev-a"]);
	});
});

// ---------------------------------------------------------------------------
// isNewerClock
// ---------------------------------------------------------------------------

describe("isNewerClock", () => {
	it("higher rev wins", () => {
		expect(isNewerClock([2, "a", "a"], [1, "z", "z"])).toBe(true);
		expect(isNewerClock([1, "z", "z"], [2, "a", "a"])).toBe(false);
	});

	it("same rev — tiebreaks on updated_at", () => {
		expect(isNewerClock([1, "b", "a"], [1, "a", "z"])).toBe(true);
		expect(isNewerClock([1, "a", "z"], [1, "b", "a"])).toBe(false);
	});

	it("same rev and updated_at — tiebreaks on device_id", () => {
		expect(isNewerClock([1, "a", "dev-b"], [1, "a", "dev-a"])).toBe(true);
		expect(isNewerClock([1, "a", "dev-a"], [1, "a", "dev-b"])).toBe(false);
	});

	it("identical clocks are not newer", () => {
		expect(isNewerClock([1, "a", "a"], [1, "a", "a"])).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// recordReplicationOp
// ---------------------------------------------------------------------------

function insertFullMemoryFixture(db: InstanceType<typeof Database>): number {
	const sessionId = insertTestSession(db);
	db.prepare(
		"UPDATE sessions SET project = ?, cwd = ?, git_remote = ?, git_branch = ?, started_at = ? WHERE id = ?",
	).run(
		"test-project",
		"/test/project",
		"https://example.com/project.git",
		"test-branch",
		"2026-01-01T00:00:00Z",
		sessionId,
	);
	const now = "2026-01-01T00:00:00Z";
	const meta = { clock_device_id: "dev-a", custom_field: "preserved" };
	const inserted = db
		.prepare(
			`INSERT INTO memory_items(
			session_id, kind, title, subtitle, body_text, confidence, tags_text,
			created_at, updated_at, import_key, rev, metadata_json, active,
			actor_id, actor_display_name, visibility, workspace_id, workspace_kind,
			origin_device_id, origin_source, trust_state, narrative,
			facts, concepts, files_read, files_modified, scope_id, user_prompt_id, prompt_number
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			sessionId,
			"feature",
			"Ship TS port",
			"The big one",
			"Ported all the things",
			0.95,
			"ts port",
			now,
			now,
			"key:payload",
			2,
			toJson(meta),
			1,
			"actor-1",
			"Adam",
			"shared",
			"shared:team",
			"shared",
			"device-origin",
			"manual",
			"verified",
			"Full narrative text",
			toJson(["fact-1"]),
			toJson(["concept-1"]),
			toJson(["src/a.ts"]),
			toJson(["src/b.ts"]),
			"acme-work",
			42,
			7,
		);
	return Number(inserted.lastInsertRowid);
}

function recordAndLoadMemoryUpsert(db: InstanceType<typeof Database>, memoryId: number) {
	const opId = recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: "dev-a" });
	const [ops] = loadReplicationOpsSince(db, null);
	const op = ops.find((candidate) => candidate.op_id === opId);
	expect(op).toBeDefined();
	if (!op) throw new Error("expected op to be found");
	const payloadJson = op.payload_json;
	if (payloadJson === null) throw new Error("expected op.payload_json to be non-null");
	const payload = JSON.parse(payloadJson) as Record<string, unknown>;
	return { op, payload };
}

function expectPortableProjectWithoutSessionProvenance(payload: Record<string, unknown>): void {
	expect(payload.project).toBe("test-project");
	expect(payload.user_prompt_id).toBe(42);
	expect(payload.prompt_number).toBe(7);
	expect(payload).not.toHaveProperty("cwd");
	expect(payload).not.toHaveProperty("git_remote");
	expect(payload).not.toHaveProperty("git_branch");
	expect(payload).not.toHaveProperty("started_at");
}

function expectIncrementalDestinationFields(applied: Record<string, unknown>): void {
	expect(applied).toBeTruthy();
	expect(applied.session_project).toBe("test-project");
	expect(applied.project).toBe("test-project");
	expect(applied.user_prompt_id).toBe(42);
	expect(applied.prompt_number).toBe(7);
	// Core fields
	expect(applied.kind).toBe("feature");
	expect(applied.title).toBe("Ship TS port");
	expect(applied.subtitle).toBe("The big one");
	expect(applied.body_text).toBe("Ported all the things");
	expect(applied.confidence).toBe(0.95);
	expect(applied.tags_text).toBe("ts port");
	// Provenance fields survive
	// Nobody confirmed whose device sent it, so it names no person here.
	expect(applied.actor_id).toBeNull();
	expect(applied.actor_display_name).toBeNull();
	expect(applied.visibility).toBe("shared");
	expect(applied.workspace_id).toBe("shared:team");
	expect(applied.workspace_kind).toBe("shared");
	expect(applied.origin_device_id).toBe("device-origin");
	expect(applied.origin_source).toBe("manual");
	expect(applied.trust_state).toBe("verified");
	expect(applied.scope_id).toBe("acme-work");
	expect(applied.narrative).toBe("Full narrative text");
	// metadata_json round-trips as proper JSON with clock_device_id added
	const appliedMeta = JSON.parse(applied.metadata_json as string);
	expect(appliedMeta.custom_field).toBe("preserved");
	expect(appliedMeta.clock_device_id).toBe("dev-a");
	// JSON array columns round-trip
	expect(JSON.parse(applied.facts as string)).toEqual(["fact-1"]);
	expect(JSON.parse(applied.concepts as string)).toEqual(["concept-1"]);
	expect(JSON.parse(applied.files_read as string)).toEqual(["src/a.ts"]);
	expect(JSON.parse(applied.files_modified as string)).toEqual(["src/b.ts"]);
}

describe("recordReplicationOp", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("inserts an op and returns a UUID op_id", () => {
		const sessionId = insertTestSession(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Test",
			"body",
			now,
			now,
			"key:1",
			3,
			toJson({ clock_device_id: "dev-a" }),
		);

		const memId = (
			db.prepare("SELECT id FROM memory_items WHERE import_key = ?").get("key:1") as { id: number }
		).id;

		const opId = recordReplicationOp(db, {
			memoryId: memId,
			opType: "upsert",
			deviceId: "dev-a",
		});

		expect(opId).toMatch(/^[0-9a-f-]{36}$/);

		const row = db.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId) as Record<
			string,
			unknown
		>;
		expect(row.entity_type).toBe("memory_item");
		expect(row.entity_id).toBe("key:1");
		expect(row.op_type).toBe("upsert");
		expect(row.clock_rev).toBe(3);
		expect(row.clock_device_id).toBe("dev-a");
	});

	it("stamps a missing memory scope before recording the replication op", () => {
		const sessionId = insertTestSession(db);
		db.prepare("UPDATE sessions SET cwd = ?, project = ? WHERE id = ?").run(
			"/work/acme/service",
			"service",
			sessionId,
		);
		db.prepare(
			`INSERT INTO project_scope_mappings(
				workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			"/work/acme/service",
			"/work/acme/*",
			"acme-work",
			10,
			"user",
			"2026-05-01T00:00:00Z",
			"2026-05-01T00:00:00Z",
		);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "discovery", "Test", "body", now, now, "key:scope-stamp", 3, toJson({}));

		const memId = (
			db.prepare("SELECT id FROM memory_items WHERE import_key = ?").get("key:scope-stamp") as {
				id: number;
			}
		).id;

		const opId = recordReplicationOp(db, {
			memoryId: memId,
			opType: "delete",
			deviceId: "dev-a",
		});

		const memory = db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").get(memId) as {
			scope_id: string | null;
		};
		expect(memory.scope_id).toBe("acme-work");
		const op = db.prepare("SELECT scope_id FROM replication_ops WHERE op_id = ?").get(opId) as {
			scope_id: string | null;
		};
		expect(op.scope_id).toBe("acme-work");
	});

	it("includes full memory payload in upsert ops and round-trips all columns", () => {
		const memoryId = insertFullMemoryFixture(db);
		const { op, payload } = recordAndLoadMemoryUpsert(db, memoryId);

		expect(op.scope_id).toBe("acme-work");
		// Portable project/prompt fields survive, session provenance stays local.
		expectPortableProjectWithoutSessionProvenance(payload);
		expect(payload.kind).toBe("feature");
		expect(payload.title).toBe("Ship TS port");
		expect(payload.subtitle).toBe("The big one");
		expect(payload.body_text).toBe("Ported all the things");
		expect(payload.confidence).toBe(0.95);
		expect(payload.tags_text).toBe("ts port");
		expect(payload.actor_id).toBe("actor-1");
		expect(payload.actor_display_name).toBe("Adam");
		expect(payload.visibility).toBe("shared");
		expect(payload.workspace_id).toBe("shared:team");
		expect(payload.workspace_kind).toBe("shared");
		expect(payload.origin_device_id).toBe("device-origin");
		expect(payload.origin_source).toBe("manual");
		expect(payload.trust_state).toBe("verified");
		expect(payload.narrative).toBe("Full narrative text");
		// metadata_json should be an object, not a double-encoded string
		expect(payload.metadata_json).toEqual({ clock_device_id: "dev-a", custom_field: "preserved" });
		// JSON array fields should be arrays, not strings
		expect(payload.facts).toEqual(["fact-1"]);
		expect(payload.files_read).toEqual(["src/a.ts"]);
		expect(payload.scope_id).toBe("acme-work");

		const db2 = new Database(":memory:");
		initTestSchema(db2);
		try {
			const sender = pairedSender(db2, "device-origin");
			expect(applyReplicationOps(db2, [op], "dev-local", undefined, sender).applied).toBe(1);

			const applied = db2
				.prepare(
					"SELECT m.*, s.project AS session_project FROM memory_items m JOIN sessions s ON s.id = m.session_id WHERE m.import_key = ?",
				)
				.get("key:payload") as Record<string, unknown>;
			expectIncrementalDestinationFields(applied);
		} finally {
			db2.close();
		}
	});

	it("stores null payload for delete ops", () => {
		const sessionId = insertTestSession(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "discovery", "Will delete", "gone", now, now, "key:del", 1);

		const memId = (
			db.prepare("SELECT id FROM memory_items WHERE import_key = ?").get("key:del") as {
				id: number;
			}
		).id;

		const opId = recordReplicationOp(db, { memoryId: memId, opType: "delete", deviceId: "dev-a" });
		const row = db
			.prepare("SELECT payload_json FROM replication_ops WHERE op_id = ?")
			.get(opId) as { payload_json: string | null };
		expect(row.payload_json).toBeNull();
	});

	it("records access cleanup ops on the default sync path", () => {
		const opId = recordAccessCleanupOp(db, {
			importKey: "key:cleanup",
			deviceId: "dev-source",
			cleanupScopeId: "acme-work",
			clockRev: 7,
			clockUpdatedAt: "2026-01-01T00:00:07Z",
			targetPeerDeviceId: "dev-receiver",
			reason: "scope_revoked",
			opId: "cleanup-op",
		});

		expect(opId).toBe("cleanup-op");
		const row = db.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId) as Record<
			string,
			unknown
		>;
		expect(row).toMatchObject({
			clock_rev: 7,
			device_id: "dev-source",
			entity_id: "key:cleanup",
			op_type: "access_cleanup",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
		});
		expect(JSON.parse(String(row.payload_json))).toMatchObject({
			cleanup_scope_id: "acme-work",
			reason: "scope_revoked",
			target_peer_device_id: "dev-receiver",
		});
	});

	it("falls back to memoryId as entity_id when import_key is null", () => {
		const sessionId = insertTestSession(db);
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, rev)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "discovery", "Test", "body", now, now, 0);

		const memId = Number(
			(db.prepare("SELECT last_insert_rowid() as id").get() as { id: number }).id,
		);

		const opId = recordReplicationOp(db, {
			memoryId: memId,
			opType: "delete",
			deviceId: "dev-b",
		});

		const row = db.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId) as Record<
			string,
			unknown
		>;
		expect(row.entity_id).toBe(String(memId));
	});
});

// ---------------------------------------------------------------------------
// loadReplicationOpsSince
// ---------------------------------------------------------------------------

describe("loadReplicationOpsSince", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	function insertOp(
		opId: string,
		createdAt: string,
		deviceId = "dev-a",
		scopeId: string | null = null,
		clockDeviceId = deviceId,
	) {
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES (?, 'memory_item', ?, 'upsert', NULL, 1, ?, ?, ?, ?, ?)`,
		).run(opId, `ent-${opId}`, createdAt, clockDeviceId, deviceId, createdAt, scopeId);
	}

	it("returns all ops when cursor is null", () => {
		insertOp("op-1", "2026-01-01T00:00:00Z");
		insertOp("op-2", "2026-01-01T00:00:01Z");

		const [ops, cursor] = loadReplicationOpsSince(db, null);
		expect(ops).toHaveLength(2);
		expect(ops[0].op_id).toBe("op-1");
		expect(ops[1].op_id).toBe("op-2");
		expect(cursor).toBe("2026-01-01T00:00:01Z|op-2");
	});

	it("returns ops after cursor", () => {
		insertOp("op-1", "2026-01-01T00:00:00Z");
		insertOp("op-2", "2026-01-01T00:00:01Z");
		insertOp("op-3", "2026-01-01T00:00:02Z");

		const [ops, cursor] = loadReplicationOpsSince(db, "2026-01-01T00:00:00Z|op-1");
		expect(ops).toHaveLength(2);
		expect(ops[0].op_id).toBe("op-2");
		expect(cursor).toBe("2026-01-01T00:00:02Z|op-3");
	});

	it("goes on by time and then by op ID among entries with equal times", () => {
		const early = "2026-01-01T00:00:00Z";
		const late = "2026-01-01T00:00:01Z";
		insertOp("op-d", late);
		insertOp("op-b", early);
		insertOp("op-a", late);
		insertOp("op-c", early);

		const after = (cursor: string | null) =>
			loadReplicationOpsSince(db, cursor)[0].map((op) => op.op_id);
		expect(after(null)).toEqual(["op-b", "op-c", "op-a", "op-d"]);
		expect(after(`${early}|op-b`)).toEqual(["op-c", "op-a", "op-d"]);
		expect(after(`${early}|op-c`)).toEqual(["op-a", "op-d"]);
		expect(after(`${late}|op-a`)).toEqual(["op-d"]);
		expect(after(`${late}|op-d`)).toEqual([]);
	});

	it("respects limit", () => {
		insertOp("op-1", "2026-01-01T00:00:00Z");
		insertOp("op-2", "2026-01-01T00:00:01Z");
		insertOp("op-3", "2026-01-01T00:00:02Z");

		const [ops, cursor] = loadReplicationOpsSince(db, null, 2);
		expect(ops).toHaveLength(2);
		expect(cursor).toBe("2026-01-01T00:00:01Z|op-2");
	});

	it("filters by deviceId", () => {
		insertOp("op-1", "2026-01-01T00:00:00Z", "dev-a");
		insertOp("op-2", "2026-01-01T00:00:01Z", "dev-b");
		insertOp("op-3", "2026-01-01T00:00:02Z", "dev-a", null, "dev-third");

		const [ops] = loadReplicationOpsSince(db, null, 100, "dev-a");
		expect(ops).toHaveLength(1);
		expect(ops[0].op_id).toBe("op-1");
	});

	it("returns [[], null] when no ops match", () => {
		const [ops, cursor] = loadReplicationOpsSince(db, null);
		expect(ops).toEqual([]);
		expect(cursor).toBeNull();
	});
});

describe("sync reset state", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("creates and persists a default reset boundary", () => {
		const first = getSyncResetState(db);
		const second = getSyncResetState(db);
		expect(first.generation).toBe(1);
		expect(first.snapshot_id).toBeTruthy();
		expect(first.baseline_cursor).toBeNull();
		expect(first.retained_floor_cursor).toBeNull();
		expect(second).toEqual(first);
	});

	it("updates retained floor and baseline metadata", () => {
		const updated = setSyncResetState(db, {
			generation: 3,
			snapshot_id: "snapshot-3",
			baseline_cursor: "2026-01-01T00:00:03Z|base-op",
			retained_floor_cursor: "2026-01-01T00:00:04Z|floor-op",
		});
		expect(updated).toEqual({
			generation: 3,
			snapshot_id: "snapshot-3",
			baseline_cursor: "2026-01-01T00:00:03Z|base-op",
			retained_floor_cursor: "2026-01-01T00:00:04Z|floor-op",
		});
		expect(getSyncResetState(db)).toEqual(updated);
	});

	it("keeps reset boundaries independent per scope", () => {
		const defaultBoundary = setSyncResetState(db, {
			generation: 2,
			snapshot_id: "snapshot-default",
			baseline_cursor: "2026-01-01T00:00:01Z|default-base",
			retained_floor_cursor: "2026-01-01T00:00:02Z|default-floor",
		});
		const workBoundary = setSyncResetState(
			db,
			{
				generation: 9,
				snapshot_id: "snapshot-work",
				baseline_cursor: "2026-01-01T00:00:03Z|work-base",
				retained_floor_cursor: "2026-01-01T00:00:04Z|work-floor",
			},
			"work-scope",
		);

		expect(getSyncResetState(db)).toEqual(defaultBoundary);
		expect(getSyncResetState(db, "work-scope")).toEqual(workBoundary);
		expect(getSyncResetState(db).snapshot_id).toBe("snapshot-default");
		expect(getSyncResetState(db, "work-scope").snapshot_id).toBe("snapshot-work");
	});
});

describe("loadReplicationOpsForPeer", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		setSyncResetState(db, {
			generation: 2,
			snapshot_id: "snapshot-2",
			baseline_cursor: "2026-01-01T00:00:01Z|base-op",
			retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
		});
		setSyncResetState(
			db,
			{
				generation: 2,
				snapshot_id: "snapshot-2",
				baseline_cursor: "2026-01-01T00:00:01Z|base-op",
				retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
			},
			"work-scope",
		);
	});

	afterEach(() => {
		db.close();
	});

	function insertOp(
		opId: string,
		createdAt: string,
		deviceId = "dev-a",
		scopeId: string | null = "work-scope",
		clockDeviceId = deviceId,
	) {
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES (?, 'memory_item', ?, 'upsert', NULL, 1, ?, ?, ?, ?, ?)`,
		).run(opId, `ent-${opId}`, createdAt, clockDeviceId, deviceId, createdAt, scopeId);
	}

	it("returns reset_required when the cursor is older than the retained floor", () => {
		const result = loadReplicationOpsForPeer(db, {
			since: "2026-01-01T00:00:00Z|too-old",
			generation: 2,
			snapshotId: "snapshot-2",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(result.reset_required).toBe(true);
		if (result.reset_required) {
			expect(result.reset.reason).toBe("stale_cursor");
			expect(result.reset.retained_floor_cursor).toBe("2026-01-01T00:00:02Z|floor-op");
		}
	});

	it("returns reset_required when the requested generation mismatches", () => {
		const result = loadReplicationOpsForPeer(db, {
			since: null,
			generation: 1,
			snapshotId: "snapshot-1",
		});
		expect(result.reset_required).toBe(true);
		if (result.reset_required) {
			expect(result.reset.reason).toBe("generation_mismatch");
			expect(result.reset.generation).toBe(2);
		}
	});

	it("requires an explicit reset boundary on incremental requests", () => {
		const result = loadReplicationOpsForPeer(db, {
			since: "2026-01-01T00:00:02Z|floor-op",
			scopeId: "work-scope",
		});
		expect(result.reset_required).toBe(true);
		if (result.reset_required) {
			expect(result.reset.reason).toBe("boundary_mismatch");
			expect(result.reset.snapshot_id).toBe("snapshot-2");
		}
	});

	it("returns reset_required when snapshot metadata is omitted for the current generation", () => {
		const result = loadReplicationOpsForPeer(db, {
			since: "2026-01-01T00:00:02Z|floor-op",
			scopeId: "work-scope",
			generation: 2,
		});
		expect(result.reset_required).toBe(true);
		if (result.reset_required) {
			expect(result.reset.reason).toBe("boundary_mismatch");
			expect(result.reset.baseline_cursor).toBe("2026-01-01T00:00:01Z|base-op");
		}
	});

	it("returns reset_required when only part of the boundary tuple is provided", () => {
		const result = loadReplicationOpsForPeer(db, {
			since: "2026-01-01T00:00:02Z|floor-op",
			snapshotId: "snapshot-2",
		});
		expect(result.reset_required).toBe(true);
		if (result.reset_required) {
			expect(result.reset.reason).toBe("boundary_mismatch");
		}
	});

	it("returns incremental ops when the request matches the current boundary", () => {
		insertOp("op-1", "2026-01-01T00:00:03Z");
		const result = loadReplicationOpsForPeer(db, {
			since: "2026-01-01T00:00:02Z|floor-op",
			scopeId: "work-scope",
			generation: 2,
			snapshotId: "snapshot-2",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(result.reset_required).toBe(false);
		if (!result.reset_required) {
			expect(result.boundary.generation).toBe(2);
			expect(result.ops.map((op) => op.op_id)).toEqual(["op-1"]);
			expect(result.nextCursor).toBe("2026-01-01T00:00:03Z|op-1");
		}
	});

	it("uses scoped reset boundaries and op windows independently", () => {
		setSyncResetState(
			db,
			{
				generation: 7,
				snapshot_id: "snapshot-work",
				baseline_cursor: "2026-01-01T00:00:05Z|work-base",
				retained_floor_cursor: "2026-01-01T00:00:06Z|work-floor",
			},
			"work-scope",
		);
		insertOp("op-default", "2026-01-01T00:00:07Z", "dev-a", null);
		insertOp("op-work", "2026-01-01T00:00:08Z", "dev-a", "work-scope");

		const result = loadReplicationOpsForPeer(db, {
			deviceId: "dev-a",
			scopeId: "work-scope",
			since: "2026-01-01T00:00:06Z|work-floor",
			generation: 7,
			snapshotId: "snapshot-work",
			baselineCursor: "2026-01-01T00:00:05Z|work-base",
		});

		expect(result.reset_required).toBe(false);
		if (!result.reset_required) {
			expect(result.boundary.scope_id).toBe("work-scope");
			expect(result.boundary.snapshot_id).toBe("snapshot-work");
			expect(result.ops.map((op) => op.op_id)).toEqual(["op-work"]);
			expect(result.nextCursor).toBe("2026-01-01T00:00:08Z|op-work");
		}
	});

	it("scoped peer op windows only emit ops authored by the serving device", () => {
		setSyncResetState(
			db,
			{
				generation: 7,
				snapshot_id: "snapshot-work",
				baseline_cursor: "2026-01-01T00:00:05Z|work-base",
				retained_floor_cursor: "2026-01-01T00:00:06Z|work-floor",
			},
			"work-scope",
		);
		insertOp("op-local-author", "2026-01-01T00:00:07Z", "dev-a", "work-scope");
		insertOp("op-third-author", "2026-01-01T00:00:08Z", "dev-third", "work-scope");
		insertOp("op-third-clock", "2026-01-01T00:00:09Z", "dev-a", "work-scope", "dev-third");

		const result = loadReplicationOpsForPeer(db, {
			deviceId: "dev-a",
			scopeId: "work-scope",
			since: "2026-01-01T00:00:06Z|work-floor",
			generation: 7,
			snapshotId: "snapshot-work",
			baselineCursor: "2026-01-01T00:00:05Z|work-base",
		});

		expect(result.reset_required).toBe(false);
		if (!result.reset_required) {
			expect(result.ops.map((op) => op.op_id)).toEqual(["op-local-author"]);
			expect(result.ops[0]).toMatchObject({
				clock_device_id: "dev-a",
				device_id: "dev-a",
				scope_id: "work-scope",
			});
			expect(result.nextCursor).toBe("2026-01-01T00:00:07Z|op-local-author");
		}
	});

	it("omitted scope advances past local-only ops without serving them", () => {
		insertOp("op-default", "2026-01-01T00:00:03Z", "dev-a", null);
		insertOp("op-local-default", "2026-01-01T00:00:04Z", "dev-a", "local-default");
		insertOp("op-work", "2026-01-01T00:00:05Z", "dev-a", "work-scope");

		const result = loadReplicationOpsForPeer(db, {
			since: "2026-01-01T00:00:02Z|floor-op",
			generation: 2,
			snapshotId: "snapshot-2",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});

		expect(result.reset_required).toBe(false);
		if (!result.reset_required) {
			expect(result.boundary.scope_id).toBeUndefined();
			expect(result.ops).toEqual([]);
			expect(result.nextCursor).toBe("2026-01-01T00:00:04Z|op-local-default");
		}
	});
});

describe("loadMemorySnapshotPageForPeer", () => {
	let db: InstanceType<typeof Database>;
	let sessionId: number;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		sessionId = insertTestSession(db);
		setSyncResetState(db, {
			generation: 4,
			snapshot_id: "snapshot-4",
			baseline_cursor: "2026-01-01T00:00:01Z|base-op",
			retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
		});
		setSyncResetState(
			db,
			{
				generation: 4,
				snapshot_id: "snapshot-4",
				baseline_cursor: "2026-01-01T00:00:01Z|base-op",
				retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
			},
			"work-scope",
		);
	});

	afterEach(() => {
		db.close();
	});

	function insertMemory(
		importKey: string,
		opts?: {
			actorId?: string | null;
			deleted?: boolean;
			scopeId?: string | null;
			visibility?: string | null;
			workspaceId?: string | null;
			workspaceKind?: string | null;
		},
	) {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, import_key, rev,
				active, deleted_at, visibility, actor_id, workspace_id, workspace_kind, scope_id, metadata_json
			 ) VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			importKey,
			now,
			now,
			importKey,
			opts?.deleted ? 0 : 1,
			opts?.deleted ? now : null,
			Object.hasOwn(opts ?? {}, "visibility") ? (opts?.visibility ?? null) : "shared",
			opts?.actorId ?? null,
			opts?.workspaceId ?? null,
			opts?.workspaceKind ?? null,
			Object.hasOwn(opts ?? {}, "scopeId") ? (opts?.scopeId ?? null) : "work-scope",
			toJson({ clock_device_id: "dev-a" }),
		);
	}

	function grantScope(scopeId: string, deviceIds: string[], authorityType = "coordinator") {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT OR IGNORE INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES (?, ?, 'user', ?, 1, 'active', ?, ?)`,
		).run(scopeId, scopeId, authorityType, now, now);
		for (const deviceId of deviceIds) {
			db.prepare(
				`INSERT OR REPLACE INTO scope_memberships(
					scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES (?, ?, 'member', 'active', 1, ?)`,
			).run(scopeId, deviceId, now);
		}
	}

	function grantPersonalScope(scopeId: string, peerDeviceId: string) {
		grantScope(scopeId, [peerDeviceId]);
	}

	function insertSessionWithProject(project: string): number {
		const now = new Date().toISOString();
		const info = db
			.prepare(
				"INSERT INTO sessions(started_at, cwd, project, user, tool_version) VALUES (?, ?, ?, ?, ?)",
			)
			.run(now, "/tmp/test", project, "test-user", "test");
		return Number(info.lastInsertRowid);
	}

	it("returns deterministic memory snapshot pages with tombstones included", () => {
		insertMemory("key-a");
		insertMemory("key-b", { deleted: true });
		insertMemory("key-c");

		const first = loadMemorySnapshotPageForPeer(db, {
			limit: 2,
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});

		expect(first.boundary.generation).toBe(4);
		expect(first.items.map((item) => item.entity_id)).toEqual(["key-a", "key-b"]);
		expect(first.items[1]?.op_type).toBe("delete");
		expect(first.hasMore).toBe(true);
		expect(first.nextPageToken).toBeTruthy();

		const second = loadMemorySnapshotPageForPeer(db, {
			limit: 2,
			pageToken: first.nextPageToken,
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(second.items.map((item) => item.entity_id)).toEqual(["key-c"]);
		expect(second.hasMore).toBe(false);
		expect(second.nextPageToken).toBeNull();
	});

	it("filters out private memories from snapshot pages", () => {
		insertMemory("key-private", { visibility: "private" });
		insertMemory("key-shared", { visibility: "shared" });

		const page = loadMemorySnapshotPageForPeer(db, {
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});

		expect(page.items.map((item) => item.entity_id)).toEqual(["key-shared"]);
	});

	it("omitted scope excludes null and local-default snapshot rows", () => {
		insertMemory("key-default", { scopeId: null });
		insertMemory("key-local-default", { scopeId: "local-default" });
		insertMemory("key-work", { scopeId: "work-scope" });

		const page = loadMemorySnapshotPageForPeer(db, {
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});

		expect(page.boundary.scope_id).toBeUndefined();
		expect(page.items).toEqual([]);
	});

	it("blocks custom local-authority snapshots while allowing coordinator siblings", () => {
		for (const scopeId of ["local-notes", "team-notes"]) {
			setSyncResetState(
				db,
				{
					generation: 4,
					snapshot_id: "snapshot-4",
					baseline_cursor: "2026-01-01T00:00:01Z|base-op",
					retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
				},
				scopeId,
			);
		}
		grantScope("local-notes", ["local-device", "peer-device"], "local");
		grantScope("team-notes", ["local-device", "peer-device"]);
		insertMemory("key-local", { scopeId: "local-notes" });
		insertMemory("key-team", { scopeId: "team-notes" });

		const localPage = loadMemorySnapshotPageForPeer(db, {
			peerDeviceId: "peer-device",
			scopeId: "local-notes",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		const coordinatorPage = loadMemorySnapshotPageForPeer(db, {
			peerDeviceId: "peer-device",
			scopeId: "team-notes",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});

		expect(localPage.items.map((item) => item.entity_id)).toEqual([]);
		expect(coordinatorPage.items.map((item) => item.entity_id)).toEqual(["key-team"]);
	});

	it("requires a matching personal scope grant for claimed local actor snapshot rows", () => {
		setSyncResetState(
			db,
			{
				generation: 4,
				snapshot_id: "snapshot-4",
				baseline_cursor: "2026-01-01T00:00:01Z|base-op",
				retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
			},
			"personal:actor-1",
		);
		db.exec(`INSERT INTO sync_peers(peer_device_id, claimed_local_actor, created_at)
			VALUES ('peer-1', 1, '2026-01-01T00:00:00Z')`);
		insertMemory("key-private", {
			actorId: "actor-1",
			scopeId: "personal:actor-1",
			visibility: "private",
			workspaceId: "personal:actor-1",
			workspaceKind: "personal",
		});

		const blocked = loadMemorySnapshotPageForPeer(db, {
			generation: 4,
			peerDeviceId: "peer-1",
			scopeId: "personal:actor-1",
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(blocked.items).toEqual([]);

		grantPersonalScope("personal:actor-1", "peer-1");
		const options = {
			generation: 4,
			peerDeviceId: "peer-1",
			scopeId: "personal:actor-1",
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		};
		const allowed = loadMemorySnapshotPageForPeer(db, options);
		expect(allowed.items.map((item) => item.entity_id)).toEqual(["key-private"]);
		expect(loadMemorySnapshotPageForPeer(db, { ...options, sharedOnly: true }).items).toEqual([]);
	});

	it("requires a personal scope grant for snapshot rows with personal scope but missing visibility", () => {
		setSyncResetState(
			db,
			{
				generation: 4,
				snapshot_id: "snapshot-4",
				baseline_cursor: "2026-01-01T00:00:01Z|base-op",
				retained_floor_cursor: "2026-01-01T00:00:02Z|floor-op",
			},
			"personal:actor-1",
		);
		insertMemory("key-personal-no-visibility", {
			actorId: "actor-1",
			scopeId: "personal:actor-1",
			visibility: null,
			workspaceId: "personal:actor-1",
			workspaceKind: "personal",
		});

		const blocked = loadMemorySnapshotPageForPeer(db, {
			generation: 4,
			peerDeviceId: "peer-1",
			scopeId: "personal:actor-1",
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(blocked.items).toEqual([]);

		grantPersonalScope("personal:actor-1", "peer-1");
		const allowed = loadMemorySnapshotPageForPeer(db, {
			generation: 4,
			peerDeviceId: "peer-1",
			scopeId: "personal:actor-1",
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(allowed.items.map((item) => item.entity_id)).toEqual(["key-personal-no-visibility"]);
	});

	it("fails closed for scoped snapshot rows with personal workspace but no actor", () => {
		insertMemory("key-personal-no-actor", {
			visibility: null,
			workspaceKind: "personal",
		});

		const page = loadMemorySnapshotPageForPeer(db, {
			generation: 4,
			peerDeviceId: "peer-1",
			scopeId: "work-scope",
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(page.items).toEqual([]);
	});

	it("does not return has_more without a next page token when only skipped rows remain", () => {
		insertMemory("key-a-shared", { visibility: "shared" });
		insertMemory("key-z-private-a", { visibility: "private" });
		insertMemory("key-z-private-b", { visibility: "private" });

		const first = loadMemorySnapshotPageForPeer(db, {
			limit: 1,
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(first.items.map((item) => item.entity_id)).toEqual(["key-a-shared"]);
		expect(first.hasMore).toBe(true);
		expect(first.nextPageToken).toBeTruthy();

		const second = loadMemorySnapshotPageForPeer(db, {
			limit: 1,
			pageToken: first.nextPageToken,
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(second.items).toHaveLength(0);
		expect(second.hasMore).toBe(false);
		expect(second.nextPageToken).toBeNull();
	});

	it("uses the memory session project when applying project filters to snapshot pages", () => {
		db.prepare("UPDATE sessions SET project = 'proj-a' WHERE id = ?").run(sessionId);
		insertMemory("key-a", { visibility: "shared" });
		process.env.CODEMEM_SYNC_PROJECTS_INCLUDE = "proj-a";
		const page = loadMemorySnapshotPageForPeer(db, {
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(page.items.map((item) => item.entity_id)).toEqual(["key-a"]);
		delete process.env.CODEMEM_SYNC_PROJECTS_INCLUDE;
	});

	it("rejects boundary mismatches for snapshot pages", () => {
		expect(() =>
			loadMemorySnapshotPageForPeer(db, {
				generation: 4,
				scopeId: "work-scope",
				snapshotId: "wrong-snapshot",
				baselineCursor: "2026-01-01T00:00:01Z|base-op",
			}),
		).toThrow("boundary_mismatch");
	});

	it("does not report hasMore when only skipped rows remain", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", toJson(["allowed-project"]), toJson([]), "2026-01-01T00:00:00Z");
		db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("allowed-project", sessionId);

		insertMemory("key-allowed");

		const blockedSessionId = insertSessionWithProject("blocked-project");
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, visibility, scope_id, metadata_json)
			 VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', 'work-scope', ?)`,
		).run(
			blockedSessionId,
			"key-blocked-1",
			now,
			now,
			"key-blocked-1",
			toJson({ clock_device_id: "dev-a" }),
		);
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, visibility, scope_id, metadata_json)
			 VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', 'work-scope', ?)`,
		).run(
			blockedSessionId,
			"key-blocked-2",
			now,
			now,
			"key-blocked-2",
			toJson({ clock_device_id: "dev-a" }),
		);

		const first = loadMemorySnapshotPageForPeer(db, {
			limit: 1,
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
			peerDeviceId: "peer-1",
		});
		expect(first.items.map((item) => item.entity_id)).toEqual(["key-allowed"]);
		expect(first.hasMore).toBe(true);
		expect(first.nextPageToken).toBeTruthy();

		const second = loadMemorySnapshotPageForPeer(db, {
			limit: 1,
			pageToken: first.nextPageToken,
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
			peerDeviceId: "peer-1",
		});
		expect(second.items).toEqual([]);
		expect(second.hasMore).toBe(false);
		expect(second.nextPageToken).toBeNull();
	});

	it("filters snapshot pages by the memory session project", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", toJson(["allowed-project"]), toJson([]), "2026-01-01T00:00:00Z");
		db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("allowed-project", sessionId);

		insertMemory("key-allowed");

		const blockedSessionId = insertSessionWithProject("blocked-project");
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, visibility, scope_id, metadata_json)
			 VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', 'work-scope', ?)`,
		).run(
			blockedSessionId,
			"key-blocked",
			now,
			now,
			"key-blocked",
			toJson({ clock_device_id: "dev-a" }),
		);

		const page = loadMemorySnapshotPageForPeer(db, {
			scopeId: "work-scope",
			generation: 4,
			snapshotId: "snapshot-4",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
			peerDeviceId: "peer-1",
		});

		expect(page.items.map((item) => item.entity_id)).toEqual(["key-allowed"]);
	});
});

describe("hasUnsyncedSharedMemoryChanges", () => {
	let db: InstanceType<typeof Database>;
	let sessionId: number;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		sessionId = insertTestSession(db);
	});

	afterEach(() => {
		db.close();
	});

	it("reports missing shared-memory replication ops as dirty", () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, visibility, metadata_json)
			 VALUES (?, 'discovery', 'shared', 'body', ?, ?, 'shared-key', 2, 'shared', ?)`,
		).run(sessionId, now, now, toJson({ clock_device_id: "dev-a" }));

		const result = hasUnsyncedSharedMemoryChanges(db);
		expect(result.dirty).toBe(true);
		expect(result.count).toBe(1);
	});

	it("ignores private-only rows when checking dirty shared-memory state", () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, visibility, metadata_json)
			 VALUES (?, 'discovery', 'private', 'body', ?, ?, 'private-key', 1, 'private', ?)`,
		).run(sessionId, now, now, toJson({ clock_device_id: "dev-a" }));

		const result = hasUnsyncedSharedMemoryChanges(db);
		expect(result).toEqual({ dirty: false, count: 0 });
	});

	it("treats rows with matching replication ops as clean", () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, visibility, metadata_json)
			 VALUES (?, 'discovery', 'shared', 'body', ?, ?, 'shared-key', 2, 'shared', ?)`,
		).run(sessionId, now, now, toJson({ clock_device_id: "dev-a" }));
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at)
			 VALUES ('op-1', 'memory_item', 'shared-key', 'upsert', NULL, 2, ?, 'dev-a', 'dev-a', ?)`,
		).run(now, now);

		const result = hasUnsyncedSharedMemoryChanges(db);
		expect(result).toEqual({ dirty: false, count: 0 });
	});
});

describe("pruneReplicationOps", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-25T00:00:00Z"));
		db = new Database(":memory:");
		initTestSchema(db);
		setSyncResetState(db, {
			generation: 5,
			snapshot_id: "snapshot-5",
			baseline_cursor: "2026-01-01T00:00:01Z|base-op",
			retained_floor_cursor: null,
		});
	});

	afterEach(() => {
		db.close();
		vi.useRealTimers();
	});

	function insertOp(opId: string, createdAt: string, scopeId: string | null = null) {
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES (?, 'memory_item', ?, 'upsert', NULL, 1, ?, 'dev-a', 'dev-a', ?, ?)`,
		).run(opId, `ent-${opId}`, createdAt, createdAt, scopeId);
	}

	it("prunes oldest ops beyond size budget and updates retained floor", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 3650,
			maxSizeBytes: 1,
		});
		expect(result.deleted).toBeGreaterThanOrEqual(1);
		expect(result.retained_floor_cursor).toMatch(/^2026-01-01T00:00:0[1-3]Z\|op-[1-3]$/);
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.length).toBeLessThan(3);
		expect(getSyncResetState(db).retained_floor_cursor).toBe(result.retained_floor_cursor);
	});

	it("does not advance retained floor when nothing is pruned", () => {
		setSyncResetState(db, { retained_floor_cursor: "2026-01-01T00:00:09Z|existing-floor" });
		insertOp("op-1", "2026-01-01T00:00:10Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 3650,
			maxSizeBytes: 1_000_000,
		});
		expect(result.deleted).toBe(0);
		expect(result.retained_floor_cursor).toBe("2026-01-01T00:00:09Z|existing-floor");
		expect(getSyncResetState(db).retained_floor_cursor).toBe("2026-01-01T00:00:09Z|existing-floor");
	});

	it("prunes one scope without deleting ops or advancing floors in another scope", () => {
		setSyncResetState(db, {
			generation: 5,
			snapshot_id: "snapshot-default",
			baseline_cursor: "2026-01-01T00:00:01Z|default-base",
			retained_floor_cursor: null,
		});
		setSyncResetState(
			db,
			{
				generation: 6,
				snapshot_id: "snapshot-work",
				baseline_cursor: "2026-01-01T00:00:01Z|work-base",
				retained_floor_cursor: null,
			},
			"work-scope",
		);
		insertOp("op-default", "2026-01-01T00:00:01Z");
		insertOp("op-work", "2026-01-01T00:00:02Z", "work-scope");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 30,
			maxSizeBytes: 1_000_000,
			maxDeleteOps: 10,
			maxRuntimeMs: 60_000,
			scopeId: "work-scope",
		});

		expect(result.deleted).toBe(1);
		expect(result.retained_floor_cursor).toBe("2026-01-01T00:00:02Z|op-work");
		expect(getSyncResetState(db).retained_floor_cursor).toBeNull();
		expect(getSyncResetState(db, "work-scope").retained_floor_cursor).toBe(
			"2026-01-01T00:00:02Z|op-work",
		);
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-default"]);
	});

	it("does not size-prune a scope because another scope is large", () => {
		setSyncResetState(
			db,
			{
				generation: 6,
				snapshot_id: "snapshot-work",
				baseline_cursor: "2026-01-01T00:00:01Z|work-base",
				retained_floor_cursor: null,
			},
			"work-scope",
		);
		insertOp("op-work", "2026-03-20T00:00:01Z", "work-scope");
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES ('op-other-large', 'memory_item', 'ent-other', 'upsert', ?, 1, '2026-03-20T00:00:02Z', 'dev-a', 'dev-a', '2026-03-20T00:00:02Z', 'other-scope')`,
		).run("x".repeat(50_000));

		const result = pruneReplicationOps(db, {
			maxAgeDays: 3650,
			maxSizeBytes: 10_000,
			maxDeleteOps: 10,
			maxRuntimeMs: 60_000,
			scopeId: "work-scope",
		});

		expect(result.deleted).toBe(0);
		expect(result.retained_floor_cursor).toBeNull();
		expect(getSyncResetState(db, "work-scope").retained_floor_cursor).toBeNull();
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-work", "op-other-large"]);
	});

	it("accepts a cursor equal to the retained floor as still replayable", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");
		pruneReplicationOps(db, { maxAgeDays: 3650, maxSizeBytes: 1 });

		const result = loadReplicationOpsForPeer(db, {
			since: getSyncResetState(db).retained_floor_cursor,
			generation: 5,
			snapshotId: "snapshot-5",
			baselineCursor: "2026-01-01T00:00:01Z|base-op",
		});
		expect(result.reset_required).toBe(false);
	});

	it("respects maxDeleteOps budget during pruning", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 1,
			maxSizeBytes: 1,
			maxDeleteOps: 1,
			maxRuntimeMs: 60_000,
		});

		expect(result.deleted).toBe(1);
		expect(result.stopped_by_budget).toBe(true);
	});

	it("bulk deletes an oldest-first age cutoff chunk and updates retained floor to its boundary cursor", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");
		insertOp("op-4", "2026-03-26T00:00:00Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 30,
			maxSizeBytes: 1_000_000,
			maxDeleteOps: 3,
			maxRuntimeMs: 60_000,
		});

		expect(result.deleted).toBe(3);
		expect(result.retained_floor_cursor).toBe("2026-01-01T00:00:03Z|op-3");
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-4"]);
		expect(getSyncResetState(db).retained_floor_cursor).toBe("2026-01-01T00:00:03Z|op-3");
	});

	it("bulkPruneReplicationOpsByAgeCutoff deletes the full oldest prefix before the cutoff", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-03-26T00:00:00Z");

		const result = bulkPruneReplicationOpsByAgeCutoff(db, 30);
		expect(result.deleted).toBe(2);
		expect(result.retained_floor_cursor).toBe("2026-01-01T00:00:02Z|op-2");
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-3"]);
	});

	it("bulkPruneReplicationOpsByAgeCutoff respects the requested maxDeleteOps chunk size", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");
		insertOp("op-4", "2026-03-26T00:00:00Z");

		const result = bulkPruneReplicationOpsByAgeCutoff(db, 30, 2);
		expect(result.deleted).toBe(2);
		expect(result.retained_floor_cursor).toBe("2026-01-01T00:00:02Z|op-2");
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-3", "op-4"]);
	});

	it("plans age-pass candidate ops, bytes, cutoff cursor, and estimated batches", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-03-26T00:00:00Z");

		const plan = planReplicationOpsAgePrune(db, 30, 1);
		expect(plan.candidate_ops).toBe(2);
		expect(plan.cutoff_cursor).toBe("2026-01-01T00:00:02Z|op-2");
		expect(plan.estimated_batches).toBe(2);
		expect(plan.estimated_candidate_bytes).toBeGreaterThanOrEqual(0);
	});

	it("does not overshoot the remaining delete budget during bulk age pruning", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");
		insertOp("op-4", "2026-01-01T00:00:04Z");
		insertOp("op-5", "2026-01-01T00:00:05Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 30,
			maxSizeBytes: 1,
			maxDeleteOps: 4,
			maxRuntimeMs: 60_000,
		});

		expect(result.deleted).toBe(4);
		expect(result.retained_floor_cursor).toBe("2026-01-01T00:00:04Z|op-4");
	});

	it("bulk deletes oldest-prefix chunks during size trimming and remeasures between chunks", () => {
		insertOp("op-1", "2026-03-20T00:00:01Z");
		insertOp("op-2", "2026-03-20T00:00:02Z");
		insertOp("op-3", "2026-03-20T00:00:03Z");
		insertOp("op-4", "2026-03-20T00:00:04Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 3650,
			maxSizeBytes: 1,
			maxDeleteOps: 2,
			maxRuntimeMs: 60_000,
		});

		expect(result.deleted).toBe(2);
		expect(result.retained_floor_cursor).toBe("2026-03-20T00:00:02Z|op-2");
		expect(result.stopped_by_budget).toBe(true);
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-3", "op-4"]);
	});

	it("does not overshoot the remaining delete budget during size trimming", () => {
		insertOp("op-1", "2026-03-20T00:00:01Z");
		insertOp("op-2", "2026-03-20T00:00:02Z");
		insertOp("op-3", "2026-03-20T00:00:03Z");
		insertOp("op-4", "2026-03-20T00:00:04Z");
		insertOp("op-5", "2026-03-20T00:00:05Z");

		const result = pruneReplicationOps(db, {
			maxAgeDays: 3650,
			maxSizeBytes: 1,
			maxDeleteOps: 4,
			maxRuntimeMs: 60_000,
		});

		expect(result.deleted).toBe(4);
		expect(result.retained_floor_cursor).toBe("2026-03-20T00:00:04Z|op-4");
	});

	it("keeps applying prune passes until retention is no longer budget-limited", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");
		insertOp("op-4", "2026-01-01T00:00:04Z");
		insertOp("op-5", "2026-03-26T00:00:00Z");

		const result = pruneReplicationOpsUntilCaughtUp(db, {
			maxAgeDays: 30,
			maxSizeBytes: 1024 * 1024 * 1024,
			maxDeleteOps: 2,
			maxRuntimeMs: 60_000,
		});

		expect(result.totalDeleted).toBe(4);
		expect(result.passes).toBe(3);
		expect(result.stoppedByBudget).toBe(false);
		expect(result.lastFloor).toBe("2026-01-01T00:00:04Z|op-4");
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-5"]);
	});

	it("stops multi-pass catch-up after the configured pass cap", () => {
		insertOp("op-1", "2026-01-01T00:00:01Z");
		insertOp("op-2", "2026-01-01T00:00:02Z");
		insertOp("op-3", "2026-01-01T00:00:03Z");
		insertOp("op-4", "2026-01-01T00:00:04Z");
		insertOp("op-5", "2026-01-01T00:00:05Z");
		insertOp("op-6", "2026-03-26T00:00:00Z");

		const result = pruneReplicationOpsUntilCaughtUp(db, {
			maxAgeDays: 30,
			maxSizeBytes: 1024 * 1024 * 1024,
			maxDeleteOps: 2,
			maxRuntimeMs: 60_000,
			maxPasses: 2,
		});

		expect(result.totalDeleted).toBe(4);
		expect(result.passes).toBe(2);
		expect(result.stoppedByBudget).toBe(true);
		const remaining = db
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at, op_id")
			.all() as Array<{ op_id: string }>;
		expect(remaining.map((row) => row.op_id)).toEqual(["op-5", "op-6"]);
	});
});

// ---------------------------------------------------------------------------
// migrateLegacyImportKeys / backfillReplicationOps
// ---------------------------------------------------------------------------

describe("legacy key migration + replication backfill", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("rewrites old-format legacy import keys to device-scoped keys", () => {
		db.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
		).run("dev-local", "pub", "fp", "2026-01-01T00:00:00Z");

		const sessionId = insertTestSession(db);
		const now = "2026-01-01T00:00:00Z";

		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, metadata_json, rev)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "discovery", "A", "a", now, now, null, toJson({}), 1);

		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, metadata_json, rev)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "discovery", "B", "b", now, now, "legacy:memory_item:42", toJson({}), 2);

		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, metadata_json, rev)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"C",
			"c",
			now,
			now,
			"legacy:memory_item:99",
			toJson({ clock_device_id: "peer-9" }),
			3,
		);

		const changed = migrateLegacyImportKeys(db, 100);
		expect(changed).toBe(3);

		const rows = db.prepare("SELECT id, import_key FROM memory_items ORDER BY id").all() as Array<{
			id: number;
			import_key: string;
		}>;
		expect(rows[0]?.import_key).toBe(`legacy:dev-local:memory_item:${rows[0]?.id}`);
		expect(rows[1]?.import_key).toBe("legacy:dev-local:memory_item:42");
		expect(rows[2]?.import_key).toBe("legacy:peer-9:memory_item:99");
	});

	it("backfills missing delete/upsert ops once and remains idempotent", () => {
		db.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
		).run("dev-local", "pub", "fp", "2026-01-01T00:00:00Z");
		const sessionId = insertTestSession(db);
		const now = "2026-01-02T00:00:00Z";

		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, metadata_json, scope_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"feature",
			"Live row",
			"live",
			now,
			now,
			"key:live",
			1,
			1,
			toJson({}),
			"local-default",
		);

		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, deleted_at, metadata_json, scope_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"bugfix",
			"Deleted row",
			"gone",
			now,
			now,
			"key:gone",
			2,
			0,
			now,
			toJson({}),
			"legacy-shared-review",
		);

		const first = backfillReplicationOps(db, 10);
		expect(first).toBe(2);

		const ops = db
			.prepare(
				"SELECT op_id, entity_id, op_type, clock_rev, scope_id, payload_json FROM replication_ops ORDER BY op_type, entity_id",
			)
			.all() as Array<{
			op_id: string;
			entity_id: string;
			op_type: string;
			clock_rev: number;
			scope_id: string | null;
			payload_json: string;
		}>;
		expect(ops).toHaveLength(2);
		expect(ops.map((op) => op.op_type).sort()).toEqual(["delete", "upsert"]);
		expect(new Set(ops.map((op) => op.scope_id))).toEqual(
			new Set(["legacy-shared-review", "local-default"]),
		);
		expect(new Set(ops.map((op) => JSON.parse(op.payload_json).scope_id))).toEqual(
			new Set(["legacy-shared-review", "local-default"]),
		);
		expect(ops[0]?.op_id).toContain("backfill:memory_item:");

		const second = backfillReplicationOps(db, 10);
		expect(second).toBe(0);
		const count = db.prepare("SELECT COUNT(*) AS n FROM replication_ops").get() as { n: number };
		expect(count.n).toBe(2);
	});

	it("files a mapped memory without a scope in the legacy review before backfilling its op", () => {
		db.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
		).run("dev-local", "pub", "fp", "2026-01-01T00:00:00Z");
		const sessionId = insertTestSession(db);
		db.prepare("UPDATE sessions SET cwd = ?, project = ? WHERE id = ?").run(
			"/work/acme/service",
			"service",
			sessionId,
		);
		db.prepare(
			`INSERT INTO project_scope_mappings(
				workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			"/work/acme/service",
			"/work/acme/*",
			"acme-work",
			10,
			"user",
			"2026-05-01T00:00:00Z",
			"2026-05-01T00:00:00Z",
		);
		const now = "2026-01-02T00:00:00Z";
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"feature",
			"Live row",
			"live",
			now,
			now,
			"key:missing-scope",
			1,
			1,
			toJson({}),
		);

		const inserted = backfillReplicationOps(db, 10);

		expect(inserted).toBe(1);
		const memory = db
			.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?")
			.get("key:missing-scope") as { scope_id: string | null };
		expect(memory.scope_id).toBe("legacy-shared-review");
		const op = db
			.prepare("SELECT scope_id, payload_json FROM replication_ops WHERE entity_id = ?")
			.get("key:missing-scope") as { scope_id: string | null; payload_json: string };
		expect(op.scope_id).toBe("legacy-shared-review");
		expect(JSON.parse(op.payload_json).scope_id).toBe("legacy-shared-review");
	});

	it("does not mint legacy:local import keys before device identity exists", () => {
		const sessionId = insertTestSession(db);
		const now = "2026-01-02T00:00:00Z";

		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "feature", "Live row", "live", now, now, null, 1, 1, toJson({}));

		const inserted = backfillReplicationOps(db, 10);
		expect(inserted).toBe(0);

		const row = db.prepare("SELECT import_key FROM memory_items LIMIT 1").get() as {
			import_key: string | null;
		};
		expect(row.import_key).toBeNull();

		const localLegacyCount = db
			.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE import_key LIKE 'legacy:local:%'")
			.get() as { n: number };
		expect(localLegacyCount.n).toBe(0);
	});
});

/** The op, with the copy it was recorded from stored in its scope, since only such an op sends content. */
function withStoredMemory(db: InstanceType<typeof Database>, op: ReplicationOp): ReplicationOp {
	if (op.payload_json != null) insertTestMemoryForOp(db, op);
	return op;
}

const FILTER_TEST_OP: ReplicationOp = {
	op_id: "op-1",
	entity_type: "memory_item",
	entity_id: "key-1",
	op_type: "upsert",
	payload_json: toJson({
		project: "proj-a",
		scope_id: "work-scope",
		visibility: "shared",
	}),
	clock_rev: 1,
	clock_updated_at: "2026-01-01T00:00:00Z",
	clock_device_id: "peer-1",
	device_id: "peer-1",
	created_at: "2026-01-01T00:00:00Z",
	scope_id: "work-scope",
};

describe("filterReplicationOpsForSyncWithStatus", () => {
	let db: InstanceType<typeof Database>;
	let prevInclude: string | undefined;
	let prevExclude: string | undefined;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		grantScope("work-scope", ["peer-1", "local-device"]);
		prevInclude = process.env.CODEMEM_SYNC_PROJECTS_INCLUDE;
		prevExclude = process.env.CODEMEM_SYNC_PROJECTS_EXCLUDE;
	});

	afterEach(() => {
		db.close();
		if (prevInclude === undefined) delete process.env.CODEMEM_SYNC_PROJECTS_INCLUDE;
		else process.env.CODEMEM_SYNC_PROJECTS_INCLUDE = prevInclude;
		if (prevExclude === undefined) delete process.env.CODEMEM_SYNC_PROJECTS_EXCLUDE;
		else process.env.CODEMEM_SYNC_PROJECTS_EXCLUDE = prevExclude;
		vi.unstubAllEnvs();
	});

	function makeOp(overrides: Partial<ReplicationOp> = {}): ReplicationOp {
		return withStoredMemory(db, { ...FILTER_TEST_OP, ...overrides });
	}

	function grantScope(scopeId: string, deviceIds: string[], authorityType = "coordinator") {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT OR IGNORE INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES (?, ?, 'user', ?, 1, 'active', ?, ?)`,
		).run(scopeId, scopeId, authorityType, now, now);
		for (const deviceId of deviceIds) {
			db.prepare(
				`INSERT OR REPLACE INTO scope_memberships(
					scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES (?, ?, 'member', 'active', 1, ?)`,
			).run(scopeId, deviceId, now);
		}
	}

	function grantPersonalScope(scopeId: string, peerDeviceId: string) {
		grantScope(scopeId, [peerDeviceId]);
	}

	it("filters by peer include scope and advances cursor past skipped ops", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", toJson(["proj-a"]), toJson([]), "2026-01-01T00:00:00Z");

		const op1 = makeOp({
			op_id: "op-1",
			payload_json: toJson({ project: "proj-b", visibility: "shared" }),
			created_at: "2026-01-01T00:00:01Z",
		});
		const op2 = makeOp({
			op_id: "op-2",
			entity_id: "key-2",
			payload_json: toJson({ project: "proj-a", visibility: "shared" }),
			created_at: "2026-01-01T00:00:02Z",
		});

		const [allowed, nextCursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[op1, op2],
			"peer-1",
		);
		expect(allowed.map((op) => op.op_id)).toEqual(["op-2"]);
		expect(nextCursor).toBe("2026-01-01T00:00:02Z|op-2");
		expect(skipped?.reason).toBe("project_filter");
		expect(skipped?.skipped_count).toBe(1);

		const [allowedOnly, nextOnly] = filterReplicationOpsForSync(db, [op1, op2], "peer-1");
		expect(allowedOnly.map((op) => op.op_id)).toEqual(["op-2"]);
		expect(nextOnly).toBe("2026-01-01T00:00:02Z|op-2");
	});

	it("applies scope membership before broad project filters", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", toJson(["proj-a"]), toJson([]), "2026-01-01T00:00:00Z");
		grantScope("acme-work", ["local-device"]);
		const scopedOp = makeOp({
			op_id: "op-scoped",
			payload_json: toJson({ project: "proj-a", scope_id: "acme-work", visibility: "shared" }),
			scope_id: "acme-work",
		});

		const [blockedOps, blockedCursor, blockedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[scopedOp],
			"peer-1",
			{ localDeviceId: "local-device" },
		);
		expect(blockedOps).toEqual([]);
		expect(blockedCursor).toBe("2026-01-01T00:00:00Z|op-scoped");
		expect(blockedMeta).toMatchObject({ reason: "scope_filter", scope_id: "acme-work" });

		grantScope("acme-work", ["local-device", "peer-1"]);
		const [allowedOps, allowedCursor, allowedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[scopedOp],
			"peer-1",
			{ localDeviceId: "local-device" },
		);
		expect(allowedOps.map((op) => op.op_id)).toEqual(["op-scoped"]);
		expect(allowedCursor).toBe("2026-01-01T00:00:00Z|op-scoped");
		expect(allowedMeta).toBeNull();
	});

	it("blocks null and local-default regular ops before legacy project filtering", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", toJson(["proj-a"]), toJson([]), "2026-01-01T00:00:00Z");
		const nullScopeOp = makeOp({
			op_id: "op-null-scope",
			scope_id: null,
			payload_json: toJson({ project: "proj-a", visibility: "shared" }),
		});
		const localDefaultOp = makeOp({
			op_id: "op-local-default-scope",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			payload_json: toJson({
				project: "proj-a",
				scope_id: DEFAULT_SYNC_SCOPE_ID,
				visibility: "shared",
			}),
			created_at: "2026-01-01T00:00:01Z",
		});
		const scopedOp = makeOp({
			op_id: "op-explicit-scope",
			scope_id: "acme-work",
			payload_json: toJson({ project: "proj-a", scope_id: "acme-work", visibility: "shared" }),
			created_at: "2026-01-01T00:00:02Z",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[nullScopeOp, localDefaultOp, scopedOp],
			"peer-1",
			{ applyScopeFilter: false },
		);

		expect(allowed.map((op) => op.op_id)).toEqual(["op-explicit-scope"]);
		expect(cursor).toBe("2026-01-01T00:00:02Z|op-explicit-scope");
		expect(skipped).toMatchObject({ reason: "scope_filter", skipped_count: 2 });
	});

	it("keeps targeted cleanup and valid old-side reassignment as control exceptions", () => {
		const untargetedCleanup = makeOp({
			op_id: "op-untargeted-cleanup",
			op_type: "access_cleanup",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			payload_json: toJson({
				cleanup_scope_id: "acme-work",
			}),
		});
		const targetedCleanup = makeOp({
			op_id: "op-targeted-cleanup",
			op_type: "access_cleanup",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			payload_json: toJson({
				cleanup_scope_id: "acme-work",
				target_peer_device_id: "peer-1",
			}),
			created_at: "2026-01-01T00:00:01Z",
		});
		const otherPeerCleanup = makeOp({
			op_id: "op-other-peer-cleanup",
			op_type: "access_cleanup",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			payload_json: toJson({
				cleanup_scope_id: "acme-work",
				target_peer_device_id: "peer-2",
			}),
			created_at: "2026-01-01T00:00:02Z",
		});
		const malformedCleanup = makeOp({
			op_id: "op-malformed-cleanup",
			op_type: "access_cleanup",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			payload_json: toJson({}),
			created_at: "2026-01-01T00:00:03Z",
		});
		const oldSideReassignment = makeOp({
			op_id: "op-old-side-reassignment",
			op_type: "reassign_scope",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			payload_json: toJson({
				operation_id: "share-op",
				memory_id: "key-1",
				old_scope_id: DEFAULT_SYNC_SCOPE_ID,
				new_scope_id: "acme-work",
				revision: 2,
				side: "old",
			}),
			clock_rev: 2,
			created_at: "2026-01-01T00:00:04Z",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[untargetedCleanup, targetedCleanup, otherPeerCleanup, malformedCleanup, oldSideReassignment],
			"peer-1",
			{ applyScopeFilter: false, supportsReassignScope: true },
		);

		expect(allowed.map((op) => op.op_id)).toEqual([
			"op-untargeted-cleanup",
			"op-targeted-cleanup",
			"op-old-side-reassignment",
		]);
		expect(cursor).toBe("2026-01-01T00:00:04Z|op-old-side-reassignment");
		expect(skipped).toMatchObject({ reason: "scope_filter", skipped_count: 2 });
	});

	it("never sends local-authority scopes outbound", () => {
		grantScope("local-only", ["local-device", "peer-1"], "local");
		const localOnlyOp = makeOp({
			op_id: "op-local-only",
			payload_json: toJson({ project: "proj-a", scope_id: "local-only", visibility: "shared" }),
			scope_id: "local-only",
		});
		const defaultScopeOp = makeOp({
			op_id: "op-local-default",
			payload_json: toJson({
				project: "proj-a",
				scope_id: DEFAULT_SYNC_SCOPE_ID,
				visibility: "shared",
			}),
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			created_at: "2026-01-01T00:00:01Z",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[localOnlyOp, defaultScopeOp],
			"peer-1",
			{ localDeviceId: "local-device" },
		);

		expect(allowed).toEqual([]);
		expect(cursor).toBe("2026-01-01T00:00:01Z|op-local-default");
		expect(skipped).toMatchObject({ reason: "scope_filter", skipped_count: 2 });
	});

	it("requires the local device to remain a scope member before outbound sync", () => {
		grantScope("acme-work", ["peer-1"]);
		const scopedOp = makeOp({
			op_id: "op-local-revoked",
			payload_json: toJson({ project: "proj-a", scope_id: "acme-work", visibility: "shared" }),
			scope_id: "acme-work",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[scopedOp],
			"peer-1",
			{ localDeviceId: "local-device" },
		);

		expect(allowed).toEqual([]);
		expect(cursor).toBe("2026-01-01T00:00:00Z|op-local-revoked");
		expect(skipped?.reason).toBe("scope_filter");
	});

	it("requires a matching personal scope grant instead of a claimed local actor flag", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, claimed_local_actor, created_at) VALUES (?, ?, ?, ?, ?)",
		).run("peer-1", toJson([]), toJson([]), 0, "2026-01-01T00:00:00Z");

		const privateOp = makeOp({
			op_id: "op-private",
			scope_id: "personal:actor-1",
			payload_json: toJson({
				actor_id: "actor-1",
				project: "proj-a",
				scope_id: "personal:actor-1",
				visibility: "private",
				workspace_id: "personal:actor-1",
				workspace_kind: "personal",
			}),
		});

		const [blockedOps, blockedCursor, blockedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[privateOp],
			"peer-1",
		);
		expect(blockedOps).toEqual([]);
		expect(blockedCursor).toBe("2026-01-01T00:00:00Z|op-private");
		expect(blockedMeta?.reason).toBe("scope_filter");

		db.prepare("UPDATE sync_peers SET claimed_local_actor = 1 WHERE peer_device_id = ?").run(
			"peer-1",
		);
		grantPersonalScope("personal:actor-other", "peer-1");
		const [stillBlockedOps, stillBlockedCursor, stillBlockedMeta] =
			filterReplicationOpsForSyncWithStatus(db, [privateOp], "peer-1");
		expect(stillBlockedOps).toEqual([]);
		expect(stillBlockedCursor).toBe("2026-01-01T00:00:00Z|op-private");
		expect(stillBlockedMeta?.reason).toBe("scope_filter");

		grantPersonalScope("personal:actor-1", "peer-1");
		db.prepare("UPDATE sync_peers SET claimed_local_actor = 0 WHERE peer_device_id = ?").run(
			"peer-1",
		);
		const [allowedOps, allowedCursor, allowedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[privateOp],
			"peer-1",
		);
		expect(allowedOps.map((op) => op.op_id)).toEqual(["op-private"]);
		expect(allowedCursor).toBe("2026-01-01T00:00:00Z|op-private");
		expect(allowedMeta).toBeNull();
	});

	it("does not let personal grants make private payloads leave through org scopes", () => {
		grantScope("acme-work", ["local-device", "peer-1"]);
		grantScope("personal:actor-1", ["local-device", "peer-1"]);
		const privateOrgOp = makeOp({
			op_id: "op-private-org",
			payload_json: toJson({
				actor_id: "actor-1",
				project: "proj-a",
				scope_id: "acme-work",
				visibility: "private",
				workspace_id: "personal:actor-1",
				workspace_kind: "personal",
			}),
			scope_id: "acme-work",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[privateOrgOp],
			"peer-1",
			{ localDeviceId: "local-device" },
		);

		expect(allowed).toEqual([]);
		expect(cursor).toBe("2026-01-01T00:00:00Z|op-private-org");
		expect(skipped?.reason).toBe("scope_filter");
	});

	it("requires a personal scope grant when visibility is missing but scope is personal", () => {
		const personalOp = makeOp({
			op_id: "op-personal-no-visibility",
			scope_id: "personal:actor-1",
			payload_json: toJson({
				actor_id: "actor-1",
				project: "proj-a",
				scope_id: "personal:actor-1",
				workspace_id: "personal:actor-1",
				workspace_kind: "personal",
			}),
		});

		const [blockedOps, blockedCursor, blockedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[personalOp],
			"peer-1",
		);
		expect(blockedOps).toEqual([]);
		expect(blockedCursor).toBe("2026-01-01T00:00:00Z|op-personal-no-visibility");
		expect(blockedMeta?.reason).toBe("scope_filter");

		grantPersonalScope("personal:actor-1", "peer-1");
		const [allowedOps, allowedCursor, allowedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[personalOp],
			"peer-1",
		);
		expect(allowedOps.map((op) => op.op_id)).toEqual(["op-personal-no-visibility"]);
		expect(allowedCursor).toBe("2026-01-01T00:00:00Z|op-personal-no-visibility");
		expect(allowedMeta).toBeNull();
	});

	it("fails closed for personal workspace markers without a derivable personal scope", () => {
		const personalWorkspaceOp = makeOp({
			op_id: "op-personal-workspace-no-actor",
			payload_json: toJson({
				metadata_json: { workspace_kind: "personal" },
				project: "proj-a",
				workspace_kind: "personal",
			}),
		});

		const [blockedOps, blockedCursor, blockedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[personalWorkspaceOp],
			"peer-1",
		);
		expect(blockedOps).toEqual([]);
		expect(blockedCursor).toBe("2026-01-01T00:00:00Z|op-personal-workspace-no-actor");
		expect(blockedMeta?.reason).toBe("visibility_filter");
	});

	it("does not treat ordinary shared rows with actor_id as personal-scope rows", () => {
		const sharedActorOp = makeOp({
			op_id: "op-shared-actor",
			payload_json: toJson({
				actor_id: "actor-1",
				project: "proj-a",
				visibility: "shared",
				workspace_id: "shared:default",
				workspace_kind: "shared",
			}),
		});

		const [allowedOps, nextCursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[sharedActorOp],
			"peer-1",
		);
		expect(allowedOps.map((op) => op.op_id)).toEqual(["op-shared-actor"]);
		expect(nextCursor).toBe("2026-01-01T00:00:00Z|op-shared-actor");
		expect(skipped).toBeNull();
	});

	it("keeps delete tombstones with null payload_json", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, claimed_local_actor, created_at) VALUES (?, ?, ?, ?, ?)",
		).run("peer-1", toJson(["proj-a"]), toJson([]), 0, "2026-01-01T00:00:00Z");

		const tombstone = makeOp({
			op_id: "op-del",
			op_type: "delete",
			payload_json: null,
			created_at: "2026-01-01T00:00:05Z",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[tombstone],
			"peer-1",
		);
		expect(allowed.map((op) => op.op_id)).toEqual(["op-del"]);
		expect(cursor).toBe("2026-01-01T00:00:05Z|op-del");
		expect(skipped).toBeNull();

		const personalTombstone = makeOp({
			op_id: "op-personal-del",
			op_type: "delete",
			payload_json: null,
			created_at: "2026-01-01T00:00:06Z",
			scope_id: "personal:actor-1",
		});
		const [blockedPersonal, blockedCursor, blockedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[personalTombstone],
			"peer-1",
		);
		expect(blockedPersonal).toEqual([]);
		expect(blockedCursor).toBe("2026-01-01T00:00:06Z|op-personal-del");
		expect(blockedMeta?.reason).toBe("scope_filter");

		grantPersonalScope("personal:actor-1", "peer-1");
		const [allowedPersonal, allowedCursor, allowedMeta] = filterReplicationOpsForSyncWithStatus(
			db,
			[personalTombstone],
			"peer-1",
		);
		expect(allowedPersonal.map((op) => op.op_id)).toEqual(["op-personal-del"]);
		expect(allowedCursor).toBe("2026-01-01T00:00:06Z|op-personal-del");
		expect(allowedMeta).toBeNull();
	});

	it("applies project filters to null-payload deletes when local context exists", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", toJson(["allowed-project"]), toJson([]), "2026-01-01T00:00:00Z");
		grantScope("acme-work", ["local-device", "peer-1"]);
		const sessionId = insertTestSession(db);
		db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("blocked-project", sessionId);
		db.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, import_key, rev,
				active, visibility, metadata_json, scope_id
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Blocked delete target",
			"Blocked delete target",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00Z",
			"blocked-delete-key",
			1,
			1,
			"shared",
			toJson({}),
			"acme-work",
		);
		const deleteOp = makeOp({
			op_id: "op-blocked-delete",
			entity_id: "blocked-delete-key",
			op_type: "delete",
			payload_json: null,
			created_at: "2026-01-01T00:00:05Z",
			scope_id: "acme-work",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[deleteOp],
			"peer-1",
			{ localDeviceId: "local-device" },
		);

		expect(allowed).toEqual([]);
		expect(cursor).toBe("2026-01-01T00:00:05Z|op-blocked-delete");
		expect(skipped).toMatchObject({ reason: "project_filter", project: "blocked-project" });
	});

	it("respects CODEMEM_SYNC_PROJECTS_* env overrides", () => {
		vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "proj-env");
		vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", "proj-blocked");

		const allowedOp = makeOp({
			op_id: "op-env-allow",
			payload_json: toJson({ project: "proj-env", visibility: "shared" }),
			created_at: "2026-01-01T00:00:10Z",
		});
		const blockedOp = makeOp({
			op_id: "op-env-block",
			payload_json: toJson({ project: "proj-other", visibility: "shared" }),
			created_at: "2026-01-01T00:00:11Z",
		});

		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(
			db,
			[allowedOp, blockedOp],
			null,
			{ applyScopeFilter: false },
		);
		expect(allowed.map((op) => op.op_id)).toEqual(["op-env-allow"]);
		expect(cursor).toBe("2026-01-01T00:00:11Z|op-env-block");
		expect(skipped?.reason).toBe("project_filter");
	});
});

// ---------------------------------------------------------------------------
// applyReplicationOps
// ---------------------------------------------------------------------------

function expectPreservedCleanupAmbiguity(
	result: ReturnType<typeof reconcileStalePeerReceivedRows>,
	ids: { localMemoryId: number; missingOriginMemoryId: number },
): void {
	expect(result.retained).toBe(0);
	expect(result.ambiguous).toEqual([
		expect.objectContaining({
			memory_id: ids.localMemoryId,
			reason: "unverified_local_creation",
		}),
		expect.objectContaining({
			memory_id: ids.missingOriginMemoryId,
			reason: "missing_origin_device",
		}),
	]);
}

describe("applyReplicationOps", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchemaWithPeers(db, ["dev-remote"]);
	});

	afterEach(() => {
		db.close();
	});

	function makeReplicationOp(overrides: Partial<ReplicationOp> = {}): ReplicationOp {
		return {
			op_id: `op-${Math.random().toString(36).slice(2, 8)}`,
			entity_type: "memory_item",
			entity_id: "key:test-1",
			op_type: "upsert",
			payload_json: toJson({
				kind: "discovery",
				title: "Remote memory",
				body_text: "Remote body",
				confidence: 0.8,
				tags_text: "test",
				active: 1,
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
			}),
			clock_rev: 1,
			clock_updated_at: "2026-01-01T00:00:00Z",
			clock_device_id: "dev-remote",
			device_id: "dev-remote",
			created_at: "2026-01-01T00:00:00Z",
			scope_id: null,
			...overrides,
		};
	}

	function grantScope(
		scopeId: string,
		deviceIds: string[],
		overrides: {
			authorityType?: "coordinator" | "local";
			scopeEpoch?: number;
			membershipEpoch?: number;
			status?: string;
		} = {},
	): void {
		const now = "2026-01-01T00:00:00Z";
		const scopeEpoch = overrides.scopeEpoch ?? 1;
		db.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES (?, ?, 'team', ?, ?, 'active', ?, ?)
			 ON CONFLICT(scope_id) DO UPDATE SET
				authority_type = excluded.authority_type,
				membership_epoch = excluded.membership_epoch,
				status = excluded.status,
				updated_at = excluded.updated_at`,
		).run(scopeId, scopeId, overrides.authorityType ?? "coordinator", scopeEpoch, now, now);
		for (const deviceId of deviceIds) {
			db.prepare(
				`INSERT INTO scope_memberships(
					scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES (?, ?, 'member', ?, ?, ?)
				 ON CONFLICT(scope_id, device_id) DO UPDATE SET
					status = excluded.status,
					membership_epoch = excluded.membership_epoch,
					updated_at = excluded.updated_at`,
			).run(
				scopeId,
				deviceId,
				overrides.status ?? "active",
				overrides.membershipEpoch ?? scopeEpoch,
				now,
			);
		}
	}

	function applyWithScopeValidation(op: ReplicationOp) {
		const sent = namingOrigin(op, "dev-remote");
		return applyReplicationOps(db, [sent], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: { peerDeviceId: "dev-remote" },
		});
	}

	function memoryExists(importKey: string): boolean {
		return Boolean(db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get(importKey));
	}

	function insertReplicatedMemory(
		input: {
			importKey?: string | null;
			originDeviceId?: string | null;
			scopeId?: string | null;
			title?: string;
		} = {},
	): number {
		const sessionId = insertTestSession(db);
		const result = db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, created_at, updated_at,
					import_key, rev, active, metadata_json, origin_device_id, scope_id
				 ) VALUES (?, 'discovery', ?, 'Body', ?, ?, ?, 1, 1, ?, ?, ?)`,
			)
			.run(
				sessionId,
				input.title ?? "Replicated row",
				"2026-01-01T00:00:00Z",
				"2026-01-01T00:00:00Z",
				input.importKey === undefined ? "key:test-1" : input.importKey,
				toJson({
					clock_device_id: input.originDeviceId === undefined ? "dev-remote" : input.originDeviceId,
				}),
				input.originDeviceId === undefined ? "dev-remote" : input.originDeviceId,
				input.scopeId === undefined ? "acme-work" : input.scopeId,
			);
		return Number(result.lastInsertRowid);
	}

	it("skips ops from the local device", () => {
		const op = makeReplicationOp({ device_id: "dev-local" });
		const result = applyFromSender(db, [op], "dev-local");
		expect(result.skipped).toBe(1);
		expect(result.applied).toBe(0);
	});

	it("preserves project on newly replicated memories", () => {
		const op = makeReplicationOp({
			payload_json: toJson({
				kind: "discovery",
				title: "Remote memory",
				body_text: "Remote body",
				visibility: "shared",
				project: "proj-replicated",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const row = db
			.prepare(
				`SELECT s.project
				   FROM memory_items m
				   JOIN sessions s ON s.id = m.session_id
				  WHERE m.import_key = ?
				  LIMIT 1`,
			)
			.get(op.entity_id) as { project: string | null } | undefined;

		expect(row?.project).toBe("proj-replicated");
	});

	it("skips duplicate op_ids (idempotent)", () => {
		const op = makeReplicationOp({ op_id: "fixed-op-id" });
		const r1 = applyFromSender(db, [op], "dev-local");
		expect(r1.applied).toBe(1);

		const r2 = applyFromSender(db, [op], "dev-local");
		expect(r2.skipped).toBe(1);
		expect(r2.applied).toBe(0);
	});

	it("records malformed-payload upserts so they are not reprocessed every pass", () => {
		// A structurally-invalid payload can never be applied. It must still be
		// recorded so it is acknowledged exactly once instead of being re-parsed
		// (and re-errored) on every subsequent sync pass. Without recording, the
		// inbound cursor could never safely advance past it.
		const entityId = newId("dev-remote");
		const op = makeReplicationOp({
			op_id: "bad-payload",
			entity_id: entityId,
			payload_json: JSON.stringify("not-an-object"),
		});
		const r1 = applyFromSender(db, [op], "dev-local");
		expect(r1.errors.length).toBe(1);
		expect(memoryExists(entityId)).toBe(false);

		// Second pass: the op is already recorded, so it is idempotently skipped
		// with no repeated error.
		const r2 = applyFromSender(db, [op], "dev-local");
		expect(r2).toMatchObject({ skipped: 1, applied: 0, errors: [] });
	});

	it("does not count a delete for an unknown memory as applied", () => {
		const deleteOp = makeReplicationOp({
			op_id: "del-unknown",
			op_type: "delete",
			entity_id: "key:missing",
			payload_json: toJson({}),
		});
		const result = applyFromSender(db, [deleteOp], "dev-local");
		expect(result.applied).toBe(0);
		expect(result.skipped).toBe(1);
	});

	it("inserts a new memory item on upsert", () => {
		const op = makeReplicationOp();
		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT * FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as Record<string, unknown>;
		expect(mem).toBeDefined();
		expect(mem.title).toBe("Remote memory");
		expect(mem.rev).toBe(1);
		expect(result.vectorWork.upsertMemoryIds).toEqual([Number(mem.id)]);
		expect(result.vectorWork.deleteMemoryIds).toEqual([]);
	});

	it("preserves authoritative inbound scope_id on inserted memories and recorded ops", () => {
		const op = makeReplicationOp({ scope_id: "acme-work" });

		const result = applyFromSender(db, [op], "dev-local");

		expect(result.applied).toBe(1);
		const mem = db
			.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?")
			.get(op.entity_id) as { scope_id: string | null };
		expect(mem.scope_id).toBe("acme-work");
		const recordedOp = db
			.prepare("SELECT scope_id FROM replication_ops WHERE op_id = ?")
			.get(op.op_id) as { scope_id: string | null };
		expect(recordedOp.scope_id).toBe("acme-work");
	});

	it("preserves authoritative inbound scope_id on existing upserts and deletes", () => {
		const sessionId = insertTestSession(db);
		db.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, metadata_json, scope_id
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Local old title",
			"Local old body",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00Z",
			"key:test-1",
			0,
			1,
			toJson({ clock_device_id: "dev-local" }),
			"local-default",
		);
		const updateOp = makeReplicationOp({ scope_id: "acme-work", clock_rev: 2 });
		const deleteOp = makeReplicationOp({
			op_id: "delete-scoped-op",
			op_type: "delete",
			payload_json: null,
			scope_id: "client-a",
			clock_rev: 3,
			clock_updated_at: "2026-01-01T00:00:01Z",
		});

		const updateResult = applyFromSender(db, [updateOp], "dev-local");
		// Assert the upsert before deletion can overwrite its scope.
		expect(updateResult.applied).toBe(1);
		expect(
			db
				.prepare("SELECT title, active, scope_id FROM memory_items WHERE import_key = ?")
				.get(updateOp.entity_id),
		).toEqual({ title: "Remote memory", active: 1, scope_id: "acme-work" });
		expect(
			db.prepare("SELECT scope_id FROM replication_ops WHERE op_id = ?").get(updateOp.op_id),
		).toEqual({ scope_id: "acme-work" });
		const deleteResult = applyFromSender(db, [deleteOp], "dev-local");

		expect(deleteResult.applied).toBe(1);
		const mem = db
			.prepare("SELECT title, active, scope_id FROM memory_items WHERE import_key = ?")
			.get(updateOp.entity_id) as { title: string; active: number; scope_id: string | null };
		expect(mem.title).toBe("Remote memory");
		expect(mem.active).toBe(0);
		expect(mem.scope_id).toBe("client-a");
		const recordedScopes = db
			.prepare("SELECT scope_id FROM replication_ops ORDER BY clock_rev")
			.all() as Array<{ scope_id: string | null }>;
		expect(recordedScopes).toEqual([{ scope_id: "acme-work" }, { scope_id: "client-a" }]);
	});

	it("applies scoped inbound ops only when sender and receiver are members", async () => {
		await grantProvenScope(db, "acme-work", ["dev-remote", "dev-local"]);
		const op = makeReplicationOp({
			scope_id: "acme-work",
			payload_json: toJson({
				kind: "discovery",
				title: "Authorized scope",
				body_text: "Remote body",
				scope_id: "acme-work",
			}),
		});

		const result = applyWithScopeValidation(op);

		expect(result.applied).toBe(1);
		expect(result.rejected).toBe(0);
		expect(memoryExists(op.entity_id)).toBe(true);
	});

	it("rejects inbound ops for local-authority scopes even when both devices are members", () => {
		grantScope("local-notes", ["dev-remote", "dev-local"], { authorityType: "local" });
		const op = makeReplicationOp({
			scope_id: "local-notes",
			payload_json: toJson({
				kind: "discovery",
				title: "Blocked local scope",
				body_text: "Remote body",
				scope_id: "local-notes",
			}),
		});

		const result = applyWithScopeValidation(op);

		expect(result.applied).toBe(0);
		expect(result.rejected).toBe(1);
		expect(result.rejections[0]).toMatchObject({ op_id: op.op_id, reason: "missing_scope" });
		expect(memoryExists(op.entity_id)).toBe(false);
	});

	it("rejects inbound local-authority ops when strict scope validation is disabled", () => {
		grantScope("local-notes", ["dev-remote", "dev-local"], { authorityType: "local" });
		const op = makeReplicationOp({ scope_id: "local-notes" });

		const result = applyUnvalidated(db, op);

		expect(result.applied).toBe(0);
		expect(result.rejected).toBe(1);
		expect(result.rejections[0]).toMatchObject({ op_id: op.op_id, reason: "missing_scope" });
		expect(memoryExists(op.entity_id)).toBe(false);
	});

	it("rejects unknown non-default scopes when strict scope validation is disabled", () => {
		const op = makeReplicationOp({ scope_id: "peer-local-unknown" });

		const result = applyUnvalidated(db, op);

		expect(result.applied).toBe(0);
		expect(result.rejected).toBe(1);
		expect(result.rejections[0]).toMatchObject({ op_id: op.op_id, reason: "missing_scope" });
		expect(memoryExists(op.entity_id)).toBe(false);
	});

	it.each([
		{ name: "null scope", scopeId: null, reason: "missing_scope" },
		{ name: "local-default scope", scopeId: DEFAULT_SYNC_SCOPE_ID, reason: "scope_mismatch" },
	] as const)(
		"rejects regular inbound ops with $name when legacy scope validation is disabled",
		({ scopeId, reason }) => {
			const op = makeReplicationOp({
				op_id: `legacy-disabled-${reason}`,
				scope_id: scopeId,
				payload_json: toJson({
					kind: "discovery",
					title: "Blocked local-only memory",
					body_text: "Remote body",
					scope_id: scopeId,
				}),
			});

			const result = applyUnvalidated(db, op);

			expect(result.applied).toBe(0);
			expect(result.rejected).toBe(1);
			expect(result.rejections[0]).toMatchObject({ op_id: op.op_id, reason });
			expect(memoryExists(op.entity_id)).toBe(false);
			expect(
				db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(op.op_id),
			).toBeUndefined();
		},
	);

	function makeOldSideReassignment(
		importKey: string,
		options: { opId?: string; operationId?: string; newScopeId?: string } = {},
	): ReplicationOp {
		return makeReplicationOp({
			op_id: options.opId ?? `unsupported-old-side-${importKey}`,
			entity_id: importKey,
			op_type: "reassign_scope",
			payload_json: toJson({
				operation_id: options.operationId ?? `share-${importKey}`,
				memory_id: importKey,
				old_scope_id: DEFAULT_SYNC_SCOPE_ID,
				new_scope_id: options.newScopeId ?? "managed-project",
				revision: 2,
				side: "old",
			}),
			clock_rev: 2,
			clock_updated_at: "2026-01-01T00:00:01Z",
			created_at: "2026-01-01T00:00:01Z",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
		});
	}

	it("allows sender-origin old-side reassignment when strict validation is disabled", () => {
		const importKey = "key:unsupported-sender-origin";
		insertReplicatedMemory({
			importKey,
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		const op = makeOldSideReassignment(importKey);

		const result = applyUnvalidated(db, op);

		expect(result).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			db.prepare("SELECT active FROM memory_items WHERE import_key = ?").pluck().get(importKey),
		).toBe(0);
	});

	it("accepts an absent-row old-side reassignment as a vacuous control operation", () => {
		const importKey = "key:unsupported-absent-row";
		const op = makeOldSideReassignment(importKey);

		const result = applyUnvalidated(db, op);

		expect(result).toMatchObject({ applied: 0, rejected: 0, skipped: 1, errors: [] });
		expect(memoryExists(importKey)).toBe(false);
		expect(db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(op.op_id)).toBeTruthy();
	});

	it.each([
		{ name: "foreign", originDeviceId: "dev-other" },
		{ name: "local", originDeviceId: "dev-local" },
		{ name: "ambiguous", originDeviceId: null },
	] as const)(
		"rejects $name-origin old-side reassignment when strict validation is disabled",
		({ name, originDeviceId }) => {
			const importKey = `key:unsupported-${name}-origin`;
			insertReplicatedMemory({
				importKey,
				originDeviceId,
				scopeId: DEFAULT_SYNC_SCOPE_ID,
			});
			const op = makeOldSideReassignment(importKey);

			const result = applyReplicationOps(db, [op], "dev-local", undefined, {
				inboundScopeValidation: { peerDeviceId: "dev-remote", enabled: false },
			});

			expect(result.applied).toBe(0);
			expect(result.rejected).toBe(1);
			expect(result.rejections[0]).toMatchObject({ reason: "sender_not_member" });
			expect(
				db.prepare("SELECT active FROM memory_items WHERE import_key = ?").pluck().get(importKey),
			).toBe(1);
		},
	);

	it("allows sender-owned local-default cleanup for a prior recipient outside the destination", () => {
		const importKey = "key:default-reassign";
		insertReplicatedMemory({
			importKey,
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		grantScope("managed-project", ["dev-remote"]);
		const op = makeOldSideReassignment(importKey, {
			opId: "default-reassign-old",
			operationId: "share_default",
		});

		const result = applyWithScopeValidation(op);

		expect(result).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			db.prepare("SELECT active, scope_id FROM memory_items WHERE import_key = ?").get(importKey),
		).toEqual({ active: 0, scope_id: DEFAULT_SYNC_SCOPE_ID });
		expect(
			db
				.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.pluck()
				.get(importKey, "managed-project"),
		).toBe(0);
	});

	it("allows sender-owned local-default cleanup into a local-authority destination", () => {
		const importKey = "key:default-reassign-local-destination";
		insertReplicatedMemory({
			importKey,
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		grantScope("local-project", ["dev-remote"], { authorityType: "local" });
		const op = makeOldSideReassignment(importKey, {
			opId: "default-reassign-local-destination-old",
			operationId: "share_local_destination",
			newScopeId: "local-project",
		});

		const result = applyWithScopeValidation(op);

		expect(result).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			db.prepare("SELECT active, scope_id FROM memory_items WHERE import_key = ?").get(importKey),
		).toEqual({ active: 0, scope_id: DEFAULT_SYNC_SCOPE_ID });
		expect(
			db
				.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.pluck()
				.get(importKey, "local-project"),
		).toBe(0);
	});

	it("allows sender-owned local-default cleanup into an unknown destination", () => {
		const importKey = "key:default-reassign-unknown-destination";
		insertReplicatedMemory({
			importKey,
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		const op = makeOldSideReassignment(importKey, {
			opId: "default-reassign-unknown-destination-old",
			operationId: "share_unknown_destination",
			newScopeId: "sender-local-project",
		});

		const result = applyWithScopeValidation(op);

		expect(result).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			db.prepare("SELECT active, scope_id FROM memory_items WHERE import_key = ?").get(importKey),
		).toEqual({ active: 0, scope_id: DEFAULT_SYNC_SCOPE_ID });
		expect(
			db
				.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.pluck()
				.get(importKey, "sender-local-project"),
		).toBe(0);
	});

	it("rejects local-default reassignment when the sender lacks destination access", () => {
		const importKey = "key:default-reassign-sender-not-member";
		insertReplicatedMemory({
			importKey,
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		grantScope("managed-project", ["dev-local"]);
		const op = makeOldSideReassignment(importKey, {
			operationId: "share_default",
		});

		const result = applyWithScopeValidation(op);

		expect(result.rejections[0]?.reason).toBe("sender_not_member");
		expect(
			db.prepare("SELECT active FROM memory_items WHERE import_key = ?").pluck().get(importKey),
		).toBe(1);
	});

	it("rejects local-default reassignment for an unknown-origin memory", () => {
		const importKey = "key:unknown-origin-default";
		insertReplicatedMemory({
			importKey,
			originDeviceId: null,
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		grantScope("managed-project", ["dev-remote"]);
		const op = makeOldSideReassignment(importKey, {
			operationId: "share_default",
		});

		const result = applyWithScopeValidation(op);

		expect(result.rejections[0]?.reason).toBe("sender_not_member");
		expect(
			db.prepare("SELECT active FROM memory_items WHERE import_key = ?").pluck().get(importKey),
		).toBe(1);
	});

	it("rejects local-default reassignment for a receiver-owned memory", () => {
		const importKey = "key:receiver-owned-default";
		insertReplicatedMemory({
			importKey,
			originDeviceId: "dev-local",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		grantScope("managed-project", ["dev-remote", "dev-local"]);
		const op = makeOldSideReassignment(importKey, {
			operationId: "share_default",
		});

		const result = applyWithScopeValidation(op);

		expect(result.rejections[0]?.reason).toBe("sender_not_member");
		expect(
			db.prepare("SELECT active FROM memory_items WHERE import_key = ?").pluck().get(importKey),
		).toBe(1);
	});

	it.each([
		{
			name: "missing op-row scope_id",
			op: () => makeReplicationOp({ scope_id: null }),
			setup: () => grantScope("acme-work", ["dev-remote", "dev-local"]),
			reason: "missing_scope",
		},
		{
			name: "sender is not a scope member",
			op: () => makeReplicationOp({ scope_id: "acme-work" }),
			setup: () => grantScope("acme-work", ["dev-local"]),
			reason: "sender_not_member",
		},
		{
			name: "sender spoofs the receiver device id",
			op: () =>
				makeReplicationOp({
					device_id: "dev-local",
					clock_device_id: "dev-remote",
					scope_id: "acme-work",
				}),
			setup: () => grantScope("acme-work", ["dev-remote", "dev-local"]),
			reason: "sender_not_member",
		},
		{
			name: "receiver is not a scope member",
			op: () => makeReplicationOp({ scope_id: "acme-work" }),
			setup: () => grantScope("acme-work", ["dev-remote"]),
			reason: "receiver_not_member",
		},
		{
			name: "revoked or stale sender membership",
			op: () => makeReplicationOp({ scope_id: "acme-work" }),
			setup: () => {
				grantScope("acme-work", ["dev-local"], { scopeEpoch: 3 });
				grantScope("acme-work", ["dev-remote"], {
					scopeEpoch: 3,
					membershipEpoch: 2,
				});
			},
			reason: "stale_epoch",
		},
		{
			name: "no cached membership manifest",
			op: () => makeReplicationOp({ scope_id: "ghost-scope" }),
			setup: () => {},
			reason: "stale_epoch",
		},
		{
			name: "payload scope contradicts op-row scope",
			op: () =>
				makeReplicationOp({
					scope_id: "acme-work",
					payload_json: toJson({
						kind: "discovery",
						title: "Contradiction",
						body_text: "Remote body",
						workspace_id: "personal:actor-1",
						workspace_kind: "personal",
						actor_id: "actor-1",
					}),
				}),
			setup: () => grantScope("acme-work", ["dev-remote", "dev-local"]),
			reason: "scope_mismatch",
		},
		{
			name: "local-default inbound scope",
			op: () => makeReplicationOp({ scope_id: DEFAULT_SYNC_SCOPE_ID }),
			setup: () => grantScope(DEFAULT_SYNC_SCOPE_ID, ["dev-remote", "dev-local"]),
			reason: "scope_mismatch",
		},
	] as const)("rejects inbound ops before mutation when $name", ({ op, setup, reason }) => {
		setup();
		const inbound = op();

		const result = applyWithScopeValidation(inbound);

		expect(result.applied).toBe(0);
		expect(result.rejected).toBe(1);
		expect(result.rejections).toEqual([
			expect.objectContaining({
				op_id: inbound.op_id,
				peer_device_id: "dev-remote",
				reason,
			}),
		]);
		expect(memoryExists(inbound.entity_id)).toBe(false);
		expect(
			db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(inbound.op_id),
		).toBeUndefined();
		const logged = db
			.prepare("SELECT op_id, reason FROM sync_scope_rejections WHERE op_id = ?")
			.get(inbound.op_id) as { op_id: string; reason: string } | undefined;
		expect(logged).toEqual({ op_id: inbound.op_id, reason });
	});

	it("rejects a replayed duplicate op after revocation instead of idempotently accepting it", async () => {
		await grantProvenScope(db, "acme-work", ["dev-remote", "dev-local"]);
		const op = makeReplicationOp({ op_id: "replayed-op", scope_id: "acme-work" });
		expect(applyWithScopeValidation(op).applied).toBe(1);
		grantScope("acme-work", ["dev-remote"], { status: "revoked", membershipEpoch: 2 });

		const replay = applyWithScopeValidation(op);

		expect(replay.applied).toBe(0);
		expect(replay.rejections[0]?.reason).toBe("stale_epoch");
	});

	it("allows non-personal null-payload deletes when the op row carries an authorized scope", async () => {
		await grantProvenScope(db, "acme-work", ["dev-remote", "dev-local"]);
		const insert = makeReplicationOp({ scope_id: "acme-work" });
		expect(applyWithScopeValidation(insert).applied).toBe(1);
		const deleteOp = makeReplicationOp({
			op_id: "scoped-delete",
			op_type: "delete",
			payload_json: null,
			scope_id: "acme-work",
			clock_rev: 2,
			clock_updated_at: "2026-01-01T00:00:01Z",
		});

		const result = applyWithScopeValidation(deleteOp);

		expect(result.applied).toBe(1);
		expect(result.rejected).toBe(0);
		const mem = db
			.prepare("SELECT active, scope_id FROM memory_items WHERE import_key = ?")
			.get(deleteOp.entity_id) as { active: number; scope_id: string | null };
		expect(mem).toMatchObject({ active: 0, scope_id: "acme-work" });
	});

	it("physically deletes matching peer-received rows when access cleanup arrives", () => {
		setReplicationCursor(
			db,
			"dev-remote",
			{ lastApplied: "scoped-applied", lastAcked: "scoped-acked" },
			"acme-work",
		);
		setReplicationCursor(db, "dev-remote", {
			lastApplied: "default-applied",
			lastAcked: "default-acked",
		});
		const memoryId = insertReplicatedMemory({
			importKey: "key:cleanup",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});
		const op = makeReplicationOp({
			op_id: "cleanup-op",
			entity_id: "key:cleanup",
			op_type: "access_cleanup",
			payload_json: toJson({ cleanup_scope_id: "acme-work", reason: "scope_revoked" }),
			clock_rev: 2,
			clock_updated_at: "2026-01-01T00:00:01Z",
			scope_id: DEFAULT_SYNC_SCOPE_ID,
		});

		const result = applyFromSender(db, [op], "dev-local");

		expect(result.applied).toBe(1);
		expect(db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(memoryId)).toBeUndefined();
		expect(result.vectorWork.deleteMemoryIds).toEqual([memoryId]);
		expect(
			db.prepare("SELECT op_type, scope_id FROM replication_ops WHERE op_id = ?").get(op.op_id),
		).toMatchObject({ op_type: "access_cleanup", scope_id: DEFAULT_SYNC_SCOPE_ID });
		expect(getReplicationCursor(db, "dev-remote", "acme-work")).toEqual([
			"scoped-applied",
			"scoped-acked",
		]);
		expect(getReplicationCursor(db, "dev-remote")).toEqual(["default-applied", "default-acked"]);
	});

	it("does not let access cleanup delete local or differently scoped rows", () => {
		const localMemoryId = insertReplicatedMemory({
			importKey: "key:local-row",
			originDeviceId: "dev-local",
			scopeId: "acme-work",
			title: "Local row",
		});
		const otherScopeMemoryId = insertReplicatedMemory({
			importKey: "key:other-scope",
			originDeviceId: "dev-remote",
			scopeId: "client-work",
			title: "Other scope row",
		});
		const cleanupLocal = makeReplicationOp({
			op_id: "cleanup-local",
			entity_id: "key:local-row",
			op_type: "access_cleanup",
			payload_json: toJson({ cleanup_scope_id: "acme-work", reason: "scope_revoked" }),
			scope_id: DEFAULT_SYNC_SCOPE_ID,
		});
		const cleanupOtherScope = makeReplicationOp({
			op_id: "cleanup-other-scope",
			entity_id: "key:other-scope",
			op_type: "access_cleanup",
			payload_json: toJson({ cleanup_scope_id: "acme-work", reason: "scope_revoked" }),
			scope_id: DEFAULT_SYNC_SCOPE_ID,
		});

		const result = applyFromSender(db, [cleanupLocal, cleanupOtherScope], "dev-local");

		expect(result.applied).toBe(0);
		expect(result.skipped).toBe(2);
		expect(db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(localMemoryId)).toBeDefined();
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(otherScopeMemoryId),
		).toBeDefined();
		expect(result.vectorWork.deleteMemoryIds).toEqual([]);
	});

	it("reconciles provably stale peer-received rows while preserving unverified local labels", () => {
		// The local label is not a genuine creation binding.
		grantScope("acme-work", ["dev-remote"]);
		setReplicationCursor(
			db,
			"dev-remote",
			{ lastApplied: "stale-applied", lastAcked: "stale-acked" },
			"acme-work",
		);
		const stalePeerMemoryId = insertReplicatedMemory({
			importKey: "key:stale-peer",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});
		const localMemoryId = insertReplicatedMemory({
			importKey: "key:local-owned",
			originDeviceId: "dev-local",
			scopeId: "acme-work",
		});
		const missingOriginMemoryId = insertReplicatedMemory({
			importKey: "key:missing-origin",
			originDeviceId: null,
			scopeId: "acme-work",
		});

		// Act
		const result = reconcileStalePeerReceivedRows(db, { localDeviceId: "dev-local" });

		// Neither a local label nor missing origin permits deleting the row.
		expect(result.deleted).toBe(1);
		expect(result.deleted_memory_ids).toEqual([stalePeerMemoryId]);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(stalePeerMemoryId),
		).toBeUndefined();
		expect(db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(localMemoryId)).toBeDefined();
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(missingOriginMemoryId),
		).toBeDefined();
		expect(getReplicationCursor(db, "dev-remote", "acme-work")).toEqual([null, null]);
		expectPreservedCleanupAmbiguity(result, { localMemoryId, missingOriginMemoryId });
	});

	it("removes remote-origin local-only rows conservatively and idempotently", () => {
		setReplicationCursor(db, "dev-remote", {
			lastApplied: "default-applied",
			lastAcked: "default-acked",
		});
		const remoteNullId = insertReplicatedMemory({
			importKey: "key:remote-null",
			originDeviceId: "dev-remote",
			scopeId: null,
		});
		// A shared one without a scope would wait for the legacy review instead.
		db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(remoteNullId);
		const remoteDefaultId = insertReplicatedMemory({
			importKey: "key:remote-default",
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		const localDefaultId = insertReplicatedMemory({
			importKey: "key:local-default",
			originDeviceId: "dev-local",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		const ambiguousNullId = insertReplicatedMemory({
			importKey: "key:ambiguous-null",
			originDeviceId: null,
			scopeId: null,
		});
		db.prepare("INSERT INTO memory_file_refs(memory_id, file_path, relation) VALUES (?, ?, ?)").run(
			remoteNullId,
			"src/remote-null.ts",
			"read",
		);
		db.prepare("INSERT INTO memory_concept_refs(memory_id, concept) VALUES (?, ?)").run(
			remoteDefaultId,
			"remote-default",
		);

		const first = reconcileStalePeerReceivedRows(db, { localDeviceId: "dev-local" });
		const second = reconcileStalePeerReceivedRows(db, { localDeviceId: "dev-local" });

		expect(first.deleted).toBe(2);
		expect(first.deleted_memory_ids).toEqual([remoteNullId, remoteDefaultId]);
		expect(
			db
				.prepare("SELECT COUNT(*) FROM memory_file_refs WHERE memory_id = ?")
				.pluck()
				.get(remoteNullId),
		).toBe(0);
		expect(
			db
				.prepare("SELECT COUNT(*) FROM memory_concept_refs WHERE memory_id = ?")
				.pluck()
				.get(remoteDefaultId),
		).toBe(0);
		expect(db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(localDefaultId)).toBeDefined();
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(ambiguousNullId),
		).toBeDefined();
		expect(first.ambiguous).toContainEqual(
			expect.objectContaining({
				memory_id: ambiguousNullId,
				reason: "missing_origin_device",
			}),
		);
		expect(second).toMatchObject({ deleted: 0, deleted_memory_ids: [] });
		expect(getReplicationCursor(db, "dev-remote")).toEqual(["default-applied", "default-acked"]);
	});

	it("limits local-only cleanup to rows proven to originate from the syncing peer", () => {
		const syncingPeerId = insertReplicatedMemory({
			importKey: "key:syncing-peer-default",
			originDeviceId: "dev-remote",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
		const otherPeerId = insertReplicatedMemory({
			importKey: "key:other-peer-default",
			originDeviceId: "dev-other",
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});

		const result = reconcileStalePeerReceivedRows(db, {
			localDeviceId: "dev-local",
			peerDeviceId: "dev-remote",
		});

		expect(result.deleted_memory_ids).toEqual([syncingPeerId]);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(syncingPeerId),
		).toBeUndefined();
		expect(db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(otherPeerId)).toBeDefined();
	});

	it("leaves authorized and ambiguous stale-scope candidates intact with diagnostics", () => {
		grantScope("acme-work", ["dev-local", "dev-remote"]);
		const authorizedPeerMemoryId = insertReplicatedMemory({
			importKey: "key:authorized-peer",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});
		const missingImportKeyMemoryId = insertReplicatedMemory({
			importKey: null,
			originDeviceId: "dev-remote",
			scopeId: "ghost-scope",
		});
		const unknownScopeMemoryId = insertReplicatedMemory({
			importKey: "key:unknown-scope",
			originDeviceId: "dev-remote",
			scopeId: "ghost-scope",
		});

		const result = reconcileStalePeerReceivedRows(db, { localDeviceId: "dev-local" });

		expect(result.deleted).toBe(0);
		expect(result.retained).toBeGreaterThanOrEqual(1);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(authorizedPeerMemoryId),
		).toBeDefined();
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(missingImportKeyMemoryId),
		).toBeDefined();
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(unknownScopeMemoryId),
		).toBeDefined();
		expect(result.ambiguous).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					memory_id: missingImportKeyMemoryId,
					reason: "missing_import_key",
				}),
				expect.objectContaining({
					memory_id: unknownScopeMemoryId,
					reason: "authorization_unknown",
				}),
			]),
		);
	});

	it("reconciles stale-epoch peer rows as stale retention", () => {
		grantScope("acme-work", ["dev-remote"], { scopeEpoch: 3 });
		grantScope("acme-work", ["dev-local"], { scopeEpoch: 3, membershipEpoch: 2 });
		const stalePeerMemoryId = insertReplicatedMemory({
			importKey: "key:stale-epoch-peer",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});

		const result = reconcileStalePeerReceivedRows(db, { localDeviceId: "dev-local" });

		expect(result.deleted_memory_ids).toEqual([stalePeerMemoryId]);
		expect(result.deleted).toBe(1);
	});

	it("retains pending membership peer rows as ambiguous", () => {
		grantScope("acme-work", ["dev-local", "dev-remote"], { status: "pending" });
		const pendingPeerMemoryId = insertReplicatedMemory({
			importKey: "key:pending-peer",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});

		const result = reconcileStalePeerReceivedRows(db, { localDeviceId: "dev-local" });

		expect(result.deleted).toBe(0);
		expect(result.ambiguous).toEqual([
			expect.objectContaining({
				memory_id: pendingPeerMemoryId,
				reason: "authorization_unknown",
			}),
		]);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(pendingPeerMemoryId),
		).toBeDefined();
	});

	it("diagnoses stale peer-received rows without deleting them", () => {
		grantScope("acme-work", ["dev-remote"]);
		const stalePeerMemoryId = insertReplicatedMemory({
			importKey: "key:diagnose-stale-peer",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});

		const result = diagnoseStalePeerReceivedRows(db, { localDeviceId: "dev-local" });

		expect(result.would_delete).toBe(1);
		expect(result.would_delete_memory_ids).toEqual([stalePeerMemoryId]);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(stalePeerMemoryId),
		).toBeDefined();
	});

	it("bounds stale peer diagnostic scans", () => {
		grantScope("acme-work", ["dev-remote"]);
		insertReplicatedMemory({
			importKey: "key:diagnose-stale-peer-1",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});
		insertReplicatedMemory({
			importKey: "key:diagnose-stale-peer-2",
			originDeviceId: "dev-remote",
			scopeId: "acme-work",
		});

		const result = diagnoseStalePeerReceivedRows(db, { localDeviceId: "dev-local", maxRows: 1 });

		expect(result.checked).toBe(1);
		expect(result.would_delete).toBe(1);
	});

	it("redacts secrets in inbound peer payloads on insert", () => {
		const pat = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const awsId = "AKIAIOSFODNN7EXAMPLE";
		const op = makeReplicationOp({
			payload_json: toJson({
				kind: "discovery",
				title: `peer title ${pat}`,
				body_text: `peer body ${awsId}`,
				narrative: `peer narrative ${pat}`,
				tags_text: pat,
				facts: [`fact contains ${pat}`],
				concepts: ["clean"],
				metadata_json: { password: "supersecretvalue123", note: "harmless" },
			}),
		});
		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);
		const mem = db
			.prepare(
				"SELECT title, body_text, narrative, tags_text, facts, metadata_json FROM memory_items WHERE import_key = ?",
			)
			.get("key:test-1") as {
			title: string;
			body_text: string;
			narrative: string | null;
			tags_text: string | null;
			facts: string | null;
			metadata_json: string | null;
		};
		expect(mem.title).not.toContain(pat);
		expect(mem.title).toContain("[REDACTED:github_pat_classic]");
		expect(mem.body_text).not.toContain(awsId);
		expect(mem.body_text).toContain("[REDACTED:aws_access_key_id]");
		expect(mem.narrative).not.toContain(pat);
		expect(mem.tags_text ?? "").not.toContain(pat);
		expect(mem.facts ?? "").not.toContain(pat);
		const meta = JSON.parse(mem.metadata_json ?? "{}");
		expect(meta.password).toBe("[REDACTED:context_secret]");
		expect(meta.note).toBe("harmless");
	});

	it("applies a custom scanner's extra rules to inbound peer payloads", () => {
		const op = makeReplicationOp({
			payload_json: toJson({
				kind: "discovery",
				title: "internal token ACME-XYZ12 in title",
				body_text: "ACME-XYZ12 in body",
			}),
		});
		const customScanner = new SecretScanner({
			rules: [{ kind: "internal_acme_token", pattern: /\bACME-[A-Z0-9]{5}\b/g }],
		});
		const result = applyFromSender(db, [op], "dev-local", customScanner);
		expect(result.applied).toBe(1);
		const mem = db
			.prepare("SELECT title, body_text FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as { title: string; body_text: string };
		expect(mem.title).toContain("[REDACTED:internal_acme_token]");
		expect(mem.title).not.toContain("ACME-XYZ12");
		expect(mem.body_text).toContain("[REDACTED:internal_acme_token]");
	});

	it("redacts a peer-controlled origin_source and stores no actor_display_name", () => {
		const pat = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const op = makeReplicationOp({
			payload_json: toJson({
				kind: "discovery",
				title: "Title",
				body_text: "Body",
				actor_display_name: `Peer ${pat}`,
				origin_source: `tool ${pat}`,
			}),
		});
		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);
		const mem = db
			.prepare("SELECT actor_display_name, origin_source FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as { actor_display_name: string | null; origin_source: string | null };
		expect(mem.actor_display_name).toBeNull();
		expect(mem.origin_source ?? "").not.toContain(pat);
		expect(mem.origin_source ?? "").toContain("[REDACTED:github_pat_classic]");
	});

	it("redacts secrets in inbound peer payloads on update of existing row", () => {
		// Insert a baseline row
		const baselineOp = makeReplicationOp({ op_id: "op-baseline" });
		applyFromSender(db, [baselineOp], "dev-local");

		// Replicate an update that contains a secret
		const pat = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const updateOp = makeReplicationOp({
			op_id: "op-update",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: `updated ${pat}`,
				body_text: `updated body ${pat}`,
				updated_at: "2026-01-02T00:00:00Z",
			}),
		});
		const result = applyFromSender(db, [updateOp], "dev-local");
		expect(result.applied).toBe(1);
		const mem = db
			.prepare("SELECT title, body_text FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as { title: string; body_text: string };
		expect(mem.title).not.toContain(pat);
		expect(mem.title).toContain("[REDACTED:github_pat_classic]");
		expect(mem.body_text).not.toContain(pat);
	});

	it("uses authoritative inbound op scope_id when deleting existing memories", () => {
		const sessionId = insertTestSession(db);
		db.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, metadata_json, scope_id
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Local old title",
			"Local old body",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00Z",
			"key:test-1",
			0,
			1,
			toJson({ clock_device_id: "dev-local" }),
			"local-default",
		);
		const op = makeReplicationOp({
			op_type: "delete",
			payload_json: null,
			scope_id: "acme-work",
			clock_rev: 2,
		});

		const result = applyFromSender(db, [op], "dev-local");

		expect(result.applied).toBe(1);
		const mem = db
			.prepare("SELECT active, scope_id FROM memory_items WHERE import_key = ?")
			.get(op.entity_id) as { active: number; scope_id: string | null };
		expect(mem.active).toBe(0);
		expect(mem.scope_id).toBe("acme-work");
		const recordedOp = db
			.prepare("SELECT scope_id FROM replication_ops WHERE op_id = ?")
			.get(op.op_id) as { scope_id: string | null };
		expect(recordedOp.scope_id).toBe("acme-work");
	});

	it("uses inbound delete clock device metadata for later Lamport tie-breaks", () => {
		const sessionId = insertTestSession(db);
		db.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active, metadata_json, scope_id
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Local old title",
			"Local old body",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00Z",
			"key:test-1",
			1,
			1,
			toJson({ clock_device_id: "a-local" }),
			"local-default",
		);

		const deleteOp = makeReplicationOp({
			op_id: "delete-lamport-op",
			op_type: "delete",
			payload_json: null,
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			clock_device_id: "z-delete-device",
		});
		const staleTieUpsert = makeReplicationOp({
			op_id: "stale-tie-upsert-op",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			clock_device_id: "m-upsert-device",
			payload_json: toJson({
				kind: "discovery",
				title: "Should not resurrect",
				body_text: "Remote body",
				active: 1,
			}),
		});

		const deleteResult = applyFromSender(db, [deleteOp], "dev-local");
		const tieResult = applyFromSender(db, [staleTieUpsert], "dev-local");

		expect(deleteResult.applied).toBe(1);
		expect(tieResult.conflicts).toBe(1);
		const mem = db
			.prepare("SELECT title, active, metadata_json FROM memory_items WHERE import_key = ?")
			.get(deleteOp.entity_id) as { title: string; active: number; metadata_json: string };
		expect(mem.title).toBe("Local old title");
		expect(mem.active).toBe(0);
		expect(JSON.parse(mem.metadata_json).clock_device_id).toBe("z-delete-device");
	});

	it("populates ref tables when inserting a new memory with files and concepts", () => {
		const op = makeReplicationOp({
			payload_json: toJson({
				kind: "discovery",
				title: "Remote with refs",
				body_text: "Remote body",
				files_read: ["src/auth.ts", "src/config.ts"],
				files_modified: ["src/auth.ts"],
				concepts: ["Auth", " security "],
			}),
		});
		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as { id: number };

		const fileRefs = db
			.prepare("SELECT * FROM memory_file_refs WHERE memory_id = ? ORDER BY file_path, relation")
			.all(mem.id) as Array<{ memory_id: number; file_path: string; relation: string }>;

		expect(fileRefs).toHaveLength(3);
		expect(fileRefs).toContainEqual({
			memory_id: mem.id,
			file_path: "src/auth.ts",
			relation: "read",
		});
		expect(fileRefs).toContainEqual({
			memory_id: mem.id,
			file_path: "src/config.ts",
			relation: "read",
		});
		expect(fileRefs).toContainEqual({
			memory_id: mem.id,
			file_path: "src/auth.ts",
			relation: "modified",
		});

		const conceptRefs = db
			.prepare("SELECT * FROM memory_concept_refs WHERE memory_id = ? ORDER BY concept")
			.all(mem.id) as Array<{ memory_id: number; concept: string }>;

		expect(conceptRefs).toHaveLength(2);
		expect(conceptRefs).toContainEqual({ memory_id: mem.id, concept: "auth" });
		expect(conceptRefs).toContainEqual({ memory_id: mem.id, concept: "security" });
	});

	it("repopulates ref tables when updating existing memory with new files/concepts", () => {
		// Insert initial memory with some refs
		const insertOp = makeReplicationOp({
			entity_id: "key:update-refs",
			clock_rev: 1,
			clock_updated_at: "2026-01-01T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Refs update test",
				body_text: "Body",
				files_read: ["src/old.ts"],
				concepts: ["old-concept"],
			}),
		});
		applyFromSender(db, [insertOp], "dev-local");

		const mem = db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.get("key:update-refs") as { id: number };

		// Verify initial refs
		let fileRefs = db
			.prepare("SELECT file_path FROM memory_file_refs WHERE memory_id = ?")
			.all(mem.id) as Array<{ file_path: string }>;
		expect(fileRefs).toHaveLength(1);
		expect(fileRefs[0]?.file_path).toBe("src/old.ts");

		// Update with new files/concepts
		const updateOp = makeReplicationOp({
			op_id: `op-update-${Date.now()}`,
			entity_id: "key:update-refs",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Refs update test",
				body_text: "Body",
				files_read: ["src/new.ts"],
				files_modified: ["src/new.ts"],
				concepts: ["new-concept"],
			}),
		});
		applyFromSender(db, [updateOp], "dev-local");

		// Old refs should be gone, new refs should be present
		fileRefs = db
			.prepare(
				"SELECT file_path, relation FROM memory_file_refs WHERE memory_id = ? ORDER BY file_path, relation",
			)
			.all(mem.id) as Array<{ file_path: string; relation: string }>;
		expect(fileRefs).toHaveLength(2);
		expect(fileRefs).toContainEqual({ file_path: "src/new.ts", relation: "read" });
		expect(fileRefs).toContainEqual({ file_path: "src/new.ts", relation: "modified" });

		const conceptRefs = db
			.prepare("SELECT concept FROM memory_concept_refs WHERE memory_id = ?")
			.all(mem.id) as Array<{ concept: string }>;
		expect(conceptRefs).toHaveLength(1);
		expect(conceptRefs[0]?.concept).toBe("new-concept");
	});

	it("updates existing memory when op clock is newer", () => {
		// Insert initial memory
		const sessionId = insertTestSession(db);
		const now = "2026-01-01T00:00:00Z";
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Old title",
			"old body",
			now,
			now,
			"key:test-1",
			1,
			toJson({ clock_device_id: "dev-remote" }),
		);

		const op = makeReplicationOp({
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Updated title",
				body_text: "updated body",
				updated_at: "2026-01-02T00:00:00Z",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT * FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as Record<string, unknown>;
		expect(mem.title).toBe("Updated title");
		expect(mem.rev).toBe(2);
		expect(result.vectorWork.upsertMemoryIds).toEqual([Number(mem.id)]);
	});

	it("counts conflict when existing memory has newer clock", () => {
		const sessionId = insertTestSession(db);
		const now = "2026-01-02T00:00:00Z";
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Newer title",
			"newer body",
			now,
			now,
			"key:test-1",
			5,
			toJson({ clock_device_id: "dev-remote" }),
		);

		const op = makeReplicationOp({ clock_rev: 1 });
		const result = applyFromSender(db, [op], "dev-local");
		expect(result.conflicts).toBe(1);
		expect(result.applied).toBe(0);

		// Original memory unchanged
		const mem = db
			.prepare("SELECT title FROM memory_items WHERE import_key = ?")
			.get("key:test-1") as { title: string };
		expect(mem.title).toBe("Newer title");
	});

	it("soft-deletes on delete op_type", () => {
		const sessionId = insertTestSession(db);
		const now = "2026-01-01T00:00:00Z";
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, rev, active)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(sessionId, "discovery", "To delete", "body", now, now, "key:del-1", 1, 1);

		const op = makeReplicationOp({
			entity_id: "key:del-1",
			op_type: "delete",
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT active, deleted_at FROM memory_items WHERE import_key = ?")
			.get("key:del-1") as { active: number; deleted_at: string | null };
		expect(mem.active).toBe(0);
		expect(mem.deleted_at).not.toBeNull();
		const memoryId = Number(
			(
				db.prepare("SELECT id FROM memory_items WHERE import_key = ?").get("key:del-1") as {
					id: number;
				}
			).id,
		);
		expect(result.vectorWork.upsertMemoryIds).toEqual([]);
		expect(result.vectorWork.deleteMemoryIds).toEqual([memoryId]);
	});

	it("records applied ops in replication_ops table", () => {
		const op = makeReplicationOp({ op_id: "track-me" });
		applyFromSender(db, [op], "dev-local");

		const row = db.prepare("SELECT op_id FROM replication_ops WHERE op_id = ?").get("track-me");
		expect(row).toBeDefined();
	});

	it("derives tags for inserted memories arriving with empty tags_text", () => {
		const op = makeReplicationOp({
			entity_id: "key:no-tags",
			payload_json: toJson({
				kind: "feature",
				title: "Add authentication flow",
				body_text: "Implements login and signup",
				tags_text: "",
				active: 1,
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
				concepts: ["authentication", "login"],
				files_modified: ["src/auth/login.ts"],
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT tags_text FROM memory_items WHERE import_key = ?")
			.get("key:no-tags") as { tags_text: string };
		expect(mem.tags_text).toBeTruthy();
		expect(mem.tags_text).toContain("feature");
		expect(mem.tags_text).toContain("authentication");
	});

	it("preserves incoming tags when source provides non-empty tags_text", () => {
		const op = makeReplicationOp({
			entity_id: "key:has-tags",
			payload_json: toJson({
				kind: "bugfix",
				title: "Fix crash",
				body_text: "Null check",
				tags_text: "custom-tag-1 custom-tag-2",
				active: 1,
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT tags_text FROM memory_items WHERE import_key = ?")
			.get("key:has-tags") as { tags_text: string };
		expect(mem.tags_text).toBe("custom-tag-1 custom-tag-2");
	});

	it("does not overwrite existing tags with empty incoming tags on update", () => {
		// Insert initial memory with tags
		const sessionId = insertTestSession(db);
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, tags_text, created_at, updated_at, import_key, rev, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Original",
			"body",
			"existing-tag",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00Z",
			"key:keep-tags",
			1,
			toJson({ clock_device_id: "dev-remote" }),
		);

		// Update with empty tags_text
		const op = makeReplicationOp({
			entity_id: "key:keep-tags",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Updated title",
				body_text: "updated body",
				tags_text: "",
				updated_at: "2026-01-02T00:00:00Z",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT title, tags_text FROM memory_items WHERE import_key = ?")
			.get("key:keep-tags") as { title: string; tags_text: string };
		expect(mem.title).toBe("Updated title");
		expect(mem.tags_text).toBe("existing-tag");
	});

	it("does not queue vector re-embed for metadata-only updates", () => {
		const sessionId = insertTestSession(db);
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, visibility, created_at, updated_at, import_key, rev, metadata_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Stable title",
			"stable body",
			"private",
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00Z",
			"key:metadata-only",
			1,
			toJson({ clock_device_id: "dev-remote" }),
		);

		const op = makeReplicationOp({
			entity_id: "key:metadata-only",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Stable title",
				body_text: "stable body",
				visibility: "shared",
				updated_at: "2026-01-02T00:00:00Z",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);
		expect(result.vectorWork.upsertMemoryIds).toEqual([]);
		expect(result.vectorWork.deleteMemoryIds).toEqual([]);

		const mem = db
			.prepare("SELECT visibility FROM memory_items WHERE import_key = ?")
			.get("key:metadata-only") as { visibility: string };
		expect(mem.visibility).toBe("shared");
	});

	it("queues vector re-embed when a metadata-only update reactivates a deleted memory", () => {
		const sessionId = insertTestSession(db);
		const deletedAt = "2026-01-01T00:00:00Z";
		const info = db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, active, deleted_at, created_at, updated_at, import_key, rev, metadata_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				sessionId,
				"discovery",
				"Stable title",
				"stable body",
				0,
				deletedAt,
				deletedAt,
				deletedAt,
				"key:undelete",
				1,
				toJson({ clock_device_id: "dev-remote" }),
			);
		const memoryId = Number(info.lastInsertRowid);

		const op = makeReplicationOp({
			entity_id: "key:undelete",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Stable title",
				body_text: "stable body",
				active: 1,
				deleted_at: null,
				updated_at: "2026-01-02T00:00:00Z",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);
		expect(result.vectorWork.upsertMemoryIds).toEqual([memoryId]);
		expect(result.vectorWork.deleteMemoryIds).toEqual([]);

		const mem = db
			.prepare("SELECT active, deleted_at FROM memory_items WHERE import_key = ?")
			.get("key:undelete") as { active: number; deleted_at: string | null };
		expect(mem.active).toBe(1);
		expect(mem.deleted_at).toBeNull();
	});

	it("does not resurrect a tombstone when an upsert omits deleted_at but sets active=1", () => {
		const sessionId = insertTestSession(db);
		const deletedAt = "2026-01-01T00:00:00Z";
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, active, deleted_at, created_at, updated_at, import_key, rev, metadata_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			sessionId,
			"discovery",
			"Stable title",
			"stable body",
			0,
			deletedAt,
			deletedAt,
			deletedAt,
			"key:no-resurrect",
			1,
			toJson({ clock_device_id: "dev-remote" }),
		);

		// Newer upsert carrying active=1 but OMITTING deleted_at (has_deleted_at
		// is false). The tombstone must be preserved and the row must stay
		// inactive — a field-omitting upsert must not resurrect a deleted memory.
		const op = makeReplicationOp({
			entity_id: "key:no-resurrect",
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00Z",
			payload_json: toJson({
				kind: "discovery",
				title: "Changed title",
				body_text: "changed body",
				active: 1,
				updated_at: "2026-01-02T00:00:00Z",
			}),
		});

		const result = applyFromSender(db, [op], "dev-local");
		expect(result.applied).toBe(1);

		const mem = db
			.prepare("SELECT id, active, deleted_at FROM memory_items WHERE import_key = ?")
			.get("key:no-resurrect") as { id: number; active: number; deleted_at: string | null };
		expect(mem.active).toBe(0);
		expect(mem.deleted_at).toBe(deletedAt);
		// Stays tombstoned → embeddings must be queued for deletion, not upsert.
		expect(result.vectorWork.deleteMemoryIds).toContain(mem.id);
		expect(result.vectorWork.upsertMemoryIds).not.toContain(mem.id);
	});
});

// ---------------------------------------------------------------------------
// Bootstrap snapshot round-trip parity — ensures the snapshot page builder
// (loadMemorySnapshotPageForPeer) and applyBootstrapSnapshot agree on which
// fields survive a full snapshot transfer.  If you add a field to one side
// and not the other, this test will catch the drift.
// ---------------------------------------------------------------------------

function expectBootstrapDestinationFields(applied: Record<string, unknown>): void {
	expect(applied).toBeTruthy();
	expect(applied.session_project).toBe("bootstrap-project");
	expect(applied.kind).toBe("feature");
	expect(applied.title).toBe("Bootstrap Title");
	expect(applied.subtitle).toBe("BSub");
	expect(applied.body_text).toBe("Bootstrap body");
	expect(applied.confidence).toBe(0.9);
	expect(applied.actor_id).toBeNull();
	expect(applied.actor_display_name).toBeNull();
	expect(applied.visibility).toBe("shared");
	expect(applied.workspace_id).toBe("ws-bs");
	expect(applied.workspace_kind).toBe("shared");
	expect(applied.origin_device_id).toBe("device-bs-origin");
	expect(applied.origin_source).toBe("bootstrap-test");
	expect(applied.trust_state).toBe("trusted");
	expect(applied.narrative).toBe("Bootstrap narrative");
	expect(applied.user_prompt_id).toBe(99);
	expect(applied.prompt_number).toBe(3);
	expect(applied.tags_text).toBe("btag-a btag-b");
	expect(JSON.parse(applied.metadata_json as string)).toMatchObject({ bs_key: "bs_val" });
	expect(JSON.parse(applied.facts as string)).toEqual(["bs-fact"]);
	expect(JSON.parse(applied.concepts as string)).toEqual(["bs-concept"]);
	expect(JSON.parse(applied.files_read as string)).toEqual(["bs-file-r"]);
	expect(JSON.parse(applied.files_modified as string)).toEqual(["bs-file-w"]);
	expect(applied.scope_id).toBe("bootstrap-work");
}

/** Applies a snapshot as the device that wrote its memories sends it. */
async function applyOriginSnapshot(
	db: InstanceType<typeof Database>,
	items: SyncMemorySnapshotItem[],
	reset: SyncResetRequired,
) {
	const { applyBootstrapSnapshot } = await import("./sync-bootstrap.js");
	const origin = "device-bs-origin";
	const sender = pairedSnapshotSender(db, "dev-local", origin);
	return applyBootstrapSnapshot(db, origin, items, reset, undefined, sender);
}

describe("bootstrap snapshot round-trip parity", () => {
	let db: InstanceType<typeof Database>;
	let sessionId: number;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchemaWithPeers(db, ["target-peer"]);
		sessionId = insertTestSession(db);
		setSyncResetState(
			db,
			{ generation: 1, snapshot_id: "snap-bs", baseline_cursor: null },
			"bootstrap-work",
		);
	});

	afterEach(() => db.close());

	it("round-trips all fields through snapshot page → applyBootstrapSnapshot", async () => {
		const now = new Date().toISOString();

		// Set the session project
		db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("bootstrap-project", sessionId);

		// Insert a fully-populated shared memory
		db.prepare(`
			INSERT INTO memory_items (
				session_id, kind, title, subtitle, body_text, confidence,
				tags_text, active, created_at, updated_at, metadata_json,
				actor_id, actor_display_name, visibility, workspace_id,
				workspace_kind, origin_device_id, origin_source, trust_state,
				narrative, facts, concepts, files_read, files_modified,
				user_prompt_id, prompt_number, import_key, rev, scope_id
			) VALUES (
				?, 'feature', 'Bootstrap Title', 'BSub', 'Bootstrap body', 0.9,
				'btag-a btag-b', 1, ?, ?, '{"bs_key":"bs_val"}',
				'actor-bs', 'Bootstrap Actor', 'shared', 'ws-bs',
				'shared', 'device-bs-origin', 'bootstrap-test', 'trusted',
				'Bootstrap narrative', '["bs-fact"]', '["bs-concept"]', '["bs-file-r"]', '["bs-file-w"]',
				99, 3, 'bootstrap-roundtrip-key', 2, 'bootstrap-work'
			)
		`).run(sessionId, now, now);

		// Build a snapshot page from the source DB (simulates the serving side)
		const page = loadMemorySnapshotPageForPeer(db, {
			scopeId: "bootstrap-work",
			generation: 1,
			snapshotId: "snap-bs",
			baselineCursor: null,
			limit: 100,
		});

		expect(page.items.length).toBeGreaterThanOrEqual(1);
		const snapshotItem = page.items.find((i) => i.entity_id === "bootstrap-roundtrip-key");
		expect(snapshotItem).toBeTruthy();

		// Now apply the snapshot on a "target" DB (same DB after wiping source data)
		db.prepare("DELETE FROM memory_items").run();
		db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);

		const resetInfo = {
			scope_id: "bootstrap-work",
			generation: 1,
			snapshot_id: "snap-bs",
			baseline_cursor: null,
			retained_floor_cursor: null,
			reset_required: true as const,
			reason: "initial_bootstrap" as const,
		};

		const result = await applyOriginSnapshot(db, page.items, resetInfo);
		expect(result.ok).toBe(true);
		expect(result.applied).toBeGreaterThanOrEqual(1);

		// Verify every field round-tripped through the bootstrap pipeline
		const applied = db
			.prepare(
				"SELECT m.*, s.project as session_project FROM memory_items m JOIN sessions s ON s.id = m.session_id WHERE m.import_key = 'bootstrap-roundtrip-key'",
			)
			.get() as Record<string, unknown>;

		expectBootstrapDestinationFields(applied);
	});

	it("records a scoped cursor marker for empty scoped bootstrap snapshots", async () => {
		const { applyBootstrapSnapshot } = await import("./sync-bootstrap.js");
		const resetInfo = {
			scope_id: "empty-work",
			generation: 1,
			snapshot_id: "snap-empty",
			baseline_cursor: null,
			retained_floor_cursor: null,
			reset_required: true as const,
			reason: "initial_bootstrap" as const,
		};

		const result = applyEmptySnapshot(applyBootstrapSnapshot, db, resetInfo);

		expect(result.ok).toBe(true);
		expect(result.applied).toBe(0);
		const row = db
			.prepare(
				`SELECT last_applied_cursor, last_acked_cursor
				   FROM replication_cursors_v2
				  WHERE peer_device_id = ? AND scope_id = ?`,
			)
			.get("target-peer", "empty-work") as
			| { last_applied_cursor: string | null; last_acked_cursor: string | null }
			| undefined;
		expect(row).toEqual({
			last_applied_cursor: null,
			last_acked_cursor: SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
		});
	});

	it("clears stale scoped cursors before writing a null-baseline bootstrap marker", async () => {
		setReplicationCursor(
			db,
			"target-peer",
			{ lastApplied: "2026-01-01T00:00:00Z|stale-cursor", lastAcked: "old-ack" },
			"empty-work",
		);
		const { applyBootstrapSnapshot } = await import("./sync-bootstrap.js");
		const resetInfo = {
			scope_id: "empty-work",
			generation: 2,
			snapshot_id: "snap-empty-2",
			baseline_cursor: null,
			retained_floor_cursor: null,
			reset_required: true as const,
			reason: "initial_bootstrap" as const,
		};

		const result = applyEmptySnapshot(applyBootstrapSnapshot, db, resetInfo);

		expect(result.ok).toBe(true);
		const row = db
			.prepare(
				`SELECT last_applied_cursor, last_acked_cursor
				   FROM replication_cursors_v2
				  WHERE peer_device_id = ? AND scope_id = ?`,
			)
			.get("target-peer", "empty-work") as
			| { last_applied_cursor: string | null; last_acked_cursor: string | null }
			| undefined;
		expect(row).toEqual({
			last_applied_cursor: null,
			last_acked_cursor: SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
		});
	});

	it("clears scoped null-baseline bootstrap markers when a scoped reset is required", () => {
		setReplicationCursor(
			db,
			"target-peer",
			{ lastAcked: SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER },
			"empty-work",
		);

		clearReplicationCursorLastApplied(db, "target-peer", "empty-work");

		const row = db
			.prepare(
				`SELECT last_applied_cursor, last_acked_cursor
				   FROM replication_cursors_v2
				  WHERE peer_device_id = ? AND scope_id = ?`,
			)
			.get("target-peer", "empty-work") as
			| { last_applied_cursor: string | null; last_acked_cursor: string | null }
			| undefined;
		expect(row).toEqual({ last_applied_cursor: null, last_acked_cursor: null });
	});
});

describe("inbound scope rejection diagnostics", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	function insertRejection(
		peerDeviceId: string | null,
		reason: string,
		opts: {
			opId?: string;
			scopeId?: string | null;
			createdAt?: string;
			entityId?: string;
		} = {},
	): void {
		db.exec(`
			CREATE TABLE IF NOT EXISTS sync_scope_rejections (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				peer_device_id TEXT,
				op_id TEXT NOT NULL,
				entity_type TEXT NOT NULL,
				entity_id TEXT NOT NULL,
				scope_id TEXT,
				reason TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
		`);
		db.prepare(
			`INSERT INTO sync_scope_rejections(
				peer_device_id, op_id, entity_type, entity_id, scope_id, reason, created_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			peerDeviceId,
			opts.opId ?? `op-${Math.random().toString(36).slice(2, 8)}`,
			"memory_item",
			opts.entityId ?? "key:test",
			opts.scopeId ?? "acme-work",
			reason,
			opts.createdAt ?? "2026-01-02T00:00:00Z",
		);
	}

	it("returns an empty summary when the rejection log table does not exist", () => {
		expect(summarizeInboundScopeRejections(db)).toEqual([]);
		expect(listInboundScopeRejections(db)).toEqual([]);
	});

	it("groups rejection counts by peer and reason", () => {
		insertRejection("dev-remote-a", "missing_scope", { createdAt: "2026-01-02T00:00:00Z" });
		insertRejection("dev-remote-a", "missing_scope", { createdAt: "2026-01-02T00:00:01Z" });
		insertRejection("dev-remote-a", "stale_epoch", { createdAt: "2026-01-02T00:00:02Z" });
		insertRejection("dev-remote-b", "scope_mismatch", { createdAt: "2026-01-02T00:00:03Z" });

		const summaries = summarizeInboundScopeRejections(db);
		const byPeer = new Map(summaries.map((entry) => [entry.peer_device_id, entry]));

		expect(byPeer.get("dev-remote-a")).toEqual({
			peer_device_id: "dev-remote-a",
			total: 3,
			by_reason: { missing_scope: 2, stale_epoch: 1 },
			last_at: "2026-01-02T00:00:02Z",
		});
		expect(byPeer.get("dev-remote-b")).toEqual({
			peer_device_id: "dev-remote-b",
			total: 1,
			by_reason: { scope_mismatch: 1 },
			last_at: "2026-01-02T00:00:03Z",
		});
	});

	it("filters rejections by peer and time window", () => {
		insertRejection("dev-remote-a", "missing_scope", { createdAt: "2026-01-01T00:00:00Z" });
		insertRejection("dev-remote-a", "stale_epoch", { createdAt: "2026-01-03T00:00:00Z" });
		insertRejection("dev-remote-b", "stale_epoch", { createdAt: "2026-01-03T00:00:00Z" });

		const recent = summarizeInboundScopeRejections(db, {
			sinceIso: "2026-01-02T00:00:00Z",
			peerDeviceId: "dev-remote-a",
		});
		expect(recent).toEqual([
			{
				peer_device_id: "dev-remote-a",
				total: 1,
				by_reason: { stale_epoch: 1 },
				last_at: "2026-01-03T00:00:00Z",
			},
		]);
	});

	it("lists rejection records newest-first without exposing payloads", () => {
		insertRejection("dev-remote", "missing_scope", {
			opId: "op-old",
			scopeId: null,
			createdAt: "2026-01-02T00:00:00Z",
		});
		insertRejection("dev-remote", "stale_epoch", {
			opId: "op-new",
			scopeId: "acme-work",
			createdAt: "2026-01-03T00:00:00Z",
		});

		const records = listInboundScopeRejections(db, { peerDeviceId: "dev-remote", limit: 10 });
		expect(records.map((r) => r.op_id)).toEqual(["op-new", "op-old"]);
		for (const record of records) {
			expect(record).not.toHaveProperty("payload_json");
			expect(record.peer_device_id).toBe("dev-remote");
		}
	});

	it("clamps the list limit to a sensible maximum", () => {
		// Exceed the cap so an uncapped query cannot pass.
		for (let i = 0; i < 501; i++) {
			insertRejection("dev-remote", "missing_scope", {
				opId: `op-${i}`,
				createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, i)).toISOString(),
			});
		}
		// Act and assert: ordinary limits, the lower bound, and the hard cap.
		expect(listInboundScopeRejections(db, { limit: 3 })).toHaveLength(3);
		expect(listInboundScopeRejections(db, { limit: 0 })).toHaveLength(1);
		expect(listInboundScopeRejections(db, { limit: 10_000 })).toHaveLength(500);
	});
});

describe("inbound op types this version does not know", () => {
	it("are not recorded, so a later supported op with that id applies", () => {
		// Arrange: a peer sends an op type this version cannot apply, under a chosen op id.
		const db = new Database(":memory:");
		try {
			initTestSchemaWithPeers(db, ["dev-remote"]);
			const op = (opType: string): ReplicationOp => ({
				op_id: "future-op-id",
				entity_type: "memory_item",
				entity_id: "key:future-1",
				op_type: opType,
				payload_json: toJson({ kind: "discovery", title: "Remote memory", body_text: "Body" }),
				clock_rev: 1,
				clock_updated_at: "2026-01-01T00:00:00Z",
				clock_device_id: "dev-remote",
				device_id: "dev-remote",
				created_at: "2026-01-01T00:00:00Z",
				scope_id: null,
			});

			// Act
			const skipped = applyFromSender(db, [op("future_op_type")], "dev-local");
			const supported = applyFromSender(db, [op("upsert")], "dev-local");

			// Assert: the unknown op wrote nothing and left no record marking the id applied.
			expect(skipped).toMatchObject({ applied: 0, skipped: 1 });
			expect(supported).toMatchObject({ applied: 1, skipped: 0 });
			expect(
				db.prepare("SELECT op_type FROM replication_ops WHERE op_id = 'future-op-id'").all(),
			).toEqual([{ op_type: "upsert" }]);
		} finally {
			db.close();
		}
	});
});

describe("sessions for received memories", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchemaWithPeers(db, ["dev-remote", "dev-other"]);
	});

	afterEach(() => {
		db.close();
	});

	/** A memory written in session `sessionId` on `deviceId`, as its op carries it. */
	function received(
		key: string,
		input: { deviceId?: string; sessionId?: number | null; project?: string } = {},
	): ReplicationOp {
		const deviceId = input.deviceId ?? "dev-remote";
		return {
			op_id: `op-${key}`,
			entity_type: "memory_item",
			entity_id: `key:${key}`,
			op_type: "upsert",
			payload_json: toJson({
				session_id: input.sessionId === undefined ? 7 : input.sessionId,
				kind: "discovery",
				title: key,
				body_text: "body",
				visibility: "shared",
				project: input.project ?? "api",
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
			}),
			clock_rev: 1,
			clock_updated_at: "2026-01-01T00:00:00Z",
			clock_device_id: deviceId,
			device_id: deviceId,
			created_at: "2026-01-01T00:00:00Z",
			scope_id: null,
		};
	}

	const sessionOf = (key: string) =>
		db
			.prepare("SELECT session_id FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(`key:${key}`);

	it("files memories from one session on the authoring device under one local session", () => {
		applyFromSender(db, [received("a"), received("b")], "dev-local");
		// A later pass brings another memory from the same session.
		applyFromSender(db, [received("c")], "dev-local");

		expect(sessionOf("b")).toBe(sessionOf("a"));
		expect(sessionOf("c")).toBe(sessionOf("a"));
		expect(db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(1);
	});

	it("keeps memories from different sessions, devices or Projects apart", () => {
		applyFromSender(
			db,
			[
				received("a"),
				received("other-session", { sessionId: 8 }),
				received("other-device", { deviceId: "dev-other" }),
				received("other-project", { project: "web" }),
			],
			"dev-local",
		);

		const sessions = ["a", "other-session", "other-device", "other-project"].map(sessionOf);
		expect(new Set(sessions).size).toBe(4);
	});

	it("revives a received memory whose dedup key an active memory of its session holds", () => {
		const sameTitle = (key: string, rev: number, extra: Record<string, unknown>) => {
			const op = received(key);
			const payload = JSON.parse(op.payload_json) as Record<string, unknown>;
			return {
				...op,
				op_id: `op-${key}-${rev}`,
				clock_rev: rev,
				clock_updated_at: `2026-01-0${rev}T00:00:00Z`,
				payload_json: toJson({
					...payload,
					title: "Same title",
					workspace_id: "shared:default",
					workspace_kind: "shared",
					...extra,
				}),
			};
		};
		applyFromSender(
			db,
			[sameTitle("a", 1, {}), sameTitle("b", 1, { active: 0, deleted_at: "2026-01-01T00:00:00Z" })],
			"dev-local",
		);
		// The dedup job keys both rows, the inactive one without a conflict check.
		backfillMemoryDedupKeys(db);

		const revived = applyFromSender(
			db,
			[sameTitle("b", 2, { active: 1, deleted_at: null })],
			"dev-local",
		);

		expect(revived.errors).toEqual([]);
		expect(
			db.prepare("SELECT active FROM memory_items WHERE import_key = 'key:b'").pluck().get(),
		).toBe(1);
	});

	it("stops filing into a session that was moved to another Project", () => {
		applyFromSender(db, [received("a")], "dev-local");
		db.prepare("UPDATE sessions SET project = 'web'").run();

		applyFromSender(db, [received("b")], "dev-local");

		expect(sessionOf("b")).not.toBe(sessionOf("a"));
	});

	it("gives each memory its own session when the op names no session", () => {
		applyFromSender(
			db,
			[received("a", { sessionId: null }), received("b", { sessionId: null })],
			"dev-local",
		);

		expect(sessionOf("a")).not.toBe(sessionOf("b"));
	});
});
