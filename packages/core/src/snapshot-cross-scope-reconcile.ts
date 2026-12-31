import { type Database, tableExists } from "./db.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import {
	listProjectBoundaryMigrationRecords,
	migrationRecordCoversMove,
	type ProjectBoundaryMigrationRecord,
} from "./project-boundary-migration-records.js";
import {
	getCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
} from "./scope-membership-cache-read.js";
import { isNewerClock } from "./sync-replication.js";
import { storedSyncVisibilityAllowed } from "./sync-visibility.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/*
 * A scoped snapshot used to add a second row when this device already held the
 * memory under another scope. That is what happens when a Project moves to its
 * own boundary: a device holds the older copy and then pulls the boundary.
 * Where a migration record covers the move, this decides between replacing the
 * older copy and keeping it, so the device ends with one row. Where no record
 * covers it, nothing here applies and the snapshot is applied as before.
 *
 * Only a copy this device can still read counts. A tombstone under the older
 * scope never holds an item back, because an existing share leaves exactly that
 * behind and delivers the live copy by snapshot.
 */

export type CrossScopeDecision =
	/** No record covers a copy this device holds. Apply the item as before. */
	| { kind: "apply" }
	/** Keep the copy this device holds, and do not add the item. */
	| { kind: "keep_existing" }
	/** Remove these copies and add the item in their place. */
	| { kind: "replace"; memoryIds: number[]; originDeviceId: string | null };

export interface CrossScopeSnapshotContext {
	/** Whether a record links the item's Space with one where this device has a row of the memory. */
	links(item: SyncMemorySnapshotItem, itemScopeId: string): boolean;
	decide(item: SyncMemorySnapshotItem, itemScopeId: string): CrossScopeDecision;
	omittedOrigin(item: SyncMemorySnapshotItem, itemScopeId: string): SnapshotMoveOrigin;
}

export type SnapshotMoveOrigin = { kind: "hold" } | { kind: "apply"; origin: string | null };

interface HeldCopy {
	id: number;
	scope_id: string | null;
	rev: number | null;
	updated_at: string;
	metadata_json: string | null;
	origin_device_id: string | null;
	visibility: string | null;
}

interface Party {
	deviceId: string;
	publicKey: string;
}

const APPLY: CrossScopeDecision = { kind: "apply" };
const UNKNOWN_ORIGIN: SnapshotMoveOrigin = { kind: "apply", origin: null };
const NO_RECORDS: CrossScopeSnapshotContext = {
	links: () => false,
	decide: () => APPLY,
	omittedOrigin: () => UNKNOWN_ORIGIN,
};
/** The states in which stale-row cleanup removes what a peer sent into a scope. */
const LEFT_SCOPE_STATES = new Set(["revoked", "scope_inactive", "stale_epoch"]);

function itemIsNewer(item: SyncMemorySnapshotItem, copy: HeldCopy): boolean {
	return isNewerClock(
		[item.clock_rev, item.clock_updated_at, item.clock_device_id],
		[copy.rev ?? 0, copy.updated_at, clockDeviceIdFromMetadataJson(copy.metadata_json)],
	);
}

/** Membership the coordinator proved for this exact key. A membership row alone is not enough. */
function provenMember(db: Database, party: Party | null, scopeId: string): boolean {
	if (!party?.publicKey) return false;
	return getEffectiveCachedScopeAuthorization(db, {
		deviceId: party.deviceId,
		scopeId,
		expectedPublicKey: party.publicKey,
	}).authorized;
}

function localParty(db: Database): Party | null {
	const rows = db.prepare("SELECT device_id, public_key FROM sync_device LIMIT 2").all() as Array<{
		device_id: string;
		public_key: string;
	}>;
	const row = rows.length === 1 ? rows[0] : undefined;
	return row ? { deviceId: row.device_id, publicKey: row.public_key } : null;
}

function servingParty(db: Database, peerDeviceId: string): Party {
	const publicKey = db
		.prepare("SELECT public_key FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(peerDeviceId) as string | null | undefined;
	return { deviceId: peerDeviceId, publicKey: publicKey ?? "" };
}

class RecordedMoves implements CrossScopeSnapshotContext {
	private readonly proven = new Map<string, boolean>();
	private readonly local: Party | null;
	private readonly serving: Party;

	constructor(
		private readonly db: Database,
		private readonly records: readonly ProjectBoundaryMigrationRecord[],
		peerDeviceId: string,
	) {
		this.local = localParty(db);
		this.serving = servingParty(db, peerDeviceId);
	}

	private isProvenMember(party: Party | null, scopeId: string): boolean {
		const key = `${party?.deviceId ?? ""}\u0000${scopeId}`;
		let answer = this.proven.get(key);
		if (answer === undefined) {
			answer = provenMember(this.db, party, scopeId);
			this.proven.set(key, answer);
		}
		return answer;
	}

	private coveredCopies(importKey: string, itemScopeId: string): HeldCopy[] {
		const held = this.db
			.prepare(
				`SELECT id, scope_id, rev, updated_at, metadata_json, origin_device_id, visibility
				 FROM memory_items
				 WHERE import_key = ? AND COALESCE(scope_id, '') != ?
				   AND COALESCE(visibility, '') != 'private'
				   AND active = 1 AND deleted_at IS NULL
				 ORDER BY id`,
			)
			.all(importKey, itemScopeId) as HeldCopy[];
		return held.filter(
			(copy) =>
				copy.scope_id != null &&
				migrationRecordCoversMove(this.records, {
					fromScopeId: copy.scope_id,
					toScopeId: itemScopeId,
				}),
		);
	}

	/**
	 * This device has left the copy's scope, and the copy came from a peer. Missing
	 * proof of a membership that is still listed is not this state: the proof can
	 * come back, and the copy with it.
	 */
	private receiverLeftScopeOf(copy: HeldCopy): boolean {
		const origin = copy.origin_device_id;
		if (!this.local || !origin || origin === "local" || origin === this.local.deviceId) {
			return false;
		}
		const cached = getCachedScopeAuthorization(this.db, {
			deviceId: this.local.deviceId,
			scopeId: copy.scope_id ?? "",
		});
		if (cached.authorized || !cached.scope) return false;
		return !cached.membership || LEFT_SCOPE_STATES.has(cached.state);
	}

	/** The serving peer created this memory, by a record this device verified when it arrived. */
	private servingPeerCreated(importKey: string): boolean {
		if (!tableExists(this.db, "memory_source_bindings")) return false;
		return getVerifiedMemorySource(this.db, importKey)?.sourceDeviceId === this.serving.deviceId;
	}

	omittedOrigin(item: SyncMemorySnapshotItem, itemScopeId: string): SnapshotMoveOrigin {
		if (!tableExists(this.db, "memory_source_bindings")) return UNKNOWN_ORIGIN;
		const creator = getVerifiedMemorySource(this.db, item.entity_id)?.sourceDeviceId;
		if (!creator) return UNKNOWN_ORIGIN;
		if (creator === this.serving.deviceId) return { kind: "apply", origin: creator };
		// A legacy item that omits its origin cannot bypass the source's snapshot policy.
		const held = this.coveredCopies(item.entity_id, itemScopeId).some(
			(copy) => storedSyncVisibilityAllowed(copy) && this.settle(item, copy) === "hold_back",
		);
		return held ? { kind: "hold" } : UNKNOWN_ORIGIN;
	}

	/**
	 * What happens to one held copy when the item is applied.
	 * - `replace`: the item is newer, and the serving peer could have rewritten the
	 *   copy anyway, as the device that created it or a proven member of its scope.
	 * - `leave`: this device has left the copy's scope, so a device that never held
	 *   the copy would be given the item. The item is added and the copy stays. Loss
	 *   of a scope can be temporary, so only ordinary cleanup may delete it.
	 * - `hold_back`: the copy is this device's to keep, and nothing supports the item.
	 */
	private settle(item: SyncMemorySnapshotItem, copy: HeldCopy): "replace" | "leave" | "hold_back" {
		const trustedSource =
			this.servingPeerCreated(item.entity_id) ||
			this.isProvenMember(this.serving, copy.scope_id ?? "");
		if (trustedSource && itemIsNewer(item, copy)) return "replace";
		return this.receiverLeftScopeOf(copy) ? "leave" : "hold_back";
	}

	links({ entity_id }: SyncMemorySnapshotItem, itemScopeId: string): boolean {
		const spaces = this.db
			.prepare("SELECT DISTINCT scope_id FROM memory_items WHERE import_key = ? AND scope_id != ?")
			.pluck()
			.all(entity_id, itemScopeId) as string[];
		return this.records.some((record) => {
			const sources = [record.sourceScopeId, ...record.additionalSourceScopeIds];
			if (record.boundaryScopeId === itemScopeId)
				return spaces.some((scopeId) => sources.includes(scopeId));
			return sources.includes(itemScopeId) && spaces.includes(record.boundaryScopeId);
		});
	}

	decide(item: SyncMemorySnapshotItem, itemScopeId: string): CrossScopeDecision {
		const copies = this.coveredCopies(item.entity_id, itemScopeId);
		const outcomes = copies.map((copy) => ({ copy, outcome: this.settle(item, copy) }));
		if (outcomes.some(({ outcome }) => outcome === "hold_back")) return { kind: "keep_existing" };
		const replaced = outcomes.filter(({ outcome }) => outcome === "replace");
		if (replaced.length === 0) return APPLY;
		return {
			kind: "replace",
			memoryIds: replaced.map(({ copy }) => copy.id),
			originDeviceId: replaced[0]?.copy.origin_device_id ?? null,
		};
	}
}

/** Loaded once per snapshot. A device with no migration record does no extra work per item. */
export function crossScopeSnapshotContext(
	db: Database,
	peerDeviceId: string,
	mode: "legacy" | "one-way" = "legacy",
): CrossScopeSnapshotContext {
	// Keep the old snapshot behavior for records left by the rollback and multi-source paths.
	const records = listProjectBoundaryMigrationRecords(db).filter((record) => {
		const oneWay = record.state === "committed" && record.additionalSourceScopeIds.length === 0;
		return mode === "one-way" ? oneWay : !oneWay;
	});
	return records.length === 0 ? NO_RECORDS : new RecordedMoves(db, records, peerDeviceId);
}
