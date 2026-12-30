/*
 * Which Space a stored receive error belongs to. Devices keeps one receive error per
 * device, and a pull over the relay covers one Space, so a successful pull may clear
 * that error only when nothing left in it is waiting for a retry.
 *
 * A row holds a Space's error until that Space completes a pull. The row for Space ''
 * holds an error with no known Space, which clears once every Space the relay serves for
 * the device has completed since. An error stored without any row, by an older version
 * or by a failure that named no Space, becomes such a row.
 *
 * This only changes what is recorded and shown. A failure here never fails a sync.
 * sync-transfer-scope-settle.ts clears errors. It reads access records, which this
 * module can't import: everything that records a transfer imports it.
 */

import type { Database } from "./db.js";
import { readPairingInstanceId } from "./pairing-instance.js";

export const TABLE = "sync_transfer_scope_pulls";
export const UNKNOWN_SPACE = "";
export const OWN_RECEIVE = "direction = 'receive' AND source = 'initiated'";

/**
 * The Spaces of errors that couldn't be written, by device. A later write restores them.
 * This lives in memory, so a restart before that write loses which Space failed.
 */
const unrecorded = new WeakMap<Database, Map<string, Set<string>>>();

export interface ScopePullTarget {
	peerDeviceId: string;
	/** The pairing the pass started under. Nothing is written for any other pairing. */
	pairingInstanceId?: string | null;
	/** The key the pass started with. A device paired again with another key is skipped too. */
	pinnedFingerprint?: string | null;
}

/** Call before the observation is written, so an earlier error without a row is still visible. */
export function noteScopeReceiveError(
	db: Database,
	target: ScopePullTarget & { scopeId?: string; errorCode: "apply_failed" | "scope_rejected" },
): void {
	const { peerDeviceId, errorCode } = target;
	const scopeId = target.scopeId || UNKNOWN_SPACE;
	const written = bestEffort(db, () => {
		if (!enterPairing(db, target)) return;
		adoptStoredError(db, peerDeviceId, storedError(db, peerDeviceId));
		// Spaces that completed before an error of an unknown Space haven't retried it.
		if (scopeId === UNKNOWN_SPACE) forgetCompletions(db, peerDeviceId);
		writeRow(db, peerDeviceId, scopeId, errorCode, null);
	});
	if (written) return;
	const devices = unrecorded.get(db) ?? new Map<string, Set<string>>();
	const scopes = devices.get(peerDeviceId) ?? new Set<string>();
	unrecorded.set(db, devices.set(peerDeviceId, scopes.add(scopeId)));
}

export function hasUnrecordedError(db: Database, peerDeviceId: string): boolean {
	return unrecorded.get(db)?.has(peerDeviceId) ?? false;
}

/** Call once the unwritten errors have rows. */
export function markErrorRecorded(db: Database, peerDeviceId: string): void {
	unrecorded.get(db)?.delete(peerDeviceId);
}

/** Call when a full exchange succeeded, or the pairing is gone. */
export function deletePeerScopePulls(db: Database, peerDeviceId: string): void {
	if (!scopeTableExists(db)) return;
	db.prepare(`DELETE FROM ${TABLE} WHERE peer_device_id = ?`).run(peerDeviceId);
}

export function forgetPeerScopePulls(db: Database, peerDeviceId: string): void {
	bestEffort(db, () => deletePeerScopePulls(db, peerDeviceId));
}

/** For removal, which must not depend on this table. Rows left behind name the old pairing. */
export function discardPeerScopePulls(db: Database, peerDeviceId: string): void {
	try {
		deletePeerScopePulls(db, peerDeviceId);
	} catch (error) {
		// A rolled-back removal must fail as a whole, not go on deleting.
		if (!db.inTransaction) throw error;
	}
}

/** `db.js` imports the recorder of transfers, so this module can't import from it. */
export function scopeTableExists(db: Database): boolean {
	return (
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE) !==
		undefined
	);
}

export function bestEffort(db: Database, write: () => void): boolean {
	const nested = db.inTransaction;
	try {
		db.transaction(() => {
			db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
				peer_device_id TEXT NOT NULL,
				scope_id TEXT NOT NULL,
				error_code TEXT,
				completed_at TEXT,
				pairing TEXT NOT NULL,
				PRIMARY KEY (peer_device_id, scope_id)
			)`);
			write();
		}).immediate();
		return true;
	} catch (error) {
		// Some SQLite failures roll back the caller's transaction too. It has to see those.
		if (nested && !db.inTransaction) throw error;
		return false;
	}
}

/** Names one pairing: removing the device or pairing it again with another key changes it. */
function currentPairing(db: Database, peerDeviceId: string) {
	const row = db
		.prepare("SELECT pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.get(peerDeviceId) as { pinned_fingerprint: string | null } | undefined;
	if (!row) return null;
	const instanceId = readPairingInstanceId(db, peerDeviceId);
	const fingerprint = row.pinned_fingerprint;
	return { instanceId, fingerprint, key: `${instanceId ?? ""}:${fingerprint ?? ""}` };
}

/** Drops an earlier pairing's rows. False when the pass outlived the pairing it started under. */
export function enterPairing(db: Database, target: ScopePullTarget): boolean {
	const current = currentPairing(db, target.peerDeviceId);
	db.prepare(`DELETE FROM ${TABLE} WHERE peer_device_id = ? AND pairing IS NOT ?`).run(
		target.peerDeviceId,
		current?.key ?? null,
	);
	if (!current) return false;
	const { pairingInstanceId, pinnedFingerprint } = target;
	if (pairingInstanceId && pairingInstanceId !== current.instanceId) return false;
	return !pinnedFingerprint || pinnedFingerprint === current.fingerprint;
}

export function storedError(db: Database, peerDeviceId: string): string | null {
	const code = db
		.prepare(
			`SELECT error_code FROM sync_transfer_observations
			WHERE peer_device_id = ? AND ${OWN_RECEIVE}
			AND error_code IN ('apply_failed', 'scope_rejected')`,
		)
		.pluck()
		.get(peerDeviceId) as string | undefined;
	return code ?? null;
}

export function errorRow(db: Database, peerDeviceId: string): string | undefined {
	return db
		.prepare(
			`SELECT error_code FROM ${TABLE} WHERE peer_device_id = ? AND error_code IS NOT NULL
			ORDER BY CASE error_code WHEN 'apply_failed' THEN 0 ELSE 1 END LIMIT 1`,
		)
		.pluck()
		.get(peerDeviceId) as string | undefined;
}

/** Keeps the rows in step with the stored error, which an older version also writes. */
export function adoptStoredError(db: Database, peerDeviceId: string, stored: string | null): void {
	if (!stored) {
		deletePeerScopePulls(db, peerDeviceId);
		return;
	}
	const unwritten = unrecorded.get(db)?.get(peerDeviceId);
	if (errorRow(db, peerDeviceId) && !unwritten) return;
	forgetCompletions(db, peerDeviceId);
	for (const scopeId of unwritten ?? [UNKNOWN_SPACE])
		writeRow(db, peerDeviceId, scopeId, stored, null);
}

function forgetCompletions(db: Database, peerDeviceId: string): void {
	db.prepare(`UPDATE ${TABLE} SET completed_at = NULL WHERE peer_device_id = ?`).run(peerDeviceId);
}

export function writeRow(
	db: Database,
	peerDeviceId: string,
	scopeId: string,
	errorCode: string | null,
	completedAt: string | null,
): void {
	const pairing = currentPairing(db, peerDeviceId);
	if (!pairing) return;
	db.prepare(
		`INSERT INTO ${TABLE} (peer_device_id, scope_id, error_code, completed_at, pairing)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(peer_device_id, scope_id) DO UPDATE SET
		error_code = excluded.error_code, completed_at = excluded.completed_at,
		pairing = excluded.pairing`,
	).run(peerDeviceId, scopeId, errorCode, completedAt, pairing.key);
}
