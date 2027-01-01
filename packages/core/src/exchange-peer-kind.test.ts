import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exchangeClosedTo, syncsOverExchange } from "./exchange-peer-kind.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const build = vi.hoisted(() => ({ offers: true }));
vi.mock("./exchange-switch.js", () => ({
	get SYNC_EXCHANGE_AVAILABLE() {
		return build.offers;
	},
}));

const PEER = "dev-peer";

let dir: string;
let db: InstanceType<typeof Database>;

function useConfig(config: Record<string, unknown>) {
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

/** As a coordinator's list of a group leaves a device. */
const foundThroughCoordinator = () =>
	db
		.prepare(`UPDATE sync_peers SET discovered_via_coordinator_id = 'coordinator',
			discovered_via_group_id = 'group' WHERE peer_device_id = ?`)
		.run(PEER);

beforeEach(() => {
	build.offers = true;
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-kind-"));
	useConfig({});
	db = new Database(":memory:");
	initTestSchema(db);
	insertTestPeer(db, PEER);
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("which way a peer is synced", () => {
	it("keeps a pair that never had a coordinator on today's sync", () => {
		useConfig({ sync_coordinator_url: "https://coordinator.example.test" });

		expect(exchangeClosedTo(db, PEER)).toBe("other_pair_kind");
		expect(syncsOverExchange(db, PEER)).toBe(false);
	});

	it("keeps a group peer on the exchange after the group and coordinator are gone", () => {
		foundThroughCoordinator();
		db.prepare(`UPDATE sync_peers SET discovered_via_coordinator_id = NULL,
			discovered_via_group_id = NULL`).run();

		expect(exchangeClosedTo(db, PEER)).toBeNull();
		expect(syncsOverExchange(db, PEER)).toBe(true);
	});

	it("uses today's sync while the build doesn't offer the exchange", () => {
		foundThroughCoordinator();
		build.offers = false;

		expect(exchangeClosedTo(db, PEER)).toBe("off");
		expect(syncsOverExchange(db, PEER)).toBe(false);
	});

	it("follows this device's setting at once", () => {
		foundThroughCoordinator();

		useConfig({ sync_exchange: false });
		expect(exchangeClosedTo(db, PEER)).toBe("off");

		useConfig({ sync_exchange: true });
		expect(exchangeClosedTo(db, PEER)).toBeNull();
	});
});
