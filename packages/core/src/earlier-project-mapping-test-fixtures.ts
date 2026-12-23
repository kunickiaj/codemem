import type { Database } from "./db.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";

/**
 * Stores a folder's Space choice as an earlier version saved it, and returns the mapping's ID.
 * It leaves every memory where it is: see `seedEarlierMappingMove`.
 */
export function seedEarlierProjectMapping(
	db: Database,
	mapping: {
		workspaceIdentity: string | null;
		projectPattern: string;
		scopeId: string;
		priority?: number;
		source?: string;
		now?: string;
	},
): number {
	const now = mapping.now ?? "2026-05-06T00:00:00Z";
	return Number(
		db
			.prepare(
				`INSERT INTO project_scope_mappings(
					workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
				 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				mapping.workspaceIdentity,
				mapping.projectPattern,
				mapping.scopeId,
				mapping.priority ?? 0,
				mapping.source ?? "user",
				now,
				now,
			).lastInsertRowid,
	);
}

/** Moves this device's memory as an earlier version did when it saved the mapping that covers it. */
export function seedEarlierMappingMove(
	db: Database,
	move: {
		memoryId: number;
		mappingId: number;
		deviceId: string;
		oldScopeId: string;
		newScopeId: string;
	},
): void {
	const memory = db
		.prepare("SELECT id, import_key, rev, metadata_json FROM memory_items WHERE id = ?")
		.get(move.memoryId) as Parameters<typeof recordOwnMemoryScopeMove>[1] | undefined;
	if (!memory) throw new Error(`No memory ${move.memoryId}`);
	const now = new Date().toISOString();
	recordOwnMemoryScopeMove(db, memory, {
		deviceId: move.deviceId,
		oldScopeId: move.oldScopeId,
		newScopeId: move.newScopeId,
		now,
		reason: {
			key: "last_project_scope_mapping",
			value: {
				mapping_id: move.mappingId,
				old_scope_id: move.oldScopeId,
				new_scope_id: move.newScopeId,
				updated_at: now,
			},
		},
	});
}
