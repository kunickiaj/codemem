import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readCoordinatorSyncConfig } from "./coordinator-runtime.js";
import type { Database } from "./db.js";
import { syncsOverExchange } from "./exchange-peer-kind.js";
import { runExchangeSyncPass } from "./exchange-sync-pass.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { refreshProjectSpacesForSync } from "./project-space-sync-refresh.js";
import {
	coordinatorPeersWhileRemoved,
	REMOVED_FROM_SHARING_REASON,
} from "./removed-device-peers.js";
import * as schema from "./schema.js";
import { recordSyncAttempt, type SyncPassOptions, type SyncResult, syncOnce } from "./sync-pass.js";
import { runReachableSyncPass } from "./sync-reachability-pass.js";
import { dropUnsharedScopeErrors } from "./sync-transfer-scope-settle.js";

/**
 * Run a sync pass with a peer, resolving addresses from the database.
 *
 * Loads peer addresses from the sync_peers table and delegates to syncOnce. A peer that is synced
 * over the single exchange gets a pass of that instead.
 */
export async function runSyncPass(
	db: Database,
	peerDeviceId: string,
	options?: SyncPassOptions,
): Promise<SyncResult> {
	if (syncsOverExchange(db, peerDeviceId)) return runExchangeSyncPass(db, peerDeviceId, options);
	// The pass reads the Project records first, so what it sends in a coordinator Space was
	// confirmed during the pass. A failed refresh leaves the records unconfirmed.
	await refreshProjectSpacesForSync(db, { keysDir: options?.keysDir, dbPath: options?.dbPath });
	// Checked last before contact, because a removal can arrive while this device waits.
	if (coordinatorPeersWhileRemoved(db, readCoordinatorSyncConfig()).has(peerDeviceId))
		return {
			ok: false,
			error: REMOVED_FROM_SHARING_REASON,
			opsIn: 0,
			opsOut: 0,
			addressErrors: [],
		};
	// Load stored addresses for this peer
	const d = drizzle(db);
	const row = d
		.select({ addresses_json: schema.syncPeers.addresses_json })
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.get();

	let addresses: string[] = [];
	if (row?.addresses_json) {
		try {
			const parsed = JSON.parse(row.addresses_json);
			if (Array.isArray(parsed)) {
				addresses = parsed.filter((a): a is string => typeof a === "string");
			}
		} catch {
			// Malformed JSON — proceed with empty addresses
		}
	}

	// Here, because a device with no Space left on the relay has no route to clean up from.
	dropUnsharedScopeErrors(db, peerDeviceId);
	if (!options?.reachability) return syncOnce(db, peerDeviceId, addresses, options);
	// Read before contact, so that a late row is never written for a later pairing.
	const pairingInstanceId = readPairingInstanceId(db, peerDeviceId);
	let directRecord: Parameters<typeof recordSyncAttempt>[2] | undefined;
	const result = await runReachableSyncPass(db, peerDeviceId, addresses, {
		...options,
		attemptRecorder: (_db, _peer, record) => {
			directRecord = record;
		},
	});
	// Waiting for an existing pass is not a failed exchange with this peer.
	if (result.transport === "wait" && result.error === "Peer sync is already in progress")
		return result;
	const inheritsDirect =
		result.transport === "direct" ||
		(result.transport === "wait" && result.error === directRecord?.error);
	const record = inheritsDirect && directRecord ? directRecord : result;
	recordSyncAttempt(db, peerDeviceId, {
		...record,
		transport: result.transport,
		pairingInstanceId,
	});
	return result;
}
