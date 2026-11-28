import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	buildPairingPayload,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	loadPublicKey,
	MemoryStore,
	readPeerTransportPolicy,
} from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { createApp } from "./index.js";

const peerId = "fixture-peer";
const base = {
	device_id: peerId,
	fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
	public_key: CANONICAL_PUBLIC_KEY,
	addresses: ["http://127.0.0.1:7337"],
};
const cleanup: Array<() => void> = [];

afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "codemem-pairing-transport-"));
	cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({ sync_enabled: true, sync_host: "127.0.0.1", sync_port: 7337 }),
	);
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
	const store = new MemoryStore(join(directory, "mem.sqlite"));
	cleanup.push(() => store.close());
	const app = createApp({ storeFactory: () => store });
	const importPayload = (payload: Record<string, unknown>) =>
		app.request("/api/sync/invites/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ invite: JSON.stringify(payload) }),
		});
	return { store, app, importPayload, keysDir: join(directory, "keys") };
}

it("serves the shared pairing payload, listing the noise1 transport", async () => {
	const f = fixture();
	const [deviceId, fingerprint] = ensureDeviceIdentity(f.store.db, { keysDir: f.keysDir });
	const response = await f.app.request("/api/sync/pairing");
	expect(response.status).toBe(200);
	const { pairing_filter_hint: hint, ...payload } = (await response.json()) as Record<
		string,
		unknown
	>;
	expect(hint).toEqual(expect.any(String));
	expect(payload).toEqual(
		buildPairingPayload({
			deviceId,
			fingerprint,
			publicKey: loadPublicKey(f.keysDir) ?? "",
			addresses: ["http://127.0.0.1:7337"],
		}),
	);
	expect(payload.transports).toEqual(["noise1"]);
});

it("records Noise from an imported payload that lists it, and never downgrades", async () => {
	const f = fixture();
	expect((await f.importPayload({ ...base, transports: ["noise1"] })).status).toBe(200);
	expect(readPeerTransportPolicy(f.store.db, peerId)).toBe("noise_required");
	expect((await f.importPayload(base)).status).toBe(200);
	expect(readPeerTransportPolicy(f.store.db, peerId)).toBe("noise_required");
});

it("records an imported payload without transports as legacy plaintext", async () => {
	const f = fixture();
	expect((await f.importPayload(base)).status).toBe(200);
	expect(readPeerTransportPolicy(f.store.db, peerId)).toBe("legacy_plaintext");
});

it("refuses an imported pairing payload whose address has a path", async () => {
	const f = fixture();
	const response = await f.importPayload({
		device_id: "peer-with-path",
		fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
		public_key: CANONICAL_PUBLIC_KEY,
		addresses: ["http://10.0.0.2:7337/codemem"],
	});

	expect(response.status).toBe(400);
	expect(await response.json()).toEqual({
		error:
			"Peer address http://10.0.0.2:7337/codemem has a path. codemem needs the address without a path, such as http://10.0.0.2:7337.",
	});
	expect(
		f.store.db
			.prepare("SELECT COUNT(*) FROM sync_peers WHERE peer_device_id = 'peer-with-path'")
			.pluck()
			.get(),
	).toBe(0);
});

it("refuses a manual pairing address that has a path", async () => {
	const f = fixture();
	const config = join(dirname(f.keysDir), "config.json");
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: "https://coord.example.test",
			sync_coordinator_group: "team-a",
		}),
	);
	const response = await f.app.request("/api/coordinator/admin/groups/team-a/enroll-peer", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			mode: "manual",
			peer_device_id: "peer-with-path",
			peer_public_key: CANONICAL_PUBLIC_KEY,
			peer_addresses: ["http://10.0.0.2:7337/codemem"],
		}),
	});

	expect(response.status).toBe(400);
	expect(await response.json()).toEqual({
		error: "address_has_path",
		message:
			"Peer address http://10.0.0.2:7337/codemem has a path. codemem needs the address without a path, such as http://10.0.0.2:7337.",
	});
	expect(
		f.store.db
			.prepare("SELECT COUNT(*) FROM sync_peers WHERE peer_device_id = 'peer-with-path'")
			.pluck()
			.get(),
	).toBe(0);
});
