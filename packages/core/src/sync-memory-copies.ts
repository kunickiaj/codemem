import { and, eq, ne, type SQL, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/better-sqlite3";
import { memoryItems } from "./schema.js";

export const storedSyncVisibilityFields = {
	visibility: memoryItems.visibility,
	metadata_json: memoryItems.metadata_json,
};

/** Copies of one key in the scope being applied. */
export function copiesInSyncScope(
	d: ReturnType<typeof drizzle>,
	key: string,
	scopePredicate: SQL | undefined,
) {
	return d
		.select({
			id: memoryItems.id,
			scope_id: memoryItems.scope_id,
			rev: memoryItems.rev,
			updated_at: memoryItems.updated_at,
			active: memoryItems.active,
			deleted_at: memoryItems.deleted_at,
			origin_device_id: memoryItems.origin_device_id,
			...storedSyncVisibilityFields,
		})
		.from(memoryItems)
		.where(
			and(
				eq(memoryItems.import_key, key),
				scopePredicate,
				ne(sql`COALESCE(${memoryItems.visibility}, '')`, "private"),
			),
		)
		.all();
}
