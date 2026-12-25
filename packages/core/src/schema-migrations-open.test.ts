import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests replace parts of the schema build, so every store needs a real one.
vi.unmock("./schema-bootstrap.js");

vi.mock("./schema-migrations.js", async (original) => ({
	...(await original<typeof import("./schema-migrations.js")>()),
	applySchemaMigrations: vi.fn(() => []),
}));

import { loadSqliteVec } from "./database-runtime-primitives.js";
import { connect, connectReadOnly, ensureAdditiveSchemaCompatibility } from "./db.js";
import { openDeviceDatabase, withOfflineDeviceDatabase } from "./device-database-open.js";
import { bootstrapSchema } from "./schema-bootstrap.js";
import {
	applySchemaMigrations,
	SCHEMA_MIGRATIONS,
	StoreNeedsNewerCodememError,
} from "./schema-migrations.js";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
	vi.mocked(applySchemaMigrations).mockClear();
});
afterEach(() => db.close());

describe("when the numbered schema steps run", () => {
	it("runs them on a new store after its whole baseline, vector table included", () => {
		loadSqliteVec(db);
		vi.mocked(applySchemaMigrations).mockImplementationOnce((store) => {
			const vectorTable = store
				.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_vectors'")
				.get();
			expect(vectorTable).toBeDefined();
			expect(store.pragma("user_version", { simple: true })).toBeGreaterThan(0);
			// No transaction is open around the steps, so they take their own.
			expect(store.inTransaction).toBe(false);
			return [];
		});

		bootstrapSchema(db);

		expect(applySchemaMigrations).toHaveBeenCalledExactlyOnceWith(db);
	});

	it("runs them on an existing store after the baseline repair", () => {
		bootstrapSchema(db);
		vi.mocked(applySchemaMigrations).mockClear();

		ensureAdditiveSchemaCompatibility(db);

		expect(applySchemaMigrations).toHaveBeenCalledExactlyOnceWith(db);
	});

	it("fails the open when a step fails", () => {
		bootstrapSchema(db);
		vi.mocked(applySchemaMigrations).mockImplementationOnce(() => {
			throw new Error("step failed");
		});

		expect(() => ensureAdditiveSchemaCompatibility(db)).toThrow("step failed");
	});
});

describe("opening a store that a newer codemem changed in a way this one cannot use", () => {
	let directory: string;
	let path: string;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "schema-migrations-open-"));
		path = join(directory, "mem.sqlite");
		const store = connect(path);
		store.exec(`CREATE TABLE schema_migrations (
			id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL,
			blocks_older_releases INTEGER NOT NULL DEFAULT 0
		)`);
		store
			.prepare("INSERT INTO schema_migrations VALUES (?, 'from_a_newer_release', ?, 1)")
			.run(SCHEMA_MIGRATIONS.length + 1, "2026-12-11T00:00:00.000Z");
		store.close();
	});
	afterEach(() => rmSync(directory, { recursive: true }));

	it("refuses to open it for writing", () => {
		expect(() => connect(path)).toThrow(StoreNeedsNewerCodememError);
	});

	it("refuses to open it read-only", () => {
		expect(() => connectReadOnly(path)).toThrow(StoreNeedsNewerCodememError);
	});

	it("refuses a handle opened without the store's setup", () => {
		expect(() => openDeviceDatabase(path)).toThrow(StoreNeedsNewerCodememError);
		expect(() => openDeviceDatabase(path, { readonly: true })).toThrow(StoreNeedsNewerCodememError);
	});

	it("refuses offline maintenance before it does any work", () => {
		const work = vi.fn();

		expect(() => withOfflineDeviceDatabase(path, work)).toThrow(StoreNeedsNewerCodememError);
		expect(work).not.toHaveBeenCalled();
	});
});
