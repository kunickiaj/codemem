import {
	type DeviceIdentityInventoryInput,
	type DeviceIdentityInventoryV1,
	fingerprintPublicKey,
	listDeviceIdentityInventory,
	type MemoryStore,
	readCoordinatorDiscovery,
	readCoordinatorSyncConfig,
} from "@codemem/core";

type ReadConfig = typeof readCoordinatorSyncConfig;
type Pin = { peer_device_id: string; public_key: string; pinned_fingerprint: string };
type Proofs = Awaited<ReturnType<typeof readCoordinatorDiscovery>>["proofs"];

function localPins(store: MemoryStore): Map<string, string> {
	const rows = store.db
		.prepare(
			`SELECT peer_device_id, public_key, pinned_fingerprint FROM sync_peers
			 WHERE public_key IS NOT NULL AND pinned_fingerprint IS NOT NULL
			 ORDER BY peer_device_id LIMIT 2000`,
		)
		.all() as Pin[];
	return new Map(
		rows.flatMap((row) =>
			row.public_key.startsWith("ssh-ed25519 ") &&
			fingerprintPublicKey(row.public_key) === row.pinned_fingerprint
				? [[row.peer_device_id, row.pinned_fingerprint] as const]
				: [],
		),
	);
}

function configPin(config: ReturnType<ReadConfig>) {
	return JSON.stringify([config.syncCoordinatorUrl, config.syncCoordinatorGroups]);
}

function applyDiscovery(
	inventory: DeviceIdentityInventoryV1,
	proofs: Proofs,
	pins: ReadonlyMap<string, string>,
): DeviceIdentityInventoryV1 {
	return {
		...inventory,
		items: inventory.items.map((item) => {
			if (item.isLocal || ["retired", "service", "conflicted"].includes(item.state)) return item;
			const proof = proofs.get(item.deviceId);
			const pinned = pins.get(item.deviceId);
			if (
				!proof ||
				proof.rejoinedAtMs === null ||
				proof.fingerprint !== pinned ||
				proof.fingerprint !== item.validatedFingerprint
			)
				return item;
			return { ...item, rejoin: { deviceId: item.deviceId, rejoinedAtMs: proof.rejoinedAtMs } };
		}),
	};
}

/**
 * Without the admin device listing, the signed peer listing still names the coordinator's
 * service devices and shows rejoin times. A rejoin time is confirmed against the same local
 * key used to project the row.
 */
export async function readInventoryWithDiscovery(
	store: MemoryStore,
	input: DeviceIdentityInventoryInput,
	readConfig: ReadConfig = readCoordinatorSyncConfig,
	signal?: AbortSignal,
): Promise<DeviceIdentityInventoryV1> {
	const inventory = () => listDeviceIdentityInventory(store.db, input);
	if (input.coordinator.availability === "available") return inventory();
	try {
		const config = readConfig();
		const pin = configPin(config);
		const peerIds = new Set(localPins(store).keys());
		if (!config.syncCoordinatorUrl || signal?.aborted) return inventory();
		const { proofs, services } = await readCoordinatorDiscovery({
			config,
			deviceId: input.localDeviceId,
			dbPath: store.dbPath,
			peerIds,
			signal,
		});
		if (
			signal?.aborted ||
			store.deviceId !== input.localDeviceId ||
			configPin(readConfig()) !== pin
		)
			return inventory();
		const current = listDeviceIdentityInventory(store.db, {
			...input,
			coordinator: { ...input.coordinator, services },
		});
		return applyDiscovery(current, proofs, localPins(store));
	} catch {
		return inventory();
	}
}
