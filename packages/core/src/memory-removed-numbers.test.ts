/** The number of a removed memory is never given to another one. */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import {
	connect,
	connectForWrite,
	type Database,
	ensureAdditiveSchemaCompatibility,
	tableExists,
} from "./db.js";
import { connectAsEarlierRelease } from "./exclusive-store-upgrade-test-fixtures.js";
import { exportMemories, importMemories } from "./export-import.js";
import { withCaptureBatch } from "./learning-capture.js";
import {
	now,
	reset,
	scopeId,
	useLocalCaptureFixture,
} from "./memory-local-capture-test-fixtures.js";
import {
	commitMemoryOwnershipRecovery,
	previewMemoryOwnershipRecovery,
} from "./memory-ownership-recovery.js";
import { prepareOfflineScopeServingStore } from "./offline-serving-preparation.js";
import { deleteMoveCopy } from "./project-move-arrival.js";
import {
	SCHEMA_MIGRATIONS,
	type SchemaMigration,
	StoreNeedsNewerCodememError,
	StoreUpgradeBlockedError,
} from "./schema-migrations.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps } from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";

const { fixture, remember, row, enroll } = useLocalCaptureFixture();
const stepIndex = SCHEMA_MIGRATIONS.findIndex((step) => step.name === "memory_numbers_used_once");

const numbers = (db: Database = fixture.store.db) =>
	db.prepare("SELECT id FROM memory_items ORDER BY id").pluck().all() as number[];
const remove = (id: number) =>
	fixture.store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
const insertRaw = (db: Database, title: string, id: number | null = null) =>
	db
		.prepare(`INSERT INTO memory_items(id, session_id, kind, title, body_text, created_at, updated_at)
			VALUES (?, (SELECT max(id) FROM sessions), 'discovery', ?, ?, ?, ?)`)
		.run(id, title, title, now, now);

function restart(): void {
	fixture.store.close();
	fixture.store = new MemoryStore(fixture.store.dbPath, { keysDir: fixture.keysDir });
}

/** A memory that another device sends, as one item of its snapshot. */
function received(title: string): SyncMemorySnapshotItem {
	return {
		entity_id: `peer-${title}`,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title,
			body_text: `${title} body`,
			created_at: now,
			scope_id: scopeId,
			origin_device_id: "peer",
			visibility: "shared",
		}),
		clock_rev: 1,
		clock_updated_at: now,
		clock_device_id: "peer",
	};
}

function receive(title: string) {
	const op = {
		...received(title),
		op_id: randomUUID(),
		entity_type: "memory_item",
		device_id: "peer",
		created_at: now,
		scope_id: scopeId,
	};
	return applyReplicationOps(fixture.store.db, [op], fixture.store.deviceId);
}

/** Every supported way a memory gets a number. */
const writers: Record<string, (title: string) => unknown> = {
	capture: (title) => remember(title),
	"a batch of captures": (title) =>
		fixture.store.db.transaction(() =>
			withCaptureBatch(fixture.store.db, () => [remember(title), remember(`${title} again`)]),
		)(),
	import: (title) => {
		const payload = exportMemories({ dbPath: fixture.store.dbPath, allProjects: true });
		payload.memory_items = payload.memory_items.slice(0, 1);
		for (const memory of payload.memory_items) Object.assign(memory, { title, import_key: title });
		return importMemories(payload, { dbPath: fixture.store.dbPath });
	},
	"ownership recovery": (title) => {
		const request = previewMemoryOwnershipRecovery(fixture.store, { version: 1, memoryIds: [1] });
		return commitMemoryOwnershipRecovery(fixture.store, {
			...request.request,
			reviewedDigest: request.reviewedDigest,
			operationId: `fixture_operation_${title.replace(/\W/g, "_")}`,
			acknowledgeOriginalsRetained: true,
		});
	},
	sync: receive,
	"a replacing snapshot": (title) =>
		applyBootstrapSnapshot(fixture.store.db, "peer", [received(title)], reset),
	"a merged snapshot": (title) =>
		mergeBootstrapSnapshot(fixture.store.db, "peer", [received(title)], reset),
};

function numbersFrom(writer: (title: string) => unknown, title: string): number[] {
	const before = new Set(numbers());
	writer(title);
	const created = numbers().filter((id) => !before.has(id));
	expect(created).not.toEqual([]);
	return created;
}

it("leaves a later memory alone when Forget names a memory that a Project move removed", () => {
	enroll();
	receive("Alpha");
	const alpha = Number(numbers().at(-1));
	const { db } = fixture.store;
	db.transaction(() => deleteMoveCopy(db, alpha))();
	receive("Epsilon");
	const epsilon = Number(numbers().at(-1));

	// The Viewer still shows Alpha, and its Forget sends the number that Alpha had.
	fixture.store.forget(alpha);

	expect(row(epsilon)).toMatchObject({ title: "Epsilon", active: 1, rev: 1, deleted_at: null });
	expect(db.prepare("SELECT op_type FROM replication_ops").pluck().all()).not.toContain("delete");
	expect(epsilon).toBeGreaterThan(alpha);
});

it.each(Object.entries(writers))("%s gets a number no memory had before", (_name, writer) => {
	enroll();
	remember("Original", { import_key: "legacy-original", origin_device_id: "unavailable" });
	const removed = [remember("Removed"), remember("Removed next")];
	removed.forEach(remove);

	const first = numbersFrom(writer, "First");
	first.forEach(remove);
	restart();
	const second = numbersFrom(writer, "Second");

	const used = [1, ...removed, ...first, ...second];
	expect(used).toEqual(used.map((_, index) => index + 1));
});

it("numbers memories as before when a higher number is still in use", () => {
	expect([remember("One"), remember("Two"), remember("Three")]).toEqual([1, 2, 3]);
	remove(2);

	expect(remember("Four")).toBe(4);
});

it("keeps the highest removed number when lower ones are removed after it", () => {
	for (const title of ["One", "Two", "Three"]) remember(title);
	for (const id of [3, 2, 1]) remove(id);

	expect(remember("Four")).toBe(4);
});

it("does not reuse numbers that went with their session", () => {
	remember("One");
	remember("Two");
	fixture.store.db.prepare("DELETE FROM sessions").run();
	expect(numbers()).toEqual([]);
	fixture.sessionId = Number(
		fixture.store.db.prepare("INSERT INTO sessions(started_at) VALUES (?)").run(now)
			.lastInsertRowid,
	);

	expect(remember("Three")).toBe(3);
});

it("has no writer that lets SQLite pick the number", () => {
	const packages = join(import.meta.dirname, "..", "..");
	const sources = readdirSync(packages).flatMap((name) => {
		const root = join(packages, name, "src");
		if (!existsSync(root)) return [];
		return readdirSync(root, { recursive: true, encoding: "utf8" }).map((file) => join(root, file));
	});
	// Tests, evaluations and their fixtures fill stores of their own.
	const shipped = sources.filter(
		(file) => /\.ts$/.test(file) && !/\.(test|eval)\.|test-|fixtures\.ts$|harness/.test(file),
	);
	const insertsMemories = (pattern: RegExp) =>
		shipped
			.filter((file) => pattern.test(readFileSync(file, "utf8")))
			.map((file) => basename(file));

	expect(insertsMemories(/(INSERT|REPLACE)[\w\s]*INTO\s+["'`]?memory_items\b/i)).toEqual([]);
	expect(insertsMemories(/\.insert\((schema\.)?memoryItems\)/).sort()).toEqual([
		"export-import.ts",
		"memory-ownership-recovery.ts",
		"store.ts",
		"sync-bootstrap.ts",
		"sync-replication.ts",
	]);
});

it.each([
	["commits", "COMMIT", 3],
	["rolls back", "ROLLBACK", 3],
])("waits for another connection's removal and sees whether it %s", (_name, end, next) => {
	const { db } = fixture.store;
	remember("One");
	remember("Two");
	const other = connect(fixture.store.dbPath);
	try {
		db.pragma("busy_timeout = 0");
		other.exec("BEGIN IMMEDIATE; DELETE FROM memory_items WHERE id = 2");
		expect(() => remember("Busy")).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
		expect(numbers()).toEqual([1, 2]);
		other.exec(end);

		expect(remember("Three")).toBe(next);
		expect(numbers()).toEqual(end === "COMMIT" ? [1, 3] : [1, 2, 3]);
	} finally {
		other.close();
	}
});

it("forgets a removal that is rolled back, along with a failed capture", () => {
	const { db } = fixture.store;
	remember("One");
	remember("Two");
	const highestRemoved = db.prepare("SELECT memory_id FROM memory_highest_removed").pluck();
	expect(() =>
		db.transaction(() => {
			remove(2);
			expect(highestRemoved.get()).toBe(2);
			remember("Undone");
			throw new Error("undo");
		})(),
	).toThrow("undo");

	expect(numbers()).toEqual([1, 2]);
	expect(highestRemoved.get()).toBe(0);
	expect(remember("Three")).toBe(3);
});

it("keeps removed numbers unused after a store moves to private table names", () => {
	remember("One");
	remove(remember("Two"));
	fixture.store.close();
	prepareOfflineScopeServingStore(
		fixture.store.dbPath,
		{ coordinatorId: "fixture", groupId: "team", generation: randomUUID() },
		[],
	);
	fixture.store = new MemoryStore(fixture.store.dbPath, { keysDir: fixture.keysDir });

	const third = remember("Three");
	expect(third).toBe(3);
	remove(third);
	expect(remember("Four")).toBe(4);
});

/** A store with gaps in its numbers, written by a build that knows only the first `steps`. */
function earlierStore(steps: number): string {
	const path = join(fixture.dir, `earlier-${steps}.sqlite`);
	const db = connectAsEarlierRelease(path, steps);
	try {
		db.prepare("INSERT INTO sessions(started_at) VALUES (?)").run(now);
		for (const id of [1, 2, 5, 9]) insertRaw(db, `Memory ${id}`, id);
	} finally {
		db.close();
	}
	return path;
}
const contents = (db: Database) => db.prepare("SELECT * FROM memory_items ORDER BY id").all();

it.each([
	["0.52.0-rc.5", 33],
	["the step before this one", stepIndex],
])("upgrades a store from %s without changing its memories", (_name, steps) => {
	const path = earlierStore(steps);
	const earlier = connectAsEarlierRelease(path, steps);
	const before = contents(earlier);
	expect(tableExists(earlier, "memory_highest_removed")).toBe(false);
	earlier.close();

	const store = new MemoryStore(path, { keysDir: fixture.keysDir });
	try {
		expect(contents(store.db)).toEqual(before);
		store.db.prepare("DELETE FROM memory_items WHERE id = 9").run();
		expect(store.remember(1, "discovery", "Next", "Next body")).toBe(10);
		expect(numbers(store.db)).toEqual([1, 2, 5, 10]);
	} finally {
		store.close();
	}
	expect(() => connectAsEarlierRelease(path, stepIndex)).toThrow(StoreNeedsNewerCodememError);
});

it("leaves the store as it was when the upgrade fails, and upgrades it on the next open", () => {
	const path = earlierStore(stepIndex);
	const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
	const count = steps.length;
	steps.push({
		id: count + 1,
		name: "fixture_fails",
		up: () => {
			throw new Error("step failed");
		},
	});
	try {
		expect(() => connectForWrite(path)).toThrow("step failed");
	} finally {
		steps.splice(count);
	}
	const earlier = connectAsEarlierRelease(path, stepIndex);
	expect(tableExists(earlier, "memory_highest_removed")).toBe(false);
	earlier.exec("DELETE FROM memory_items WHERE id = 9");
	insertRaw(earlier, "Still unprotected");
	expect(numbers(earlier)).toEqual([1, 2, 5, 6]);
	earlier.close();

	const db = connectForWrite(path);
	try {
		expect(numbers(db)).toEqual([1, 2, 5, 6]);
		expect(tableExists(db, "memory_highest_removed")).toBe(true);
	} finally {
		db.close();
	}
});

it("does not upgrade a store that an earlier build may still have open", () => {
	const path = earlierStore(stepIndex);
	const db = connect(path);
	try {
		expect(() => ensureAdditiveSchemaCompatibility(db)).toThrow(StoreUpgradeBlockedError);
		expect(tableExists(db, "memory_highest_removed")).toBe(false);
		expect(numbers(db)).toEqual([1, 2, 5, 9]);
	} finally {
		db.close();
	}
});
