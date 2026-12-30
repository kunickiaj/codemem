import type { Database } from "./db.js";

/** Which Space a stored receive error belongs to. The writer is in `sync-transfer-scope-errors.ts`. */
export function addSyncTransferScopeSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sync_transfer_scope_pulls (
			peer_device_id TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			error_code TEXT,
			completed_at TEXT,
			pairing TEXT NOT NULL,
			PRIMARY KEY (peer_device_id, scope_id)
		);
	`);
}
