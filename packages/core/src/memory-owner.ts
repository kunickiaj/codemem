import { fromJson } from "./db.js";

/*
 * Who a stored memory names, and from which device it is, as one rule in two forms: SQL for lists,
 * and code for a row that was read. Both have to answer the same for whatever a row holds
 * (memory-owner.test.ts), because one decides what a list shows as somebody's and the other what they
 * may do with it.
 *
 * The column counts first. The metadata counts only while the column is NULL or blank. Either names
 * somebody only as text, and only spaces (U+0020) around it are left out, as SQLite's TRIM does.
 */

type OwnerField = "actor_id" | "origin_device_id";

/** SQLite reads no JSON that is nested deeper. */
const MAX_JSON_LEVELS = 1000;

/** The name in a row of `memory_items`. It's '' and never NULL when there is none, for a NOT. */
export function ownerFieldSql(field: OwnerField): string {
	const column = `memory_items.${field}`;
	const metadata = "memory_items.metadata_json";
	return `CASE WHEN typeof(${column}) IN ('null', 'text') THEN COALESCE(
	NULLIF(TRIM(${column}), ''),
	CASE WHEN typeof(${metadata}) = 'text' AND json_valid(${metadata}) THEN
		CASE WHEN json_type(${metadata}, '$.${field}') = 'text'
		THEN TRIM(json_extract(${metadata}, '$.${field}')) END
	END,
	''
) ELSE '' END`;
}

/** The names in a row that was read. `metadata` is its metadata when it was parsed already. */
export function ownerOf(row: Record<string, unknown>): {
	actorId: string | null;
	deviceId: string | null;
} {
	const nameIn = (field: OwnerField) => {
		const column = row[field];
		if (column != null && typeof column !== "string") return null;
		return withoutSpaces(column) ?? nameInMetadata(row, field);
	};
	return { actorId: nameIn("actor_id"), deviceId: nameIn("origin_device_id") };
}

function nameInMetadata(row: Record<string, unknown>, field: OwnerField): string | null {
	const { metadata, metadata_json: text } = row;
	const parsed = metadata || (typeof text === "string" ? fromJson(text) : null);
	const name = withoutSpaces((parsed as Record<string, unknown> | null)?.[field]);
	return name !== null && !isTooDeep(parsed) ? name : null;
}

function withoutSpaces(value: unknown): string | null {
	if (typeof value !== "string") return null;
	let start = 0;
	let end = value.length;
	while (value[start] === " ") start++;
	while (end > start && value[end - 1] === " ") end--;
	return value.slice(start, end) || null;
}

function isTooDeep(metadata: unknown): boolean {
	let level = [metadata];
	for (let depth = 0; level.length > 0; depth++) {
		level = level.filter((value) => value !== null && typeof value === "object");
		if (level.length > 0 && depth === MAX_JSON_LEVELS) return true;
		level = level.flatMap((value) => Object.values(value as object));
	}
	return false;
}
