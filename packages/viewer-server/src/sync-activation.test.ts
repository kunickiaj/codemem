import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildDirectPeerAuthHeaders } from "@codemem/core";
import { DIRECT_NOISE_ACTIVE } from "@codemem/core/internal/relay-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { createSyncApp } from "./sync-app.js";
import { channelStore, nonceCount, ORIGIN } from "./sync-channel-dispatch-test-fixtures.js";
import type { SyncServerMode } from "./sync-server-mode.js";

const cleanups: (() => unknown)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

type Retired = { env?: string; config?: Record<string, unknown>; mode?: object };

/** A plain listener with a retired fallback set, and a known peer that hasn't used Noise. */
async function listener({ env, config = {}, mode }: Retired) {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const configPath = join(dirname(f.peerKeysDir), "config.json");
	writeFileSync(configPath, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", env);
	const app = createSyncApp({
		storeFactory: f.storeFactory,
		mode: mode && ({ kind: "plain-direct", ...mode } as SyncServerMode),
	});
	const send = async (method: string, target: string) => {
		const url = `${ORIGIN}${target}`;
		const headers = buildDirectPeerAuthHeaders({
			deviceId: f.peerDeviceId,
			recipientId: f.localDeviceId,
			method,
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir: f.peerKeysDir,
		});
		const response = await app.fetch(new Request(url, { method, headers }));
		return response.status;
	};
	return { ...f, send };
}

it("turns direct Noise on by default", () => {
	expect(DIRECT_NOISE_ACTIVE).toBe(true);
});

it.each<[string, Retired]>([
	["nothing is set", {}],
	["the retired environment variable is on", { env: "1" }],
	["the retired config setting is on", { config: { sync_allow_legacy_plaintext: true } }],
	["a caller passes allowLegacyPlaintext", { mode: { allowLegacyPlaintext: true } }],
	["a caller passes noiseActive: false", { mode: { noiseActive: false } }],
])(
	"serves no plaintext sync to a device that hasn't used Noise, when %s",
	async (_label, retired) => {
		const l = await listener(retired);

		expect(await l.send("GET", "/v1/status")).toBe(401);
		expect(await l.send("GET", "/v1/ops")).toBe(401);
		expect(await l.send("GET", "/v1/snapshot?generation=1&snapshot_id=x&limit=1")).toBe(401);
		expect(await l.send("POST", "/v1/ops")).toBe(401);
		expect(nonceCount(l)).toBe(0);
	},
);
