import { type Database, fromJson } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { recordForeignCopyChange } from "./memory-copy-provenance.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { isMemoryScopeRetired } from "./memory-scope-retirement.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { retainedMemoryTombstones } from "./memory-tombstones.js";
import { hiddenByUser, olderThanPrivateOrMovedCopy } from "./own-copy-change.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import {
	compareMoveClock,
	type HeldMoveVersion,
	type MoveClock,
	type MoveFacts,
	type MoveOutcome,
	planProjectMove,
} from "./project-move-arrival-plan.js";
import { projectMoveDeletionEvidence } from "./project-move-deletion-evidence.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import { clearMemoryRefs } from "./ref-populate.js";
import { tableExists } from "./schema-lookups.js";
import {
	getEffectiveCachedScopeAuthorization,
	getVerifiedScopeEnrollmentIdentity,
	type PinnedKeyBinding,
} from "./scope-membership-cache-read.js";
import { snapshotSessionExportKeysForMemoryIds } from "./session-export-identity-mutation.js";
import { deletedBeforeVersion } from "./snapshot-recorded-deletion.js";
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

export type MoveArrival = MoveFacts["incoming"] & { key: string };

export interface MoveArrivalPlan {
	action: MoveOutcome["action"];
	unattributed?: boolean;
	scopeId: string;
	copyId: number | null;
	copyScopeId: string | null;
	restoreLive?: boolean;
	heldDeleteClock?: MoveClock;
	discardCopyIds?: number[];
	unclear?: true;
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
		opId: string;
	},
): MoveArrivalPlan | null {
	return planStoredMove(
		db,
		{
			key: item.key,
			scopeId: item.scopeId,
			origin: item.clock[2],
			shared: true,
			state: projectMoveDeletionEvidence(db, {
				source: "incremental",
				opId: item.opId,
				clock: item.clock,
			}).kind,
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
	const boundOrigin = verified ? verified.sourceDeviceId : null;
	const stored = readMoveCopies(db, item, related).map(
		(row): HeldMoveVersion => ({
			...storedMoveVersion(db, item.key, row),
			deleteAuthorized: deletion && canDeleteMoveCopy(db, deletion.sender, row, boundOrigin),
		}),
	);
	const creator = verifiedMemoryCreator(db, item.key);
	const deleters =
		creator === null ? null : validDeleters(db, item.key, { creator, stored, related });
	const { incoming, held, verifiedOrigin } = underCreator(item, stored, {
		creator,
		boundOrigin,
		deleters,
	});
	const authorized = authorizedMovePairs(db, item, related);
	const durableDeletion = retainedMoveDeletion(db, incoming, held, {
		pairs: authorized,
		verifiedOrigin,
		deleters,
	});
	const outcome = planProjectMove({
		incoming,
		held,
		verifiedOrigin,
		durableDeletion,
		authorizeDelete: !!deletion,
		pairs: authorized,
		olderThanOwnCopy: item.state === "live" && olderThanPrivateOrMovedCopy(db, item),
	});
	return storedOutcome(
		item,
		unlessDeleted(db, incoming, outcome, { durableDeletion, alsoDeletedBy: deleters ?? [] }),
	);
}

/**
 * The arriving text and the copies here as versions of the proven creator's memory. The origin that
 * a version names is only what a device said, so it doesn't choose whose deletions or which copies
 * count. A copy that names the creator comes before one that doesn't. A copy that another member
 * deleted keeps the origin it names, so that it says nothing about the creator's versions. So does
 * an arriving removal, because any member can send one in a snapshot.
 */
function underCreator(
	item: MoveArrival,
	held: HeldMoveVersion[],
	{
		creator,
		boundOrigin,
		deleters,
	}: {
		creator: string | null;
		boundOrigin: string | null;
		deleters: ReadonlySet<string> | null;
	},
): { incoming: MoveArrival; held: HeldMoveVersion[]; verifiedOrigin: string | null } {
	if (!creator || item.state !== "live" || !item.shared || hasUnattributedOrigin(item.origin))
		return { incoming: item, held, verifiedOrigin: boundOrigin };
	const incoming = { ...item, origin: creator };
	if (held.some((copy) => copy.origin === creator || hasUnattributedOrigin(copy.origin)))
		return { incoming, held, verifiedOrigin: creator };
	const named = held.map((copy) =>
		copy.state === "deleted" && !deleters?.has(copy.clock[2])
			? copy
			: { ...copy, origin: creator, namesOther: true },
	);
	return { incoming, held: named, verifiedOrigin: creator };
}

/**
 * The devices whose deletions here, recorded or in a stored copy, count for a memory with a proven
 * creator: the creator, and each device that the coordinator's enrollment ties to the same person.
 * The latter may delete the memory in a change too (canDeleteMoveCopy). Anybody else's deletion
 * says nothing about it.
 */
function validDeleters(
	db: Database,
	key: string,
	{
		creator,
		stored,
		related,
	}: {
		creator: string;
		stored: readonly HeldMoveVersion[];
		related: ReturnType<typeof projectMovePairs>;
	},
): Set<string> {
	const scopes = [...new Set(related.flatMap(({ source, boundary }) => [source, boundary]))];
	const deleted = stored.filter(({ state }) => state === "deleted").map(({ clock }) => clock[2]);
	const authors = scopes.flatMap((scopeId) =>
		retainedMemoryTombstones(db, key, scopeId).map((deletion) => deletion.author_device_id),
	);
	const isSamePerson = (deviceId: string) =>
		scopes.some((scopeId) => {
			const person = getVerifiedScopeEnrollmentIdentity(db, { scopeId, deviceId });
			return (
				person !== null &&
				person === getVerifiedScopeEnrollmentIdentity(db, { scopeId, deviceId: creator })
			);
		});
	return new Set([creator, ...[...new Set([...authors, ...deleted])].filter(isSamePerson)]);
}

/**
 * The last check, of the version that the plan would write into a Space: the arriving one, or a
 * stored copy that would move along. A deletion that is as new or newer leaves everything as it is.
 */
function unlessDeleted(
	db: Database,
	incoming: MoveArrival,
	outcome: MoveOutcome,
	{
		durableDeletion,
		alsoDeletedBy,
	}: { durableDeletion: MoveFacts["durableDeletion"]; alsoDeletedBy: Iterable<string> },
): MoveOutcome {
	const { key } = incoming;
	if (outcome.action === "move" && outcome.copy) {
		const { copy, scopeId } = outcome;
		const { origin, clock } = copy;
		const isDeleted =
			copy.state === "live" &&
			((durableDeletion && compareMoveClock(durableDeletion.clock, clock) >= 0) ||
				deletedBeforeVersion(db, { key, scopeId, origin, clock, writer: clock[2], alsoDeletedBy }));
		return copy.namesOther || isDeleted ? { action: "none", scopeId: copy.scopeId, copy } : outcome;
	}
	if (outcome.action !== "apply" && outcome.action !== "both") return outcome;
	if (incoming.state !== "live" || !incoming.shared) return outcome;
	const { origin, clock } = incoming;
	const { scopeId } = outcome;
	return deletedBeforeVersion(db, { key, scopeId, origin, clock, writer: clock[2], alsoDeletedBy })
		? { action: "none", scopeId: incoming.scopeId }
		: outcome;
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
		discardCopyIds: outcome.discardCopyIds,
		...(outcome.unclear ? { unclear: outcome.unclear } : {}),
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
	{
		pairs,
		verifiedOrigin,
		deleters,
	}: {
		pairs: MoveFacts["pairs"];
		verifiedOrigin: string | null;
		/** Null when nothing proves the creator. Then the device that the version names counts. */
		deleters: ReadonlySet<string> | null;
	},
): MoveFacts["durableDeletion"] {
	const origin = item.origin;
	if (!item.shared || !origin || hasUnattributedOrigin(origin)) return null;
	if (verifiedOrigin && verifiedOrigin !== origin) return null;
	if (deleters && !deleters.has(origin)) return null;
	const authors = deleters ? [...deleters] : [origin];
	const scopes = deletionEvidenceScopes(item, held, pairs);
	const [newest] = scopes
		.flatMap((scopeId) => authors.map((author) => ({ scopeId, origin: author })))
		.map((from) => projectMoveDeletionEvidence(db, { source: "history", key: item.key, ...from }))
		.flatMap((evidence) => (evidence.kind === "deleted" ? [evidence.clock] : []))
		.sort((left, right) => compareMoveClock(right, left));
	return newest ? { clock: newest, scopes } : null;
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
		.prepare(`SELECT ${COPY_COLUMNS} FROM memory_items WHERE import_key = ?`)
		.all(item.key) as Copy[];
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

function storedMoveVersion(db: Database, key: string, row: Copy): HeldMoveVersion {
	const metadata = fromJson(row.metadata_json);
	const device = typeof metadata.clock_device_id === "string" ? metadata.clock_device_id : "";
	const clock = [row.rev ?? 0, row.updated_at, device] as const;
	const state = storedMoveState(db, key, row, { metadata, clock });
	return {
		id: row.id,
		scopeId: row.scope_id,
		origin: row.origin_device_id,
		shared: storedSyncVisibilityAllowed(row),
		state,
		clock,
		hiddenByUser:
			(state === "inactive" || state === "deleted") && hiddenByUser(db, { ...row, writer: device }),
	};
}

function storedMoveState(
	db: Database,
	key: string,
	row: Copy,
	{ metadata, clock }: { metadata: Record<string, unknown>; clock: MoveClock },
): HeldMoveVersion["state"] {
	if (row.active !== 0 && row.deleted_at === null) return "live";
	const { scope_id: scopeId, origin_device_id: origin } = row;
	const stored = { source: "row", key, scopeId, origin, metadata, clock } as const;
	return projectMoveDeletionEvidence(db, stored).kind;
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
	const moved = db
		.prepare(`UPDATE memory_items SET scope_id = ?, metadata_json = ?
		WHERE id = ? AND scope_id <> ?`)
		.run(
			plan.scopeId,
			changesMetadata ? JSON.stringify(metadata) : copy.metadata_json,
			plan.copyId,
			plan.scopeId,
		);
	if (moved.changes > 0) recordForeignCopyChange(db, plan.copyId);
}

export function deleteMoveCopy(db: Database, id: number): void {
	snapshotSessionExportKeysForMemoryIds(db, [id]);
	clearMemoryRefs(db, id);
	db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
}
