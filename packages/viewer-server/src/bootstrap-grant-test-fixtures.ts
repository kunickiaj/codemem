import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fingerprintPublicKey } from "@codemem/core";
import { vi } from "vitest";
import type { channelStore } from "./sync-channel-dispatch-test-fixtures.js";

type Seed = Pick<
	Awaited<ReturnType<typeof channelStore>>,
	| "store"
	| "localDeviceId"
	| "localPublicKey"
	| "peerDeviceId"
	| "peerPublicKey"
	| "peerKeysDir"
	| "storeFactory"
>;

function enrollment(role: string, deviceId: string, publicKey: string) {
	return {
		group_id: "g1",
		device_id: deviceId,
		public_key: publicKey,
		fingerprint: fingerprintPublicKey(publicKey),
		enabled: 1,
		identity_id: null,
		display_name: role,
		created_at: "2026-01-01T00:00:00Z",
	};
}

/**
 * Makes the store a seed that does not know its worker yet, with a coordinator that
 * vouches for the worker's `grant-1`. Returns the coordinator lookups; every other
 * request goes out as usual.
 */
export function vouchForWorkerGrant(seed: Seed) {
	seed.store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(seed.peerDeviceId);
	const config = join(dirname(seed.peerKeysDir), "config.json");
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: "https://coord.invalid",
			sync_coordinator_groups: ["g1"],
		}),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "fixture-secret");
	const receipt = {
		authorization_version: 1,
		grant: {
			grant_id: "grant-1",
			group_id: "g1",
			seed_device_id: seed.localDeviceId,
			worker_device_id: seed.peerDeviceId,
			expires_at: "2099-01-01T00:00:00Z",
			created_at: "2026-01-01T00:00:00Z",
			created_by: "admin",
			revoked_at: null,
		},
		seed_enrollment: enrollment("Seed", seed.localDeviceId, seed.localPublicKey),
		worker_enrollment: enrollment("Worker", seed.peerDeviceId, seed.peerPublicKey),
	};
	const lookups: string[] = [];
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		if (!String(input).startsWith("https://coord.invalid/")) return realFetch(input, init);
		lookups.push(new URL(String(input)).pathname);
		return new Response(JSON.stringify(receipt), { status: 200 });
	});
	return lookups;
}

/** Everything a grant request could write on the seed. */
export function grantEffects(seed: Pick<Seed, "store">) {
	return [
		"SELECT * FROM sync_peers",
		"SELECT * FROM sync_nonces",
		"SELECT * FROM sync_peer_signature_state",
		"SELECT * FROM sync_peer_transport_policy",
		"SELECT * FROM scope_memberships",
	].map((sql) => seed.store.db.prepare(sql).all());
}
