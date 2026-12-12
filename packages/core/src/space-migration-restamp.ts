/**
 * A device's part in a Space migration after the coordinator commits a Project's move:
 * where memories of the Project belong on this device, and the restamp that files the
 * ones already here under the Project's own scope.
 */
import { setImmediate } from "node:timers/promises";
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import { type Database, tableExists } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import {
	readCommittedAttachmentKeys,
	readCommittedLegacyAssignment,
} from "./legacy-source-history-store.js";
import { copyScopeKey, duplicatedCopyKeys } from "./memory-copy-lookups.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import {
	readCommittedSpaceAttachments,
	readPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import {
	authorizedBoundary,
	BATCH_SIZE,
	ensureBackup,
	isOlderScope,
	needsAttention,
} from "./project-move-device.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import { pinnedPeerAuthorized, repairMovedSpaceCopy } from "./space-migration-duplicate-repair.js";
import type { MemoryStore } from "./store.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import type { RecordScopeReassignmentInput } from "./sync-replication.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

type NamedAttachmentStore = Pick<MemoryStore, "db" | "deviceId">;
type NamedReassignmentWriter = (db: Database, options: RecordScopeReassignmentInput) => unknown;
type NamedMoveCounts = {
	/** Rows this device wrote, moved with an op so older peers learn the new Project. */
	moved: number;
	/** Rows from other devices, filed under the Project here without a new op. */
	relabeled: number;
	/** Otherwise eligible rows with a same-key sibling in the source scope. */
	duplicateCopy: number;
	conflictingName: number;
	/** Space copies retired because the Project copy shows their author moved them. */
	repaired: number;
};
type NamedSourceRow = {
	id: number;
	import_key: string;
	origin_device_id: string | null;
	project: string | null;
	session_project: string | null;
	session_user: string | null;
	session_tool_version: string | null;
	session_cwd: string | null;
};

function canWriteNamedAttachment(
	{ db, deviceId }: NamedAttachmentStore,
	key: AttachmentKey,
): boolean {
	if (needsAttention(db) || !verifiedLocalKeyId(db, deviceId)) return false;
	const coordinatorId = db
		.prepare<[string], string | null>(
			"SELECT coordinator_id FROM replication_scopes WHERE scope_id = ?",
		)
		.pluck()
		.get(key.sourceScopeId);
	if (!coordinatorId) return false;
	const authority = { groupId: key.groupId, coordinatorId };
	const publicKey = db
		.prepare<[string], string>("SELECT public_key FROM sync_device WHERE device_id = ?")
		.pluck()
		.get(deviceId);
	return (
		!!publicKey &&
		isOlderScope(db, key.sourceScopeId, authority) &&
		getEffectiveCachedScopeAuthorization(db, {
			scopeId: key.sourceScopeId,
			deviceId,
			expectedPublicKey: publicKey,
			authority,
		}).authorized &&
		authorizedBoundary(db, key.destinationScopeId, authority) === deviceId
	);
}

function readyNamedAssignment(store: NamedAttachmentStore, key: AttachmentKey) {
	const ready = readReadyNamedAssignment(store, key);
	if (!ready) throw new Error("named_attachment_unavailable");
	return ready;
}

/**
 * Where an arrival under an older Space belongs once its named Project has committed on
 * this device. Old clients keep sending under the Space after the move, to the same
 * people, so filing the arrival here needs no other check.
 */
export function namedArrivalScope(
	store: NamedAttachmentStore,
	sourceScopeId: string | null,
	projectName: unknown,
): string | null {
	if (typeof projectName !== "string" || !projectName.trim()) return null;
	const key = committedNamedKey(store.db, sourceScopeId, projectName);
	if (!key || !readReadyNamedAssignment(store, key)) return null;
	return key.destinationScopeId;
}

/**
 * The committed Project in which this device already filed a copy of the memory, under this Space.
 * This covers the Unassigned Project, whose copies have no name to resolve.
 */
export function filedArrivalScope(
	store: NamedAttachmentStore,
	sourceScopeId: string | null,
	entityId: string,
): string | null {
	const destinations = readCommittedSpaceAttachments(store.db, sourceScopeId)
		.filter((attachment) => attachment.named && readReadyNamedAssignment(store, attachment.key))
		.map((attachment) => attachment.key.destinationScopeId);
	if (!destinations.length) return null;
	const stored = store.db
		.prepare<[string], string | null>(
			"SELECT DISTINCT scope_id FROM memory_items WHERE import_key = ?",
		)
		.pluck()
		.all(entityId);
	return destinations.find((scopeId) => stored.includes(scopeId)) ?? null;
}

/** Where a memory sent under an older Space belongs on this device, or null to keep the Space. */
export function arrivalDestination(
	store: NamedAttachmentStore,
	sourceScopeId: string | null,
	entityId: string,
	projectName: unknown,
): string | null {
	return (
		namedArrivalScope(store, sourceScopeId, projectName) ??
		filedArrivalScope(store, sourceScopeId, entityId)
	);
}

/** Resolve a committed move from the name this device holds, as initiator or participant. */
function committedNamedKey(db: Database, sourceScopeId: string | null, projectName: unknown) {
	if (projectName !== null && typeof projectName !== "string") return null;
	const name = typeof projectName === "string" ? normalizedName(projectName) : null;
	const match = readCommittedSpaceAttachments(db, sourceScopeId).find(
		(attachment) => attachment.named && attachment.projectName === name,
	);
	return match?.key ?? null;
}

/**
 * The committed Project for a stored name in an older Space, whether or not this device is in it.
 * Null when the Space has no committed move for that name. Null names the Unassigned Project.
 */
export function committedNamedDestination(
	db: Database,
	sourceScopeId: string | null,
	projectName: unknown,
): string | null {
	return committedNamedKey(db, sourceScopeId, projectName)?.destinationScopeId ?? null;
}

function readReadyNamedAssignment(store: NamedAttachmentStore, key: AttachmentKey) {
	const privateAssignment = readPrivateProjectAssignment(store.db, key);
	const committed = readCommittedLegacyAssignment(store.db, key);
	if (
		!privateAssignment ||
		!committed?.participantDeviceIds.includes(store.deviceId) ||
		!canWriteNamedAttachment(store, key)
	)
		return null;
	return {
		...privateAssignment,
		proof: {
			attempt_id: key.attemptId,
			assignment_id: key.assignmentId,
			source_generation: committed.sourceGeneration,
		},
	};
}

function namedSourceRows({ db }: NamedAttachmentStore, source: string, after: number) {
	return db
		.prepare<[string, number, number], NamedSourceRow>(
			`SELECT m.id, m.import_key, m.origin_device_id, m.project,
			s.project AS session_project, s.user AS session_user,
			s.tool_version AS session_tool_version, s.cwd AS session_cwd
		FROM memory_items m JOIN sessions s ON s.id = m.session_id
		WHERE m.scope_id = ? AND m.id > ? AND m.active = 1 AND m.deleted_at IS NULL
			AND m.visibility = 'shared' AND m.import_key IS NOT NULL
		ORDER BY m.id LIMIT ?`,
		)
		.all(source, after, BATCH_SIZE);
}

function normalizedName(value: string | null): string | null {
	return value?.trim().normalize("NFC") || null;
}

function isSyntheticSession(row: NamedSourceRow): boolean {
	return (
		row.session_user === "sync" ||
		row.session_tool_version === "sync_replication" ||
		Boolean(row.session_cwd?.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX))
	);
}

/** Written on this device and provably so: only these rows get an author op. */
function isVerifiedLocalAuthor({ db, deviceId }: NamedAttachmentStore, row: NamedSourceRow) {
	return (
		!isSyntheticSession(row) &&
		tableExists(db, "memory_source_bindings") &&
		memorySourceNamespace(row.import_key) === deviceId &&
		getVerifiedMemorySource(db, row.import_key)?.sourceDeviceId === deviceId
	);
}

/** Stamped as written here, but without the proof an author op needs. */
function isUnprovenLocalRow({ deviceId }: NamedAttachmentStore, row: NamedSourceRow) {
	const origin = row.origin_device_id?.trim();
	return !isSyntheticSession(row) && (!origin || origin === "local" || origin === deviceId);
}

function boundBeforeAssignment(db: Database, importKey: string, binding: number | null): boolean {
	if (binding === null) return false;
	return Boolean(
		db
			.prepare("SELECT 1 FROM memory_source_bindings WHERE entity_id = ? AND rowid <= ?")
			.get(importKey, binding),
	);
}

/**
 * The source and destination have the same audience, so every matching copy moves.
 * Rows written here move with an author op. Other copies are filed in place, and each
 * device holding a copy does the same. A new unnamed capture made here after the
 * assignment stays where it is.
 */
function namedRowDecision(
	store: NamedAttachmentStore,
	row: NamedSourceRow,
	{ projectName, unnamedBeforeBinding }: ReturnType<typeof readyNamedAssignment>,
	{ duplicateCopy, sameAudience }: { duplicateCopy: boolean; sameAudience: boolean },
): keyof NamedMoveCounts | null {
	const storedName = normalizedName(row.project ?? row.session_project);
	// An older replicated session can lack a name. Only two different names conflict.
	const wireName = normalizedName(row.session_project) ?? storedName;
	if (wireName !== projectName && storedName !== projectName) return null;
	if (wireName !== storedName) return "conflictingName";
	if (duplicateCopy) return "duplicateCopy";
	if (isVerifiedLocalAuthor(store, row)) {
		if (projectName !== null) return "moved";
		return boundBeforeAssignment(store.db, row.import_key, unnamedBeforeBinding) ? "moved" : null;
	}
	if (projectName === null && isUnprovenLocalRow(store, row)) return null;
	if (!sameAudience) return null;
	return "relabeled";
}

const AUDIENCE_MISMATCH = "named_attachment_audience_mismatch";

/**
 * Whether everyone in the Space can also write the moved Project. Only then are other devices'
 * copies filed in the Project. A copy doesn't record who delivered it, and a member the Project
 * leaves out could claim another author. When the Project left someone out, those copies stay in
 * the Space, where only the Project's members receive them, and each author moves its own.
 *
 * Everyone the move listed as a Space member counts, and so does anyone in the Space now. Once
 * any of them is outside the Project, the move records it and stays that way, because a member
 * who later leaves could already have delivered a copy.
 */
function spaceAudienceMatchesProject(store: NamedAttachmentStore, key: AttachmentKey): boolean {
	const { db } = store;
	db.exec(`CREATE TABLE IF NOT EXISTS ${AUDIENCE_MISMATCH} (attempt_id TEXT PRIMARY KEY NOT NULL)`);
	const recorded = db
		.prepare(`SELECT 1 FROM ${AUDIENCE_MISMATCH} WHERE attempt_id = ?`)
		.get(key.attemptId);
	if (recorded) return false;
	if (audienceInProject(store, key)) return true;
	db.prepare(`INSERT OR IGNORE INTO ${AUDIENCE_MISMATCH}(attempt_id) VALUES (?)`).run(
		key.attemptId,
	);
	return false;
}

function audienceInProject({ db, deviceId }: NamedAttachmentStore, key: AttachmentKey): boolean {
	const current = db
		.prepare<[string], string>(
			"SELECT DISTINCT device_id FROM scope_memberships WHERE scope_id = ? AND status = 'active'",
		)
		.pluck()
		.all(key.sourceScopeId);
	const listed = readCommittedLegacyAssignment(db, key)?.participantDeviceIds ?? [];
	return [...new Set([...listed, ...current])].every(
		(member) => member === deviceId || pinnedPeerAuthorized(db, member, key.destinationScopeId),
	);
}

function relabelNamedRow(db: Database, key: AttachmentKey, row: NamedSourceRow) {
	const changed = db
		.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ? AND scope_id = ?")
		.run(key.destinationScopeId, row.id, key.sourceScopeId).changes;
	if (changed !== 1) throw new Error("named_attachment_relabel_incomplete");
}

function moveNamedRow(
	{ db, deviceId }: NamedAttachmentStore,
	key: AttachmentKey,
	row: NamedSourceRow,
	proof: ReturnType<typeof readyNamedAssignment>["proof"],
	write: NamedReassignmentWriter,
) {
	write(db, {
		memoryId: row.id,
		deviceId,
		operationId: key.attemptId,
		projectFromSession: true,
		legacySourceReceipt: proof,
		oldScopeId: key.sourceScopeId,
		newScopeId: key.destinationScopeId,
	});
	if (
		db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(row.id) !==
		key.destinationScopeId
	)
		throw new Error("named_attachment_reassignment_incomplete");
}

/** Explicit device-only move. A restart scans the rows still holding the source scope. */
export async function restampCommittedNamedAttachment(
	store: NamedAttachmentStore,
	key: AttachmentKey,
	write: NamedReassignmentWriter,
): Promise<NamedMoveCounts> {
	return (await sweepCommittedNamedAttachment(store, key, write, 0)).counts;
}

async function sweepCommittedNamedAttachment(
	store: NamedAttachmentStore,
	key: AttachmentKey,
	write: NamedReassignmentWriter,
	startAfter: number,
): Promise<{ counts: NamedMoveCounts; lastId: number }> {
	const { db } = store;
	db.transaction(() => readyNamedAssignment(store, key))();
	await ensureBackup(db);
	const counts: NamedMoveCounts = {
		moved: 0,
		relabeled: 0,
		duplicateCopy: 0,
		conflictingName: 0,
		repaired: 0,
	};
	let after = startAfter;
	for (;;) {
		const batch = db
			.transaction(() => namedMoveBatch(store, key, write, { after, counts }))
			.immediate();
		after = batch.lastId;
		if (!batch.more) return { counts, lastId: after };
		await setImmediate();
	}
}

/**
 * Rows a sweep already passed stay where it left them, and new rows get higher IDs. After one
 * full sweep, a running process only rechecks rows added since. A restart sweeps everything again.
 */
interface SweepCursor {
	lastId: number;
	/** The table's highest row when the sweep ran, which every later row ID must exceed. */
	top: string | null;
}

const sweptThrough = new Map<string | Database, Map<string, SweepCursor>>();

/** The daemon opens a new handle each tick, so a file keeps its cursors by path. */
function sweepCursors(db: Database): Map<string, SweepCursor> {
	const id = db.memory || !db.name ? db : db.name;
	const cursors = sweptThrough.get(id) ?? new Map<string, SweepCursor>();
	sweptThrough.set(id, cursors);
	return cursors;
}

/**
 * The highest memory row and what it holds. Row IDs aren't AUTOINCREMENT, so SQLite reuses an
 * ID only after the highest rows are deleted. While this row stays, every new row sorts after it.
 */
function topMemoryRow(db: Database): string | null {
	const row = db
		.prepare<[], { id: number; created_at: string; import_key: string | null }>(
			"SELECT id, created_at, import_key FROM memory_items ORDER BY id DESC LIMIT 1",
		)
		.get();
	return row ? JSON.stringify([row.id, row.created_at, row.import_key]) : null;
}

/** Where the next sweep starts. A deleted or replaced top row means an ID may be reused. */
function sweepStart(db: Database, cursor: SweepCursor | undefined): number {
	if (!cursor || cursor.top === null) return 0;
	return sameTopRow(db, cursor.top) ? cursor.lastId : 0;
}

function sameTopRow(db: Database, top: string): boolean {
	const [id, createdAt, importKey] = JSON.parse(top) as [number, string, string | null];
	const row = db
		.prepare<[number], { created_at: string; import_key: string | null }>(
			"SELECT created_at, import_key FROM memory_items WHERE id = ?",
		)
		.get(id);
	return row?.created_at === createdAt && row.import_key === importKey;
}

/**
 * Keep every committed named Project current on this device. Rows that an older client
 * later files under the Space move on the next pass. A paused source or an assignment
 * this device cannot write yet waits for a later pass.
 */
export async function restampAllCommittedNamedAttachments(
	store: NamedAttachmentStore,
	write: NamedReassignmentWriter,
): Promise<NamedMoveCounts> {
	const total: NamedMoveCounts = {
		moved: 0,
		relabeled: 0,
		duplicateCopy: 0,
		conflictingName: 0,
		repaired: 0,
	};
	const cursors = sweepCursors(store.db);
	for (const key of readCommittedAttachmentKeys(store.db)) {
		if (!store.db.transaction(() => readReadyNamedAssignment(store, key))()) continue;
		const swept = await sweepCommittedNamedAttachment(
			store,
			key,
			write,
			sweepStart(store.db, cursors.get(key.attemptId)),
		).catch((error: unknown) => {
			if (error instanceof TransferPausedError) return null;
			if (error instanceof Error && error.message === "named_attachment_unavailable") return null;
			throw error;
		});
		if (!swept) continue;
		cursors.set(key.attemptId, { lastId: swept.lastId, top: topMemoryRow(store.db) });
		for (const name of Object.keys(total) as (keyof NamedMoveCounts)[])
			total[name] += swept.counts[name];
	}
	return total;
}

function namedMoveBatch(
	store: NamedAttachmentStore,
	key: AttachmentKey,
	write: NamedReassignmentWriter,
	{ after, counts }: { after: number; counts: NamedMoveCounts },
): { lastId: number; more: boolean } {
	const { db } = store;
	const assignment = readyNamedAssignment(store, key);
	const rows = namedSourceRows(store, key.sourceScopeId, after);
	const duplicated = duplicatedCopyKeys(db, rows);
	const destinationCopy = db.prepare<[string, string]>(
		"SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id = ? LIMIT 1",
	);
	const sameAudience = spaceAudienceMatchesProject(store, key);
	for (const row of rows) {
		const sameScopeCopy = duplicated.has(copyScopeKey(row.import_key, key.sourceScopeId));
		const decision = namedRowDecision(store, row, assignment, {
			sameAudience,
			duplicateCopy:
				sameScopeCopy || Boolean(destinationCopy.get(row.import_key, key.destinationScopeId)),
		});
		if (!decision) continue;
		// A Space copy beside its moved Project copy, left by a skipped old-side move.
		if (
			decision === "duplicateCopy" &&
			!sameScopeCopy &&
			repairMovedSpaceCopy(db, store.deviceId, key, row.id)
		) {
			counts.repaired++;
			continue;
		}
		if (decision === "moved") moveNamedRow(store, key, row, assignment.proof, write);
		if (decision === "relabeled") relabelNamedRow(db, key, row);
		counts[decision]++;
	}
	return { lastId: rows.at(-1)?.id ?? after, more: rows.length === BATCH_SIZE };
}
