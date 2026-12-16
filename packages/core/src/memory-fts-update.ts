// Migration 8 and offline conversion must install the same rule. UPDATE OF id
// would miss rowid aliases, so compare the actual external-content key instead.
export const MEMORY_FTS_UPDATE_V8 = `CREATE TRIGGER memory_items_au AFTER UPDATE ON memory_items
WHEN NEW.id IS NOT OLD.id OR NEW.title IS NOT OLD.title
	OR NEW.body_text IS NOT OLD.body_text OR NEW.tags_text IS NOT OLD.tags_text
BEGIN
	INSERT INTO memory_fts(memory_fts,rowid,title,body_text,tags_text)
	VALUES('delete',old.id,old.title,old.body_text,old.tags_text);
	INSERT INTO memory_fts(rowid,title,body_text,tags_text)
	VALUES(new.id,new.title,new.body_text,new.tags_text);
END;`;
