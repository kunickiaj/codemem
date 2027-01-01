/**
 * Copies of a memory in Spaces that this device lost its access to. They stay stored, and nothing
 * shows them. What another device can observe must not depend on them either.
 */
import type { Database } from "./db.js";
import { endedAccessCheck } from "./scope-visibility.js";

export function lostCopyIds(db: Database, importKey: string, localDeviceId: string): number[] {
	const copies = db
		.prepare("SELECT id, scope_id FROM memory_items WHERE import_key = ? ORDER BY id")
		.all(importKey) as Array<{ id: number; scope_id: string | null }>;
	if (copies.length === 0) return [];
	const ended = endedAccessCheck(db, localDeviceId);
	return copies.filter((copy) => ended(copy.scope_id)).map(({ id }) => id);
}

/** Makes a decision as if these copies weren't stored. Nothing that it writes is kept. */
export function decideWithoutCopies<T>(
	db: Database,
	copyIds: readonly number[],
	decide: () => T,
): T {
	let decision: { made: T } | undefined;
	const undo = new Error("undo");
	try {
		// Inside another transaction, this only undoes its own part.
		db.transaction(() => {
			db.prepare(
				"UPDATE memory_items SET import_key = NULL WHERE id IN (SELECT value FROM json_each(?))",
			).run(JSON.stringify(copyIds));
			decision = { made: decide() };
			throw undo;
		})();
	} catch (error) {
		if (error !== undo || !decision) throw error;
	}
	return (decision as { made: T }).made;
}
