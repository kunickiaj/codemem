import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mismatchedPeers, peerUpdateAdvice } from "./sync-outdated-peers.js";
import { recordSyncAttempt, summarizeAddressErrors } from "./sync-pass.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

vi.mock("./exchange-switch.js", () => ({ SYNC_EXCHANGE_AVAILABLE: true }));

let dir: string;
let db: InstanceType<typeof Database>;

const exchange = (on: boolean) => {
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify({ sync_exchange: on }));
	vi.stubEnv("CODEMEM_CONFIG", path);
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-todays-refusal-"));
	db = new Database(":memory:");
	initTestSchema(db);
	insertTestPeer(db, "peer");
});
afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

const fail = (error: string) => recordSyncAttempt(db, "peer", { ok: false, error });
const knownFromGroup = () =>
	db.prepare("UPDATE sync_peers SET discovered_via_coordinator_id = 'coordinator'").run();
const reasons = () => mismatchedPeers(db).map(({ reason }) => reason);
const refusals = (code: string) => {
	const fetch = `peer ops fetch failed (409: ${code})`;
	const addresses = ["http://10.0.0.5:7337", "http://10.0.0.6:7337"];
	return [
		fetch,
		`peer ops push failed (409: ${code})`,
		`peer scoped ops fetch failed (409: ${code})`,
		`channel pull failed (409: ${code})`,
		`snapshot fetch failed: ${code}`,
		summarizeAddressErrors(addresses.map((address) => ({ address, error: fetch }))) as string,
	];
};

describe("a peer that refuses today's sync", () => {
	it("is named with the setting of this device while the exchange is off here", () => {
		exchange(false);
		for (const error of refusals("exchange_required")) {
			fail(error);
			expect(reasons(), error).toEqual(["off_here"]);
		}
		expect(mismatchedPeers(db)[0]?.message).toMatch(/^This device has `sync_exchange` turned off/);
		expect(peerUpdateAdvice(db, "peer", { staleAfterMs: 0 })).toBeNull();

		recordSyncAttempt(db, "peer", { ok: true });
		expect(reasons()).toEqual([]);
	});

	it("is named as known from no group while the exchange is on here", () => {
		exchange(true);
		for (const error of refusals("exchange_required")) {
			fail(error);
			expect(reasons(), error).toEqual(["other_pair_kind_here"]);
		}
	});

	it("isn't named once this device would use the exchange with it", () => {
		exchange(true);
		fail("peer ops fetch failed (409: exchange_required)");
		knownFromGroup();

		expect(reasons()).toEqual([]);
	});

	it.each([true, false])("is named when it knows this device from no group (%s)", (on) => {
		exchange(on);
		knownFromGroup();
		for (const error of refusals("other_pair_kind")) {
			fail(error);
			expect(reasons(), error).toEqual(["other_pair_kind"]);
		}
	});

	it("isn't named when neither device knows the other from a group", () => {
		exchange(false);
		for (const error of refusals("other_pair_kind")) {
			fail(error);
			expect(reasons(), error).toEqual([]);
		}
	});

	it("isn't named for another answer that holds one of the codes", () => {
		exchange(false);
		for (const error of [
			"exchange_required",
			"peer ops fetch failed (500: exchange_required)",
			"peer ops fetch failed (409: exchange_required_soon)",
			"snapshot fetch failed: other_pair_kind:later",
		]) {
			fail(error);
			expect(reasons(), error).toEqual([]);
		}
	});
});
