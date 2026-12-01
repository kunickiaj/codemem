import type { Database } from "./db.js";

/** A memory's import key and scope, as one key of a page's duplicate set. */
export function copyScopeKey(importKey: string, scopeId: string | null): string {
	return `${importKey}\u0000${scopeId ?? ""}`;
}

/** SQLite placeholders per IN list, well under its bound-parameter limit. */
const PAGE_LOOKUP_CHUNK = 500;

export function chunkCopyLookups<T>(values: readonly T[]): T[][] {
	const chunks: T[][] = [];
	for (let start = 0; start < values.length; start += PAGE_LOOKUP_CHUNK)
		chunks.push(values.slice(start, start + PAGE_LOOKUP_CHUNK));
	return chunks;
}

/**
 * Find same-scope siblings of the given keys. A sibling need not be eligible
 * for the page. One query per 500 keys uses the import key index.
 */
export function duplicatedCopyKeys(
	db: Database,
	memories: Iterable<{ import_key?: string | null }>,
): Set<string> {
	const keys = [
		...new Set(
			Array.from(memories, ({ import_key }) =>
				typeof import_key === "string" ? import_key.trim() : "",
			),
		),
	].filter(Boolean);
	const duplicated = new Set<string>();
	for (const chunk of chunkCopyLookups(keys)) {
		const rows = db
			.prepare<string[], { import_key: string; scope_id: string | null }>(
				`SELECT import_key, scope_id FROM memory_items
				 WHERE import_key IN (${chunk.map(() => "?").join(", ")})
				 GROUP BY import_key, scope_id HAVING COUNT(*) > 1`,
			)
			.all(...chunk);
		for (const row of rows) duplicated.add(copyScopeKey(row.import_key, row.scope_id));
	}
	return duplicated;
}
