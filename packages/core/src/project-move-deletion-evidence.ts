import type { Database } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { storeTombstone } from "./memory-tombstones.js";
import { compareMoveClock, type MoveClock } from "./project-move-arrival-plan.js";
import { tableExists } from "./schema-lookups.js";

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
	const storedClock = stored && (!clock || compareMoveClock(stored, clock) === 0) ? stored : null;
	const proof =
		storedClock && (!opClock || compareMoveClock(storedClock, opClock) > 0) ? storedClock : opClock;
	return proof ? { kind: "deleted", clock: proof } : { kind: "inactive" };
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
		{ replaceClock: !retained || compareMoveClock(clock, retained.clock) > 0 },
	);
	const previous = retained?.personDelete;
	if (previous && compareMoveClock(previous, clock) >= 0) return;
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
