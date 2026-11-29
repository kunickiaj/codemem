import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opCopyId, recordOpCopy } from "./memory-copy-provenance.js";
import { backfillScopeIds } from "./scope-backfill.js";
import {
	bulkPruneReplicationOpsByAgeCutoff,
	getSyncResetState,
	insertBackfillReplicationOp,
	loadReplicationOpsSince,
	pruneReplicationOps,
	recordAccessCleanupOp,
	recordReplicationOp,
	recordScopeReassignment,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import type { MemoryItemRow } from "./types.js";

/*
 * A reader pages a device's ops in (created_at, op_id) order and continues after the last op it
 * received. Each test lets a reader page to the end, writes an op the way a late commit would
 * look on main, and checks that the reader's next page has it.
 */

const DEVICE = "device-a";
const NOW = "2026-11-27T12:00:00.000Z";

let directory: string;
let db: InstanceType<typeof Database>;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-op-stamp-"));
	db = new Database(join(directory, "mem.sqlite"));
	db.pragma("journal_mode = WAL");
	initTestSchema(db);
});

afterEach(() => {
	vi.useRealTimers();
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function insertMemory(importKey: string, scopeId = "scope-a"): number {
	return Number(
		db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				 visibility, active, metadata_json, import_key, scope_id, rev, origin_device_id)
				 VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', 1, '{}', ?, ?, 1, ?)`,
			)
			.run(insertTestSession(db), NOW, NOW, importKey, scopeId, DEVICE).lastInsertRowid,
	);
}

/** Pages every op the device serves after `cursor`, a few at a time, as a peer would. */
function pageFrom(cursor: string | null): { opIds: string[]; cursor: string | null } {
	const opIds: string[] = [];
	let position = cursor;
	for (;;) {
		const [ops, next] = loadReplicationOpsSince(db, position, 2, DEVICE);
		opIds.push(...ops.map((op) => op.op_id));
		if (!next || ops.length === 0) return { opIds, cursor: position };
		position = next;
	}
}

function newestOp(): { created_at: string; op_id: string } {
	return db
		.prepare("SELECT created_at, op_id FROM replication_ops ORDER BY created_at DESC, op_id DESC")
		.get() as { created_at: string; op_id: string };
}

function earlier(iso: string, ms: number): string {
	return new Date(Date.parse(iso) - ms).toISOString();
}

/** A reader has received every op so far. Returns where it continues from. */
function readerCaughtUp(): string | null {
	recordReplicationOp(db, { memoryId: insertMemory("first"), opType: "upsert", deviceId: DEVICE });
	return pageFrom(null).cursor;
}

describe("an op recorded for a memory reaches a reader that paged past the newest op", () => {
	it("when it lands in the same millisecond with an op ID that sorts lower", () => {
		const cursor = readerCaughtUp();
		const memoryId = insertMemory("late");

		recordReplicationOp(db, {
			memoryId,
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: newestOp().created_at,
			opId: "0-late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["0-late"]);
	});

	it("when its writer read the clock before another write committed", () => {
		const cursor = readerCaughtUp();

		recordReplicationOp(db, {
			memoryId: insertMemory("late"),
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: earlier(newestOp().created_at, 5_000),
			opId: "late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["late"]);
	});

	it("when the clock stepped back", () => {
		const cursor = readerCaughtUp();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(Date.parse(newestOp().created_at) - 3_600_000));

		recordReplicationOp(db, {
			memoryId: insertMemory("late"),
			opType: "upsert",
			deviceId: DEVICE,
			opId: "late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["late"]);
	});

	it("when every op of this device was pruned and the clock is behind the floor", () => {
		const cursor = readerCaughtUp();
		const pruned = newestOp();
		db.prepare("DELETE FROM replication_ops").run();
		setSyncResetState(db, { retained_floor_cursor: `${pruned.created_at}|${pruned.op_id}` });

		recordReplicationOp(db, {
			memoryId: insertMemory("late"),
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: earlier(pruned.created_at, 5_000),
			opId: "late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["late"]);
	});

	it.each([
		["by age", (scopeId: string) => pruneReplicationOps(db, { maxAgeDays: 30, scopeId })],
		[
			"in bulk",
			(scopeId: string) => bulkPruneReplicationOpsByAgeCutoff(db, 30, undefined, scopeId),
		],
	])("after pruning %s moved the floor back to an older op received later", (_how, prune) => {
		const day = 86_400_000;
		const prunedAt = new Date(Date.now() - 60 * day).toISOString();
		// A peer reads this device's op, and pruning then removes it.
		recordReplicationOp(db, {
			memoryId: insertMemory("read"),
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: prunedAt,
			opId: "read",
		});
		const cursor = pageFrom(null).cursor;
		prune("scope-a");
		// An older op arrives from another device and is pruned in turn.
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
			 clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES ('older', 'memory_item', 'older', 'upsert', '{}', 1, ?, 'device-b', 'device-b', ?, 'scope-a')`,
		).run(NOW, earlier(prunedAt, 2 * day));
		prune("scope-a");
		expect(getSyncResetState(db, "scope-a").retained_floor_cursor).toBe(`${prunedAt}|read`);

		// The clock is now behind the op the peer read, but ahead of the received one.
		recordReplicationOp(db, {
			memoryId: insertMemory("late"),
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: earlier(prunedAt, day),
			opId: "late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["late"]);
	});

	it("on a store without the status index, which reads its newest ops back instead", () => {
		db.exec("DROP INDEX idx_replication_ops_type_device_created");
		const cursor = readerCaughtUp();

		recordReplicationOp(db, {
			memoryId: insertMemory("late"),
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: newestOp().created_at,
			opId: "0-late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["0-late"]);
	});

	it("after an op stored with a timestamp without milliseconds", () => {
		const memoryId = insertMemory("first");
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
			 clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES ('old', 'memory_item', 'first', 'upsert', '{}', 1, ?, ?, ?, '2026-11-27T12:00:00Z', 'scope-a')`,
		).run(NOW, DEVICE, DEVICE);
		const cursor = pageFrom(null).cursor;

		recordReplicationOp(db, {
			memoryId,
			opType: "upsert",
			deviceId: DEVICE,
			createdAt: NOW,
			opId: "late",
		});

		expect(pageFrom(cursor).opIds).toEqual(["late"]);
	});
});

describe("every way this device writes an op keeps it after the newest one", () => {
	it("moving a memory to another scope", () => {
		const cursor = readerCaughtUp();
		const memoryId = insertMemory("moved", "source");

		const { oldOpId, newOpId } = recordScopeReassignment(db, {
			operationId: "move",
			memoryId,
			oldScopeId: "source",
			newScopeId: "managed",
			deviceId: DEVICE,
			createdAt: earlier(newestOp().created_at, 5_000),
		});

		expect(pageFrom(cursor).opIds).toEqual([oldOpId, newOpId]);
	});

	it("cleaning up access to a scope", () => {
		const cursor = readerCaughtUp();

		const opId = recordAccessCleanupOp(db, {
			importKey: "first",
			deviceId: DEVICE,
			cleanupScopeId: "scope-a",
			clockRev: 2,
			clockUpdatedAt: NOW,
			createdAt: earlier(newestOp().created_at, 5_000),
		});

		expect(pageFrom(cursor).opIds).toEqual([opId]);
	});

	it("backfilling the op a memory lacks", () => {
		const cursor = readerCaughtUp();
		const memoryId = insertMemory("backfilled");
		const row = db
			.prepare("SELECT * FROM memory_items WHERE id = ?")
			.get(memoryId) as MemoryItemRow;

		insertBackfillReplicationOp(db, row, DEVICE, earlier(newestOp().created_at, 5_000));

		expect(pageFrom(cursor).opIds).toEqual(["backfill:memory_item:backfilled:1:upsert"]);
	});
});

describe("placing an unscoped op in a scope", () => {
	/** An op recorded before ops named a scope, which the backfill later places in one. */
	function unscopedOp(
		opId: string,
		memoryKey: string,
		device: string,
		createdAt: string,
		opType: "delete" | "upsert" = "delete",
	) {
		db.prepare(
			`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
			 clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			 VALUES (?, 'memory_item', ?, ?, ?, 1, ?, ?, ?, ?, NULL)`,
		).run(
			opId,
			memoryKey,
			opType,
			opType === "upsert" ? "{}" : null,
			NOW,
			device,
			device,
			createdAt,
		);
	}

	function thisDevice() {
		db.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'key', 'fp', ?)",
		).run(DEVICE, NOW);
	}

	it("sends an update again under the stored copy the original op was built from", () => {
		thisDevice();
		const memoryId = insertMemory("updated", "scope-x");
		unscopedOp("update", "updated", DEVICE, earlier(NOW, 60_000), "upsert");
		recordOpCopy(db, "update", memoryId);

		backfillScopeIds(db);

		expect(opCopyId(db, "rescoped:update")).toBe(opCopyId(db, "update"));
		expect(opCopyId(db, "update")).not.toBeNull();
	});

	it("sends this device's deletion again to a peer that already read past where it lands", () => {
		thisDevice();
		const memoryId = insertMemory("deleted", "scope-x");
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE id = ?").run(
			NOW,
			memoryId,
		);
		insertMemory("from-peer", "scope-x");
		unscopedOp("deletion", "deleted", DEVICE, earlier(NOW, 60_000));
		unscopedOp("peer-deletion", "from-peer", "device-b", earlier(NOW, 60_000));
		// The peer reads the scope's stream up to a newer op of this device.
		recordReplicationOp(db, {
			memoryId: insertMemory("newer", "scope-x"),
			opType: "upsert",
			deviceId: DEVICE,
			opId: "newer",
		});
		const [read] = loadReplicationOpsSince(db, null, 10, DEVICE, "scope-x");
		const cursor = `${read.at(-1)?.created_at}|${read.at(-1)?.op_id}`;

		backfillScopeIds(db);

		const [after] = loadReplicationOpsSince(db, cursor, 10, DEVICE, "scope-x");
		expect(after.map((op) => [op.op_id, op.op_type, op.clock_rev])).toEqual([
			["rescoped:deletion", "delete", 1],
		]);
		expect(
			db
				.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_id LIKE 'rescoped:%'")
				.pluck()
				.get(),
		).toBe(1);
	});
});

describe("the memory's conflict clock", () => {
	it("stays on the time the write asked for when the op's place in the stream moves later", () => {
		readerCaughtUp();
		const requested = earlier(newestOp().created_at, 5_000);
		const memoryId = insertMemory("moved", "source");

		recordScopeReassignment(db, {
			operationId: "move",
			memoryId,
			oldScopeId: "source",
			newScopeId: "managed",
			deviceId: DEVICE,
			createdAt: requested,
		});

		const ops = db
			.prepare("SELECT clock_updated_at, created_at FROM replication_ops WHERE entity_id = 'moved'")
			.all() as Array<{ clock_updated_at: string; created_at: string }>;
		expect(ops.map((op) => op.clock_updated_at)).toEqual([requested, requested]);
		expect(ops.every((op) => op.created_at > requested)).toBe(true);
		expect(
			db.prepare("SELECT updated_at FROM memory_items WHERE id = ?").pluck().get(memoryId),
		).toBe(requested);
	});
});

/** A second process that records one op for `memoryId` once it can take the write lock. */
function writeFromAnotherProcess(dbPath: string, memoryId: number) {
	const script = `
		const Database = (await import("better-sqlite3")).default;
		const { recordReplicationOp } = await import(process.argv[1]);
		const db = new Database(process.argv[2]);
		db.pragma("busy_timeout = 10000");
		process.stdout.write("ready\\n");
		recordReplicationOp(db, { memoryId: Number(process.argv[3]), opType: "upsert", deviceId: "${DEVICE}", opId: "from-other-process" });
		db.close();
	`;
	const child = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			script,
			new URL("./sync-replication.ts", import.meta.url).href,
			dbPath,
			String(memoryId),
		],
		// Run from the package, where better-sqlite3 resolves.
		{ cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	const exited = new Promise<void>((resolve, reject) => {
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
	});
	const ready = new Promise<void>((resolve, reject) => {
		child.stdout.on("data", (chunk) => {
			if (String(chunk).includes("ready")) resolve();
		});
		exited.then(() => reject(new Error("exited before it was ready")), reject);
	});
	return { ready, exited };
}

describe("two processes writing to one store", () => {
	it("serves an op whose process waited for the write lock while another committed a later one", async () => {
		const dbPath = join(directory, "mem.sqlite");
		const waiting = insertMemory("waiting");
		const committing = insertMemory("committing");
		// This process holds the write lock, so the other one reads the clock and then waits.
		db.exec("BEGIN IMMEDIATE");
		const other = writeFromAnotherProcess(dbPath, waiting);
		await other.ready;
		await new Promise((resolve) => setTimeout(resolve, 500));
		recordReplicationOp(db, {
			memoryId: committing,
			opType: "upsert",
			deviceId: DEVICE,
			opId: "committed-first",
		});
		db.exec("COMMIT");
		const { opIds: before, cursor } = pageFrom(null);
		await other.exited;

		const after = pageFrom(cursor).opIds;

		expect([...before, ...after].sort()).toEqual(["committed-first", "from-other-process"]);
	}, 30_000);
});
