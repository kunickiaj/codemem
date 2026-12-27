/**
 * The statement kept beside a stored copy, so that the copy can later be passed on with it. A
 * statement is checked against the copy's content before every use, so one left behind by a later
 * local write is harmless. It goes with the copy.
 */
import type { Database } from "./db.js";
import type { WriterStatement } from "./writer-statement.js";

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS memory_writer_statements (
		copy_id TEXT PRIMARY KEY NOT NULL,
		payload TEXT NOT NULL,
		signature TEXT NOT NULL,
		by_statement INTEGER NOT NULL DEFAULT 0 CHECK (by_statement IN (0, 1)),
		recorded_at TEXT NOT NULL
	) STRICT;
	CREATE TRIGGER IF NOT EXISTS memory_writer_statements_copy_gone
	AFTER DELETE ON memory_copy_identities BEGIN
		DELETE FROM memory_writer_statements WHERE copy_id = OLD.copy_id;
	END;
`;

export function addWriterStatementSchema(db: Database): void {
	db.exec(SCHEMA);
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

export function removeWriterStatement(db: Database, copyId: string): void {
	db.prepare("DELETE FROM memory_writer_statements WHERE copy_id = ?").run(copyId);
}
