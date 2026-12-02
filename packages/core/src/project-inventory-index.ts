import type { Database } from "./db.js";

const INDEX_NAME = "idx_memory_items_received_project_inventory";

export function receivedProjectOriginSql(alias = ""): string {
	const column = alias ? `${alias}.` : "";
	return `COALESCE(NULLIF(TRIM(${column}origin_device_id), ''),
		CASE WHEN json_valid(${column}metadata_json)
			THEN NULLIF(TRIM(json_extract(${column}metadata_json, '$.origin_device_id')), '')
		END)`;
}

export function ensureProjectInventoryIndex(db: Database): void {
	if (db.readonly) return;
	if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX_NAME))
		return;
	try {
		db.exec(`CREATE INDEX IF NOT EXISTS ${INDEX_NAME}
			ON memory_items(active, id, session_id, scope_id, project, origin_device_id, updated_at,
				${receivedProjectOriginSql()})
			WHERE active = 1 AND project IS NOT NULL AND TRIM(project) <> ''`);
	} catch {
		// Locked or partial stores keep using the ordinary inventory read.
	}
}
