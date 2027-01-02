import { notSetAsideSql } from "./copies-set-aside.js";
import { type Database, fromJson } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { blankPlaceholderSql } from "./memory-author-schema.js";
import { copyRemovedHere } from "./memory-copy-provenance.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { storeTombstone } from "./memory-tombstones.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import { tableExists } from "./schema-lookups.js";
import { compareVersions } from "./version-clock.js";

type InactiveEvidence =
	| { kind: "deleted"; clock: MoveClock }
	| { kind: "retracted"; marker?: ReturnType<typeof oldReassignmentMarker> }
	| { kind: "inactive" };

type EvidenceRequest =
	| { source: "incremental"; opId: string; clock: MoveClock }
	| {
			source: "row" | "snapshot";
			key: string;
			scopeId: string | null;
			origin: string | null;
			clock: MoveClock;
			metadata: Record<string, unknown>;
			wireKind?: unknown;
	  }
	| { source: "history"; key: string; scopeId: string; origin: string };

const LEGACY_RETRACTION = "~scope-reassign:";

/** Classifies inactive evidence. Ordinary sync may still use the unclassified tombstone clock. */
export function projectMoveDeletionEvidence(
	db: Database,
	input: EvidenceRequest,
): InactiveEvidence {
	if (input.source === "incremental")
		return input.opId.startsWith(LEGACY_RETRACTION)
			? { kind: "retracted" }
			: { kind: "deleted", clock: input.clock };
	if (input.source === "history") return deletionFromHistory(db, input);
	const { key, scopeId, clock, metadata } = input;
	const marker = scopeId
		? oldReassignmentMarker(metadata.last_scope_reassignment, key, scopeId, clock[0])
		: undefined;
	if (marker) return { kind: "retracted", marker };
	if (input.source === "snapshot") {
		if (input.wireKind === "retracted") return { kind: "retracted" };
		return input.wireKind === "deleted" ? { kind: "deleted", clock } : { kind: "inactive" };
	}
	return storedInactiveEvidence(db, input);
}

function storedInactiveEvidence(
	db: Database,
	{
		key,
		scopeId,
		origin,
		clock,
		metadata,
	}: Extract<EvidenceRequest, { source: "row" | "snapshot" }>,
): InactiveEvidence {
	if (matchesClock(metadata.project_move_retraction_clock, clock)) return { kind: "retracted" };
	if (matchesClock(metadata.project_move_delete_clock, clock)) return { kind: "deleted", clock };
	if (!scopeId || !clock[2]) return { kind: "inactive" };
	if (!hasUnattributedOrigin(origin) && origin !== clock[2]) return { kind: "inactive" };
	return deletionFromHistory(db, { key, scopeId, origin: clock[2], clock });
}

function matchesClock(value: unknown, clock: MoveClock): boolean {
	return Array.isArray(value) && value.length === 3 && clock.every((part, i) => part === value[i]);
}

function retainedTombstone(
	db: Database,
	key: string,
	scopeId: string,
	origin: string,
): { clock: MoveClock; personDelete: MoveClock | null } | null {
	if (!tableExists(db, "memory_tombstones")) return null;
	const row = db
		.prepare(`SELECT * FROM memory_tombstones
		WHERE import_key = ? AND scope_id = ? AND author_device_id = ?`)
		.get(key, scopeId, origin) as
		| {
				clock_rev: number;
				clock_updated_at: string;
				clock_device_id: string;
				person_delete_clock?: string | null;
		  }
		| undefined;
	if (!row) return null;
	return {
		clock: [row.clock_rev, row.clock_updated_at, row.clock_device_id],
		personDelete: row.person_delete_clock
			? (JSON.parse(row.person_delete_clock) as MoveClock)
			: null,
	};
}

function deletionFromHistory(
	db: Database,
	{
		key,
		scopeId,
		origin,
		clock,
	}: { key: string; scopeId: string; origin: string; clock?: MoveClock },
): InactiveEvidence {
	const retained = retainedTombstone(db, key, scopeId, origin);
	const stored = retained?.personDelete;
	const candidate = clock ?? retained?.clock;
	if (!candidate || candidate[2] !== origin) return { kind: "inactive" };
	const op = db
		.prepare(`SELECT op_id FROM replication_ops
		WHERE entity_type = 'memory_item' AND entity_id = ? AND scope_id = ? AND op_type = 'delete'
		AND device_id = clock_device_id AND clock_device_id = ?
		AND clock_rev = ? AND clock_updated_at = ?
		ORDER BY op_id GLOB '~scope-reassign:*' LIMIT 1`)
		.pluck()
		.get(key, scopeId, origin, candidate[0], candidate[1]);
	const legacy = typeof op === "string" && op.startsWith(LEGACY_RETRACTION);
	if (legacy && clock) return { kind: "retracted" };
	const opClock = typeof op === "string" && !legacy ? candidate : null;
	const storedClock = stored && (!clock || compareVersions(stored, clock) === 0) ? stored : null;
	const proof =
		storedClock && (!opClock || compareVersions(storedClock, opClock) > 0) ? storedClock : opClock;
	return proof ? { kind: "deleted", clock: proof } : { kind: "inactive" };
}

interface RemovedRow {
	import_key: string | null;
	scope_id: string | null;
	rev: number | null;
	updated_at: string;
	active: number | null;
	deleted_at: string | null;
	metadata_json: string | null;
	/** Whether the row has no text, as after a deletion of a memory that was never here. */
	blank: number;
}

/**
 * Filed before the device named in a removed row's clock, so that no read by device finds it.
 * 0.54.0 to 0.55.3 wrote `removed-row:`, also when another copy was still shown. Those records
 * refuse nothing, because they don't say which it was.
 */
export const REMOVED_ROW_AUTHOR = "dropped-row:";

/** Whether this device shows a copy of the memory in the Space. A copy that was set aside isn't. */
export const isShownInSpace = (db: Database, key: string, scopeId: string): boolean =>
	db
		.prepare(`SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id = ? AND active = 1
			AND deleted_at IS NULL AND ${notSetAsideSql(db, "memory_items.id")}`)
		.get(key, scopeId) !== undefined;

/**
 * Call before removing another writer's row: keeps the deletion that only the row may hold. While
 * the row was here, it refused text of the memory in its Space that wasn't newer, and the record
 * goes on doing that (snapshot-recorded-deletion.ts). It does nothing else: it isn't sent and
 * removes no copy, and it isn't filed as the device's own deletion, because a row's clock can name a
 * device that never sent one.
 *
 * Nothing is recorded while another copy is shown in the Space, because its text has to be able to
 * come back. So call this for every row that goes before the first one is removed. A copy removed
 * from this device only, or left behind by a move, is no deletion. Neither is one that was hidden
 * here and has no deletion time.
 */
export function recordDeletionBeforeRemoval(db: Database, memoryId: number): void {
	if (!tableExists(db, "memory_tombstones")) return;
	const row = db
		.prepare(`SELECT import_key, scope_id, rev, updated_at, active, deleted_at, metadata_json,
			${blankPlaceholderSql("memory_items")} AS blank FROM memory_items WHERE id = ?`)
		.get(memoryId) as RemovedRow | undefined;
	if (!row?.import_key || !row.scope_id) return;
	if (row.active !== 0 || !row.deleted_at) return;
	if (copyRemovedHere(db, memoryId)) return;
	const metadata = fromJson(row.metadata_json);
	const author = metadata.clock_device_id;
	if (typeof author !== "string" || !author) return;
	const key = row.import_key;
	const scopeId = row.scope_id;
	if (isShownInSpace(db, key, scopeId)) return;
	const clock: MoveClock = [Number(row.rev ?? 0), row.updated_at, author];
	const request = { source: "row", key, scopeId, origin: author, clock, metadata } as const;
	if (projectMoveDeletionEvidence(db, request).kind === "retracted") return;
	// The limit for unproven deletions counts those that may be of a memory that was never here.
	storeRemovedRowRecord(db, { key, scopeId, clock, filedUnder: author, verified: row.blank === 0 });
}

function storeRemovedRowRecord(
	db: Database,
	{
		key,
		scopeId,
		clock,
		filedUnder,
		verified,
	}: { key: string; scopeId: string; clock: MoveClock; filedUnder: string; verified: boolean },
): void {
	const filedAs = `${REMOVED_ROW_AUTHOR}${filedUnder}`;
	const held = retainedTombstone(db, key, scopeId, filedAs);
	storeTombstone(
		db,
		{
			import_key: key,
			scope_id: scopeId,
			author_device_id: filedAs,
			clock_rev: clock[0],
			clock_updated_at: clock[1],
			clock_device_id: clock[2],
			verified,
		},
		{ replaceClock: !held || compareVersions(clock, held.clock) > 0 },
	);
}

/**
 * For a deletion that no row is stored for. It keeps out text of the memory in the Space that isn't
 * newer, as the record of a removed row does. It removes no copy and isn't sent.
 *
 * `sender` is the device of the connection. Any row can name any writer, so the record is filed
 * under the sender: one for each memory and Space, and the sender's limit holds.
 */
export function recordDeletionWithoutRow(
	db: Database,
	{ sender, ...deletion }: { key: string; scopeId: string; clock: MoveClock; sender: string },
): void {
	if (!tableExists(db, "memory_tombstones")) return;
	storeRemovedRowRecord(db, { ...deletion, filedUnder: sender, verified: false });
}

/** Accept a deletion clock only after the caller authenticates the writer and accepts the write. */
export function retainPersonMoveDelete(
	db: Database,
	{
		key,
		scopeId,
		author,
		clock,
		verified,
	}: {
		key: string;
		scopeId: string;
		author: string;
		clock: MoveClock;
		verified: boolean;
	},
): void {
	if (!tableExists(db, "memory_tombstones")) return;
	const retained = retainedTombstone(db, key, scopeId, author);
	storeTombstone(
		db,
		{
			import_key: key,
			scope_id: scopeId,
			author_device_id: author,
			clock_rev: clock[0],
			clock_updated_at: clock[1],
			clock_device_id: clock[2],
			verified,
		},
		{ replaceClock: !retained || compareVersions(clock, retained.clock) > 0 },
	);
	const previous = retained?.personDelete;
	if (previous && compareVersions(previous, clock) >= 0) return;
	db.prepare(`UPDATE memory_tombstones SET person_delete_clock = ?
		WHERE import_key = ? AND scope_id = ? AND author_device_id = ?`).run(
		JSON.stringify(clock),
		key,
		scopeId,
		author,
	);
}

/** Forwarded snapshots preserve row evidence. The creator can also supply a durable delete. */
export function retainSnapshotMoveDelete(
	db: Database,
	{
		key,
		scopeId,
		origin,
		peer,
		clock,
	}: {
		key: string;
		scopeId: string;
		origin: unknown;
		peer: string;
		clock: MoveClock;
	},
): void {
	if (origin !== peer || hasUnattributedOrigin(peer) || clock[2] !== peer) return;
	const creator = tableExists(db, "memory_source_bindings") && getVerifiedMemorySource(db, key);
	if (creator && creator.sourceDeviceId !== peer) return;
	retainPersonMoveDelete(db, { key, scopeId, author: peer, clock, verified: Boolean(creator) });
}

/** The old-side op leaves its exact revision and scope pair in the row's metadata. */
function oldReassignmentMarker(value: unknown, key: string, scopeId: string, revision: number) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const marker = value as Record<string, unknown>;
	if (marker.side !== "old" || marker.memory_id !== key || marker.revision !== revision)
		return undefined;
	const operation = marker.operation_id;
	if (typeof operation !== "string" || !operation) return undefined;
	const { old_scope_id: oldScope, new_scope_id: newScope } = marker;
	if (typeof oldScope !== "string" || typeof newScope !== "string" || oldScope === newScope)
		return undefined;
	if (oldScope !== scopeId && newScope !== scopeId) return undefined;
	return {
		operation_id: operation,
		memory_id: key,
		revision,
		side: "old" as const,
		old_scope_id: oldScope,
		new_scope_id: newScope,
	};
}
