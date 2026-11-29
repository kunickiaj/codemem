import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type Database, fromJson } from "./db.js";
import { hasUnattributedOrigin } from "./local-origin-claim.js";
import { isMemoryScopeRetired } from "./memory-scope-retirement.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import { clearMemoryRefs } from "./ref-populate.js";
import { memoryItems } from "./schema.js";
import { tableExists } from "./schema-lookups.js";
import {
	getEffectiveCachedScopeAuthorization,
	getVerifiedScopeEnrollmentIdentity,
	type PinnedKeyBinding,
} from "./scope-membership-cache-read.js";
import { snapshotSessionExportKeysForMemoryIds } from "./session-export-identity-mutation.js";
import { copiesInSyncScope } from "./sync-memory-copies.js";
import { storedSyncVisibilityAllowed } from "./sync-visibility.js";

type Clock = [number, string, string];
type Copy = ReturnType<typeof copiesInSyncScope>[number];

export interface MoveArrival {
	key: string;
	scopeId: string;
	origin: string | null;
	shared: boolean;
	clock: Clock;
	storedId?: number;
}

export interface MoveArrivalPlan {
	scopeId: string;
	copyId: number | null;
	copyScopeId: string | null;
	keep: boolean;
	equalClock?: boolean;
	deny?: true;
}

export function projectMovePairs(db: Database) {
	return listProjectBoundaryMigrationRecords(db).flatMap((record) =>
		record.state === "committed" && record.additionalSourceScopeIds.length === 0
			? [{ source: record.sourceScopeId, boundary: record.boundaryScopeId }]
			: [],
	);
}

interface MoveDelete {
	key: string;
	scopeId: string;
	sender: { deviceId: string; binding: PinnedKeyBinding } | null;
}

/** A delete's sender may be another device of the creator's person. */
export function decideProjectMoveDelete(db: Database, item: MoveDelete): MoveArrivalPlan | null {
	const scopes = new Set(
		projectMovePairs(db)
			.filter(({ source, boundary }) => source === item.scopeId || boundary === item.scopeId)
			.flatMap(({ source, boundary }) => [source, boundary]),
	);
	if (!scopes.size) return null;
	const scoped = { scopeId: item.scopeId, copyId: null, copyScopeId: null, keep: false };
	const rows = db
		.prepare(`SELECT id, scope_id, origin_device_id, visibility, metadata_json FROM memory_items
		 WHERE import_key = ?`)
		.all(item.key) as Array<
		Pick<Copy, "id" | "scope_id" | "origin_device_id" | "visibility" | "metadata_json">
	>;
	const copies = rows.filter((row) => row.scope_id !== null && scopes.has(row.scope_id));
	if (!copies.length) return scoped;
	if (
		copies.every(
			(row) => storedSyncVisibilityAllowed(row) && hasUnattributedOrigin(row.origin_device_id),
		)
	)
		return null;
	const verified =
		tableExists(db, "memory_source_bindings") && getVerifiedMemorySource(db, item.key);
	const matches = copies.filter((row) =>
		canDeleteMoveCopy(db, item.sender, row, verified ? verified.sourceDeviceId : null),
	);
	const [copy] = matches;
	if (matches.length > 1) return null;
	if (!copy?.scope_id) return { ...scoped, deny: true };
	return { scopeId: copy.scope_id, copyId: copy.id, copyScopeId: copy.scope_id, keep: false };
}

function canDeleteMoveCopy(
	db: Database,
	sender: MoveDelete["sender"],
	row: Pick<Copy, "scope_id" | "origin_device_id" | "visibility" | "metadata_json">,
	verifiedOrigin: string | null,
): boolean {
	const { scope_id: scopeId, origin_device_id: origin } = row;
	if (!sender || !scopeId || !origin || hasUnattributedOrigin(origin)) return false;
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

/** Null delegates to the ordinary path. A scoped plan must never use a key-only lookup. */
export function decideProjectMoveArrival(
	db: Database,
	item: MoveArrival,
	pairs = projectMovePairs(db),
): MoveArrivalPlan | null {
	const related = pairs.filter(
		({ source, boundary }) => item.scopeId === source || item.scopeId === boundary,
	);
	if (!related.length) return null;
	const scoped = { scopeId: item.scopeId, copyId: null, copyScopeId: null, keep: false };
	if (!item.shared) return scoped;
	const crossed = crossScopeMoveCopy(db, item, related);
	if (crossed) return crossed;
	if (item.storedId !== undefined) return scoped;
	return sameScopeMovePlan(db, item, scoped);
}

function crossScopeMoveCopy(
	db: Database,
	item: MoveArrival,
	pairs: ReturnType<typeof projectMovePairs>,
): MoveArrivalPlan | null {
	if (hasUnattributedOrigin(item.origin)) return null;
	const verified =
		tableExists(db, "memory_source_bindings") && getVerifiedMemorySource(db, item.key);
	if (verified && verified.sourceDeviceId !== item.origin) return null;
	const copies = db
		.prepare(`SELECT id, scope_id, origin_device_id, visibility,
	 COALESCE(rev, 0) AS rev, updated_at, metadata_json FROM memory_items
	 WHERE import_key = ? AND origin_device_id = ? AND id IS NOT ?`)
		.all(item.key, item.origin, item.storedId ?? null) as Copy[];
	return chooseMoveCopy(db, item, pairs, copies);
}

function sameScopeMovePlan(
	db: Database,
	item: MoveArrival,
	scoped: MoveArrivalPlan,
): MoveArrivalPlan | null {
	const rows = copiesInSyncScope(
		drizzle(db),
		item.key,
		eq(memoryItems.scope_id, item.scopeId),
	).filter(storedSyncVisibilityAllowed);
	const unattributed = hasUnattributedOrigin(item.origin);
	const attributed = unattributed ? [] : rows.filter((row) => row.origin_device_id === item.origin);
	if (attributed.length > 1) return null;
	const [copy] = attributed;
	if (copy) return planForCopy(item, item.scopeId, copy);

	const candidates = unattributed
		? rows
		: rows.filter((row) => hasUnattributedOrigin(row.origin_device_id));
	if (!candidates.length) return scoped;
	// The ordinary path sees a copy in this scope and can use its normal ambiguity check.
	// A newer clock alone cannot link two copies when either origin is unknown.
	const replay = candidates.some((row) => compareIncomingClock(item.clock, row) === 0);
	return replay ? { ...scoped, keep: true } : null;
}

function chooseMoveCopy(
	db: Database,
	item: MoveArrival,
	pairs: ReturnType<typeof projectMovePairs>,
	copies: Copy[],
): MoveArrivalPlan | null {
	// A source can hold several Projects. An S arrival identifies a particular
	// destination only if this key and origin already exist in that boundary.
	const destinations = new Set(
		pairs
			.filter(
				({ boundary }) =>
					boundary === item.scopeId || copies.some((copy) => copy.scope_id === boundary),
			)
			.map(({ boundary }) => boundary),
	);
	if (destinations.size !== 1) return null;
	const [boundary] = destinations;
	if (!boundary) return null;
	const relevant = new Set([
		item.scopeId,
		boundary,
		...pairs.filter((pair) => pair.boundary === boundary).map((pair) => pair.source),
	]);
	const copy = singleSharedCopy(
		copies.filter(({ scope_id }) => scope_id !== null && relevant.has(scope_id)),
	);
	if (!copy || isProjectScopeWithdrawn(db, boundary)) return null;
	if (boundary !== item.scopeId && !canReceiveBoundary(db, item.key, boundary)) return null;
	return planForCopy(item, boundary, copy);
}

function singleSharedCopy(copies: Copy[]): Copy | undefined {
	const [copy] = copies;
	if (copies.length === 1 && copy && storedSyncVisibilityAllowed(copy)) return copy;
}

function planForCopy(item: MoveArrival, scopeId: string, copy: Copy): MoveArrivalPlan {
	const order = compareIncomingClock(item.clock, copy);
	return {
		scopeId,
		copyId: copy.id,
		copyScopeId: copy.scope_id,
		keep: order <= 0,
		equalClock: order === 0,
	};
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

function compareIncomingClock([rev, timestamp, device]: Clock, copy: Copy): number {
	const existingRev = copy.rev ?? 0;
	if (rev !== existingRev) return rev > existingRev ? 1 : -1;
	if (timestamp !== copy.updated_at) return timestamp > copy.updated_at ? 1 : -1;
	const existingDevice = storedClockDevice(copy);
	if (device === existingDevice) return 0;
	return device > existingDevice ? 1 : -1;
}

function storedClockDevice(copy: Copy): string {
	const clockDevice = fromJson(copy.metadata_json).clock_device_id;
	return typeof clockDevice === "string" ? clockDevice : "";
}

export function keepMoveCopy(db: Database, plan: MoveArrivalPlan | null): void {
	if (!plan?.keep || plan.copyId === null) return;
	db.prepare(`UPDATE memory_items SET scope_id = ?,
		metadata_json = CASE WHEN json_type(CASE WHEN json_valid(metadata_json) THEN metadata_json END, '$.scope_id') = 'text'
			THEN json_set(metadata_json, '$.scope_id', ?) ELSE metadata_json END
		WHERE id = ? AND scope_id <> ?`).run(plan.scopeId, plan.scopeId, plan.copyId, plan.scopeId);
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
	const current = db
		.prepare(`SELECT id, import_key, scope_id, origin_device_id, visibility,
	 COALESCE(rev, 0) AS rev, updated_at, metadata_json FROM memory_items b
	 WHERE scope_id = ? AND import_key IS NOT NULL AND EXISTS (SELECT 1 FROM memory_items s
	  WHERE s.scope_id = ? AND s.import_key = b.import_key AND s.origin_device_id = b.origin_device_id)`)
		.all(boundary, source) as Array<Copy & { import_key: string }>;
	for (const row of current) {
		const clock = fromJson(row.metadata_json).clock_device_id;
		const plan = decideProjectMoveArrival(
			db,
			{
				key: row.import_key,
				origin: row.origin_device_id,
				shared: storedSyncVisibilityAllowed(row),
				scopeId: boundary,
				storedId: row.id,
				clock: [row.rev ?? 0, row.updated_at, typeof clock === "string" ? clock : ""],
			},
			[{ source, boundary }],
		);
		if (plan?.copyId == null) continue;
		if (plan.keep) {
			keepMoveCopy(db, plan);
			deleteMoveCopy(db, row.id);
		} else {
			deleteMoveCopy(db, plan.copyId);
		}
	}
}
