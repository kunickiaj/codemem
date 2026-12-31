import type { Database } from "./db.js";

/**
 * Runs `add` while the stored copies of a memory go by another key, so that it adds a second one.
 * Snapshots did that until 0.55, and stores still have such copies.
 */
export function besideStoredCopies<T>(db: Database, key: string, add: () => T): T {
	const aside = `aside:${key}`;
	const rename = db.prepare("UPDATE memory_items SET import_key = ? WHERE import_key = ?");
	rename.run(aside, key);
	const result = add();
	rename.run(key, aside);
	return result;
}
