import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isMemoryScopeRetired, recordMemoryScopeRetirement } from "./memory-scope-retirement.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	loadReplicationOpsForPeer,
	recordReplicationOp,
	recordScopeReassignment,
} from "./sync-replication.js";
import {
	initTestSchema,
	insertTestMemoryForOp,
	insertTestPeer,
	pairedSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

let db: InstanceType<typeof Database>;
let memoryId: number;
const now = "2026-09-21T12:00:00.000Z";
const qualified = "memory-source-v1:c291cmNl:00000000-0000-4000-8000-000000000001";
const retirement = { entityId: qualified, sourceDeviceId: "source", retiredScopeId: "old" };

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'fixture')")
		.run(now);
	memoryId = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, import_key, origin_device_id, rev, visibility, scope_id)
		VALUES (?, 'discovery', 'Fixture', 'Fixture body', 0.5, '', 1, ?, ?, '{}', ?, 'source', 100, 'shared', 'old')`)
			.run(session.lastInsertRowid, now, now, qualified).lastInsertRowid,
	);
});
afterEach(() => db.close());

it.each([false, true])(
	"rejects ambiguous history-scoped operations without writes (membership validation %s)",
	(validate) => {
		const original = queued();
		const sender = pairedSender(db, "source");
		db.transaction(() => retire())();
		db.prepare("DELETE FROM replication_ops").run();
		const payload = JSON.parse(original.payload_json ?? "{}");
		const cases = [
			{ scope: null, payload: { ...payload, scope_id: null } },
			{ scope: "", payload: { ...payload, scope_id: "" } },
			{ scope: "  ", payload: { ...payload, scope_id: "new" } },
			{ scope: "new", payload: { ...payload, scope_id: "old" } },
			{
				scope: "new",
				payload: { ...payload, scope_id: "new", metadata_json: { scope_id: "old" } },
			},
		];
		for (const erased of [false, true]) {
			if (erased) db.prepare("DELETE FROM memory_items").run();
			for (const opType of ["upsert", "delete"]) {
				for (const test of cases) {
					const op = {
						...original,
						op_id: "ambiguous",
						scope_id: test.scope,
						op_type: opType,
						clock_rev: 99999,
						payload_json: JSON.stringify(test.payload),
					};
					const before = stored();
					const result = applyReplicationOps(db, [op], "receiver", undefined, {
						...sender,
						inboundScopeValidation: { enabled: validate, peerDeviceId: "source" },
					});
					expect(result).toMatchObject({
						applied: 0,
						skipped: 1,
						rejected: 0,
						conflicts: 0,
						errors: [],
					});
					expect(stored()).toEqual(before);
					const filtered = filterReplicationOpsForSyncWithStatus(db, [op], "peer", {
						applyScopeFilter: false,
						supportsReassignScope: true,
					});
					expect(filtered[0]).toEqual([]);
					expect(filtered[2]?.skipped_count).toBe(1);
				}
			}
			for (const scope of [null, ""]) {
				const before = stored();
				const result = applyReplicationOps(
					db,
					[
						{
							...original,
							op_id: "payload-free-delete",
							op_type: "delete",
							scope_id: scope,
							clock_rev: 99999,
							payload_json: null,
						},
					],
					"receiver",
					undefined,
					sender,
				);
				expect(result.skipped).toBe(1);
				expect(stored()).toEqual(before);
			}
		}
	},
);

it("preserves unrelated unscoped legacy apply and valid destination mutations", async () => {
	const original = queued();
	db.transaction(() => retire())();
	db.prepare("DELETE FROM replication_ops").run();
	const payload = JSON.parse(original.payload_json ?? "{}");
	const legacy = {
		...original,
		op_id: "legacy-unrelated",
		entity_id: "legacy-unrelated",
		scope_id: null,
		clock_rev: 99999,
		payload_json: JSON.stringify({ ...payload, import_key: "legacy-unrelated", scope_id: null }),
	};
	expect(
		applyReplicationOps(db, [legacy], "receiver", undefined, pairedSender(db, "source")).applied,
	).toBe(1);
	grantScope("new", ["source", "receiver"]);
	await pairSourceWithProvenScopes();
	const destination = {
		...original,
		op_id: "destination",
		scope_id: "new",
		clock_rev: 99999,
		payload_json: JSON.stringify({
			...payload,
			scope_id: "new",
			metadata_json: { scope_id: "new" },
		}),
	};
	expect(
		applyReplicationOps(db, [destination], "receiver", undefined, {
			...pairedSender(db, "source"),
			inboundScopeValidation: { enabled: true, peerDeviceId: "source" },
		}).applied,
	).toBe(1);
	expect(
		db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").pluck().get(qualified),
	).toBe("new");
});

it("checks reassignment sides and cleanup targets without denying a valid destination side", async () => {
	grantScope("old", ["source", "receiver"]);
	grantScope("new", ["source", "receiver"]);
	await pairSourceWithProvenScopes();
	db.prepare("UPDATE memory_items SET metadata_json = ?").run(JSON.stringify({ scope_id: "old" }));
	db.transaction(() => {
		retire();
		recordScopeReassignment(db, {
			operationId: "guarded-move",
			memoryId,
			oldScopeId: "old",
			newScopeId: "new",
			deviceId: "source",
			createdAt: now,
		});
	})();
	const destination = db
		.prepare("SELECT * FROM replication_ops WHERE scope_id = 'new'")
		.get() as ReplicationOp;
	const payload = JSON.parse(destination.payload_json ?? "{}");
	expect(payload.metadata_json.scope_id).toBe("new");
	// The source sends the destination side while it stores the memory in "new".
	expect(
		filterReplicationOpsForSyncWithStatus(db, [destination], "receiver", {
			supportsReassignScope: true,
			localDeviceId: "source",
		})[0],
	).toHaveLength(1);
	// The same database then plays the receiver, which holds no copy yet.
	db.prepare("DELETE FROM memory_items").run();
	db.prepare("DELETE FROM replication_ops").run();
	const invalid = [
		{ ...destination, scope_id: null },
		{ ...destination, scope_id: "" },
		{ ...destination, payload_json: JSON.stringify({ ...payload, side: "old" }) },
		{
			...destination,
			payload_json: JSON.stringify({ ...payload, metadata_json: { scope_id: "old" } }),
		},
		{
			...destination,
			op_type: "access_cleanup",
			scope_id: "local-default",
			payload_json: JSON.stringify({ cleanup_scope_id: "old" }),
		},
		{
			...destination,
			op_type: "access_cleanup",
			scope_id: "new",
			payload_json: JSON.stringify({ cleanup_scope_id: "different" }),
		},
	];
	const sender = pairedSender(db, "source");
	for (const op of invalid) {
		const before = stored();
		expect(applyReplicationOps(db, [op], "receiver", undefined, sender).skipped).toBe(1);
		expect(stored()).toEqual(before);
		expect(
			filterReplicationOpsForSyncWithStatus(db, [op], "receiver", {
				applyScopeFilter: false,
				supportsReassignScope: true,
			})[0],
		).toEqual([]);
	}
	expect(
		applyReplicationOps(db, [destination], "receiver", undefined, {
			...pairedSender(db, "source"),
			inboundScopeValidation: { enabled: true, peerDeviceId: "source" },
		}).applied,
	).toBe(1);
});

/** Every table except the ones that count what each device sent. */
function stored(): Record<string, unknown[]> {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sync_transfer_%'",
		)
		.pluck()
		.all() as string[];
	return Object.fromEntries(
		tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
	);
}

function retire(input = retirement, sender = "source") {
	recordMemoryScopeRetirement(db, input, { authenticatedSourceDeviceId: sender, now });
}
function queued(): ReplicationOp {
	recordReplicationOp(db, {
		memoryId,
		deviceId: "source",
		opType: "upsert",
		scopeId: "old",
		createdAt: now,
	});
	return db.prepare("SELECT * FROM replication_ops LIMIT 1").get() as ReplicationOp;
}

function grantScope(scopeId: string, devices: string[]) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'user', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		now,
		now,
	);
	for (const device of devices) {
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, device, now);
	}
}

/** The sender's pairing, and retained proofs for the granted scopes from a trusted refresh. */
async function pairSourceWithProvenScopes() {
	insertTestPeer(db, "source");
	await refreshTestScopeRows(db);
}

it("does not transfer old recipients to the destination or suppress unrelated old-scope content", () => {
	grantScope("old", ["source", "old-only"]);
	grantScope("new", ["source", "destination-only"]);
	const old = queued();
	const options = { localDeviceId: "source", supportsReassignScope: true };
	expect(filterReplicationOpsForSyncWithStatus(db, [old], "old-only", options)[0]).toHaveLength(1);
	db.transaction(() => {
		retire();
		recordScopeReassignment(db, {
			operationId: "recipient-move",
			memoryId,
			oldScopeId: "old",
			newScopeId: "new",
			deviceId: "source",
			createdAt: now,
		});
	})();
	const ops = db
		.prepare("SELECT * FROM replication_ops ORDER BY created_at, op_id")
		.all() as ReplicationOp[];
	expect(filterReplicationOpsForSyncWithStatus(db, ops, "old-only", options)[0]).toEqual([]);
	const destinationOps = filterReplicationOpsForSyncWithStatus(
		db,
		ops,
		"destination-only",
		options,
	)[0];
	expect(destinationOps).toHaveLength(1);
	expect(destinationOps[0]?.scope_id).toBe("new");
	const unrelated = { ...old, op_id: "unrelated-op", entity_id: "unrelated" };
	insertTestMemoryForOp(db, unrelated);
	expect(
		filterReplicationOpsForSyncWithStatus(db, [unrelated], "old-only", options)[0],
	).toHaveLength(1);
});

it("rejects the original peer-overwritten-origin attack on an unverified historical UUID", () => {
	db.prepare("UPDATE memory_items SET import_key = 'historical-uuid'").run();
	const original = queued();
	const payload = JSON.parse(original.payload_json ?? "{}");
	payload.origin_device_id = "attacker";
	const forged = {
		...original,
		op_id: "forged-origin",
		device_id: "attacker",
		clock_device_id: "attacker",
		clock_rev: 101,
		payload_json: JSON.stringify(payload),
	};
	const sender = pairedSender(db, "attacker");
	const result = applyReplicationOps(db, [forged], "receiver", undefined, sender);
	expect(result).toMatchObject({ applied: 0, refused: 1 });
	const origin = db.prepare("SELECT origin_device_id FROM memory_items").pluck();
	// Such a change is refused, but older stores can hold an origin that one relabeled.
	expect(origin.get()).toBe("source");
	db.prepare("UPDATE memory_items SET origin_device_id = 'attacker'").run();
	expect(origin.get()).toBe("attacker");
	expect(() =>
		db.transaction(() =>
			retire(
				{ ...retirement, entityId: "historical-uuid", sourceDeviceId: "attacker" },
				"attacker",
			),
		)(),
	).toThrow("memory_source_verification_required");
	expect(getVerifiedMemorySource(db, "historical-uuid")).toBeNull();
	expect(isMemoryScopeRetired(db, "historical-uuid", "old")).toBe(false);
});

it("accepts a source-authenticated absent qualified tombstone but never a forged namespace or sender", () => {
	db.prepare("DELETE FROM memory_items").run();
	expect(() => retire()).toThrow("memory_retirement_transaction_required");
	expect(() => db.transaction(() => retire(retirement, "attacker"))()).toThrow(
		"memory_retirement_sender_mismatch",
	);
	expect(() =>
		db.transaction(() => retire({ ...retirement, sourceDeviceId: "attacker" }, "attacker"))(),
	).toThrow("memory_source_sender_mismatch");
	expect(() =>
		db.transaction(() => retire({ ...retirement, entityId: "absent-historical-uuid" }))(),
	).toThrow("memory_source_verification_required");
	db.transaction(() => retire())();
	expect(isMemoryScopeRetired(db, qualified, "old")).toBe(true);
	expect(getVerifiedMemorySource(db, qualified)?.sourceDeviceId).toBe("source");
});

it("retains immutable payload-free fences through erase, compaction, restart and duplicate replay", () => {
	queued();
	db.transaction(() => retire())();
	db.prepare("DELETE FROM memory_items").run();
	db.prepare("DELETE FROM replication_ops").run();
	const bytes = db.serialize();
	db.close();
	db = new Database(bytes);
	db.transaction(() => retire())();
	expect(db.prepare("SELECT * FROM memory_scope_retirements").all()).toEqual([
		{ entity_id: qualified, source_device_id: "source", retired_scope_id: "old", retired_at: now },
	]);
	for (const sql of [
		"DELETE FROM memory_scope_retirements",
		"UPDATE memory_scope_retirements SET source_device_id = 'attacker'",
		"INSERT OR REPLACE INTO memory_scope_retirements SELECT * FROM memory_scope_retirements",
	]) {
		expect(() => db.exec(sql)).toThrow("memory_retirement_immutable");
	}
});

it("filters every queued old-content operation before payload parsing even with scope filtering disabled", () => {
	const old = queued();
	db.transaction(() => retire())();
	for (const opType of ["upsert", "delete", "reassign_scope", "access_cleanup"]) {
		const [ops, cursor, status] = filterReplicationOpsForSyncWithStatus(
			db,
			[{ ...old, op_type: opType }],
			"old-only",
			{ applyScopeFilter: false, supportsReassignScope: true },
		);
		expect(ops).toEqual([]);
		expect(cursor).not.toBeNull();
		expect(status?.skipped_count).toBe(1);
	}
	const unrelated = { ...old, entity_id: "unrelated" };
	expect(
		filterReplicationOpsForSyncWithStatus(db, [unrelated], "old-only", {
			applyScopeFilter: false,
		})[0],
	).toHaveLength(1);
});

it("filters retired content at the peer operation loader without adding destination grants", () => {
	queued();
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at)
		VALUES ('old', 'Old', 'project', 'local', 0, 'active', ?, ?)`).run(now, now);
	const boundary = getSyncResetState(db, "old");
	const options = {
		since: null,
		deviceId: "source",
		scopeId: "old",
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
	};
	const before = loadReplicationOpsForPeer(db, options);
	expect(before.reset_required).toBe(false);
	if (before.reset_required) throw new Error("unexpected reset");
	expect(before.ops).toHaveLength(1);
	db.transaction(() => retire())();
	const after = loadReplicationOpsForPeer(db, options);
	expect(after.reset_required).toBe(false);
	if (after.reset_required) throw new Error("unexpected reset");
	expect(after.ops).toEqual([]);
	expect(after.nextCursor).toBe(before.nextCursor);
	expect(db.prepare("SELECT COUNT(*) FROM scope_memberships").pluck().get()).toBe(0);
});

it("rejects retired-scope replay before clocks and prevents resurrection after row deletion", () => {
	const old = queued();
	const sender = pairedSender(db, "source");
	db.transaction(() => retire())();
	db.prepare("DELETE FROM replication_ops").run();
	for (const opType of ["upsert", "delete", "reassign_scope"]) {
		expect(
			applyReplicationOps(
				db,
				[
					{
						...old,
						op_id: `replay-${opType}`,
						op_type: opType,
						clock_rev: 99999,
						device_id: "attacker",
					},
				],
				"receiver",
				undefined,
				sender,
			).skipped,
		).toBe(1);
	}
	expect(db.prepare("SELECT scope_id, active FROM memory_items").get()).toEqual({
		scope_id: "old",
		active: 1,
	});
	db.prepare("DELETE FROM memory_items").run();
	expect(
		applyReplicationOps(db, [{ ...old, clock_rev: 99999 }], "receiver", undefined, sender).skipped,
	).toBe(1);
	expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
});

it("replays a completed move without writes after its destination is retired by an onward move", () => {
	const request = {
		operationId: "first-move",
		memoryId,
		oldScopeId: "old",
		newScopeId: "middle",
		deviceId: "source",
		createdAt: now,
	};
	const completed = recordScopeReassignment(db, request);
	db.transaction(() => {
		recordScopeReassignment(db, {
			...request,
			operationId: "onward-move",
			oldScopeId: "middle",
			newScopeId: "final",
		});
		recordMemoryScopeRetirement(
			db,
			{
				...retirement,
				retiredScopeId: "middle",
			},
			{ authenticatedSourceDeviceId: "source", now },
		);
	})();
	const before = stored();
	const changes = db.prepare("SELECT total_changes()").pluck().get();
	expect(recordScopeReassignment(db, request)).toEqual(completed);
	expect(() => recordScopeReassignment(db, { ...request, newScopeId: "different" })).toThrow(
		"reassign_old_scope_mismatch",
	);
	expect(() =>
		recordScopeReassignment(db, {
			...request,
			operationId: "new-move",
			oldScopeId: "final",
		}),
	).toThrow("memory_scope_retired");
	expect(db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(memoryId)).toBe(
		"final",
	);
	expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
	expect(stored()).toEqual(before);
});

it.each(["missing", "revision mismatch"])(
	"rejects a %s replay side even when the destination is retired",
	(inconsistency) => {
		const request = {
			operationId: "move",
			memoryId,
			oldScopeId: "old",
			newScopeId: "middle",
			deviceId: "source",
			createdAt: now,
		};
		const completed = recordScopeReassignment(db, request);
		db.transaction(() => {
			recordScopeReassignment(db, {
				...request,
				operationId: "onward",
				oldScopeId: "middle",
				newScopeId: "final",
			});
			recordMemoryScopeRetirement(
				db,
				{ ...retirement, retiredScopeId: "middle" },
				{ authenticatedSourceDeviceId: "source", now },
			);
		})();
		if (inconsistency === "missing") {
			db.prepare("DELETE FROM replication_ops WHERE op_id = ?").run(completed.newOpId);
		} else {
			db.prepare("UPDATE replication_ops SET clock_rev = clock_rev + 1 WHERE op_id = ?").run(
				completed.newOpId,
			);
		}
		const before = stored();
		expect(() => recordScopeReassignment(db, request)).toThrow("reassign_replay_conflict");
		expect(stored()).toEqual(before);
	},
);

it("rolls back bindings and fences with a failed move and prohibits reassignment into a retired scope", () => {
	expect(() =>
		db.transaction(() => {
			retire();
			throw new Error("move_failed");
		})(),
	).toThrow("move_failed");
	expect(isMemoryScopeRetired(db, qualified, "old")).toBe(false);
	expect(getVerifiedMemorySource(db, qualified)).toBeNull();
	db.transaction(() => {
		retire();
		recordScopeReassignment(db, {
			operationId: "move",
			memoryId,
			oldScopeId: "old",
			newScopeId: "new",
			deviceId: "source",
			createdAt: now,
		});
	})();
	expect(() =>
		recordScopeReassignment(db, {
			operationId: "return",
			memoryId,
			oldScopeId: "new",
			newScopeId: "old",
			deviceId: "source",
			createdAt: now,
		}),
	).toThrow("memory_scope_retired");
	expect(isMemoryScopeRetired(db, qualified, "new")).toBe(false);
});
