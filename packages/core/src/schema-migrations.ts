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
	/**
	 * True when a codemem that does not know this step must not open the store after it,
	 * because the step changes something earlier releases read or write. Leave it out for
	 * a change earlier releases cannot notice, such as a new table.
	 *
	 * Every open checks this, and so does each sync pass. A viewer or MCP server of an
	 * earlier release that already has the store open keeps using it until it restarts.
	 */
	blocksOlderReleases?: boolean;
	/**
	 * Makes the change. It runs inside the transaction that records it, with foreign keys
	 * on, which limits what it can do:
	 * - It must be quick. Other processes that open the store wait five seconds for the
	 *   transaction and then fail. Backfills belong to the maintenance worker.
	 * - It must not need sqlite-vec or the vector tables. A store with embeddings off has
	 *   neither.
	 * - It cannot turn foreign keys off, so it must not rebuild a table by copying and
	 *   dropping it: the drop deletes rows in tables that refer to it.
	 * - It cannot run VACUUM or BEGIN. `db.transaction()` works and nests.
	 */
	up: (db: Database) => void;
}

/** Every step, oldest first. Append only. */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
	{
		id: 1,
		name: "local_learning_claims",
		up(db) {
			// Source references deliberately have no foreign keys to memories or sessions.
			// A separate eligibility and erasure step owns their lifecycle.
			db.exec(`
				CREATE TABLE learning_claim_revisions (
					revision_id TEXT PRIMARY KEY,
					claim_key TEXT NOT NULL,
					claim_rev INTEGER NOT NULL CHECK (claim_rev BETWEEN 0 AND 9007199254740991),
					memory_import_key TEXT NOT NULL,
					memory_rev INTEGER NOT NULL CHECK (memory_rev BETWEEN 0 AND 9007199254740991),
					field TEXT NOT NULL CHECK (field IN ('title', 'narrative', 'body_text')),
					span_start INTEGER NOT NULL CHECK (span_start >= 0),
					span_end INTEGER NOT NULL CHECK (span_end BETWEEN span_start + 1 AND 9007199254740991),
					session_key TEXT,
					event_id TEXT,
					root_interaction_id TEXT,
					origin TEXT NOT NULL CHECK (origin IN (
						'correction', 'explicit_request', 'explicit_approval', 'observed_result',
						'inherited_policy', 'agent_inference', 'unknown'
					)),
					CHECK (event_id IS NOT NULL OR (origin = 'unknown' AND root_interaction_id IS NULL))
				) STRICT;
				CREATE INDEX idx_learning_claim_identity
					ON learning_claim_revisions(claim_key, claim_rev, revision_id);
				CREATE INDEX idx_learning_claim_source
					ON learning_claim_revisions(memory_import_key, memory_rev);

				CREATE TABLE learning_claim_applicability (
					revision_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
					task_key TEXT,
					project_key TEXT,
					branch TEXT,
					tool TEXT,
					tool_version TEXT,
					environment TEXT,
					valid_from TEXT NOT NULL,
					valid_until TEXT,
					CHECK (tool_version IS NULL OR tool IS NOT NULL),
					CHECK (valid_until IS NULL OR valid_from < valid_until),
					PRIMARY KEY (revision_id, version)
				) STRICT;

				CREATE TABLE learning_claim_evidence (
					revision_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					evidence_id TEXT NOT NULL,
					stance TEXT NOT NULL CHECK (stance IN ('supports', 'opposes')),
					memory_import_key TEXT NOT NULL,
					memory_rev INTEGER NOT NULL CHECK (memory_rev BETWEEN 0 AND 9007199254740991),
					field TEXT NOT NULL CHECK (field IN ('title', 'narrative', 'body_text')),
					span_start INTEGER NOT NULL CHECK (span_start >= 0),
					span_end INTEGER NOT NULL CHECK (span_end BETWEEN span_start + 1 AND 9007199254740991),
					session_key TEXT,
					event_id TEXT,
					root_interaction_id TEXT,
					origin TEXT NOT NULL CHECK (origin IN (
						'correction', 'explicit_request', 'explicit_approval', 'observed_result',
						'inherited_policy', 'agent_inference', 'unknown'
					)),
					CHECK (event_id IS NOT NULL OR (origin = 'unknown' AND root_interaction_id IS NULL)),
					PRIMARY KEY (revision_id, evidence_id)
				) STRICT;
				CREATE INDEX idx_learning_evidence_source
					ON learning_claim_evidence(memory_import_key, memory_rev);

				CREATE TABLE learning_claim_relationships (
					from_revision_id TEXT NOT NULL,
					to_revision_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					kind TEXT NOT NULL CHECK (kind IN (
						'reinforces', 'qualifies', 'contradicts', 'supersedes', 'resolves'
					)),
					evidence_id TEXT NOT NULL,
					reason_code TEXT NOT NULL,
					CHECK (from_revision_id <> to_revision_id),
					PRIMARY KEY (from_revision_id, to_revision_id, kind, evidence_id),
					FOREIGN KEY (from_revision_id, evidence_id)
						REFERENCES learning_claim_evidence(revision_id, evidence_id) ON DELETE CASCADE
				) STRICT;
				CREATE INDEX idx_learning_relationship_target
					ON learning_claim_relationships(to_revision_id);
				CREATE INDEX idx_learning_relationship_evidence
					ON learning_claim_relationships(from_revision_id, evidence_id);

				CREATE TABLE learning_checkpoints (
					processor_key TEXT NOT NULL,
					scope_key TEXT NOT NULL,
					generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
					cursor_key TEXT NOT NULL,
					PRIMARY KEY (processor_key, scope_key)
				) STRICT;
			`);
		},
	},
];

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL,
	applied_at TEXT NOT NULL,
	blocks_older_releases INTEGER NOT NULL DEFAULT 0
)`;

interface RecordedStep {
	name: string;
	blocksOlderReleases: boolean;
}

/** A store that a newer codemem changed in a way this one cannot use. */
export class StoreNeedsNewerCodememError extends Error {
	readonly stepId: number;
	readonly stepName: string;

	constructor(stepId: number, stepName: string) {
		super(
			`A newer codemem changed this store (schema step ${stepId}, ${stepName}) and this version cannot use it. Upgrade this codemem to the newest release.`,
		);
		this.name = "StoreNeedsNewerCodememError";
		this.stepId = stepId;
		this.stepName = stepName;
	}
}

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
function recordedSteps(db: Database): Map<number, RecordedStep> {
	const ledger = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
		.get();
	if (!ledger) return new Map();
	const rows = db
		.prepare("SELECT id, name, blocks_older_releases FROM schema_migrations ORDER BY id")
		.all() as { id: number; name: string; blocks_older_releases: number }[];
	return new Map(
		rows.map((row) => [
			row.id,
			{ name: row.name, blocksOlderReleases: row.blocks_older_releases !== 0 },
		]),
	);
}

/** Throws when the store has run a step this list lacks that earlier releases must not open. */
function assertNoBlockingNewerStep(
	recorded: ReadonlyMap<number, RecordedStep>,
	migrations: readonly SchemaMigration[],
): void {
	for (const [id, step] of recorded) {
		if (id > migrations.length && step.blocksOlderReleases) {
			throw new StoreNeedsNewerCodememError(id, step.name);
		}
	}
}

/**
 * Throws `StoreNeedsNewerCodememError` when a newer codemem changed the store in a way
 * this one cannot use. Reads only. `device-database-open.ts` calls it for every handle.
 */
export function assertStoreUsableByThisCodemem(
	db: Database,
	migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): void {
	assertNoBlockingNewerStep(recordedSteps(db), migrations);
}

/**
 * Throws when the store's record is not a history this list can continue: a number is
 * missing, or a number names another change than the list does.
 */
function assertSameHistory(
	recorded: ReadonlyMap<number, RecordedStep>,
	migrations: readonly SchemaMigration[],
): void {
	[...recorded.keys()].forEach((id, index) => {
		if (id !== index + 1) throw new Error(`schema_migrations_ledger_gap: step ${index + 1}`);
	});
	for (const migration of migrations) {
		const name = recorded.get(migration.id)?.name;
		if (name !== undefined && name !== migration.name) {
			throw new Error(
				`schema_migrations_ledger_mismatch: step ${migration.id} is recorded as "${name}" and this codemem calls it "${migration.name}"`,
			);
		}
	}
}

function checkedHistory(db: Database, migrations: readonly SchemaMigration[]) {
	assertSchemaMigrationsOrdered(migrations);
	const recorded = recordedSteps(db);
	assertNoBlockingNewerStep(recorded, migrations);
	assertSameHistory(recorded, migrations);
	return recorded;
}

/** Read-only check so direct writers skip baseline repair on an up-to-date store. */
export function hasPendingSchemaMigrations(db: Database): boolean {
	const recorded = checkedHistory(db, SCHEMA_MIGRATIONS);
	return SCHEMA_MIGRATIONS.some((migration) => !recorded.has(migration.id));
}

/** Runs one step and records it. A failure names the step, which a raw SQLite error does not. */
function runStep(db: Database, migration: SchemaMigration): void {
	try {
		migration.up(db);
		db.prepare(
			"INSERT INTO schema_migrations(id, name, applied_at, blocks_older_releases) VALUES (?, ?, ?, ?)",
		).run(
			migration.id,
			migration.name,
			new Date().toISOString(),
			Number(migration.blocksOlderReleases === true),
		);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`schema_migration_failed: step ${migration.id} "${migration.name}": ${reason}`,
			{ cause: error },
		);
	}
}

/**
 * Runs the steps the store has not recorded, in order, and returns their numbers.
 *
 * All of them run in one transaction with their ledger rows. When a step throws, none of
 * them is kept and the error reaches the caller, so a store never holds part of a
 * change. A second process that waited on the transaction finds nothing left to run.
 *
 * A store that a newer codemem took further is left as it is, unless one of the newer
 * steps blocks earlier releases, which throws `StoreNeedsNewerCodememError`.
 */
export function applySchemaMigrations(
	db: Database,
	migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): number[] {
	const recorded = checkedHistory(db, migrations);
	if (migrations.every((migration) => recorded.has(migration.id))) return [];
	return db
		.transaction(() => {
			db.exec(LEDGER_DDL);
			// Read again: another process can have run them while this one waited.
			const current = recordedSteps(db);
			assertNoBlockingNewerStep(current, migrations);
			assertSameHistory(current, migrations);
			const pending = migrations.filter((migration) => !current.has(migration.id));
			for (const migration of pending) runStep(db, migration);
			return pending.map((migration) => migration.id);
		})
		.immediate();
}
