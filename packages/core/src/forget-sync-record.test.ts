import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import {
	cacheTime,
	recordTestLocalIdentity,
	shareTestProject,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { setSyncDaemonPhase } from "./sync-daemon.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	loadReplicationOpsSince,
} from "./sync-replication.js";
import { insertTestPeer, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const DEVICE = "device-author";
const PEER = "device-peer";
const RAW_DETAIL = "fixture_database_detail";
const NOT_SAVED = {
	name: "ForgetNotSavedError",
	code: "forget_not_saved",
	message: "Could not forget this memory. Nothing changed. Try again.",
};

let directory: string;
let store: MemoryStore;
let memoryId: number;

function openStore(): MemoryStore {
	return new MemoryStore(join(directory, "test.sqlite"), {
		runtimeSigningKey: { deviceId: DEVICE, publicKey: CANONICAL_PUBLIC_KEY },
	});
}

/** Temporary triggers go with the connection, so the reopened store can write again. */
function restart(): void {
	store.close();
	store = openStore();
	vi.setSystemTime(Date.now() + 1000);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(cacheTime) });
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_DEVICE_ID", DEVICE);
	directory = mkdtempSync(join(tmpdir(), "codemem-forget-sync-record-"));
	store = openStore();
	recordTestLocalIdentity(store.db, DEVICE);
	insertTestPeer(store.db, PEER);
	await shareTestProject(store.db, "/fixture", [DEVICE, PEER], {
		keysDir: join(directory, "keys"),
	});
	const session = store.startSession({ cwd: "/fixture", project: "fixture" });
	memoryId = store.remember(session, "discovery", "Build", "Use oldtool.");
	vi.setSystemTime(Date.now() + 1000);
});

afterEach(() => {
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const memoryRow = (id = memoryId) =>
	store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as {
		active: number;
		rev: number;
		updated_at: string;
		import_key: string;
		scope_id: string;
	};
const allOps = () => store.db.prepare("SELECT * FROM replication_ops ORDER BY op_id").all();
/** The deletes this device sends, each with the stored copy it was recorded for. */
const ownDeletes = () =>
	loadReplicationOpsSince(store.db, null, 100, DEVICE)[0]
		.filter((op) => op.op_type === "delete")
		.map((op) => ({
			entity: op.entity_id,
			clock: [op.clock_rev, op.clock_updated_at, op.clock_device_id],
			scope: op.scope_id,
			copyOf: store.db
				.prepare(`SELECT identity.memory_id FROM replication_op_copies AS op_copy
					JOIN memory_copy_identities AS identity USING (copy_id) WHERE op_copy.op_id = ?`)
				.pluck()
				.get(op.op_id),
		}));
const tombstoneClocks = () =>
	store.db.prepare("SELECT clock_rev FROM memory_tombstones").pluck().all();

/** The delete that matches a forgotten memory's stored clock. */
function deleteOf(id: number) {
	const row = memoryRow(id);
	return {
		entity: row.import_key,
		clock: [row.rev, row.updated_at, DEVICE],
		scope: row.scope_id,
		copyOf: id,
	};
}

const abortBefore = (table: string, when = "1") =>
	`CREATE TEMP TRIGGER fixture_failure BEFORE INSERT ON ${table} WHEN ${when}
		BEGIN SELECT RAISE(ABORT, '${RAW_DETAIL}'); END`;
const FAILURES = {
	"writing the sync record": abortBefore("replication_ops", "NEW.op_type = 'delete'"),
	"linking the stored sync record to its copy": abortBefore("replication_op_copies"),
	"writing the tombstone": abortBefore("memory_tombstones"),
	"a cancelled transaction": `CREATE TEMP TRIGGER fixture_failure AFTER INSERT ON replication_ops
		BEGIN SELECT RAISE(ROLLBACK, '${RAW_DETAIL}'); END`,
	// The missing session is only checked at COMMIT, after every write succeeded.
	commit: `CREATE TABLE fixture_commit_check (
			session_id INTEGER REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED
		);
		CREATE TEMP TRIGGER fixture_failure AFTER INSERT ON replication_ops
		BEGIN INSERT INTO fixture_commit_check VALUES (-1); END`,
};

function failureOf(act: () => unknown): Error {
	try {
		act();
	} catch (error) {
		return error as Error;
	}
	throw new Error("Expected a failure, but the Forget reported success");
}

const cases = (["forget", "forgetForUser"] as const).flatMap((method) =>
	Object.entries(FAILURES).map(([stage, sql]) => ({ method, stage, sql })),
);

it.each(cases)(
	"$method changes nothing when $stage fails, then saves one delete after a restart",
	({ method, sql }) => {
		store.db.exec(sql);
		const stored = store.db.serialize();
		const [row, ops] = [memoryRow(), allOps()];

		const error = failureOf(() => store[method](memoryId));

		expect(error).toMatchObject(NOT_SAVED);
		// The database's own error is kept for debugging, never in the message people see.
		expect(error.cause).toBeInstanceOf(Database.SqliteError);
		expect(store.db.inTransaction).toBe(false);
		expect(store.db.serialize().equals(stored), "the stored bytes").toBe(true);

		restart();
		expect(memoryRow()).toEqual(row);
		expect(allOps()).toEqual(ops);
		expect(tombstoneClocks()).toEqual([]);

		store[method](memoryId);
		expect(memoryRow()).toMatchObject({ active: 0, rev: 2 });
		expect(ownDeletes()).toEqual([deleteOf(memoryId)]);
		expect(tombstoneClocks()).toEqual([2]);
	},
);

/** Another device's delete of the same memory at the revision this device's first Forget uses. */
function receiveCompetingDelete() {
	const { import_key, scope_id } = memoryRow();
	const op: ReplicationOp = {
		op_id: "peer-delete",
		entity_type: "memory_item",
		entity_id: import_key,
		op_type: "delete",
		payload_json: null,
		clock_rev: 2,
		clock_updated_at: cacheTime,
		clock_device_id: PEER,
		device_id: PEER,
		created_at: cacheTime,
		scope_id,
	};
	return applyReplicationOps(store.db, [op], DEVICE, store.scanner, pairedSender(store.db, PEER));
}

const BACKFILLS = {
	full: () => backfillReplicationOps(store.db),
	sliced: () => runReplicationBackfillSlice(store.db).opsCreated,
};

it.each(["full", "sliced"] as const)(
	"still sends its own delete when another device's delete at the same revision hides it from the %s backfill",
	(pass) => {
		store.db.exec(FAILURES["writing the sync record"]);
		expect(failureOf(() => store.forgetForUser(memoryId))).toMatchObject(NOT_SAVED);
		restart();
		expect(store.forgetForUser(memoryId)).toBe(true);
		const forgotten = memoryRow();

		expect(receiveCompetingDelete()).toMatchObject({ applied: 0, conflicts: 1, errors: [] });
		expect(BACKFILLS[pass]()).toBe(0);

		expect(memoryRow()).toEqual(forgotten);
		expect(ownDeletes()).toEqual([deleteOf(memoryId)]);
	},
);

it("lets another device's delete apply after a failed Forget, and a retry changes nothing", () => {
	store.db.exec(FAILURES["writing the sync record"]);
	expect(failureOf(() => store.forgetForUser(memoryId))).toMatchObject(NOT_SAVED);
	restart();

	expect(receiveCompetingDelete()).toMatchObject({ applied: 1, conflicts: 0, errors: [] });
	const stored = store.db.serialize();
	expect(store.forgetForUser(memoryId)).toBe(true);

	expect(store.db.serialize().equals(stored), "the stored bytes").toBe(true);
	expect(memoryRow()).toMatchObject({ active: 0, rev: 2, updated_at: cacheTime });
	expect(ownDeletes()).toEqual([]);
});

it("saves the first Forget of a hidden memory after a failure, and only that one", () => {
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(memoryId);
	store.db.exec(FAILURES["writing the sync record"]);
	expect(failureOf(() => store.forgetForUser(memoryId))).toMatchObject(NOT_SAVED);
	restart();

	expect(store.forgetForUser(memoryId)).toBe(true);
	expect(memoryRow()).toMatchObject({ active: 0, rev: 2 });
	// Repeating it writes nothing, so it succeeds even when a write would fail.
	store.db.exec(FAILURES["writing the sync record"]);
	expect(store.forgetForUser(memoryId)).toBe(true);

	expect(ownDeletes()).toEqual([deleteOf(memoryId)]);
});

/** A second stored copy under the same import key, in another Space. */
function addSibling(): number {
	const columns = store.db
		.prepare(`SELECT name FROM pragma_table_info('memory_items')
			WHERE name NOT IN ('id', 'scope_id', 'dedup_key')`)
		.pluck()
		.all()
		.join(", ");
	return Number(
		store.db
			.prepare(`INSERT INTO memory_items (scope_id, ${columns})
				SELECT 'legacy-shared-review', ${columns} FROM memory_items WHERE id = ?`)
			.run(memoryId).lastInsertRowid,
	);
}

it("leaves a copy that shares the memory's key alone, on failure and on retry", () => {
	const siblingId = addSibling();
	const sibling = memoryRow(siblingId);
	expect(sibling.import_key).toBe(memoryRow().import_key);
	store.db.exec(FAILURES["linking the stored sync record to its copy"]);
	expect(failureOf(() => store.forgetForUser(memoryId))).toMatchObject(NOT_SAVED);
	expect(memoryRow(siblingId)).toEqual(sibling);
	restart();

	expect(store.forgetForUser(memoryId)).toBe(true);

	expect(memoryRow(siblingId)).toEqual(sibling);
	expect(ownDeletes()).toEqual([deleteOf(memoryId)]);
});

it("refuses another person's memory before any write, even when saving would fail", () => {
	store.db
		.prepare("UPDATE memory_items SET actor_id = 'peer-actor', origin_device_id = ? WHERE id = ?")
		.run(PEER, memoryId);
	store.db.exec(FAILURES["writing the sync record"]);
	const written = () => store.db.prepare("SELECT total_changes()").pluck().get();
	const before = written();

	expect(store.forgetForUser(memoryId)).toBe(false);
	expect(written()).toBe(before);
});

it.each(["forget", "forgetForUser"] as const)(
	"%s keeps the sync refusal distinct from a failed save",
	(method) => {
		setSyncDaemonPhase(store.db, "needs_attention");
		const stored = store.db.serialize();

		const refusal = failureOf(() => store[method](memoryId));

		expect(refusal.message).toBe("sync_rebootstrap_in_progress");
		expect(refusal).not.toHaveProperty("code");
		expect(store.db.serialize().equals(stored)).toBe(true);
	},
);

it("reports a locked database as a Forget to try again", () => {
	store.db.pragma("busy_timeout = 0");
	const other = new Database(join(directory, "test.sqlite"));
	try {
		other.exec("BEGIN IMMEDIATE");
		const error = failureOf(() => store.forgetForUser(memoryId));
		expect(error).toMatchObject({ ...NOT_SAVED, cause: { code: "SQLITE_BUSY" } });
		other.exec("ROLLBACK");
	} finally {
		other.close();
	}

	expect(store.forgetForUser(memoryId)).toBe(true);
	expect(ownDeletes()).toEqual([deleteOf(memoryId)]);
});
