import { PROJECT_MOVE_REQUESTS_RELEASED } from "./coordinator-project-moves.js";
import { type Database, tableExists } from "./db.js";
import { inventoryMoveCandidates, readSavedProjectInventory } from "./project-inventory-client.js";
import { type ProjectMoveCandidate, projectMoveDevices } from "./project-move-plan.js";

type WaitReason = "devices_not_updated" | "device_keys_missing";
const TABLE = "project_move_waits";

export function recordProjectMoveWait(
	db: Database,
	sourceScopeId: string,
	reason: WaitReason,
	deviceIds: string[],
): void {
	db.exec(`CREATE TABLE IF NOT EXISTS project_move_waits (
		source_scope_id TEXT PRIMARY KEY NOT NULL,
		reason TEXT NOT NULL,
		device_ids_json TEXT NOT NULL,
		observed_at TEXT NOT NULL
	)`);
	db.prepare(
		`INSERT INTO project_move_waits(source_scope_id, reason, device_ids_json, observed_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(source_scope_id) DO UPDATE SET reason = excluded.reason,
		 device_ids_json = excluded.device_ids_json, observed_at = excluded.observed_at`,
	).run(sourceScopeId, reason, JSON.stringify(deviceIds), new Date().toISOString());
}

function waitRows(db: Database) {
	if (!tableExists(db, TABLE)) return [];
	return db
		.prepare(
			`SELECT source_scope_id, reason, device_ids_json, observed_at FROM project_move_waits
		 WHERE reason IN ('devices_not_updated', 'device_keys_missing') AND json_valid(device_ids_json)
		 ORDER BY source_scope_id`,
		)
		.all() as Array<{
		source_scope_id: string;
		reason: WaitReason;
		device_ids_json: string;
		observed_at: string;
	}>;
}

export function listProjectMoveWaitIssues(
	db: Database,
	candidates?: readonly ProjectMoveCandidate[],
) {
	if (!PROJECT_MOVE_REQUESTS_RELEASED) return [];
	const rows = waitRows(db);
	if (!rows.length) return [];
	const waits = new Map(rows.map((row) => [row.source_scope_id, row]));
	return (candidates ?? inventoryMoveCandidates(db, readSavedProjectInventory(db))).flatMap(
		({ projectIdentity, projectName, sources }) => {
			const [source] = sources;
			const row = source && sources.length === 1 ? waits.get(source.scope_id) : undefined;
			if (!row) return [];
			const deviceIds: unknown = JSON.parse(row.device_ids_json);
			if (!Array.isArray(deviceIds) || !deviceIds.every((id) => typeof id === "string")) return [];
			return [
				{
					projectIdentity,
					projectName,
					reason: row.reason,
					devices: projectMoveDevices(db, deviceIds),
					observedAt: row.observed_at,
				},
			];
		},
	);
}

export function clearCompletedProjectMoveWaits(db: Database): void {
	const rows = waitRows(db);
	if (!rows.length) return;
	const pending = new Set(
		inventoryMoveCandidates(db, readSavedProjectInventory(db)).flatMap(({ sources }) =>
			sources.map(({ scope_id }) => scope_id),
		),
	);
	const clear = db.prepare("DELETE FROM project_move_waits WHERE source_scope_id = ?");
	for (const row of rows) {
		if (!pending.has(row.source_scope_id)) clear.run(row.source_scope_id);
	}
}
