/**
 * Repair for receivers that skipped an author's old-side move before fix-B code could apply it.
 * Such a receiver filed the author's moved copy in the Project from a snapshot, then skipped the
 * author's retraction of the Space copy as ambiguous, so it holds both copies live. The restamp
 * sweep retires the Space copy here when the Project copy proves the author moved it.
 *
 * Stores holding an older logged Project move out of the same Space take the move-plan path on
 * arrival instead, and this repair leaves them as they are.
 */
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import { type Database, tableExists } from "./db.js";
import { readCommittedLegacyAssignment } from "./legacy-source-history-store.js";
import { memorySourceNamespace } from "./memory-source-identity.js";
import {
	getEffectiveCachedScopeAuthorization,
	pinnedKeyBinding,
} from "./scope-membership-cache-read.js";
import { queueVectorBackfillForIncrementalSync } from "./vector-migration.js";

interface StoredCopy {
	id: number;
	import_key: string;
	active: number | null;
	deleted_at: string | null;
	rev: number | null;
	updated_at: string | null;
	origin_device_id: string | null;
	title: string | null;
	body_text: string | null;
	metadata_json: string | null;
}

const COPY_COLUMNS = `id, import_key, active, deleted_at, rev, updated_at, origin_device_id, title,
	body_text, metadata_json`;

function metadataOf(copy: StoredCopy): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(copy.metadata_json ?? "{}");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function isLive(copy: StoredCopy): boolean {
	return copy.active === 1 && copy.deleted_at === null;
}

/** The single live copy in the Project, or null when there is none or more than one. */
function soleProjectCopy(db: Database, key: AttachmentKey, importKey: string): StoredCopy | null {
	const copies = db
		.prepare(`SELECT ${COPY_COLUMNS} FROM memory_items WHERE import_key = ? AND scope_id = ?`)
		.all(importKey, key.destinationScopeId) as StoredCopy[];
	const [only, ...others] = copies;
	return only && others.length === 0 && isLive(only) ? only : null;
}

/** The Project copy records this committed move: its scopes and the receipt for its attempt. */
function provesCommittedMove(db: Database, key: AttachmentKey, project: StoredCopy): boolean {
	const committed = readCommittedLegacyAssignment(db, key);
	const metadata = metadataOf(project);
	const move = record(metadata.last_scope_reassignment);
	const receipt = record(metadata.legacy_source_receipt);
	return (
		!!committed &&
		move.old_scope_id === key.sourceScopeId &&
		move.new_scope_id === key.destinationScopeId &&
		receipt.attempt_id === key.attemptId &&
		receipt.assignment_id === key.assignmentId &&
		receipt.source_generation === committed.sourceGeneration
	);
}

/** Both copies name `author` as the device that wrote them and the one that last changed them. */
function sameAuthor(author: string, ...copies: StoredCopy[]): boolean {
	return copies.every(
		(copy) => copy.origin_device_id === author && metadataOf(copy).clock_device_id === author,
	);
}

/** Whether `deviceId` is authorized in `scopeId` under the key this device pinned for it. */
export function pinnedPeerAuthorized(db: Database, deviceId: string, scopeId: string): boolean {
	const pin = db
		.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
		.get(deviceId) as { pinned_fingerprint: string | null; public_key: string | null } | undefined;
	const binding = pinnedKeyBinding(pin);
	if (!binding) return false;
	return getEffectiveCachedScopeAuthorization(db, { deviceId, scopeId, ...binding }).authorized;
}

type Clock = readonly [number, string];

function atLeast(delivered: Clock, held: Clock): boolean {
	return delivered[0] !== held[0] ? delivered[0] > held[0] : delivered[1] >= held[1];
}

/**
 * Whether the author itself delivered the Project copy as it is now: an op the author sent for
 * this memory in the Project that applied here at the copy's exact clock, or an item of a Project
 * snapshot the author served at that clock or a newer one. Refused ops are stored too, so an op
 * counts only with the applied-op receipt that names its sender. A snapshot receipt names the
 * peer that served it and is written only for items that applied.
 */
function deliveredByAuthor(
	db: Database,
	key: AttachmentKey,
	project: StoredCopy,
	author: string,
): boolean {
	if (!tableExists(db, "sync_transfer_receipts")) return false;
	const appliedOp = db
		.prepare(`SELECT 1 FROM replication_ops o JOIN sync_transfer_receipts r
			ON r.transfer_id = o.op_id AND r.peer_device_id = o.device_id
			AND r.direction = 'receive' AND r.kind = 'operation'
			WHERE o.entity_id = ? AND o.scope_id = ? AND o.device_id = ? AND o.clock_device_id = ?
			AND o.op_type IN ('upsert', 'reassign_scope') AND o.clock_rev = ? AND o.clock_updated_at = ?
			LIMIT 1`)
		.get(
			project.import_key,
			key.destinationScopeId,
			author,
			author,
			project.rev ?? 0,
			project.updated_at ?? "",
		);
	if (appliedOp) return true;
	const held: Clock = [project.rev ?? 0, project.updated_at ?? ""];
	// recordSnapshotReceipt writes [scope, key, op type, rev, updated_at, clock device].
	const prefix = JSON.stringify([key.destinationScopeId, project.import_key]).slice(0, -1);
	const items = db
		.prepare(`SELECT transfer_id FROM sync_transfer_receipts
			WHERE peer_device_id = ? AND direction = 'receive' AND kind = 'snapshot'
			AND substr(transfer_id, 1, length(?)) = ?`)
		.pluck()
		.all(author, prefix, prefix) as string[];
	return items.some((id) => {
		const [, , opType, rev, updatedAt, clockDevice] = JSON.parse(id) as unknown[];
		return (
			opType === "upsert" &&
			clockDevice === author &&
			typeof rev === "number" &&
			typeof updatedAt === "string" &&
			atLeast([rev, updatedAt], held)
		);
	});
}

/** The Project copy is the newer revision, or the same one with the same content. */
function projectCopySupersedes(space: StoredCopy, project: StoredCopy): boolean {
	const spaceRev = space.rev ?? 0;
	const projectRev = project.rev ?? 0;
	if (projectRev !== spaceRev) return projectRev > spaceRev;
	const spaceAt = space.updated_at ?? "";
	const projectAt = project.updated_at ?? "";
	if (projectAt !== spaceAt) return projectAt > spaceAt;
	return project.title === space.title && project.body_text === space.body_text;
}

/**
 * Writes what the author's old-side move would have: the Space copy retired at the Project copy's
 * clock, with the move recorded so later ops treat it as retired. No op is recorded.
 */
function retireSpaceCopy(
	db: Database,
	key: AttachmentKey,
	space: StoredCopy,
	project: StoredCopy,
	author: string,
): boolean {
	const move = record(metadataOf(project).last_scope_reassignment);
	const metadata = {
		...metadataOf(space),
		clock_device_id: author,
		last_scope_reassignment: {
			operation_id: move.operation_id ?? key.attemptId,
			memory_id: space.import_key,
			old_scope_id: key.sourceScopeId,
			new_scope_id: key.destinationScopeId,
			revision: project.rev,
			side: "old",
		},
	};
	const retired = db
		.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = ?,
			metadata_json = ? WHERE id = ? AND scope_id = ? AND active = 1`)
		.run(
			project.updated_at,
			project.updated_at,
			project.rev,
			JSON.stringify(metadata),
			space.id,
			key.sourceScopeId,
		);
	if (retired.changes !== 1) return false;
	// The old-side apply drops the retired copy's vectors too.
	queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [], deleteMemoryIds: [space.id] });
	return true;
}

/**
 * Retires the live Space copy `spaceCopyId` when the Project copy shows its author moved it.
 * Returns whether it did. Copies this device wrote move with their own ops and are left alone.
 */
export function repairMovedSpaceCopy(
	db: Database,
	localDeviceId: string,
	key: AttachmentKey,
	spaceCopyId: number,
): boolean {
	const space = db
		.prepare(`SELECT ${COPY_COLUMNS} FROM memory_items WHERE id = ? AND scope_id = ?`)
		.get(spaceCopyId, key.sourceScopeId) as StoredCopy | undefined;
	if (!space) return false;
	const author = memorySourceNamespace(space.import_key);
	if (!author || author === localDeviceId) return false;
	const project = soleProjectCopy(db, key, space.import_key);
	if (!project || !provesCommittedMove(db, key, project)) return false;
	if (!sameAuthor(author, space, project)) return false;
	// The key's memory-source-v1 namespace names the author, but any sender can name a key, and a
	// snapshot's server can write any origin, clock, move record or receipt into a copy. What shows
	// the author moved this copy is that the author itself delivered it, and the author is still in
	// the Project under the key this device pinned for it. Receivers rarely hold a source binding
	// for another device's memory, so that delivery stands in for one. Keys without the
	// namespace are skipped.
	if (!deliveredByAuthor(db, key, project, author)) return false;
	if (!pinnedPeerAuthorized(db, author, key.destinationScopeId)) return false;
	if (!projectCopySupersedes(space, project)) return false;
	return retireSpaceCopy(db, key, space, project, author);
}
