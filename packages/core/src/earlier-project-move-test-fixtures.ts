import type { Database } from "./db.js";
import { ensureMemoryScopeId } from "./scope-stamping.js";

/**
 * Leaves the store as a Feed move did up to 0.52.0-rc.5: the session has the new Project, its
 * memories keep the label they had, each pending Space is stamped, and no operation is recorded.
 * Devices still hold such moves, but the current one refuses to make them.
 */
export function seedEarlierProjectMove(db: Database, memoryId: number, project: string): void {
	const sessionId = db
		.prepare("SELECT session_id FROM memory_items WHERE id = ?")
		.pluck()
		.get(memoryId);
	const ids = db.prepare("SELECT id FROM memory_items WHERE session_id = ?").pluck().all(sessionId);
	if (ids.length === 0) throw new Error(`No memory ${memoryId}`);
	for (const id of ids) ensureMemoryScopeId(db, Number(id));
	db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run(project, sessionId);
}
