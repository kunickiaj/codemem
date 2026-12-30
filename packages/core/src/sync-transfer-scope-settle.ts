/* Clears a stored receive error once nothing left in it is waiting for a retry. */

import type { Database } from "./db.js";
import { type DeliveryDenial, spaceDecision } from "./delivery-decision.js";
import {
	adoptStoredError,
	bestEffort,
	deletePeerScopePulls,
	enterPairing,
	errorRow,
	hasUnrecordedError,
	markErrorRecorded,
	OWN_RECEIVE,
	type ScopePullTarget,
	scopeTableExists,
	storedError,
	TABLE,
	UNKNOWN_SPACE,
	writeRow,
} from "./sync-transfer-scope-errors.js";

/** Records that positively end the sharing of a Space. A missing or stale record does not. */
const ENDED_SHARING: readonly DeliveryDenial[] = ["revoked", "space_inactive"];
const INCOMPLETE: readonly DeliveryDenial[] = ["older_epoch", "space_unknown"];

/** One Space's pull completed. Clears the stored error when no Space still waits for a retry. */
export function completeScopePull(
	db: Database,
	target: ScopePullTarget & { scopeId: string; servedScopeIds: readonly string[] },
): void {
	const { peerDeviceId, scopeId, servedScopeIds } = target;
	const written = bestEffort(db, () => {
		if (!enterPairing(db, target)) return;
		const stored = storedError(db, peerDeviceId);
		if (!stored) return deletePeerScopePulls(db, peerDeviceId);
		adoptStoredError(db, peerDeviceId, stored);
		writeRow(db, peerDeviceId, scopeId, null, new Date().toISOString());
		dropUnsharedSpaces(db, peerDeviceId);
		settleUnknownSpace(db, peerDeviceId, servedScopeIds);
		storeRemainingError(db, peerDeviceId);
	});
	if (written) markErrorRecorded(db, peerDeviceId);
}

/**
 * Drops the errors of Spaces no longer shared with the device, which nobody can retry.
 * A device that shares no Space over the relay gets no pull that would do it.
 */
export function dropUnsharedScopeErrors(db: Database, peerDeviceId: string): void {
	if (!scopeTableExists(db)) return;
	bestEffort(db, () => {
		if (!enterPairing(db, { peerDeviceId }) || !errorRow(db, peerDeviceId)) return;
		// An error whose Space couldn't be written outlives the Spaces dropped here.
		if (hasUnrecordedError(db, peerDeviceId)) return;
		if (dropUnsharedSpaces(db, peerDeviceId) > 0) storeRemainingError(db, peerDeviceId);
	});
}

function dropUnsharedSpaces(db: Database, peerDeviceId: string): number {
	const scopeIds = db
		.prepare(`SELECT scope_id FROM ${TABLE} WHERE peer_device_id = ? AND scope_id <> ?`)
		.pluck()
		.all(peerDeviceId, UNKNOWN_SPACE) as string[];
	const ended = scopeIds.filter((scopeId) => sharingEnded(db, peerDeviceId, scopeId));
	const remove = db.prepare(`DELETE FROM ${TABLE} WHERE peer_device_id = ? AND scope_id = ?`);
	for (const scopeId of ended) remove.run(peerDeviceId, scopeId);
	return ended.length;
}

function sharingEnded(db: Database, peerDeviceId: string, scopeId: string): boolean {
	try {
		const devices = db
			.prepare(
				`SELECT device_id, public_key FROM sync_device
				UNION ALL
				SELECT peer_device_id, public_key FROM sync_peers WHERE peer_device_id = ?`,
			)
			.all(peerDeviceId) as Array<{ device_id: string; public_key: string | null }>;
		return devices.some(({ device_id, public_key }) => {
			const key = { expectedPublicKey: public_key ?? "" };
			const decision = spaceDecision(db, { scopeId, deviceId: device_id, key });
			if (decision.answer !== "deny") return false;
			// Leaving is this device's own record. The others also need a current, complete one.
			if (decision.reasons.includes("left_here")) return true;
			if (decision.reasons.some((reason) => INCOMPLETE.includes(reason))) return false;
			return decision.reasons.some((reason) => ENDED_SHARING.includes(reason));
		});
	} catch {
		return false;
	}
}

function settleUnknownSpace(
	db: Database,
	peerDeviceId: string,
	servedScopeIds: readonly string[],
): void {
	const completed = new Set(
		db
			.prepare(
				`SELECT scope_id FROM ${TABLE} WHERE peer_device_id = ? AND completed_at IS NOT NULL`,
			)
			.pluck()
			.all(peerDeviceId) as string[],
	);
	if (servedScopeIds.length === 0 || !servedScopeIds.every((id) => completed.has(id))) return;
	db.prepare(`DELETE FROM ${TABLE} WHERE peer_device_id = ? AND scope_id = ?`).run(
		peerDeviceId,
		UNKNOWN_SPACE,
	);
}

function storeRemainingError(db: Database, peerDeviceId: string): void {
	const remaining = errorRow(db, peerDeviceId) ?? null;
	db.prepare(
		`UPDATE sync_transfer_observations SET error_code = ?
		WHERE peer_device_id = ? AND ${OWN_RECEIVE}
		AND error_code IN ('apply_failed', 'scope_rejected')`,
	).run(remaining, peerDeviceId);
	if (!remaining) deletePeerScopePulls(db, peerDeviceId);
}
