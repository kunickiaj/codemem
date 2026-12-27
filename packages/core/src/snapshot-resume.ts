import type { Database } from "./db.js";
import { type DeviceAnswers, sameDeviceAnswers } from "./device-answers.js";
import { tableExists } from "./schema-lookups.js";
import type { SyncResetRequired } from "./types.js";

const TABLE = "sync_snapshot_resume";

/**
 * How far a merged snapshot from one peer got, so the next pass continues from the next page.
 * A position only counts for the snapshot it came from: the same generation, snapshot ID and
 * baseline. A peer that advertises a different snapshot starts the merge over.
 */
export interface SnapshotResumePosition {
	pageToken: string;
}

function ensureTable(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
		peer_device_id TEXT NOT NULL,
		scope_id TEXT NOT NULL,
		generation INTEGER NOT NULL,
		snapshot_id TEXT NOT NULL,
		baseline_cursor TEXT,
		page_token TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (peer_device_id, scope_id)
	)`);
}

export function readSnapshotResume(
	db: Database,
	peerDeviceId: string,
	snapshot: SyncResetRequired,
): SnapshotResumePosition | null {
	ensureTable(db);
	const row = db
		.prepare<
			[string, string],
			{
				generation: number;
				snapshot_id: string;
				baseline_cursor: string | null;
				page_token: string;
			}
		>(
			`SELECT generation, snapshot_id, baseline_cursor, page_token FROM ${TABLE}
			WHERE peer_device_id = ? AND scope_id = ?`,
		)
		.get(peerDeviceId, snapshot.scope_id ?? "");
	if (!row) return null;
	const same =
		row.generation === snapshot.generation &&
		row.snapshot_id === snapshot.snapshot_id &&
		row.baseline_cursor === (snapshot.baseline_cursor ?? null);
	if (same) return { pageToken: row.page_token };
	clearSnapshotResume(db, peerDeviceId, snapshot.scope_id ?? "");
	return null;
}

export function saveSnapshotResume(
	db: Database,
	peerDeviceId: string,
	snapshot: SyncResetRequired,
	pageToken: string,
	deviceAnswers?: DeviceAnswers,
): void {
	ensureTable(db);
	const answers = sameDeviceAnswers(deviceAnswers);
	db.prepare(
		`INSERT INTO ${TABLE}(peer_device_id, scope_id, generation, snapshot_id, baseline_cursor,
			page_token, updated_at)
		SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${answers.sql}
		ON CONFLICT(peer_device_id, scope_id) DO UPDATE SET generation = excluded.generation,
			snapshot_id = excluded.snapshot_id, baseline_cursor = excluded.baseline_cursor,
			page_token = excluded.page_token, updated_at = excluded.updated_at`,
	).run(
		peerDeviceId,
		snapshot.scope_id ?? "",
		snapshot.generation,
		snapshot.snapshot_id,
		snapshot.baseline_cursor ?? null,
		pageToken,
		new Date().toISOString(),
		...answers.params,
	);
}

export function clearSnapshotResume(db: Database, peerDeviceId: string, scopeId: string): void {
	if (!tableExists(db, TABLE)) return;
	db.prepare(`DELETE FROM ${TABLE} WHERE peer_device_id = ? AND scope_id = ?`).run(
		peerDeviceId,
		scopeId,
	);
}

/**
 * Forgets every saved position in a scope. Callers use it when rows in the scope are deleted,
 * because a resumed merge would skip pages whose rows are no longer held here.
 */
export function clearScopeSnapshotResume(db: Database, scopeId: string): void {
	ensureTable(db);
	db.prepare(`DELETE FROM ${TABLE} WHERE scope_id = ?`).run(scopeId);
}

/** Forgets every saved position from one peer, for example when it is unpaired. */
export function clearPeerSnapshotResume(db: Database, peerDeviceId: string): number {
	ensureTable(db);
	return db.prepare(`DELETE FROM ${TABLE} WHERE peer_device_id = ?`).run(peerDeviceId).changes;
}
