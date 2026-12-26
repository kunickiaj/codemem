import { queryAcceptedByCoordinator } from "./coordinator-peer-revocation.js";
import {
	clearCoordinatorDeviceRemoved,
	readCoordinatorRemovalState,
} from "./coordinator-removal-notice.js";
import { coordinatorEnabled, type readCoordinatorSyncConfig } from "./coordinator-runtime.js";
import type { Database } from "./db.js";
import { listRetiredDeviceAliases, retiredAliasApplies } from "./retired-device-aliases.js";
import { columnExists } from "./schema-lookups.js";
import { buildBaseUrl } from "./sync-http-client.js";
import { ensureDeviceIdentity } from "./sync-identity.js";

/** Why a sync pass does not contact a peer from `coordinatorPeersWhileRemoved`. */
export const REMOVED_FROM_SHARING_REASON = "this device was removed from sharing";

/**
 * The peers this device found through its coordinator, while the coordinator
 * says this device was removed from sharing. Those peers have dropped it, so
 * dialing them only fails. Direct and manual pairings are not in the set.
 * `runSyncPass` refuses them for every caller.
 */
export function coordinatorPeersWhileRemoved(
	db: Database,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
): Set<string> {
	if (
		!coordinatorEnabled(config) ||
		!columnExists(db, "sync_peers", "discovered_via_coordinator_id")
	)
		return new Set();
	const coordinatorId = buildBaseUrl(config.syncCoordinatorUrl);
	const state = readCoordinatorRemovalState(db, {
		coordinatorId,
		groupIds: config.syncCoordinatorGroups,
	});
	if (!state.removed) return new Set();
	const retired = listRetiredDeviceAliases(db);
	// The two-subject Block operation records its enrollment ID and canonical key in one row.
	const blockedKeys = [...retired.values()]
		.filter((alias) => alias.kind === "key" || alias.keyId !== null)
		.map((alias) => ({ ...alias, kind: "key" as const }));
	const explicitPin = columnExists(db, "sync_peers", "explicit_pairing_fingerprint")
		? "explicit_pairing_fingerprint"
		: "NULL AS explicit_pairing_fingerprint";
	// Writers store the configured URL as typed or in its normalized form, so compare normalized.
	const discovered = db
		.prepare(
			`SELECT peer_device_id, discovered_via_coordinator_id, pinned_fingerprint, public_key,
			 ${explicitPin} FROM sync_peers
			 WHERE discovered_via_coordinator_id IS NOT NULL`,
		)
		.all() as Array<{
		peer_device_id: string;
		discovered_via_coordinator_id: string;
		pinned_fingerprint: string | null;
		public_key: string | null;
		explicit_pairing_fingerprint: string | null;
	}>;
	return new Set(
		discovered
			.filter((peer) => {
				if (buildBaseUrl(peer.discovered_via_coordinator_id) !== coordinatorId) return false;
				if (
					!peer.pinned_fingerprint ||
					peer.explicit_pairing_fingerprint !== peer.pinned_fingerprint
				)
					return true;
				const pin = {
					publicKey: peer.public_key,
					fingerprint: peer.pinned_fingerprint,
				};
				return (
					retiredAliasApplies(retired.get(peer.peer_device_id), pin) ||
					blockedKeys.some((alias) => retiredAliasApplies(alias, pin))
				);
			})
			.map((peer) => peer.peer_device_id),
	);
}

/**
 * Asks the coordinator whether it accepts this device again, when a stored removal would stop a
 * manual sync with one of these peers. Only the daemon asks otherwise, so with the daemon stopped
 * a device that was let back in would never sync by hand. It names no peer to the coordinator and
 * changes no pairing. Without an accepted request the removal stands.
 */
export async function recheckRemovalFromSharing(
	store: { db: Database; dbPath: string },
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	options: {
		peerDeviceIds: string[];
		keysDir: string | undefined;
		/** Runs the check in turn with the daemon's own refresh. */
		runRefresh?: (work: () => Promise<void>) => Promise<void>;
	},
): Promise<void> {
	const { db } = store;
	const { peerDeviceIds, keysDir } = options;
	const refused = coordinatorPeersWhileRemoved(db, config);
	if (!peerDeviceIds.some((peerDeviceId) => refused.has(peerDeviceId))) return;
	const recheck = async () => {
		const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
		if (await queryAcceptedByCoordinator(store, config, { localDeviceId, keysDir }))
			clearCoordinatorDeviceRemoved(db, buildBaseUrl(config.syncCoordinatorUrl));
	};
	await (options.runRefresh ? options.runRefresh(recheck) : recheck()).catch(() => undefined);
}
