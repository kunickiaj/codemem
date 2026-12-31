import type { Database } from "./db.js";
import { fromJson } from "./db.js";
import { chunkCopyLookups } from "./memory-copy-lookups.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import { compareVersions } from "./version-clock.js";

interface StoredCopy {
	id: number;
	scopeId: string;
	/** The device that wrote the memory. A move keeps it. */
	origin: string;
	clock: MoveClock;
	/** The Space this copy's last Project refile moved the memory out of, if any. */
	movedOutOf: string | null;
	live: boolean;
}

interface StoredCopyRow {
	id: number;
	import_key: string;
	scope_id: string | null;
	rev: number | null;
	updated_at: string | null;
	origin_device_id: string | null;
	metadata_json: string | null;
	active: number | null;
	deleted_at: string | null;
}

function refiledFrom(metadata: Record<string, unknown>): string | null {
	const refile = metadata.last_project_space_refile;
	if (!refile || typeof refile !== "object" || Array.isArray(refile)) return null;
	const oldScopeId = (refile as Record<string, unknown>).old_scope_id;
	return typeof oldScopeId === "string" && oldScopeId.trim() ? oldScopeId.trim() : null;
}

/** A stored row's clock, refile record and whether it is live, read the way a snapshot item states its clock. */
function storedCopy(row: StoredCopyRow): StoredCopy {
	const metadata = fromJson(row.metadata_json);
	const clockDevice =
		typeof metadata.clock_device_id === "string" && metadata.clock_device_id.trim()
			? metadata.clock_device_id.trim()
			: String(row.origin_device_id ?? "local");
	return {
		id: row.id,
		scopeId: row.scope_id ?? "",
		origin: String(row.origin_device_id ?? "").trim(),
		clock: [Number(row.rev ?? 0), String(row.updated_at ?? ""), clockDevice],
		movedOutOf: refiledFrom(metadata),
		live: Number(row.active ?? 1) === 1 && !row.deleted_at,
	};
}

function copiesByKey(db: Database, keys: string[]): Map<string, StoredCopy[]> {
	const byKey = new Map<string, StoredCopy[]>();
	for (const chunk of chunkCopyLookups(keys)) {
		const rows = db
			.prepare<string[], StoredCopyRow>(
				`SELECT id, import_key, scope_id, rev, updated_at, origin_device_id, metadata_json,
				        active, deleted_at
				 FROM memory_items
				 WHERE import_key IN (${chunk.map(() => "?").join(", ")})`,
			)
			.all(...chunk);
		for (const row of rows) {
			const copies = byKey.get(row.import_key) ?? [];
			copies.push(storedCopy(row));
			byKey.set(row.import_key, copies);
		}
	}
	return byKey;
}

/**
 * Whether another copy of the same memory, from the same author, is newer and records moving
 * out of this one's Space. A copy from another author can't hide this one. The other copy
 * counts even once deleted: the memory still left this Space, and serving the old copy again
 * would hand it back to this Space's members.
 */
function supersededByMove(copy: StoredCopy, siblings: readonly StoredCopy[]): boolean {
	return siblings.some(
		(other) =>
			other.id !== copy.id &&
			other.scopeId !== copy.scopeId &&
			copy.origin !== "" &&
			other.origin === copy.origin &&
			other.movedOutOf === copy.scopeId &&
			compareVersions(other.clock, copy.clock) > 0,
	);
}

/**
 * Ids of live copies that a snapshot of their Space must leave out: this device also holds a
 * newer copy of the same memory in another Space, live or deleted, and that copy's Project refile record
 * says the memory moved out of this Space. A device that took the moved copy before the
 * author's deletion of the old one holds both for a while; serving the old one would hand a
 * memory that left a Space back to that Space's members.
 *
 * Leaving a copy out only withholds data, so this check reads refile records whatever device
 * they came from. It never deletes or retires a copy, here or on the peer.
 */
export function copiesMovedOutOfScope(
	db: Database,
	memories: Iterable<{ import_key?: string | null }>,
): Set<number> {
	const keys = [
		...new Set(
			Array.from(memories, ({ import_key }) =>
				typeof import_key === "string" ? import_key.trim() : "",
			),
		),
	].filter(Boolean);
	const withheld = new Set<number>();
	for (const copies of copiesByKey(db, keys).values()) {
		if (copies.length < 2) continue;
		for (const copy of copies)
			if (copy.live && supersededByMove(copy, copies)) withheld.add(copy.id);
	}
	return withheld;
}
