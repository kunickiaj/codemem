import { afterEach, expect, it, vi } from "vitest";
import { RELAY_LOGICAL_ORIGIN } from "../../core/src/relay-client-config.js";
import { ensureDeviceIdentity } from "../../core/src/sync-identity.js";
import { runSyncPass } from "../../core/src/sync-orchestration.js";
import { mismatchedPeers } from "../../core/src/sync-outdated-peers.js";
import { answerOverRelay, listen, runCleanups, twoDevices } from "./exchange-test-fixtures.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";

/** Store files of devices that have `sync_exchange` off. Both devices run in this process. */
const turnedOff = vi.hoisted(() => new Set<string>());
/** Store files of devices that know the other one from no coordinator group. */
const knowsNoGroup = vi.hoisted(() => new Set<string>());

vi.mock("../../core/src/exchange-peer-kind.js", async (original) => {
	const real = await original<typeof import("../../core/src/exchange-peer-kind.js")>();
	const exchangeClosedTo: typeof real.exchangeClosedTo = (db, peer) => {
		if (turnedOff.has(db.name)) return "off";
		return knowsNoGroup.has(db.name) ? "other_pair_kind" : real.exchangeClosedTo(db, peer);
	};
	return {
		...real,
		exchangeClosedTo,
		syncsOverExchange: (...of: Parameters<typeof exchangeClosedTo>) =>
			exchangeClosedTo(...of) === null,
	};
});
// The fixture's devices share a Space and set up only what they check of their coordinator.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../core/src/project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	refreshProjectSpacesForSync: async () => {},
}));

afterEach(async () => {
	await runCleanups();
	turnedOff.clear();
	knowsNoGroup.clear();
});

/** Device A calls B, which uses the exchange with A, and reaches it only in one way. */
async function caller(transport: "direct" | "relay") {
	const f = await twoDevices();
	f.client.db.prepare("DELETE FROM sync_device").run();
	ensureDeviceIdentity(f.client.db, {
		keysDir: f.remote.peerKeysDir,
		deviceId: f.remote.peerDeviceId,
	});
	// Nothing listens at the other port.
	const port = transport === "direct" ? await listen(f, f.exchange) : 1;
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([`127.0.0.1:${port}`]), f.remote.localDeviceId);
	const sync = async () => {
		// The relay admits only as many requests at once as one pass makes, so each gets a new one.
		const relay = transport === "relay" ? await answerOverRelay(f) : undefined;
		return runSyncPass(f.client.db, f.remote.localDeviceId, {
			keysDir: f.remote.peerKeysDir,
			scanner: f.client.scanner,
			reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay },
		});
	};
	return { f, sync };
}

const titles = (db: Awaited<ReturnType<typeof twoDevices>>["client"]["db"]) =>
	db.prepare("SELECT title FROM memory_items").pluck().all();

it.each([
	["direct", "off_here"],
	["relay", "off_here"],
	["direct", "other_pair_kind_here"],
	["relay", "other_pair_kind_here"],
] as const)(
	"names this device's side when the peer refuses it over %s: %s",
	async (transport, reason) => {
		const { f, sync } = await caller(transport);
		const side = reason === "off_here" ? turnedOff : knowsNoGroup;
		side.add(f.client.db.name);
		f.seed("client", "from A");
		f.seed("remote", "from B");

		const result = await sync();

		expect(result).toMatchObject({ ok: false, transport, opsIn: 0, opsOut: 0 });
		expect(mismatchedPeers(f.client.db)).toMatchObject([{ reason }]);
		expect(titles(f.client.db)).not.toContain("from B");
		expect(titles(f.remote.store.db)).not.toContain("from A");

		side.clear();
		expect(await sync()).toMatchObject({ ok: true });
		expect(mismatchedPeers(f.client.db)).toEqual([]);
		expect(titles(f.client.db)).toContain("from B");
	},
	60_000,
);
