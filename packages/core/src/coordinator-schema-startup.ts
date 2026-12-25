import type { Database } from "better-sqlite3";

/**
 * Runs the schema startup of a SQLite coordinator store. It is a module of its own so
 * that tests can replace it: see `test-coordinator-schema-template.ts`.
 */
export function startCoordinatorSchema(db: Database, initialize: (db: Database) => void): void {
	initialize(db);
}
