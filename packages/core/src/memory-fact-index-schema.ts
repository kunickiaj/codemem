/**
 * Keyword search reads a memory's title, body and tags. Older memories keep facts in `facts` that
 * their body doesn't repeat. These triggers index those facts after the body, so that searching for
 * the wording of a fact finds its memory. The memory's own text doesn't change.
 *
 * SQLite's index has to be told exactly the words it holds when a memory changes.
 * `memory_fact_index` lists the memories whose index entry holds their facts, and the triggers
 * read it, so they can name the old words even for a memory that the backfill hasn't reached.
 *
 * `INSERT INTO memory_fts(memory_fts) VALUES('rebuild')` leaves these facts out again, which
 * breaks that list. Restart the backfill in the same transaction, see docs/architecture.md.
 */
import type { Database } from "./db.js";

/** The facts that a row's body lacks, one per line, or NULL when there are none. */
const missingFacts = (row: string) => `(SELECT group_concat(value, char(10))
	FROM json_each(CASE WHEN json_valid(${row}.facts) THEN ${row}.facts ELSE '[]' END)
	WHERE type = 'text' AND value <> '' AND instr(${row}.body_text, value) = 0)`;

/** Whether a row's facts belong in the index. Those of a forgotten or hidden memory don't. */
export const needsFactsIndexed = (row: string) =>
	`(${row}.active = 1 AND ${row}.deleted_at IS NULL AND ${missingFacts(row)} IS NOT NULL)`;

const isMarked = (row: string) =>
	`EXISTS (SELECT 1 FROM memory_fact_index WHERE memory_id = ${row}.id)`;

/** The body text that the index holds for a row, which depends on its mark. */
export const indexedBody = (row: string) =>
	`CASE WHEN ${isMarked(row)} THEN ${row}.body_text || char(10) || ${missingFacts(row)} ELSE ${row}.body_text END`;

const markNew = `INSERT INTO memory_fact_index(memory_id) SELECT NEW.id WHERE ${needsFactsIndexed("NEW")};`;
const addNew = `INSERT INTO memory_fts(rowid, title, body_text, tags_text)
	VALUES (NEW.id, NEW.title, ${indexedBody("NEW")}, NEW.tags_text);`;
const removeOld = `INSERT INTO memory_fts(memory_fts, rowid, title, body_text, tags_text)
	VALUES ('delete', OLD.id, OLD.title, ${indexedBody("OLD")}, OLD.tags_text);
	DELETE FROM memory_fact_index WHERE memory_id = OLD.id;`;

const TRIGGERS = `
CREATE TRIGGER memory_items_ai AFTER INSERT ON memory_items BEGIN
	-- REPLACE removes a row without running the delete trigger, so its mark can still be here.
	DELETE FROM memory_fact_index WHERE memory_id = NEW.id;
	${markNew}
	${addNew}
END;

CREATE TRIGGER memory_items_au AFTER UPDATE ON memory_items
WHEN NEW.id IS NOT OLD.id OR NEW.title IS NOT OLD.title
	OR NEW.body_text IS NOT OLD.body_text OR NEW.tags_text IS NOT OLD.tags_text
	OR ((NEW.facts IS NOT OLD.facts OR NEW.active IS NOT OLD.active
			OR NEW.deleted_at IS NOT OLD.deleted_at)
		AND (${isMarked("OLD")} OR ${needsFactsIndexed("NEW")}))
BEGIN
	${removeOld}
	${markNew}
	${addNew}
END;

CREATE TRIGGER memory_items_ad AFTER DELETE ON memory_items BEGIN
	${removeOld}
END;`;

/**
 * Changes no memory and reads none, so it is quick on any store. The maintenance worker indexes
 * the facts of memories up to `end_id` afterwards.
 */
export function addFactIndexSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS memory_fact_index (memory_id INTEGER PRIMARY KEY) STRICT;
		CREATE TABLE IF NOT EXISTS memory_fact_index_backfill (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			checked_through_id INTEGER NOT NULL,
			end_id INTEGER NOT NULL
		) STRICT;
		INSERT OR REPLACE INTO memory_fact_index_backfill(id, checked_through_id, end_id)
			SELECT 1, 0, newest FROM (SELECT MAX(id) AS newest FROM memory_items) WHERE newest IS NOT NULL;
		DROP TRIGGER IF EXISTS memory_items_ai;
		DROP TRIGGER IF EXISTS memory_items_au;
		DROP TRIGGER IF EXISTS memory_items_ad;
		${TRIGGERS}
	`);
}
