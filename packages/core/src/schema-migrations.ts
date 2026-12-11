/**
 * Ordered changes to the device store's schema.
 *
 * The schema that `bootstrapSchema` creates and `ensureAdditiveSchemaCompatibility`
 * repairs is the baseline. Those two build it from "create if missing" checks with no
 * order and no record of what ran. A change made after the baseline goes in
 * `SCHEMA_MIGRATIONS` instead. Each step has a number, runs once per store, and is
 * recorded in the `schema_migrations` table. A new store and an upgraded store run the
 * same steps in the same order, so they end with the same schema.
 */

import type { Database } from "better-sqlite3";

export interface SchemaMigration {
	/** Position in the list, counting from 1. A released step keeps its number and name. */
	id: number;
	/** Recorded beside the number, so a store shows which change each number was. */
	name: string;
	/** Makes the change. Runs inside the transaction that records it. */
	up: (db: Database) => void;
}

/** Every step, oldest first. Append only. */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [];

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL,
	applied_at TEXT NOT NULL
)`;

/** Throws unless the steps are numbered 1, 2, 3 and so on, each with its own name. */
export function assertSchemaMigrationsOrdered(migrations: readonly SchemaMigration[]): void {
	const names = new Set<string>();
	migrations.forEach((migration, index) => {
		if (migration.id !== index + 1) {
			throw new Error(
				`schema_migrations_out_of_order: step ${index + 1} in the list has id ${migration.id}`,
			);
		}
		if (!migration.name || names.has(migration.name)) {
			throw new Error(`schema_migrations_name_invalid: step ${migration.id}`);
		}
		names.add(migration.name);
	});
}

/** The steps a store has recorded, by number. Empty for a store with no ledger. */
function recordedSteps(db: Database): Map<number, string> {
	const ledger = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
		.get();
	if (!ledger) return new Map();
	const rows = db.prepare("SELECT id, name FROM schema_migrations ORDER BY id").all() as {
		id: number;
		name: string;
	}[];
	return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * Throws when the store's record is not a history this list can continue: a number is
 * missing, or a number names another change than the list does.
 */
function assertSameHistory(
	recorded: ReadonlyMap<number, string>,
	migrations: readonly SchemaMigration[],
): void {
	[...recorded.keys()].forEach((id, index) => {
		if (id !== index + 1) throw new Error(`schema_migrations_ledger_gap: step ${index + 1}`);
	});
	for (const migration of migrations) {
		const name = recorded.get(migration.id);
		if (name !== undefined && name !== migration.name) {
			throw new Error(
				`schema_migrations_ledger_mismatch: step ${migration.id} is recorded as "${name}" and this codemem calls it "${migration.name}"`,
			);
		}
	}
}

/**
 * Runs the steps the store has not recorded, in order, and returns their numbers.
 *
 * All of them run in one transaction with their ledger rows. When a step throws, none of
 * them is kept and the error reaches the caller, so a store never holds part of a
 * change. A second process that waited on the transaction finds nothing left to run.
 */
export function applySchemaMigrations(
	db: Database,
	migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): number[] {
	if (migrations.length === 0) return [];
	assertSchemaMigrationsOrdered(migrations);
	const recorded = recordedSteps(db);
	assertSameHistory(recorded, migrations);
	if (migrations.every((migration) => recorded.has(migration.id))) return [];
	return db
		.transaction(() => {
			db.exec(LEDGER_DDL);
			// Read again: another process can have run them while this one waited.
			const current = recordedSteps(db);
			assertSameHistory(current, migrations);
			const record = db.prepare(
				"INSERT INTO schema_migrations(id, name, applied_at) VALUES (?, ?, ?)",
			);
			const pending = migrations.filter((migration) => !current.has(migration.id));
			for (const migration of pending) {
				migration.up(db);
				record.run(migration.id, migration.name, new Date().toISOString());
			}
			return pending.map((migration) => migration.id);
		})
		.immediate();
}
