import { type Database, fromJson } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { isMemoryScopeRetired } from "./memory-scope-retirement.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { retainedMemoryTombstoneClock, storeTombstone } from "./memory-tombstones.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import {
	compareMoveClock,
	type HeldMoveVersion,
	type MoveClock,
	type MoveFacts,
	type MoveOutcome,
	type MoveState,
	planProjectMove,
} from "./project-move-arrival-plan.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import { clearMemoryRefs } from "./ref-populate.js";
import { tableExists } from "./schema-lookups.js";
import {
	getEffectiveCachedScopeAuthorization,
	getVerifiedScopeEnrollmentIdentity,
	type PinnedKeyBinding,
} from "./scope-membership-cache-read.js";
import { snapshotSessionExportKeysForMemoryIds } from "./session-export-identity-mutation.js";
import { storedSyncVisibilityAllowed } from "./sync-visibility.js";

interface Copy {
	id: number;
	scope_id: string;
	origin_device_id: string | null;
	visibility: string | null;
	metadata_json: string | null;
	active: number | null;
	deleted_at: string | null;
	rev: number | null;
	updated_at: string;
}

export type MoveArrival = MoveFacts["incoming"] & { key: string; storedId?: number };

export interface MoveArrivalPlan {
	action: MoveOutcome["action"];
	unattributed?: boolean;
	scopeId: string;
	copyId: number | null;
	copyScopeId: string | null;
	restoreLive?: boolean;
	heldDeleteClock?: MoveClock;
	discardStoredArrival?: true;
}

export function projectMovePairs(db: Database) {
	return listProjectBoundaryMigrationRecords(db).flatMap((record) =>
		record.state === "committed" && record.additionalSourceScopeIds.length === 0
			? [{ source: record.sourceScopeId, boundary: record.boundaryScopeId }]
			: [],
	);
}

type DeleteSender = { deviceId: string; binding: PinnedKeyBinding } | null;

/** A delete's sender may be another device of the creator's person. */
export function decideProjectMoveDelete(
	db: Database,
	item: {
		key: string;
		scopeId: string;
		clock: MoveClock;
		sender: DeleteSender;
		retraction: boolean;
	},
): MoveArrivalPlan | null {
	return planStoredMove(
		db,
		{
			key: item.key,
			scopeId: item.scopeId,
			origin: item.clock[2],
			shared: true,
			state: item.retraction ? "retracted" : "deleted",
			kind: "delete",
			clock: item.clock,
		},
		projectMovePairs(db),
		{ sender: item.sender },
	);
}

function canDeleteMoveCopy(
	db: Database,
	sender: DeleteSender,
	row: Copy,
	verifiedOrigin: string | null,
): boolean {
	const { scope_id: scopeId, origin_device_id: origin } = row;
	if (!sender || !origin || hasUnattributedOrigin(origin)) return false;
	if (!storedSyncVisibilityAllowed(row) || isProjectScopeWithdrawn(db, scopeId)) return false;
	if (verifiedOrigin && verifiedOrigin !== origin) return false;
	if (origin === sender.deviceId) return true;
	const senderIdentity = getVerifiedScopeEnrollmentIdentity(db, {
		scopeId,
		deviceId: sender.deviceId,
		...sender.binding,
	});
	return (
		senderIdentity !== null &&
		senderIdentity === getVerifiedScopeEnrollmentIdentity(db, { scopeId, deviceId: origin })
	);
}

export function decideProjectMoveArrival(
	db: Database,
	item: MoveArrival,
	pairs = projectMovePairs(db),
): MoveArrivalPlan | null {
	return planStoredMove(db, item, pairs);
}

function planStoredMove(
	db: Database,
	item: MoveArrival,
	pairs: ReturnType<typeof projectMovePairs>,
	deletion?: { sender: DeleteSender },
): MoveArrivalPlan | null {
	const related = pairs.filter(
		({ source, boundary }) => item.scopeId === source || item.scopeId === boundary,
	);
	if (!related.length) return null;
	const verified =
		tableExists(db, "memory_source_bindings") && getVerifiedMemorySource(db, item.key);
	const verifiedOrigin = verified ? verified.sourceDeviceId : null;
	const held = readMoveCopies(db, item, related).map(
		(row): HeldMoveVersion => ({
			...storedMoveVersion(db, item.key, row),
			deleteAuthorized: deletion && canDeleteMoveCopy(db, deletion.sender, row, verifiedOrigin),
		}),
	);
	const authorized = authorizedMovePairs(db, item, related);
	const outcome = planProjectMove({
		incoming: item,
		held,
		verifiedOrigin,
		durableDeletion: retainedMoveDeletion(db, item, held, authorized, verifiedOrigin),
		authorizeDelete: !!deletion,
		cleanup: item.storedId !== undefined,
		pairs: authorized,
	});
	return storedOutcome(item, outcome);
}

function storedOutcome(item: MoveArrival, outcome: MoveOutcome): MoveArrivalPlan {
	if (outcome.action === "ordinary")
		return {
			action: "ordinary",
			unattributed: outcome.reason === "unattributed",
			scopeId: item.scopeId,
			copyId: null,
			copyScopeId: null,
		};
	return {
		action: outcome.action,
		scopeId: outcome.scopeId,
		copyId: outcome.copy?.id ?? null,
		copyScopeId: outcome.copy?.scopeId ?? null,
		restoreLive: item.state === "live" && !!outcome.copy && outcome.copy.state !== "live",
		heldDeleteClock: outcome.copy?.state === "deleted" ? outcome.copy.clock : undefined,
		discardStoredArrival: outcome.discardStoredArrival,
	};
}

function deletionEvidenceScopes(
	item: MoveArrival,
	held: readonly HeldMoveVersion[],
	pairs: MoveFacts["pairs"],
): string[] {
	const eligible = pairs.filter(({ canUseBoundary }) => canUseBoundary);
	const anchored = eligible.filter(
		({ boundary }) =>
			item.scopeId === boundary ||
			item.reassignmentBoundary === boundary ||
			held.some((row) => row.scopeId === boundary && row.shared && row.origin === item.origin),
	);
	const [anchor, other] = anchored;
	const pair = other ? undefined : (anchor ?? (pairs.length === 1 && eligible[0]));
	return pair ? [pair.source, pair.boundary] : [item.scopeId];
}

function retainedMoveDeletion(
	db: Database,
	item: MoveArrival,
	held: readonly HeldMoveVersion[],
	pairs: MoveFacts["pairs"],
	verifiedOrigin: string | null,
): MoveClock | null {
	const origin = item.origin;
	if (item.state !== "live" || !origin || hasUnattributedOrigin(origin)) return null;
	if (verifiedOrigin && verifiedOrigin !== origin) return null;
	let newest: MoveClock | null = null;
	for (const scope of deletionEvidenceScopes(item, held, pairs)) {
		const clock = retainedMemoryTombstoneClock(db, item.key, scope, origin);
		if (clock && (!newest || compareMoveClock(clock, newest) > 0)) newest = clock;
	}
	return newest;
}

const COPY_COLUMNS =
	"id, scope_id, origin_device_id, visibility, metadata_json, active, deleted_at, rev, updated_at";

function readMoveCopies(
	db: Database,
	item: MoveArrival,
	pairs: ReturnType<typeof projectMovePairs>,
): Copy[] {
	const scopes = new Set(pairs.flatMap(({ source, boundary }) => [source, boundary]));
	const copies = db
		.prepare(`SELECT ${COPY_COLUMNS} FROM memory_items WHERE import_key = ? AND id IS NOT ?`)
		.all(item.key, item.storedId ?? null) as Copy[];
	return copies.filter(({ scope_id }) => scopes.has(scope_id));
}

function authorizedMovePairs(
	db: Database,
	item: MoveArrival,
	pairs: ReturnType<typeof projectMovePairs>,
) {
	return pairs.map((pair) => ({
		...pair,
		canUseBoundary:
			!isProjectScopeWithdrawn(db, pair.boundary) &&
			(item.scopeId === pair.boundary || canReceiveBoundary(db, item.key, pair.boundary)),
	}));
}

function canReceiveBoundary(db: Database, key: string, scopeId: string): boolean {
	if (isMemoryScopeRetired(db, key, scopeId)) return false;
	const self = db.prepare("SELECT device_id, public_key FROM sync_device").get() as
		| { device_id: string; public_key: string }
		| undefined;
	return (
		self !== undefined &&
		getEffectiveCachedScopeAuthorization(db, {
			scopeId,
			deviceId: self.device_id,
			expectedPublicKey: self.public_key,
		}).authorized
	);
}

export function stampMoveMetadata(
	metadata: Record<string, unknown>,
	fromScope: string | null | undefined,
	toScope: string | null,
): Record<string, unknown> {
	if (toScope && toScope !== fromScope && typeof metadata.scope_id === "string")
		metadata.scope_id = toScope;
	return metadata;
}

/** A snapshot can supply a delete without recording an incremental op. */
export function markProjectMoveDeletion(metadata: Record<string, unknown>, clock: MoveClock): void {
	metadata.project_move_delete_clock = clock;
}

export function markProjectMoveRetraction(
	metadata: Record<string, unknown>,
	clock: MoveClock,
): void {
	metadata.project_move_retraction_clock = clock;
}

/** A forwarded snapshot can preserve row evidence, but only the writer's own delete is retained. */
export function retainProjectMoveSnapshotDeletion(
	db: Database,
	{
		key,
		scopeId,
		origin,
		peer,
		clock,
	}: { key: string; scopeId: string; origin: unknown; peer: string; clock: MoveClock },
): void {
	if (
		typeof origin !== "string" ||
		hasUnattributedOrigin(origin) ||
		origin !== peer ||
		clock[2] !== peer
	)
		return;
	if (!tableExists(db, "memory_tombstones")) return;
	const creator = tableExists(db, "memory_source_bindings") && getVerifiedMemorySource(db, key);
	if (creator && creator.sourceDeviceId !== peer) return;
	const stored = retainedMemoryTombstoneClock(db, key, scopeId, origin);
	if (stored && compareMoveClock(stored, clock) >= 0) return;
	storeTombstone(
		db,
		{
			import_key: key,
			scope_id: scopeId,
			author_device_id: origin,
			clock_rev: clock[0],
			clock_updated_at: clock[1],
			clock_device_id: clock[2],
			verified: Boolean(creator),
		},
		{ replaceClock: true },
	);
}

/** The old-side op leaves its exact revision and scope pair in the row's metadata. */
export function oldReassignmentMarker(
	value: unknown,
	key: string,
	scopeId: string,
	revision: number,
) {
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

function storedInactiveMoveState(
	db: Database,
	key: string,
	row: Pick<Copy, "scope_id" | "origin_device_id">,
	metadata: Record<string, unknown>,
	clock: MoveClock,
): Exclude<MoveState, "live"> {
	if (oldReassignmentMarker(metadata.last_scope_reassignment, key, row.scope_id, clock[0]))
		return "retracted";
	if (JSON.stringify(metadata.project_move_retraction_clock) === JSON.stringify(clock))
		return "retracted";
	if (JSON.stringify(metadata.project_move_delete_clock) === JSON.stringify(clock))
		return "deleted";
	const opId = db
		.prepare(`SELECT op_id FROM replication_ops WHERE entity_type = 'memory_item'
		AND entity_id = ? AND scope_id = ? AND op_type = 'delete'
		AND clock_rev = ? AND clock_updated_at = ? AND clock_device_id = ? LIMIT 1`)
		.pluck()
		.get(key, row.scope_id, ...clock);
	if (typeof opId === "string")
		return opId.startsWith("~scope-reassign:") ? "retracted" : "deleted";
	const durable =
		row.origin_device_id &&
		retainedMemoryTombstoneClock(db, key, row.scope_id, row.origin_device_id);
	return durable && compareMoveClock(durable, clock) === 0 ? "deleted" : "inactive";
}

export function snapshotInactiveMoveEvidence(
	db: Database,
	key: string,
	scopeId: string | null,
	origin: string | null,
	metadata: Record<string, unknown>,
	clock: MoveClock,
) {
	const kind = scopeId
		? storedInactiveMoveState(
				db,
				key,
				{ scope_id: scopeId, origin_device_id: origin },
				metadata,
				clock,
			)
		: "inactive";
	const marker =
		scopeId && kind === "retracted"
			? oldReassignmentMarker(metadata.last_scope_reassignment, key, scopeId, clock[0])
			: undefined;
	return { kind, marker };
}

function storedMoveVersion(db: Database, key: string, row: Copy): HeldMoveVersion {
	const metadata = fromJson(row.metadata_json);
	const device = typeof metadata.clock_device_id === "string" ? metadata.clock_device_id : "";
	const clock = [row.rev ?? 0, row.updated_at, device] as const;
	return {
		id: row.id,
		scopeId: row.scope_id,
		origin: row.origin_device_id,
		shared: storedSyncVisibilityAllowed(row),
		state:
			row.active !== 0 && row.deleted_at === null
				? "live"
				: storedInactiveMoveState(db, key, row, metadata, clock),
		clock,
	};
}

export function keepMoveCopy(db: Database, plan: MoveArrivalPlan): void {
	if (plan.action !== "move" || plan.copyId === null) return;
	const copy = db
		.prepare(`SELECT metadata_json, json_valid(metadata_json) AS valid
		FROM memory_items WHERE id = ?`)
		.get(plan.copyId) as { metadata_json: string | null; valid: number } | undefined;
	if (!copy) return;
	const metadata = fromJson(copy.valid ? copy.metadata_json : null);
	const changesMetadata = typeof metadata.scope_id === "string" || !!plan.heldDeleteClock;
	stampMoveMetadata(metadata, plan.copyScopeId, plan.scopeId);
	// The delete op that proved this state still carries the older scope.
	if (plan.heldDeleteClock) markProjectMoveDeletion(metadata, plan.heldDeleteClock);
	db.prepare(`UPDATE memory_items SET scope_id = ?, metadata_json = ?
		WHERE id = ? AND scope_id <> ?`).run(
		plan.scopeId,
		changesMetadata ? JSON.stringify(metadata) : copy.metadata_json,
		plan.copyId,
		plan.scopeId,
	);
}

export function deleteMoveCopy(db: Database, id: number): void {
	snapshotSessionExportKeysForMemoryIds(db, [id]);
	clearMemoryRefs(db, id);
	db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
}

/** Treat each already-received boundary row as the arrival, without matching it to itself. */
export function reconcilePreviouslyPulledProjectMove(
	db: Database,
	source: string,
	boundary: string,
) {
	const retained = tableExists(db, "memory_tombstones");
	const retainedCandidates = retained
		? `OR EXISTS (
		SELECT 1 FROM memory_tombstones t WHERE t.import_key = b.import_key
		AND t.author_device_id = b.origin_device_id AND t.scope_id IN (?, ?))`
		: "";
	const current = db
		.prepare(`SELECT ${COPY_COLUMNS}, import_key FROM memory_items b
		WHERE scope_id = ? AND import_key IS NOT NULL AND (
		 EXISTS (SELECT 1 FROM memory_items s WHERE s.scope_id = ?
		 AND s.import_key = b.import_key AND s.origin_device_id = b.origin_device_id)
		 ${retainedCandidates})`)
		.all(boundary, source, ...(retained ? [source, boundary] : [])) as Array<
		Copy & { import_key: string }
	>;
	for (const row of current) {
		const version = storedMoveVersion(db, row.import_key, row);
		const plan = decideProjectMoveArrival(
			db,
			{
				...version,
				kind: version.state === "deleted" ? "delete" : "upsert",
				key: row.import_key,
				storedId: row.id,
			},
			[{ source, boundary }],
		);
		if (plan?.discardStoredArrival) {
			deleteMoveCopy(db, row.id);
			continue;
		}
		if (plan?.copyId == null) continue;
		if (plan.action === "move" || plan.action === "none") {
			keepMoveCopy(db, plan);
			deleteMoveCopy(db, row.id);
		} else if (plan.action === "apply" || plan.action === "both") {
			deleteMoveCopy(db, plan.copyId);
		}
	}
}
