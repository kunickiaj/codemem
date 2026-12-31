/**
 * What a received version of a memory writes to a copy that is stored here. A change and a snapshot
 * item both use this, so that the copy is the same whichever way the version arrives.
 */
import { sql } from "drizzle-orm";
import type { Database } from "./db.js";
import { fromJson, toJson, toJsonNullable } from "./db.js";
import { keyReceivedMemory } from "./maintenance/dedup-keys.js";
import type { AuthorEvidence } from "./memory-author-decision.js";
import { updateCoversCopy } from "./received-memory-evidence.js";
import { clearMemoryRefs, populateMemoryRefs } from "./ref-populate.js";
import { memoryItems } from "./schema.js";
import { personKeptByUpdate } from "./sent-memory-person.js";
import { snapshotSessionExportKeysForMemoryIds } from "./session-export-identity-mutation.js";
import type { MemoryPayload } from "./sync-replication.js";
import { receivedTagsText } from "./tags.js";
import type { ReplicationOp } from "./types.js";

/** What a newer version writes to a stored copy, beside its revision. What it leaves out stays. */
export function updatedCopyColumns(
	payload: MemoryPayload,
	updatedAt: string,
	next: { active: number; deletedAt: string | null; scopeId: string | null },
) {
	const confidence = payload.confidence != null ? Number(payload.confidence) : null;
	return {
		kind: sql`COALESCE(${payload.kind}, ${memoryItems.kind})`,
		title: sql`COALESCE(${payload.title}, ${memoryItems.title})`,
		subtitle: payload.subtitle,
		body_text: sql`COALESCE(${payload.body_text}, ${memoryItems.body_text})`,
		confidence: sql`COALESCE(${confidence}, ${memoryItems.confidence})`,
		tags_text: sql`COALESCE(NULLIF(TRIM(${payload.tags_text}), ''), ${memoryItems.tags_text})`,
		active: next.active,
		updated_at: updatedAt,
		// Honor the wire intent flag: only clear/set the tombstone
		// when the payload actually carried `deleted_at`; otherwise
		// preserve the existing value (next.deletedAt). Guards against
		// a field-omitting upsert resurrecting a tombstoned row.
		deleted_at: next.deletedAt,
		actor_id: sql`COALESCE(${payload.actor_id}, ${memoryItems.actor_id})`,
		actor_display_name: sql`COALESCE(${payload.actor_display_name}, ${memoryItems.actor_display_name})`,
		visibility: sql`COALESCE(${payload.visibility}, ${memoryItems.visibility})`,
		workspace_id: sql`COALESCE(${payload.workspace_id}, ${memoryItems.workspace_id})`,
		workspace_kind: sql`COALESCE(${payload.workspace_kind}, ${memoryItems.workspace_kind})`,
		// A stored creator stays: an update can fill in a missing or "local"
		// origin, as a claimed origin arrives, but never relabel a creator.
		origin_device_id: sql`CASE
			WHEN COALESCE(TRIM(${memoryItems.origin_device_id}), '') IN ('', 'local')
			THEN COALESCE(${payload.origin_device_id}, ${memoryItems.origin_device_id})
			ELSE ${memoryItems.origin_device_id} END`,
		origin_source: sql`COALESCE(${payload.origin_source}, ${memoryItems.origin_source})`,
		trust_state: sql`COALESCE(${payload.trust_state}, ${memoryItems.trust_state})`,
		narrative: payload.narrative,
		facts: toJsonNullable(payload.facts),
		concepts: toJsonNullable(payload.concepts),
		files_read: toJsonNullable(payload.files_read),
		files_modified: toJsonNullable(payload.files_modified),
		user_prompt_id: payload.user_prompt_id,
		prompt_number: payload.prompt_number,
		scope_id: sql`COALESCE(${next.scopeId}, ${memoryItems.scope_id})`,
		// Backfill project on existing rows when the inbound
		// payload carries it; preserve the existing value when
		// the sender (older code) omitted the field.
		project: sql`COALESCE(${payload.project?.trim() || null}, ${memoryItems.project})`,
	};
}

/** The columns of a copy that isn't stored here yet. */
export function newCopyColumns(
	payload: MemoryPayload,
	version: Pick<ReplicationOp, "entity_id" | "clock_rev" | "clock_updated_at">,
	next: { active: number; deletedAt: string | null; scopeId: string | null },
) {
	return {
		kind: payload.kind ?? "discovery",
		title: payload.title ?? "",
		subtitle: payload.subtitle,
		body_text: payload.body_text ?? "",
		confidence: payload.confidence != null ? Number(payload.confidence) : 0.5,
		tags_text: receivedTagsText(payload),
		active: next.active,
		created_at: payload.created_at ?? version.clock_updated_at,
		updated_at: version.clock_updated_at,
		import_key: version.entity_id,
		deleted_at: next.deletedAt,
		rev: version.clock_rev,
		actor_id: payload.actor_id,
		actor_display_name: payload.actor_display_name,
		visibility: payload.visibility,
		workspace_id: payload.workspace_id,
		workspace_kind: payload.workspace_kind,
		origin_device_id: payload.origin_device_id,
		origin_source: payload.origin_source,
		trust_state: payload.trust_state,
		narrative: payload.narrative,
		facts: toJsonNullable(payload.facts),
		concepts: toJsonNullable(payload.concepts),
		files_read: toJsonNullable(payload.files_read),
		files_modified: toJsonNullable(payload.files_modified),
		user_prompt_id: payload.user_prompt_id,
		prompt_number: payload.prompt_number,
		scope_id: next.scopeId,
		// The Projects list reads it from here, without the session.
		project: payload.project?.trim() || null,
	};
}

/** What the author evidence of a copy needs to know about an update. Read before it is written. */
export function updateOfCopy(
	db: Database,
	id: number,
	payload: MemoryPayload,
	evidence: AuthorEvidence | null | undefined,
) {
	if (!evidence) return { coversCopy: false, sentActorId: null };
	return {
		coversCopy: updateCoversCopy(db, id, payload, evidence),
		sentActorId: payload.actor_id ?? personKeptByUpdate(db, id),
	};
}

const texts = (value: unknown): string[] | null =>
	Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : null;

/** Rebuilds what is derived from the text of a copy that was just written. */
export function indexReceivedCopy(
	db: Database,
	memoryId: number,
	payload: Pick<MemoryPayload, "files_read" | "files_modified" | "concepts">,
): void {
	clearMemoryRefs(db, memoryId);
	keyReceivedMemory(db, memoryId);
	populateMemoryRefs(
		db,
		memoryId,
		texts(payload.files_read),
		texts(payload.files_modified),
		texts(payload.concepts),
	);
}

/** Removes stored copies whose place a newer version takes. */
export function deleteStoredCopies(db: Database, memoryIds: readonly number[]): number {
	if (memoryIds.length === 0) return 0;
	snapshotSessionExportKeysForMemoryIds(db, memoryIds);
	const ids = JSON.stringify(memoryIds);
	return db
		.prepare("DELETE FROM memory_items WHERE id IN (SELECT value FROM json_each(?))")
		.run(ids).changes;
}

/** What a deletion says about itself, and which Space and person it is for. */
const DELETION_FIELDS = [
	"scope_id",
	"project",
	"visibility",
	"workspace_id",
	"workspace_kind",
	"origin_device_id",
	"actor_id",
	"active",
	"deleted_at",
	"has_deleted_at",
	"inactive_kind",
];

/** A deletion's own fields. A peer can send one together with the text of the memory. */
export function deletionFields(payload: Record<string, unknown>): Record<string, unknown> {
	const own = Object.fromEntries(
		DELETION_FIELDS.filter((field) => field in payload).map((field) => [field, payload[field]]),
	);
	const { last_scope_reassignment: move } = fromJson(toJson(payload.metadata_json ?? {}));
	return move ? { ...own, metadata_json: { last_scope_reassignment: move } } : own;
}
