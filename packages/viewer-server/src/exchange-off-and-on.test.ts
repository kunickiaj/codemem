import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { recordDeviceCoordinatorHistory } from "../../core/src/coordinator-history.js";
import { createDeviceExchangeServer } from "../../core/src/exchange-device-server.js";
import { ensureDeviceIdentity } from "../../core/src/sync-identity.js";
import { runSyncPass } from "../../core/src/sync-orchestration.js";
import { cleanups, listen, runCleanups, twoDevices } from "./exchange-test-fixtures.js";

// The fixture's devices share a Space and set up only what they check of their coordinator.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../core/src/project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	refreshProjectSpacesForSync: async () => {},
	refreshRequestedProjectSpaces: async () => {},
}));

afterEach(async () => {
	await runCleanups();
	vi.unstubAllEnvs();
});

const PHASES = ["first off", "on", "off again"] as const;

/** Devices A, which calls, and B, which answers. A coordinator vouched for each to the other. */
async function devices() {
	const f = await twoDevices();
	f.client.db.prepare("DELETE FROM sync_device").run();
	ensureDeviceIdentity(f.client.db, {
		keysDir: f.remote.peerKeysDir,
		deviceId: f.remote.peerDeviceId,
	});
	recordDeviceCoordinatorHistory(f.client.db, {
		deviceId: f.remote.localDeviceId,
		source: "peer_trust",
	});
	const server = createDeviceExchangeServer(f.remote.store, { keysDir: f.serverKeys });
	const port = await listen(f, server);
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([`127.0.0.1:${port}`]), f.remote.localDeviceId);
	const dir = mkdtempSync(join(tmpdir(), "codemem-off-and-on-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	/** Both devices have one value, as a pair needs. */
	const turnExchange = (on: boolean) => {
		const config = join(dir, `exchange-${on}.json`);
		writeFileSync(config, JSON.stringify({ sync_exchange: on }));
		vi.stubEnv("CODEMEM_CONFIG", config);
	};
	const sync = async () => {
		for (let pass = 0; pass < 2; pass++)
			await runSyncPass(f.client.db, f.remote.localDeviceId, {
				keysDir: f.remote.peerKeysDir,
				scanner: f.client.scanner,
			});
	};
	const stores = [f.client, f.remote.store];
	// Without what each device had already read before the upgrade.
	const kept = () =>
		stores.map((store) =>
			store.db
				.prepare(
					"SELECT title FROM memory_items WHERE active = 1 AND title NOT LIKE '0 before%' ORDER BY title",
				)
				.pluck()
				.all(),
		);
	const forget = (store: (typeof stores)[number], title: string) =>
		store.forget(
			store.db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(title) as number,
		);
	return { f, turnExchange, sync, kept, forget };
}

it("loses and undoes no deletion while the exchange is turned off, on and off", async () => {
	const { f, turnExchange, sync, kept, forget } = await devices();
	turnExchange(true);
	for (const phase of PHASES) {
		f.seed("client", `A deletes ${phase}`);
		f.seed("remote", `B deletes ${phase}`);
	}
	f.seed("client", "A keeps");
	f.seed("remote", "B keeps");
	await sync();
	const everything = kept();
	expect(everything[0]).toEqual(everything[1]);
	expect(everything[0]).toEqual(expect.arrayContaining(["A keeps", "B deletes on"]));
	const deleted: string[] = [];

	for (const phase of PHASES) {
		turnExchange(phase === "on");
		forget(f.client, `A deletes ${phase}`);
		forget(f.remote.store, `B deletes ${phase}`);
		deleted.push(`A deletes ${phase}`, `B deletes ${phase}`);

		await sync();

		const expected = everything[0]?.filter((title) => !deleted.includes(title as string));
		expect(kept(), phase).toEqual([expected, expected]);
	}
	// And once more the other way, with nothing new: nothing comes back.
	turnExchange(true);
	await sync();
	expect(kept()[0]?.filter((title) => deleted.includes(title as string))).toEqual([]);
}, 120_000);
