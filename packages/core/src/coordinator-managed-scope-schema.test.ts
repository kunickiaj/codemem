import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { expect, it } from "vitest";
import { connectCoordinator, initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import {
	MANAGED_SCOPE_MIGRATION_NAME,
	MANAGED_SCOPE_SCHEMA_SQL,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import {
	checkVetoConstraints,
	checkVetoPersistence,
	EMPTY_STORAGE_QUERIES,
	MANAGED_DEFINITIONS_SQL,
	MANAGED_TABLES,
	PRIOR_ROWS_QUERIES,
	SEED_PRIOR_ROWS,
} from "./coordinator-managed-scope-schema-test-harness.js";

const readAll = (db: Database.Database, queries: readonly string[]) =>
	queries.map((sql) => db.prepare(sql).all());
const present = (db: Database.Database) =>
	db.prepare(MANAGED_SCOPE_STORAGE_PRESENT_SQL).pluck().get();

function dropManagedStorage(db: Database.Database): void {
	db.exec(
		MANAGED_TABLES.toReversed()
			.map((table) => `DROP TABLE ${table};`)
			.join("\n"),
	);
}

it("adds empty storage to a populated SQLite predecessor without changing its definitions or business rows", () => {
	const directory = mkdtempSync(join(tmpdir(), "coordinator-managed-scope-"));
	const path = join(directory, "coordinator.sqlite");
	const old = connectCoordinator(path);
	const fresh = connectCoordinator(":memory:");
	let upgraded: Database.Database | undefined;
	try {
		dropManagedStorage(old);
		old.exec(SEED_PRIOR_ROWS.join(";\n"));
		const before = readAll(old, PRIOR_ROWS_QUERIES);
		old.close();

		upgraded = connectCoordinator(path, { existingOnly: true });
		expect(present(upgraded)).toBe(0);
		expect(readAll(upgraded, PRIOR_ROWS_QUERIES)).toEqual(before);
		upgraded.close();

		upgraded = connectCoordinator(path);
		expect(present(upgraded)).toBe(1);
		expect(upgraded.prepare(MANAGED_DEFINITIONS_SQL).all()).toHaveLength(3);
		expect(upgraded.prepare(MANAGED_DEFINITIONS_SQL).all()).toEqual(
			fresh.prepare(MANAGED_DEFINITIONS_SQL).all(),
		);
		expect(readAll(upgraded, EMPTY_STORAGE_QUERIES)).toEqual([[], [], []]);
		expect(readAll(upgraded, PRIOR_ROWS_QUERIES)).toEqual(before);
	} finally {
		if (old.open) old.close();
		if (upgraded?.open) upgraded.close();
		fresh.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reports mismatched storage as unavailable and leaves the mismatched table intact", () => {
	const db = connectCoordinator(":memory:");
	try {
		dropManagedStorage(db);
		db.exec(`CREATE TABLE coordinator_team_recovery_denials (device_id TEXT);
		         INSERT INTO coordinator_team_recovery_denials VALUES ('device-a')`);
		initializeBaseSchema(db);
		expect(present(db)).toBe(0);
		expect(db.prepare("SELECT * FROM coordinator_team_recovery_denials").all()).toEqual([
			{ device_id: "device-a" },
		]);
	} finally {
		db.close();
	}
});

it("preserves the exact veto and its historical evidence across ordinary SQLite writes", async () => {
	const db = connectCoordinator(":memory:");
	try {
		db.exec(SEED_PRIOR_ROWS.join(";\n"));
		const batch = async (statements: readonly string[]) =>
			db
				.transaction(() =>
					statements.map((sql) => {
						const stmt = db.prepare(sql);
						if (stmt.reader) return stmt.all();
						stmt.run();
						return [];
					}),
				)
				.immediate();
		await checkVetoConstraints(batch);
		await checkVetoPersistence(batch);
	} finally {
		db.close();
	}
});

it("ships only the shared additive DDL in 0062 and uses it in the pristine Worker schema", () => {
	const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
	const migration = readFileSync(
		new URL(`migrations/${MANAGED_SCOPE_MIGRATION_NAME}`, worker),
		"utf8",
	);
	const fresh = readFileSync(new URL("schema.sql", worker), "utf8");
	expect(migration).toBe(MANAGED_SCOPE_SCHEMA_SQL);
	expect(fresh).toContain(`-- migration ${MANAGED_SCOPE_MIGRATION_NAME}\n${migration}`);
	const statements = migration.trim().split(";").filter(Boolean);
	expect(statements).toHaveLength(MANAGED_TABLES.length);
	for (const statement of statements)
		expect(statement.trim()).toMatch(/^CREATE TABLE IF NOT EXISTS /u);
});
