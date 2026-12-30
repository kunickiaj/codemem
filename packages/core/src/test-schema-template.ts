import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { isEmbeddingDisabled, loadSqliteVec } from "./database-runtime-primitives.js";
import { SCHEMA_MIGRATIONS, type SchemaMigration } from "./schema-migrations.js";

/**
 * Speeds up creating a memory store in tests. Building the schema from its baseline and
 * every migration step costs about 70 ms, mostly SQLite reparsing the schema for each
 * ALTER TABLE, and most Core and viewer-server tests create at least one store.
 *
 * The first empty store of a test file is built by the real code. Its finished schema is
 * read back and replayed into later empty stores, so a change to the schema needs no
 * change here. A test that swaps the migration steps, or stops sqlite-vec from loading, gets
 * a real build. `test-schema-template.test.ts` checks that a replayed store equals a built one.
 */
/** The schema and seed rows of a store that the real code built. */
export interface StoreCopy {
	ddl: string;
	/** Created after the seed rows, so that they don't fire for them. */
	triggers: string;
	/** Rows the real build seeds that are the same in every store. */
	seeds: { insert: string; rows: unknown[][] }[];
	/** AUTOINCREMENT state can exist even when there are no seed rows. */
	sequence: unknown[][] | null;
	userVersion: number;
}

interface SchemaTemplate extends StoreCopy {
	/** The steps it was built with. A test can swap the list to act as another release. */
	migrations: SchemaMigration[];
	needsVec: boolean;
}

interface SchemaObject {
	type: string;
	name: string;
	sql: string;
}

type SchemaBootstrap = typeof import("./schema-bootstrap.js");

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const statements = (objects: SchemaObject[]) => objects.map(({ sql }) => `${sql};\n`).join("");

function readSeeds(db: Database, table: string): StoreCopy["seeds"] {
	const select = db.prepare(`SELECT * FROM ${quoted(table)}`);
	const columns = select.columns().map((column) => quoted(column.name));
	const rows = select.raw().all() as unknown[][];
	if (rows.length === 0) return [];
	const values = columns.map(() => "?").join(",");
	return [
		{ insert: `INSERT INTO ${quoted(table)} (${columns.join(",")}) VALUES (${values})`, rows },
	];
}

export function readStoreCopy(db: Database): StoreCopy {
	// In creation order, so each object follows what it depends on.
	const all = db
		.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
		.all() as SchemaObject[];
	const isVirtual = ({ sql }: SchemaObject) => /^CREATE VIRTUAL/iu.test(sql);
	// Creating a virtual table creates its storage tables, all named after it. sqlite-vec
	// doesn't mark every one of them as a shadow table, so go by the name.
	const storage = all.filter(isVirtual).map(({ name }) => `${name}_`);
	const objects = all.filter(
		({ name }) => !name.startsWith("sqlite_") && !storage.some((prefix) => name.startsWith(prefix)),
	);
	return {
		ddl: statements(objects.filter(({ type }) => type !== "trigger")),
		triggers: statements(objects.filter(({ type }) => type === "trigger")),
		seeds: objects
			.filter((object) => object.type === "table" && !isVirtual(object))
			.flatMap(({ name }) => readSeeds(db, name)),
		sequence: all.some(({ name }) => name === "sqlite_sequence")
			? (db
					.prepare("SELECT name, seq FROM sqlite_sequence")
					.safeIntegers()
					.raw()
					.all() as unknown[][])
			: null,
		userVersion: db.pragma("user_version", { simple: true }) as number,
	};
}

/** Writes a copy into an empty store. `renew` sets the values each real build makes afresh. */
export function writeStoreCopy(db: Database, copy: StoreCopy, renew: (db: Database) => void): void {
	db.exec(copy.ddl);
	for (const { insert, rows } of copy.seeds) {
		const statement = db.prepare(insert);
		for (const row of rows) statement.run(...row);
	}
	if (
		copy.sequence &&
		db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()
	) {
		// Inserting seeds can generate different sequence rows from the original startup.
		db.exec("DELETE FROM sqlite_sequence");
		const insert = db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)");
		for (const row of copy.sequence) insert.run(...row);
	}
	renew(db);
	db.exec(copy.triggers);
	db.pragma(`user_version = ${copy.userVersion}`);
}

function readTemplate(db: Database): SchemaTemplate {
	const copy = readStoreCopy(db);
	return {
		...copy,
		migrations: [...SCHEMA_MIGRATIONS],
		needsVec: /USING vec0/iu.test(copy.ddl),
	};
}

function hasSameMigrations({ migrations }: SchemaTemplate): boolean {
	return (
		migrations.length === SCHEMA_MIGRATIONS.length &&
		migrations.every((migration, index) => migration === SCHEMA_MIGRATIONS[index])
	);
}

/**
 * True when the store holds exactly what the current steps build. It doesn't when another
 * connection created the tables first, as a test of two processes racing arranges, or
 * when a test acts as a release from before the numbered steps.
 */
function hasCurrentSteps(db: Database): boolean {
	if (SCHEMA_MIGRATIONS.length === 0) return false;
	try {
		const recorded = db.prepare("SELECT id FROM schema_migrations ORDER BY id").pluck().all();
		return (
			recorded.length === SCHEMA_MIGRATIONS.length &&
			SCHEMA_MIGRATIONS.every(({ id }, index) => recorded[index] === id)
		);
	} catch {
		return false;
	}
}

/** False when the store would lack the template's vector table, so it needs a real build. */
function canLoadVec(db: Database): boolean {
	try {
		loadSqliteVec(db);
		return true;
	} catch {
		return false;
	}
}

/** Gives a replayed store the values that the real build makes afresh for each store. */
function renewPerStoreValues(db: Database): void {
	const now = new Date().toISOString();
	db.prepare("UPDATE store_identity SET store_id = ?, created_at = ?").run(randomUUID(), now);
	db.prepare("UPDATE schema_migrations SET applied_at = ?").run(now);
}

/** The schema module with its two builders replaying the first store they built. */
export function withSchemaTemplate(real: SchemaBootstrap): SchemaBootstrap {
	// Turning embeddings off leaves out the vector table, so each setting has its own template.
	const templates = new Map<boolean, SchemaTemplate>();

	function replay(db: Database, template: SchemaTemplate): void {
		db.transaction(() => {
			// Another process can have created the store since the caller looked.
			if (!real.canAutoBootstrapSchema(db)) return;
			writeStoreCopy(db, template, renewPerStoreValues);
		}).immediate();
	}

	function bootstrapSchema(db: Database, options: { onlyIfEmpty?: boolean } = {}): void {
		if (db.readonly || db.inTransaction || !real.canAutoBootstrapSchema(db)) {
			real.bootstrapSchema(db, options);
			return;
		}
		const key = isEmbeddingDisabled();
		const template = templates.get(key);
		if (template && hasSameMigrations(template) && (!template.needsVec || canLoadVec(db))) {
			replay(db, template);
			return;
		}
		real.bootstrapSchema(db, options);
		if (hasCurrentSteps(db)) templates.set(key, readTemplate(db));
	}

	return {
		...real,
		bootstrapSchema,
		ensureSchemaBootstrapped(db) {
			if (!db.readonly && real.canAutoBootstrapSchema(db))
				bootstrapSchema(db, { onlyIfEmpty: true });
		},
	};
}
