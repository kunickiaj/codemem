import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeviceExchangeServer } from "../../core/src/exchange-device-server.js";
import { ensureDeviceIdentity } from "../../core/src/sync-identity.js";
import { runSyncPass } from "../../core/src/sync-orchestration.js";
import { mismatchedPeers, type PeerMismatch } from "../../core/src/sync-outdated-peers.js";
import { listen, runCleanups, twoDevices } from "./exchange-test-fixtures.js";

const build = vi.hoisted(() => ({ offers: true }));
/** Why the side with this store file doesn't answer, in place of what its records say. */
const closed = vi.hoisted(() => new Map<string, "off" | "other_pair_kind">());

vi.mock("../../core/src/exchange-switch.js", () => ({
	get SYNC_EXCHANGE_AVAILABLE() {
		return build.offers;
	},
}));
vi.mock("../../core/src/exchange-peer-kind.js", async (original) => {
	const real = await original<typeof import("../../core/src/exchange-peer-kind.js")>();
	const exchangeClosedTo: typeof real.exchangeClosedTo = (db) => closed.get(db.name) ?? null;
	return { ...real, exchangeClosedTo, syncsOverExchange: () => build.offers };
});
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../core/src/project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	refreshProjectSpacesForSync: async () => {},
	refreshRequestedProjectSpaces: async () => {},
}));

afterEach(async () => {
	await runCleanups();
	build.offers = true;
	closed.clear();
	vi.unstubAllEnvs();
});

/** Device A, ready to sync with B, which answers with the server that `serve` would make. */
async function devices() {
	const f = await twoDevices();
	f.client.db.prepare("DELETE FROM sync_device").run();
	ensureDeviceIdentity(f.client.db, {
		keysDir: f.remote.peerKeysDir,
		deviceId: f.remote.peerDeviceId,
	});
	const server = createDeviceExchangeServer(f.remote.store, { keysDir: f.serverKeys });
	const port = await listen(f, server);
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([`127.0.0.1:${port}`]), f.remote.localDeviceId);
	const sync = () =>
		runSyncPass(f.client.db, f.remote.localDeviceId, {
			keysDir: f.remote.peerKeysDir,
			scanner: f.client.scanner,
		});
	const attempts = () =>
		f.client.db
			.prepare("SELECT ok, error FROM sync_attempts WHERE peer_device_id = ?")
			.all(f.remote.localDeviceId);
	return { f, server, sync, attempts };
}

const titles = (db: Awaited<ReturnType<typeof twoDevices>>["client"]["db"]) =>
	db.prepare("SELECT title FROM memory_items").pluck().all();

describe("a sync pass with a group peer once the build offers the exchange", () => {
	it("goes over the exchange both ways, and records one attempt", async () => {
		const { f, sync, attempts } = await devices();
		f.seed("client", "from A");
		f.seed("remote", "from B");

		const result = await sync();

		expect(result).toMatchObject({ ok: true, transport: "direct", opsIn: 1, opsOut: 1 });
		expect(titles(f.client.db)).toContain("from B");
		expect(titles(f.remote.store.db)).toContain("from A");
		expect(attempts()).toEqual([{ ok: 1, error: null }]);
	}, 60_000);

	it.each([
		["off", "exchange_pass_peer_off"],
		["other_pair_kind", "exchange_pass_other_pair_kind"],
	] as const)(
		"moves nothing when the other device answers `%s`",
		async (why, error) => {
			const { f, sync, attempts } = await devices();
			closed.set(f.remote.store.db.name, why);
			f.seed("client", "from A");
			f.seed("remote", "from B");

			const result = await sync();

			expect(result).toMatchObject({ ok: false, error, opsIn: 0, opsOut: 0 });
			expect(titles(f.client.db)).not.toContain("from B");
			expect(titles(f.remote.store.db)).not.toContain("from A");
			expect(attempts()).toEqual([{ ok: 0, error }]);
			const reason: PeerMismatch = why === "off" ? "peer_off" : why;
			expect(mismatchedPeers(f.client.db)).toMatchObject([{ reason }]);

			closed.clear();
			expect(await sync()).toMatchObject({ ok: true });
			expect(mismatchedPeers(f.client.db)).toEqual([]);
		},
		60_000,
	);

	it("has no answering side while the build doesn't offer the exchange", async () => {
		build.offers = false;

		const { server } = await devices();

		expect(server).toBeUndefined();
	}, 60_000);
});
