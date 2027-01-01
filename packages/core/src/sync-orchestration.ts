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
import { SchemaMigrationFailedError, StoreUpgradeBlockedError } from "./schema-migrations.js";
import { categorizeSyncFailure } from "./sync-failure-classification.js";
import { DeviceIdentityError } from "./sync-identity.js";
import { writeWithoutWaiting } from "./sync-locked-store.js";
import { recordSyncAttempt, type SyncPassOptions, type SyncResult, syncOnce } from "./sync-pass.js";
import { runReachableSyncPass } from "./sync-reachability-pass.js";
import { dropUnsharedScopeErrors } from "./sync-transfer-scope-settle.js";

/** Errors about this device's store or key, which end every other peer's pass too. */
const SHARED_ERRORS = [DeviceIdentityError, StoreUpgradeBlockedError, SchemaMigrationFailedError];
/** A lock ends, and one peer's data can cause the others. Any other code is about the store. */
const ONE_PASS_CODES = /^SQLITE_(?:BUSY|LOCKED|CONSTRAINT|TOOBIG)/;

function concernsEveryPeer(error: unknown): boolean {
	const code = String((error as { code?: unknown } | null)?.code);
	if (code.startsWith("SQLITE_")) return !ONE_PASS_CODES.test(code);
	return SHARED_ERRORS.some((kind) => error instanceof kind);
}

/** Stores what ended the pass where status and doctor look, without waiting for a locked store. */
function recordThrownPass(
	db: Database,
	peerDeviceId: string,
	pairingInstanceId: string | null,
	thrown: unknown,
): SyncResult {
	const error = (thrown instanceof Error && thrown.message.trim()) || "the sync pass stopped";
	const failed = { ok: false, error, failureCategory: categorizeSyncFailure(error) };
	recordSyncAttempt(db, peerDeviceId, { ...failed, pairingInstanceId });
	writeWithoutWaiting(db, () => {
		db.prepare(
			"UPDATE sync_peers SET last_error = ? WHERE peer_device_id = ? AND pairing_instance_id = ?",
		).run(error, peerDeviceId, pairingInstanceId);
	});
	return { ...failed, threw: true, opsIn: 0, opsOut: 0, addressErrors: [] };
}

/**
 * Run a sync pass with a peer. An error that ends the pass is recorded and returned as that peer's
 * failure, so that the caller goes on to the next peer. It is thrown when the caller cancelled, or
 * when it would end every other peer's pass too.
 */
export async function runSyncPass(
	db: Database,
	peerDeviceId: string,
	options?: SyncPassOptions,
): Promise<SyncResult> {
	// Read before the pass, so that a late failure is never recorded for a later pairing.
	const pairingInstanceId = readPairingInstanceId(db, peerDeviceId);
	try {
		return await passWithPeer(db, peerDeviceId, options);
	} catch (error) {
		const stopped = options?.stopSignal?.aborted || options?.reachability?.signal?.aborted;
		if (stopped || concernsEveryPeer(error)) throw error;
		return recordThrownPass(db, peerDeviceId, pairingInstanceId, error);
	}
}

/**
 * Loads peer addresses from the sync_peers table and delegates to syncOnce. A peer that is synced
 * over the single exchange gets a pass of that instead.
 */
async function passWithPeer(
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
