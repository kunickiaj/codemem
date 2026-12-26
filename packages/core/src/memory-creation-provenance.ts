import type { Database } from "./db.js";
import { accountCaptureWrite } from "./learning-capture.js";
import { recordCopyCreatedHere } from "./memory-copy-provenance.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import { tableExists as hasTable } from "./schema-lookups.js";

// Actor/workspace aliases and replication clocks may change during local adoption.
// Scope and user-facing content must still match the immutable creation snapshot.
const creationContentSql = (
	extraMetadataPaths = "",
) => `json_array(memory_items.kind, memory_items.title,
	memory_items.subtitle, memory_items.body_text, memory_items.confidence,
	memory_items.tags_text, memory_items.visibility, memory_items.workspace_kind,
	memory_items.origin_source, memory_items.trust_state, memory_items.narrative,
	memory_items.facts, memory_items.concepts, memory_items.files_read,
	memory_items.files_modified, memory_items.user_prompt_id, memory_items.prompt_number,
	memory_items.project, memory_items.active, memory_items.deleted_at,
	json_remove(CASE WHEN json_valid(memory_items.metadata_json)
		THEN memory_items.metadata_json ELSE '{}' END, '$.clock_device_id', '$.import_key'${extraMetadataPaths}))`;
const CREATION_CONTENT_SQL = creationContentSql();

function ensureCreationProvenanceSchema(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS memory_local_creation_snapshots (
		entity_id TEXT PRIMARY KEY NOT NULL REFERENCES memory_source_bindings(entity_id),
		scope_id TEXT,
		content_json TEXT NOT NULL,
		source_public_key TEXT,
		source_fingerprint TEXT,
		created_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS memory_foreign_revisions (
		entity_id TEXT PRIMARY KEY NOT NULL REFERENCES memory_source_bindings(entity_id),
		write_path TEXT NOT NULL CHECK(write_path IN ('replication', 'bootstrap', 'import')),
		created_at TEXT NOT NULL
	);`);
	for (const table of ["memory_local_creation_snapshots", "memory_foreign_revisions"]) {
		db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
			BEGIN SELECT RAISE(ABORT, 'memory_creation_provenance_immutable'); END;
			CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
			BEGIN SELECT RAISE(ABORT, 'memory_creation_provenance_immutable'); END;
			CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
			WHEN EXISTS (SELECT 1 FROM ${table} WHERE entity_id = NEW.entity_id)
			BEGIN SELECT RAISE(ABORT, 'memory_creation_provenance_immutable'); END;`);
	}
}

/** Only a genuine creation/copy transaction can record the original row. No backfill. */
export function recordLocalCreationSnapshot(db: Database, memoryId: number): void {
	if (!db.inTransaction) throw new Error("memory_source_transaction_required");
	const row = db.prepare("SELECT import_key FROM memory_items WHERE id = ?").get(memoryId) as
		| { import_key: string | null }
		| undefined;
	if (
		!row?.import_key ||
		getVerifiedMemorySource(db, row.import_key)?.evidence !== "local_creation"
	)
		return;
	ensureCreationProvenanceSchema(db);
	recordCopyCreatedHere(db, memoryId);
	let publicKeySql = "NULL";
	let fingerprintSql = "NULL";
	if (hasTable(db, "sync_device")) {
		publicKeySql =
			"(SELECT public_key FROM sync_device WHERE device_id = (SELECT source_device_id FROM memory_source_bindings WHERE entity_id = memory_items.import_key))";
		fingerprintSql =
			"(SELECT fingerprint FROM sync_device WHERE device_id = (SELECT source_device_id FROM memory_source_bindings WHERE entity_id = memory_items.import_key))";
	}
	const result = db
		.prepare(`INSERT INTO memory_local_creation_snapshots(entity_id, scope_id, content_json, source_public_key, source_fingerprint, created_at)
		SELECT import_key, scope_id, ${CREATION_CONTENT_SQL},
		${publicKeySql}, ${fingerprintSql},
		? FROM memory_items WHERE id = ?`)
		.run(new Date().toISOString(), memoryId);
	accountCaptureWrite(db, result);
}

/** The inbound write path, not peer-supplied clocks/origins, records permanent negative proof. */
export function recordForeignMemoryRevision(
	db: Database,
	entityId: string,
	writePath: "replication" | "bootstrap" | "import",
): void {
	if (!db.inTransaction) throw new Error("memory_source_transaction_required");
	if (!hasRecordedLocalCreation(db, entityId)) return;
	ensureCreationProvenanceSchema(db);
	if (db.prepare("SELECT 1 FROM memory_foreign_revisions WHERE entity_id = ?").get(entityId))
		return;
	db.prepare(
		"INSERT INTO memory_foreign_revisions(entity_id, write_path, created_at) VALUES (?, ?, ?)",
	).run(entityId, writePath, new Date().toISOString());
}

/**
 * The device that created a memory, by evidence no update can change: its
 * verified source binding, else the creator namespace in its id. Null for a
 * historical id that names no creator.
 */
export function verifiedMemoryCreator(db: Database, entityId: string): string | null {
	if (hasTable(db, "memory_source_bindings")) {
		const binding = getVerifiedMemorySource(db, entityId);
		if (binding) return binding.sourceDeviceId;
	}
	return memorySourceNamespace(entityId);
}

/** Preservation evidence only: this must not authorize a read or mutation. */
export function hasRecordedLocalCreation(db: Database, entityId: string): boolean {
	return (
		hasTable(db, "memory_source_bindings") &&
		getVerifiedMemorySource(db, entityId)?.evidence === "local_creation"
	);
}

/** Read-only SQL, using primary-key lookups for both creation and negative facts. */
export function matchingLocalCreationClause(db: Database): string | null {
	const contentMatch =
		hasTable(db, "project_boundary_migrations") &&
		hasTable(db, "memory_copy_identities") &&
		hasTable(db, "memory_copy_creations")
			? `(creation.scope_id IS memory_items.scope_id AND creation.content_json = ${CREATION_CONTENT_SQL}
			OR (EXISTS (SELECT 1 FROM project_boundary_migrations move
				WHERE move.state = 'committed' AND move.source_scope_id = creation.scope_id
				AND move.boundary_scope_id = memory_items.scope_id)
			AND EXISTS (SELECT 1 FROM memory_copy_identities copy JOIN memory_copy_creations born USING (copy_id)
				WHERE copy.memory_id = memory_items.id)
			AND json_extract(CASE WHEN json_valid(memory_items.metadata_json) THEN memory_items.metadata_json END,
				'$.last_scope_reassignment.old_scope_id') = creation.scope_id
			AND json_extract(CASE WHEN json_valid(memory_items.metadata_json) THEN memory_items.metadata_json END,
				'$.last_scope_reassignment.new_scope_id') = memory_items.scope_id
			AND creation.content_json = ${creationContentSql(", '$.last_scope_reassignment'")}))`
			: `creation.scope_id IS memory_items.scope_id AND creation.content_json = ${CREATION_CONTENT_SQL}`;
	return creationClause(db, contentMatch);
}

/** Where a move leaves both Spaces in the metadata. Moving into a boundary also writes `scope_id`. */
const MOVE_NOTES = ["$.last_scope_reassignment", "$.last_project_space_refile"];
const MOVED_CONTENT_SQL = creationContentSql(
	["$.scope_id", ...MOVE_NOTES].map((path) => `, '${path}'`).join(""),
);
/** A memory starts at 1 and a move adds 1 or 2, so a way back through its first Space ends above. */
const MAX_REV_AFTER_ONE_MOVE = 3;

/**
 * The same proof for a memory that has moved since: it was created here in the Space that `spaceSql`
 * names, one move took it from there straight to its Space of now, and nothing else has changed.
 */
export function localCreationBeforeMoveClause(db: Database, spaceSql: string): string | null {
	const metadata =
		"CASE WHEN json_valid(memory_items.metadata_json) THEN memory_items.metadata_json END";
	const movedDirectly = MOVE_NOTES.map(
		(path) => `(json_extract(${metadata}, '${path}.old_scope_id') = creation.scope_id
			AND json_extract(${metadata}, '${path}.new_scope_id') = memory_items.scope_id)`,
	).join(" OR ");
	return creationClause(
		db,
		`creation.scope_id = ${spaceSql} AND memory_items.rev <= ${MAX_REV_AFTER_ONE_MOVE}
		AND (${movedDirectly}) AND creation.content_json = ${MOVED_CONTENT_SQL}`,
	);
}

function creationClause(db: Database, contentMatch: string): string | null {
	if (!hasTable(db, "memory_local_creation_snapshots") || !hasTable(db, "memory_foreign_revisions"))
		return null;
	let keyMatchSql = "creation.source_public_key IS NULL";
	if (hasTable(db, "sync_device"))
		keyMatchSql = `(creation.source_public_key IS NULL OR EXISTS (SELECT 1 FROM sync_device creation_device
			WHERE creation_device.device_id = (SELECT source_device_id FROM memory_source_bindings WHERE entity_id = creation.entity_id)
			AND creation_device.public_key = creation.source_public_key
			AND creation_device.fingerprint = creation.source_fingerprint))`;
	return `EXISTS (SELECT 1 FROM memory_local_creation_snapshots creation
		WHERE creation.entity_id = memory_items.import_key
		AND (${contentMatch})
		AND ${keyMatchSql}
		AND NOT EXISTS (SELECT 1 FROM memory_foreign_revisions foreign_revision
			WHERE foreign_revision.entity_id = creation.entity_id))`;
}

export function hasMatchingLocalCreation(
	db: Database,
	entityId: string,
	sourceIds: readonly string[],
	options: { memoryId?: number } = {},
): boolean {
	if (!sourceIds.length) return false;
	if (options.memoryId !== undefined && !Number.isSafeInteger(options.memoryId)) return false;
	const clause = matchingLocalCreationClause(db);
	if (!clause) return false;
	const binding = getVerifiedMemorySource(db, entityId);
	if (binding?.evidence !== "local_creation" || !sourceIds.includes(binding.sourceDeviceId))
		return false;
	if (options.memoryId !== undefined)
		return (
			db
				.prepare(`SELECT 1 FROM memory_items WHERE id = ? AND import_key = ? AND ${clause}`)
				.get(options.memoryId, entityId) !== undefined
		);
	return (
		db.prepare(`SELECT 1 FROM memory_items WHERE import_key = ? AND ${clause}`).get(entityId) !==
		undefined
	);
}
