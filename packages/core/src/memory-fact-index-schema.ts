/**
 * Keyword search reads a memory's title, body and tags. Older memories keep facts in `facts` that
 * their body doesn't repeat. These triggers index those facts after the body, so that searching for
 * the wording of a fact finds its memory. The memory's own text doesn't change.
 *
 * SQLite's index has to be told exactly the words it holds when a memory changes, or it is damaged.
 * `memory_fact_index` therefore lists the memories whose index entry holds their facts. Each mark
 * keeps the word counts that SQLite stored for that entry. SQLite's `rebuild` command indexes the
 * body alone, which changes the counts, so a mark from before a rebuild no longer counts.
 */
import type { Database } from "./db.js";

/** The facts that the body of an active memory lacks, one per line. Otherwise NULL. */
const missingFacts = (
	row: string,
) => `CASE WHEN ${row}.active = 1 AND json_valid(${row}.facts) AND json_type(${row}.facts) = 'array' THEN (
		SELECT group_concat(value, char(10)) FROM json_each(${row}.facts)
		WHERE type = 'text' AND value <> '' AND instr(${row}.body_text, value) = 0) END`;

export const needsFactsIndexed = (row: string) => `(${missingFacts(row)}) IS NOT NULL`;

/** Whether the index entry of a row holds its facts. */
export const hasFactsIndexed = (row: string) => `EXISTS (SELECT 1 FROM memory_fact_index AS mark
	JOIN memory_fts_docsize AS entry ON entry.id = mark.memory_id AND entry.sz = mark.word_counts
	WHERE mark.memory_id = ${row}.id)`;

export const bodyWithFacts = (row: string) =>
	`${row}.body_text || COALESCE(char(10) || (${missingFacts(row)}), '')`;

const addNew = `INSERT INTO memory_fts(rowid, title, body_text, tags_text)
	VALUES (NEW.id, NEW.title, ${bodyWithFacts("NEW")}, NEW.tags_text);
	INSERT OR REPLACE INTO memory_fact_index(memory_id, word_counts)
		SELECT id, sz FROM memory_fts_docsize WHERE id = NEW.id AND ${needsFactsIndexed("NEW")};`;
const removeOld = `INSERT INTO memory_fts(memory_fts, rowid, title, body_text, tags_text)
	VALUES ('delete', OLD.id, OLD.title,
		CASE WHEN ${hasFactsIndexed("OLD")} THEN ${bodyWithFacts("OLD")} ELSE OLD.body_text END,
		OLD.tags_text);
	DELETE FROM memory_fact_index WHERE memory_id = OLD.id;`;

const TRIGGERS = `
CREATE TRIGGER memory_items_ai AFTER INSERT ON memory_items BEGIN
	${addNew}
END;

CREATE TRIGGER memory_items_au AFTER UPDATE ON memory_items
WHEN NEW.id IS NOT OLD.id OR NEW.title IS NOT OLD.title
	OR NEW.body_text IS NOT OLD.body_text OR NEW.tags_text IS NOT OLD.tags_text
	OR ((NEW.facts IS NOT OLD.facts OR NEW.active IS NOT OLD.active)
		AND (${hasFactsIndexed("OLD")} OR ${needsFactsIndexed("NEW")}))
BEGIN
	${removeOld}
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
		CREATE TABLE IF NOT EXISTS memory_fact_index (
			memory_id INTEGER PRIMARY KEY,
			word_counts BLOB NOT NULL
		) STRICT;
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
