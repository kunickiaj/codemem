import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildDirectPeerAuthHeaders } from "@codemem/core";
import { DIRECT_NOISE_ACTIVE } from "@codemem/core/internal/relay-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { legacyPlaintextAllowed } from "../../core/src/sync-peer-transport.js";
import { createSyncApp } from "./sync-app.js";
import { channelStore, nonceCount, ORIGIN } from "./sync-channel-dispatch-test-fixtures.js";

const cleanups: (() => unknown)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** A plain listener with this build's defaults, and a known peer that hasn't used Noise. */
async function listener(config: Record<string, unknown> = {}) {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const configPath = join(dirname(f.peerKeysDir), "config.json");
	writeFileSync(configPath, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", undefined);
	const app = createSyncApp({ storeFactory: f.storeFactory });
	const status = async () => {
		const url = `${ORIGIN}/v1/status`;
		const headers = buildDirectPeerAuthHeaders({
			deviceId: f.peerDeviceId,
			recipientId: f.localDeviceId,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir: f.peerKeysDir,
		});
		const response = await app.fetch(new Request(url, { headers }));
		return response.status;
	};
	return { ...f, status };
}

it("turns direct Noise on and plaintext fallback off by default", () => {
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", undefined);
	vi.stubEnv("CODEMEM_CONFIG", join(dirname(new URL(import.meta.url).pathname), "missing.json"));
	expect(DIRECT_NOISE_ACTIVE).toBe(true);
	expect(legacyPlaintextAllowed()).toBe(false);
});

it("reads sync_allow_legacy_plaintext from the config and the environment", async () => {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const configPath = join(dirname(f.peerKeysDir), "config.json");
	writeFileSync(configPath, JSON.stringify({ sync_allow_legacy_plaintext: true }));
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", undefined);
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	expect(legacyPlaintextAllowed()).toBe(true);

	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "0");
	expect(legacyPlaintextAllowed()).toBe(false);
});

it("serves no plaintext sync to a device that hasn't used Noise, by default", async () => {
	const l = await listener();

	expect(await l.status()).toBe(401);
	expect(nonceCount(l)).toBe(0);
});

it("serves plaintext sync to such a device when sync_allow_legacy_plaintext is on", async () => {
	const l = await listener({ sync_allow_legacy_plaintext: true });

	expect(await l.status()).toBe(200);
});
