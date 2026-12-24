import { buildDirectPeerAuthHeaders, fingerprintPublicKey } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { promotePeerToNoiseRequired } from "../../core/src/sync-transport-policy.js";
import { grantEffects, vouchForWorkerGrant } from "./bootstrap-grant-test-fixtures.js";
import { createSyncApp } from "./sync-app.js";
import { channelStore, nonceCount, ORIGIN } from "./sync-channel-dispatch-test-fixtures.js";

const cleanups: (() => unknown)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** A seed that does not know the worker yet, and a coordinator that vouches for its grant. */
async function seed() {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const lookups = vouchForWorkerGrant(f);
	const app = createSyncApp({ storeFactory: f.storeFactory });
	const read = async (target: string, auth: { grant: boolean } = { grant: true }) => {
		const url = `${ORIGIN}${target}`;
		const headers = buildDirectPeerAuthHeaders({
			deviceId: f.peerDeviceId,
			recipientId: f.localDeviceId,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir: f.peerKeysDir,
			bootstrapGrantId: auth.grant ? "grant-1" : undefined,
		});
		const response = await app.fetch(new Request(url, { headers }));
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	return { ...f, read, lookups };
}

const PIN_PATH = "/v2/bootstrap-pin";
/** What an earlier worker sends with its grant: the marked status, or an ordinary one. */
const EARLIER_REQUESTS = ["/v1/status?transport=noise1", "/v1/status"];

const pinOnly = (s: Awaited<ReturnType<typeof seed>>) => ({
	device_id: s.localDeviceId,
	fingerprint: fingerprintPublicKey(s.localPublicKey),
});

it("answers a grant on the pin path with the pin only, and pins the worker", async () => {
	const s = await seed();

	const { status, body } = await s.read(PIN_PATH);

	expect(status).toBe(200);
	expect(body).toEqual(pinOnly(s));
	expect(
		s.store.db
			.prepare("SELECT public_key FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(s.peerDeviceId),
	).toBe(s.peerPublicKey);
});

it.each(EARLIER_REQUESTS)(
	"refuses an earlier worker's grant on %s before any lookup, nonce or pin, then pins it once updated",
	async (target) => {
		vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");
		const s = await seed();
		promotePeerToNoiseRequired(s.store.db, s.peerDeviceId, "transport_statement");
		const before = grantEffects(s);

		const refused = await s.read(target);

		expect(refused).toEqual({ status: 401, body: { error: "unauthorized" } });
		expect(s.lookups).toEqual([]);
		expect(grantEffects(s)).toEqual(before);
		expect(await s.read(PIN_PATH)).toEqual({ status: 200, body: pinOnly(s) });
	},
);

it("does not accept a grant on snapshots once Noise is on", async () => {
	const s = await seed();

	const { status } = await s.read("/v1/snapshot?generation=1&snapshot_id=x&limit=1");

	expect(status).toBe(401);
	expect(s.lookups).toEqual([]);
});

it("pins nobody on the pin path without a grant or a known key", async () => {
	const s = await seed();
	const before = grantEffects(s);

	const refused = await s.read(PIN_PATH, { grant: false });

	expect(refused).toEqual({ status: 401, body: { error: "unauthorized" } });
	expect(grantEffects(s)).toEqual(before);
});

it("answers a pinned worker's retry with the pin only, with or without the grant", async () => {
	const s = await seed();
	expect((await s.read(PIN_PATH)).status).toBe(200);

	const signedOnly = await s.read(PIN_PATH, { grant: false });
	const withGrant = await s.read(PIN_PATH);

	expect(signedOnly).toEqual({ status: 200, body: pinOnly(s) });
	expect(withGrant).toEqual({ status: 200, body: pinOnly(s) });
});

it("refuses a pinned worker's signed plaintext reads once Noise is on", async () => {
	const s = await seed();
	expect((await s.read(PIN_PATH)).status).toBe(200);
	const before = nonceCount(s);

	for (const target of [...EARLIER_REQUESTS, "/v1/snapshot?generation=1&snapshot_id=x&limit=1"])
		for (const grant of [true, false])
			expect(await s.read(target, { grant })).toEqual({
				status: 401,
				body: { error: "unauthorized" },
			});

	expect(nonceCount(s)).toBe(before);
});
