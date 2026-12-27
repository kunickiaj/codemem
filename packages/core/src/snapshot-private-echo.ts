/**
 * Recognizes a snapshot item that only repeats what this device's own copy once shared.
 *
 * After Only me, another device can still hold the version it received before, and its snapshot
 * brings that back. Added beside the private copy, it would share the memory again. An item that
 * is merely older proves nothing: it can be another device's own edit or deletion, and the
 * snapshot's cursor moves past it for good. So the item has to match an op that this device
 * recorded for this very copy, in the same Space, with the same clock and content. That op is an
 * ordinary version or the move that brought the memory to the Space. Without it, as after pruning,
 * the item counts as a version of its own.
 */
import { isDeepStrictEqual } from "node:util";
import type { Database } from "./db.js";
import { fromJson } from "./db.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import {
	localReplicationDeviceId,
	parseReassignScopePayload,
	REASSIGN_SCOPE_OP_TYPE,
} from "./sync-replication.js";
import { deriveTags, receivedTagsText } from "./tags.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

type Payload = Record<string, unknown>;

/** Set by each device for itself, or part of the revision, which is compared as the clock. */
const NOT_CONTENT = new Set(["session_id", "rev", "updated_at", "import_key", "has_deleted_at"]);

/** Whether the item repeats a version that this device's own private copy in the Space had before. */
export function echoesPrivateOriginal(
	db: Database,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
): boolean {
	const deviceId = localReplicationDeviceId(db);
	if (item.op_type !== "upsert" || item.clock_device_id !== deviceId) return false;
	const versions = db
		.prepare(
			`SELECT memory.id AS memory_id, op.* FROM replication_ops AS op
			 JOIN replication_op_copies AS op_copy ON op_copy.op_id = op.op_id
			 JOIN memory_copy_identities AS copy ON copy.copy_id = op_copy.copy_id
			 JOIN memory_items AS memory ON memory.id = copy.memory_id AND memory.scope_id = op.scope_id
				AND memory.import_key = op.entity_id AND memory.visibility = 'private'
			 WHERE op.entity_type = 'memory_item' AND op.entity_id = ? AND op.scope_id = ?
				AND op.clock_rev = ? AND op.clock_updated_at = ? AND op.clock_device_id = ?`,
		)
		.all(item.entity_id, scopeId, item.clock_rev, item.clock_updated_at, deviceId) as Array<
		ReplicationOp & { memory_id: number }
	>;
	const received = fromJson(item.payload_json);
	return versions.some((op) => {
		const sent = sentContent(op);
		return sent && memoryWrittenHere(db, op.memory_id, deviceId) && sameContent(received, sent);
	});
}

/**
 * The content that the op shared in its Space, or null when it shared none. A move there also names
 * the move. Those fields, and only those, are left out once they are valid for this op, because a
 * device that takes the memory doesn't store them. Any other field stays and is compared.
 */
function sentContent(op: ReplicationOp): Payload | null {
	const content = fromJson(op.payload_json);
	if (op.op_type === "upsert") return content;
	const move = arrivingMove(op);
	if (!move) return null;
	for (const field of Object.keys(move)) delete content[field];
	return content;
}

/** The move that brought a memory to the op's Space, or null for any other op or an invalid move. */
function arrivingMove(op: ReplicationOp) {
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return null;
	try {
		const move = parseReassignScopePayload(op);
		return move.side === "new" ? move : null;
	} catch {
		return null;
	}
}

/** A field that only one side has makes them different, so an unknown one is never overlooked. */
function sameContent(received: Payload, sent: Payload): boolean {
	const fields = new Set([...Object.keys(received), ...Object.keys(sent)]);
	return [...fields].every((field) => {
		if (NOT_CONTENT.has(field)) return true;
		if (field === "tags_text") return tagsAsReceived(sent).includes(tagsOf(received));
		if (field === "metadata_json") return isDeepStrictEqual(metadataOf(received), metadataOf(sent));
		return isDeepStrictEqual(received[field] ?? null, sent[field] ?? null);
	});
}

const tagsOf = ({ tags_text: tags }: Payload) => (typeof tags === "string" ? tags.trim() : "");

/** The tags as sent. A device that receives a memory without any in an op fills them in. */
function tagsAsReceived(sent: Payload): string[] {
	const tags = tagsOf(sent);
	if (tags) return [tags];
	const content = { ...sent, kind: String(sent.kind ?? ""), title: String(sent.title ?? "") };
	return ["", receivedTagsText(content), ...tagsFromOlderRelease(content)];
}

/** Through 0.52.1 each list entry was turned into text. A memory where that fails wasn't stored. */
function tagsFromOlderRelease(sent: Payload & { kind: string; title: string }): string[] {
	const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
	try {
		const derived = deriveTags({
			kind: sent.kind,
			title: sent.title,
			concepts: list(sent.concepts),
			filesRead: list(sent.files_read),
			filesModified: list(sent.files_modified),
		});
		return [derived.join(" ")];
	} catch {
		return [];
	}
}

/** The metadata without its writer, which is part of the clock and which a receiver fills in. */
function metadataOf({ metadata_json: metadata }: Payload): Payload {
	const { clock_device_id: _, ...rest } = (metadata ?? {}) as Payload;
	return rest;
}
