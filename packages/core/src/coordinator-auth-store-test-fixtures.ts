import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Database, { type Database as SqliteDatabase } from "better-sqlite3";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { setupV2Store } from "./coordinator-account-schema-sqlite-test-fixtures.js";
import type { CoordinatorAuthControllerReviewInput } from "./coordinator-auth-controller.js";
import { COORDINATOR_D1_BASELINE_LAST_MIGRATION } from "./coordinator-auth-schema-stage.js";
import {
	D1CoordinatorStore,
	type D1DatabaseLike,
	type D1PreparedStatementLike,
} from "./d1-coordinator-store.js";

export type Store = BetterSqliteCoordinatorStore | D1CoordinatorStore;
export type Backend = "SQLite" | "D1";
export type Fixture = { store: Store; db: SqliteDatabase };

/** D1 refuses a statement with more bound values than this. */
export const D1_MAX_BOUND_VALUES = 100;
/** D1 refuses a statement longer than this many bytes. */
export const D1_MAX_STATEMENT_BYTES = 100_000;

/**
 * Throws when D1 would refuse the statement for its size. SQLite accepts 32,766 bound
 * values and far longer statements, so a stand-in that skips this passes statements the
 * deployed coordinator cannot run.
 */
export function assertWithinD1Limits(query: string, values: readonly unknown[] = []): void {
	if (values.length > D1_MAX_BOUND_VALUES) {
		throw new Error(
			`D1 allows ${D1_MAX_BOUND_VALUES} bound values per statement; this one binds ${values.length}.`,
		);
	}
	const bytes = Buffer.byteLength(query, "utf8");
	if (bytes > D1_MAX_STATEMENT_BYTES) {
		throw new Error(
			`D1 allows statements of ${D1_MAX_STATEMENT_BYTES} bytes; this one has ${bytes}.`,
		);
	}
}

/** Callbacks a test uses to watch or interrupt what the stand-in runs. */
interface SqliteD1Hooks {
	beforeFirst?: () => void;
	beforeRead?: (query: string, values: readonly unknown[]) => void;
	beforeWrite?: (query: string, values: readonly unknown[]) => void;
	beforeBatch?: (statements: readonly { query: string; values: readonly unknown[] }[]) => void;
}

/** Calls what the stand-in recorded for a statement it prepared. */
function recorded<T>(
	records: WeakMap<D1PreparedStatementLike, () => T>,
	statement: D1PreparedStatementLike,
): T {
	const read = records.get(statement);
	if (!read) throw new Error("Unknown test statement");
	return read();
}

// A D1 binding over SQLite for tests: every statement runs against SQLite, batch keeps
// D1's atomicity, and a statement over D1's size limits is refused.
export function sqliteD1(db: SqliteDatabase, hooks: SqliteD1Hooks = {}): D1DatabaseLike {
	const executions = new WeakMap<D1PreparedStatementLike, () => unknown>();
	const bindings = new WeakMap<
		D1PreparedStatementLike,
		() => { query: string; values: readonly unknown[] }
	>();
	return {
		prepare(query) {
			assertWithinD1Limits(query);
			let values: unknown[] = [];
			const run = () => {
				// D1 prepares at execution: earlier statements in the same atomic
				// batch may create tables required by later statements.
				const statement = db.prepare(query);
				if (statement.reader) {
					hooks.beforeRead?.(query, values);
					return { results: statement.all(...values), meta: { changes: 0 } };
				}
				hooks.beforeWrite?.(query, values);
				return { meta: { changes: statement.run(...values).changes } };
			};
			const adapter: D1PreparedStatementLike = {
				bind(...bound) {
					assertWithinD1Limits(query, bound);
					values = bound;
					return adapter;
				},
				async first<T>() {
					hooks.beforeFirst?.();
					hooks.beforeRead?.(query, values);
					return (db.prepare(query).get(...values) as T | undefined) ?? null;
				},
				async all<T>() {
					hooks.beforeRead?.(query, values);
					return { results: db.prepare(query).all(...values) as T[] };
				},
				async raw<T>() {
					return db
						.prepare(query)
						.raw(true)
						.all(...values) as T[];
				},
				async run() {
					return run();
				},
			};
			executions.set(adapter, run);
			bindings.set(adapter, () => ({ query, values }));
			return adapter;
		},
		async batch(statements) {
			hooks.beforeBatch?.(statements.map((statement) => recorded(bindings, statement)));
			return db.transaction(() => statements.map((statement) => recorded(executions, statement)))();
		},
	};
}

/** Where the Worker schema's V2 prefix ends and account management begins. */
export const WORKER_SCHEMA_ACCOUNT_MARKER = "-- Account management (migrations 0046 and 0047)";
/** The migrations after the ones that schema.sql contains, in order. */
export function laterWorkerMigrationsSql(): string {
	const directory = new URL("../../cloudflare-coordinator-worker/migrations/", import.meta.url);
	return readdirSync(directory)
		.filter((name) => name.endsWith(".sql") && name > COORDINATOR_D1_BASELINE_LAST_MIGRATION)
		.sort()
		.map((name) => readFileSync(new URL(name, directory), "utf8"))
		.join("\n");
}

/**
 * The complete Worker schema, or with `accountSchema: "v2"` its prefix: the V2 schema a
 * D1 coordinator had before migrations 0046 and 0047.
 */
export function workerSchemaSql(accountSchema: "current" | "v2" = "current"): string {
	const worker = join(import.meta.dirname, "../../cloudflare-coordinator-worker");
	const schema = readFileSync(join(worker, "schema.sql"), "utf8");
	if (accountSchema === "current") return `${schema}\n${laterWorkerMigrationsSql()}`;
	const end = schema.indexOf(WORKER_SCHEMA_ACCOUNT_MARKER);
	if (end < 0) throw new Error("worker_schema_account_marker_missing");
	return schema.slice(0, end);
}

/**
 * A store on the current schema, or with `accountSchema: "v2"` on the V2 schema earlier
 * releases left (a SQLite file opened as existing, or the Worker schema's V2 prefix).
 */
export function setupStore(
	backend: Backend,
	options: {
		authClock?: () => number;
		databasePath?: string;
		accountSchema?: "current" | "v2";
	} = {},
): Fixture {
	if (backend === "SQLite") {
		if (options.accountSchema === "v2") return setupV2Store(options);
		const store = new BetterSqliteCoordinatorStore(options.databasePath ?? ":memory:", options);
		return { store, db: store.db };
	}
	const db = new Database(options.databasePath ?? ":memory:");
	try {
		const schema = workerSchemaSql(options.accountSchema);
		// Commit the full fixture schema once instead of syncing each DDL statement.
		db.transaction(() => db.exec(schema))();
		return { store: new D1CoordinatorStore(sqliteD1(db), options), db };
	} catch (error) {
		db.close();
		throw error;
	}
}

export function review(
	overrides: Partial<CoordinatorAuthControllerReviewInput> = {},
): CoordinatorAuthControllerReviewInput {
	return {
		attestationId: "attestation-a",
		coordinatorId: "coordinator-a",
		identityId: "identity-a",
		groupId: "group-a",
		deviceId: "device-a",
		publicKey: "fixture-public-key\nexact-key-line",
		fingerprint: "a".repeat(64),
		reviewReceiptId: "receipt-a",
		evidenceDigest: "b".repeat(64),
		...overrides,
	};
}

export async function enroll(store: Store, input = review()) {
	await store.createGroup(input.groupId);
	await store.enrollDevice(input.groupId, {
		deviceId: input.deviceId,
		publicKey: input.publicKey,
		fingerprint: input.fingerprint,
	});
}
