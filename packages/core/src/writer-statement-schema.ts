/**
 * The statement kept beside a stored copy, so that the copy can later be passed on with it. It goes
 * with the copy and with the version it is about. Whoever uses it still checks it against the
 * copy's content.
 */
import type { Database } from "./db.js";
import type { WriterStatement } from "./writer-statement.js";

/** The writer in a row's clock. Metadata that isn't JSON names none, and must not fail the write. */
const clockWriter = (row: "NEW" | "OLD") =>
	`CASE WHEN json_valid(${row}.metadata_json)
		THEN json_extract(${row}.metadata_json, '$.clock_device_id') END`;

export const WRITER_STATEMENT_TABLE = `
	CREATE TABLE IF NOT EXISTS memory_writer_statements (
		copy_id TEXT PRIMARY KEY NOT NULL,
		payload TEXT NOT NULL,
		signature TEXT NOT NULL,
		by_statement INTEGER NOT NULL DEFAULT 0 CHECK (by_statement IN (0, 1)),
		recorded_at TEXT NOT NULL
	) STRICT;
`;

export const WRITER_STATEMENT_TRIGGERS = `
	CREATE TRIGGER IF NOT EXISTS memory_writer_statements_copy_gone
	AFTER DELETE ON memory_copy_identities BEGIN
		DELETE FROM memory_writer_statements WHERE copy_id = OLD.copy_id;
	END;
	CREATE TRIGGER IF NOT EXISTS memory_writer_statements_version_changed
	AFTER UPDATE OF rev, updated_at, scope_id, metadata_json ON memory_items
	WHEN NEW.rev IS NOT OLD.rev OR NEW.updated_at IS NOT OLD.updated_at
		OR NEW.scope_id IS NOT OLD.scope_id
		OR ${clockWriter("NEW")} IS NOT ${clockWriter("OLD")}
	BEGIN
		DELETE FROM memory_writer_statements WHERE copy_id IN
			(SELECT copy_id FROM memory_copy_identities WHERE memory_id = NEW.id);
	END;
`;

export function addWriterStatementSchema(db: Database): void {
	db.exec(WRITER_STATEMENT_TABLE);
	db.exec(WRITER_STATEMENT_TRIGGERS);
}

/** Keeps the statement for this copy, in place of an earlier one. */
export function storeWriterStatement(
	db: Database,
	copyId: string,
	statement: WriterStatement,
): void {
	db.prepare(
		`INSERT INTO memory_writer_statements(copy_id, payload, signature, recorded_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(copy_id) DO UPDATE SET payload = excluded.payload,
		 signature = excluded.signature, by_statement = 0, recorded_at = excluded.recorded_at`,
	).run(copyId, statement.payload, statement.signature, new Date().toISOString());
}
