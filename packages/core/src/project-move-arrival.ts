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
	isLaterVersion,
	isNewerMoment,
	type MoveClock,
	type MoveFacts,
	type MoveOutcome,
	planProjectMove,
	type UnclearCopy,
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

export type MoveArrival = MoveFacts["incoming"] & {
	key: string;
	/** The arriving version has no title or no text. No released version sends one. */
	lacksText?: boolean;
};

/** An empty text is a text. A null counts as missing, because sync keeps the stored text for it. */
export function lacksText(payload: Record<string, unknown> | null): boolean {
	return typeof payload?.title !== "string" || typeof payload.body_text !== "string";
}

export interface MoveArrivalPlan {
	action: MoveOutcome["action"];
	unattributed?: boolean;
	scopeId: string;
	copyId: number | null;
	copyScopeId: string | null;
	restoreLive?: boolean;
	heldDeleteClock?: MoveClock;
	discardCopyIds?: number[];
	unclear?: UnclearCopy;
	/** Set on a "none" that leaves a version out because it came without its title or text. */
	withoutText?: true;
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

/**
 * The stored copies, and which of them a deletion in a change may remove. A newer one from the
 * proven creator removes the only copy, or both copies of the move, whatever they name. An older
 * one decides nothing, and may not move a copy.
 */
function withDeletionRights(
	db: Database,
	item: MoveArrival,
	rows: readonly Copy[],
	{
		pairs,
		sender,
		creator,
		boundOrigin,
	}: {
		pairs: ReturnType<typeof projectMovePairs>;
		sender: DeleteSender;
		creator: string | null;
		boundOrigin: string | null;
	},
): HeldMoveVersion[] {
	const copies = rows.map((row) => ({ row, copy: storedMoveVersion(db, item.key, row) }));
	const isCreators =
		item.state === "deleted" &&
		creator !== null &&
		sender?.deviceId === creator &&
		isOnlyCopyOrOneMove(db, item.key, copies, pairs);
	return copies.map(({ row, copy }) => {
		const deletedByCreator =
			isCreators && mayBeDeletedHere(db, row) && isNewerMoment(item.clock, copy.clock);
		const deleteAuthorized = deletedByCreator || canDeleteMoveCopy(db, sender, row, boundOrigin);
		return { ...copy, deletedByCreator, deleteAuthorized };
	});
}

/**
 * Whether a deletion changes no copy but is still recorded, as it is when no copy is stored.
 * Otherwise the version that it deleted could arrive later and be stored beside a newer copy.
 */
function isOnlyRecorded(
	item: MoveArrival,
	held: readonly HeldMoveVersion[],
	outcome: MoveOutcome,
	creator: string | null,
): boolean {
	if (!creator || item.state !== "deleted" || outcome.action !== "none" || outcome.unclear)
		return false;
	// The caller records this one with the copy, which proves its creator.
	if (outcome.copy?.origin === creator) return false;
	return (
		item.origin === creator ||
		held.some((copy) => copy.deleteAuthorized && copy.origin === item.origin)
	);
}

/** Whether no other copy of the memory is stored than this one, or these two live ones of a move. */
function isOnlyCopyOrOneMove(
	db: Database,
	key: string,
	copies: readonly { copy: HeldMoveVersion }[],
	pairs: ReturnType<typeof projectMovePairs>,
): boolean {
	const count = db
		.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(key);
	if (count !== copies.length || copies.length > 2) return false;
	if (copies.length === 1) return true;
	const liveIn = (scopeId: string) =>
		copies.some(({ copy }) => copy.scopeId === scopeId && copy.state === "live");
	return pairs.some(({ source, boundary }) => liveIn(source) && liveIn(boundary));
}

function mayBeDeletedHere(db: Database, row: Copy): boolean {
	return (
		!!row.origin_device_id &&
		!hasUnattributedOrigin(row.origin_device_id) &&
		storedSyncVisibilityAllowed(row) &&
		!isProjectScopeWithdrawn(db, row.scope_id)
	);
}

function canDeleteMoveCopy(
	db: Database,
	sender: DeleteSender,
	row: Copy,
	boundOrigin: string | null,
): boolean {
	const { scope_id: scopeId, origin_device_id: origin } = row;
	if (!sender || !origin || !mayBeDeletedHere(db, row)) return false;
	if (boundOrigin && boundOrigin !== origin) return false;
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
	const creator = verifiedMemoryCreator(db, item.key);
	const rows = readMoveCopies(db, item, related);
	const stored = deletion
		? withDeletionRights(db, item, rows, {
				pairs: related,
				sender: deletion.sender,
				creator,
				boundOrigin,
			})
		: rows.map((row) => storedMoveVersion(db, item.key, row));
	const authorized = authorizedMovePairs(db, item, related);
	const deleters =
		creator === null ? null : validDeleters(db, item, { creator, stored, pairs: authorized });
	const { incoming, held, verifiedOrigin } = underCreator(item, stored, {
		creator,
		boundOrigin,
		deleters,
		isSnapshotRemoval: item.kind === "delete" && !deletion,
	});
	const durableDeletion = retainedMoveDeletion(db, incoming, held, {
		pairs: authorized,
		verifiedOrigin,
		deleters,
	});
	const outcome = planProjectMove({
		incoming,
		held,
		verifiedOrigin,
		creatorProven: creator !== null,
		durableDeletion,
		authorizeDelete: !!deletion,
		pairs: authorized,
		olderThanOwnCopy: item.state === "live" && olderThanPrivateOrMovedCopy(db, item),
	});
	const evidence = { pairs: authorized, creator, deleters };
	if (outcome.action === "ordinary" && creatorDeleted(db, item, held, evidence))
		return storedOutcome(item, { action: "none", scopeId: item.scopeId });
	const byNamedDevice = namedDeviceDeletion(db, item, stored, {
		...evidence,
		boundOrigin,
		writtenTo: outcome.action === "ordinary" ? item.scopeId : outcome.scopeId,
	});
	if (byNamedDevice) return storedOutcome(item, withoutVersion(item, outcome, byNamedDevice));
	if (deletion && isOnlyRecorded(item, held, outcome, creator))
		return storedOutcome(item, { action: "apply", scopeId: item.scopeId });
	const rights = { durableDeletion, alsoDeletedBy: deleters ?? [] };
	const written = unlessDeleted(db, incoming, outcome, rights);
	return unlessTextMissing(item, stored, storedOutcome(item, written));
}

/**
 * Whether the proven creator, or another device of that person, deleted this version or a newer one
 * in a Space of the move. The rules for moves leave out a version or copy that names no origin, but
 * the deletion counts for it as well.
 */
function creatorDeleted(
	db: Database,
	item: MoveArrival,
	held: readonly HeldMoveVersion[],
	{
		pairs,
		creator,
		deleters,
	}: {
		pairs: MoveFacts["pairs"];
		creator: string | null;
		deleters: ReadonlySet<string> | null;
	},
): boolean {
	if (!creator || item.state !== "live" || !item.shared) return false;
	const evidence = { pairs, verifiedOrigin: creator, deleters };
	const deletion = retainedMoveDeletion(db, { ...item, origin: creator }, held, evidence);
	return !!deletion && !isLaterVersion(item.clock, deletion.clock);
}

/**
 * The arriving text and the copies here as versions of the proven creator's memory. The origin that
 * a version names is only what a device said, so it doesn't choose whose deletions or which copies
 * count. A copy that names the creator comes before one that doesn't. A copy that another member
 * deleted keeps the origin it names, so that it says nothing about the creator's versions. So does
 * an arriving removal, because any member can send one in a snapshot. It moves no copy that names
 * somebody else.
 */
function underCreator(
	item: MoveArrival,
	held: HeldMoveVersion[],
	{
		creator,
		boundOrigin,
		deleters,
		isSnapshotRemoval,
	}: {
		creator: string | null;
		boundOrigin: string | null;
		deleters: ReadonlySet<string> | null;
		/** The author check decides whether a removal in a change may move a copy. */
		isSnapshotRemoval: boolean;
	},
): { incoming: MoveArrival; held: HeldMoveVersion[]; verifiedOrigin: string | null } {
	if (!creator || !item.shared || hasUnattributedOrigin(item.origin))
		return { incoming: item, held, verifiedOrigin: boundOrigin };
	if (item.state !== "live") {
		const staying = held.map((copy) =>
			copy.origin === creator ? copy : { ...copy, namesOther: "as the arrival" as const },
		);
		return {
			incoming: item,
			held: isSnapshotRemoval ? staying : held,
			verifiedOrigin: boundOrigin,
		};
	}
	const incoming = { ...item, origin: creator };
	if (held.some((copy) => copy.origin === creator || hasUnattributedOrigin(copy.origin)))
		return { incoming, held, verifiedOrigin: creator };
	const named = held.map((copy) =>
		copy.state === "deleted" && !deleters?.has(copy.clock[2])
			? copy
			: {
					...copy,
					origin: creator,
					namesOther:
						copy.origin === item.origin ? ("as the arrival" as const) : ("differently" as const),
				},
	);
	return { incoming, held: named, verifiedOrigin: creator };
}

/**
 * The devices whose deletions here, recorded or in a stored copy, count for a memory with a proven
 * creator: the creator, and each device that the coordinator's enrollment ties to the same person
 * in a Space of the move that the memory belongs to.
 * The latter may delete the memory in a change too (canDeleteMoveCopy). Anybody else's deletion
 * says nothing about it.
 */
function validDeleters(
	db: Database,
	item: MoveArrival,
	{
		creator,
		stored,
		pairs,
	}: { creator: string; stored: readonly HeldMoveVersion[]; pairs: MoveFacts["pairs"] },
): Set<string> {
	const scopes =
		item.state === "live"
			? creatorsMoveScopes(item, creator, stored, pairs)
			: deletionEvidenceScopes(item, stored, pairs);
	const deleted = stored.filter(({ state }) => state === "deleted").map(({ clock }) => clock[2]);
	const authors = scopes.flatMap((scopeId) =>
		retainedMemoryTombstones(db, item.key, scopeId).map((deletion) => deletion.author_device_id),
	);
	const others = [...new Set([...authors, ...deleted])];
	return new Set([creator, ...others.filter((id) => isSamePerson(db, creator, id, scopes))]);
}

/** The Spaces of the move that the creator's copies show, or else any copy of the memory. */
function creatorsMoveScopes(
	item: MoveArrival,
	creator: string,
	stored: readonly HeldMoveVersion[],
	pairs: MoveFacts["pairs"],
): string[] {
	const named = stored.filter(({ origin }) => origin === creator);
	const copies = (named.length ? named : stored).map((copy) => ({ ...copy, origin: creator }));
	return deletionEvidenceScopes({ ...item, origin: creator }, copies, pairs);
}

/** Whether the coordinator's enrollment for one of these Spaces names one person for both devices. */
function isSamePerson(
	db: Database,
	creator: string,
	deviceId: string,
	scopes: readonly string[],
): boolean {
	if (!deviceId.trim()) return false;
	return scopes.some((scopeId) => {
		const person = getVerifiedScopeEnrollmentIdentity(db, { scopeId, deviceId });
		return (
			person !== null &&
			person === getVerifiedScopeEnrollmentIdentity(db, { scopeId, deviceId: creator })
		);
	});
}

/** Copies that a deletion by the device they name removes. Empty unless it is the creator's person. */
interface NamedDeviceDeletion {
	discardCopyIds: number[];
}

/**
 * The deletion by the device that a version names, when the key proves another creator and the
 * version isn't newer. That device can be the creator's person without a proof here, so its deletion
 * still stops the versions that name it. It says nothing about any other version.
 */
function namedDeviceDeletion(
	db: Database,
	item: MoveArrival,
	stored: readonly HeldMoveVersion[],
	{
		pairs,
		boundOrigin,
		creator,
		writtenTo,
	}: {
		pairs: MoveFacts["pairs"];
		boundOrigin: string | null;
		creator: string | null;
		writtenTo: string;
	},
): NamedDeviceDeletion | null {
	const { origin, key } = item;
	if (!creator || !origin || creator === origin || item.state !== "live") return null;
	const request = { pairs, verifiedOrigin: boundOrigin, deleters: null };
	const inMove = retainedMoveDeletion(db, item, stored, request);
	const isStale = (deletion: MoveClock) => !isLaterVersion(item.clock, deletion);
	if (inMove && isStale(inMove.clock)) {
		const { clock, scopes } = inMove;
		const removed = stored.filter(
			(copy) =>
				copy.origin === origin &&
				copy.shared &&
				copy.state === "live" &&
				scopes.includes(copy.scopeId) &&
				isNewerMoment(clock, copy.clock),
		);
		const isPersons = removed.length > 0 && isSamePerson(db, creator, origin, scopes);
		return { discardCopyIds: isPersons ? removed.map(({ id }) => id) : [] };
	}
	if (!item.shared || (boundOrigin && boundOrigin !== origin)) return null;
	// A deletion that arrived as a change can be kept only in the copy that it removed.
	const inMoveOrThere = [writtenTo, ...deletionEvidenceScopes(item, stored, pairs)];
	const removedCopy = stored.some(
		(copy) =>
			copy.origin === origin &&
			copy.state === "deleted" &&
			inMoveOrThere.includes(copy.scopeId) &&
			isStale(copy.clock),
	);
	if (removedCopy) return { discardCopyIds: [] };
	const there = projectMoveDeletionEvidence(db, {
		source: "history",
		key,
		scopeId: writtenTo,
		origin,
	});
	return there.kind === "deleted" && isStale(there.clock) ? { discardCopyIds: [] } : null;
}

/** The plan without the arriving version. What other deletions remove still goes. */
function withoutVersion(
	{ scopeId }: MoveArrival,
	outcome: MoveOutcome,
	{ discardCopyIds }: NamedDeviceDeletion,
): MoveOutcome {
	const planned = outcome.action === "none" ? (outcome.discardCopyIds ?? []) : [];
	const all = [...new Set([...planned, ...discardCopyIds])];
	if (outcome.action === "none" && all.length === planned.length) return outcome;
	return { action: "none", scopeId, ...(all.length ? { discardCopyIds: all } : {}) };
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
			((durableDeletion && !isLaterVersion(clock, durableDeletion.clock)) ||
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

/**
 * A version without its text adds no copy. It doesn't take a stored one to another Space either,
 * whose members would then get a text that the sender didn't send. It can still update a copy in the
 * Space it arrives in.
 */
function unlessTextMissing(
	item: MoveArrival,
	stored: readonly HeldMoveVersion[],
	plan: MoveArrivalPlan,
): MoveArrivalPlan {
	if (!item.lacksText || item.state !== "live" || plan.action === "none") return plan;
	const updates =
		plan.action === "ordinary"
			? stored.some((copy) => copy.scopeId === item.scopeId)
			: plan.action === "apply" && plan.copyId !== null && plan.copyScopeId === item.scopeId;
	if (updates) return plan;
	const { scopeId } = item;
	return { action: "none", scopeId, copyId: null, copyScopeId: null, withoutText: true };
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

/** By revision, then by the moment, whatever UTC offset the times are written with. */
function newestFirst(left: MoveClock, right: MoveClock): number {
	return (
		right[0] - left[0] ||
		Date.parse(right[1]) - Date.parse(left[1]) ||
		compareMoveClock(right, left)
	);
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
		.sort(newestFirst);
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
