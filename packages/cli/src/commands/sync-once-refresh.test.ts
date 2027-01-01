import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordCoordinatorDeviceRemoved } from "../../../core/src/coordinator-removal-notice.js";
import {
	legacySourceTransportScopes,
	pinLegacySourceTransport,
} from "../../../core/src/legacy-source-history-store.js";

import { DATABASE_BUSY_MESSAGE } from "../database-busy.js";

const mocks = vi.hoisted(() => ({
	calls: [] as string[],
	refresh: vi.fn(),
	pass: vi.fn(),
	recheck: vi.fn(),
}));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	refreshConfiguredScopeMembershipCache: mocks.refresh,
	recheckRemovalFromSharing: mocks.recheck,
	runSyncPass: mocks.pass,
}));
const { syncCommand } = await import("./sync.js");
const { runSyncPass } = await vi.importActual<typeof import("@codemem/core")>("@codemem/core");

let dir = "";
let dbPath = "";
const exitCode = process.exitCode;
beforeEach(() => {
	mocks.calls.length = 0;
	mocks.refresh.mockReset().mockImplementation(async (_db, _config, options) => {
		mocks.calls.push(`refresh:${options.onlyIfStale}`);
		return { status: "refreshed", coordinatorId: "c", groups: [] };
	});
	mocks.recheck.mockReset();
	mocks.pass.mockReset().mockImplementation(async (_db, peer) => {
		mocks.calls.push(`pass:${peer}`);
		return { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
	});
	dir = mkdtempSync(join(tmpdir(), "sync-once-refresh-"));
	dbPath = join(dir, "store.sqlite");
	const db = connect(dbPath);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, claimed_local_actor, created_at) VALUES ('peer-a', 0, 'now')",
	).run();
	db.close();
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it("does not check Project moves before a one-shot sync with the old migration setting on", async () => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
});

const once = () =>
	syncCommand.parseAsync(["once", "--db-path", dbPath, "--json"], { from: "user" });

it("releases a 0.51 pin before a one-shot sync, so it needs no membership refresh", async () => {
	// The removed test settings no longer keep a pin.
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: "https://coordinator.test",
			sync_coordinator_group: "group-a",
			sync_test_named_source_scope: "source-space",
		}),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_TEST_NAMED_ATTACHMENT", "1");
	let db = connect(dbPath);
	pinLegacySourceTransport(db, "https://coordinator.test", "group-a", new Set(["source-space"]));
	db.close();

	await once();

	expect(mocks.calls).toEqual(["pass:peer-a"]);
	db = connect(dbPath);
	expect(legacySourceTransportScopes(db)).toBeUndefined();
	db.close();
});

it("says why it sends no Space content without the service's coordinator settings", async () => {
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "missing.json"));
	const db = connect(dbPath);
	db.exec(`INSERT INTO sync_device(device_id, public_key, fingerprint, created_at)
			VALUES ('here', 'key', 'pin', 'now');
		INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
			status, created_at, updated_at)
			VALUES ('space-a', 'Garden', 'team', 'coordinator', 1, 'active', 'now', 'now');
		INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			VALUES ('space-a', 'here', 'member', 'active', 1, 'now')`);
	db.close();
	const printed = () => String(vi.mocked(console.log).mock.calls.at(-1)?.[0]);

	await once();
	expect(JSON.parse(printed())).toMatchObject({
		ok: true,
		waiting_spaces: [{ reason: "no_coordinator", spaces: 1 }],
	});

	await syncCommand.parseAsync(["once", "--db-path", dbPath], { from: "user" });
	expect(printed()).toContain("1 Space are waiting to sync because no coordinator is configured");
	expect(printed()).toContain("CODEMEM_SYNC_COORDINATOR_URL");
	expect(printed()).not.toContain("Garden");
});

it.each([{ heldBack: true }, { ok: false, paused: true }])(
	"says that a pass with %o isn't finished, without failing",
	async (waits) => {
		const done = { scope_id: "private-id", ok: true, opsIn: 0, opsOut: 0, bootstrapped: false };
		const result = { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
		mocks.pass.mockResolvedValue({ ...result, perScopeResults: [done, { ...done, ...waits }] });
		const printed = () => String(vi.mocked(console.log).mock.calls.at(-1)?.[0]);

		await once();
		// Nothing about which Space waits, how much or why.
		expect(JSON.parse(printed())).toEqual({
			ok: true,
			results: [{ peer_device_id: "peer-a", ok: true, held_back: true }],
		});
		await syncCommand.parseAsync(["once", "--db-path", dbPath], { from: "user" });
		expect(printed()).toBe("- peer-a: not finished, some changes are still being held back");
		expect(process.exitCode).toBe(exitCode);

		mocks.pass.mockResolvedValue({ ...result, perScopeResults: [done] });
		await syncCommand.parseAsync(["once", "--db-path", dbPath], { from: "user" });
		expect(printed()).toBe("- peer-a: ok");
	},
);

it("looks through each peer's whole log, as no later run remembers how far it got", async () => {
	await once();
	expect(mocks.pass.mock.calls[0]?.[2]).toMatchObject({ wholeLog: true });
});

it.each([
	["a pass says there is no more", 2, 3],
	["it has made thirty passes", 100, 30],
])("repeats a peer's pass until %s", async (_when, passesWithMore, passes) => {
	const result = { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
	let made = 0;
	mocks.pass.mockImplementation(async () =>
		++made <= passesWithMore ? { ...result, more: true } : result,
	);

	await syncCommand.parseAsync(["once", "--db-path", dbPath], { from: "user" });

	expect(mocks.pass).toHaveBeenCalledTimes(passes);
	expect(vi.mocked(console.log).mock.calls.at(-1)?.[0]).toBe("- peer-a: ok");
});

it("checks a stored removal from sharing for the chosen peers before the first pass", async () => {
	const recheck = mocks.recheck.mockImplementationOnce(async () => {
		mocks.calls.push("recheck");
	});

	await once();

	expect(mocks.calls).toEqual(["recheck", "pass:peer-a"]);
	expect(recheck.mock.calls[0]?.[2]).toMatchObject({ peerDeviceIds: ["peer-a"] });
});

it("reports a peer that the pass refuses to contact", async () => {
	mocks.pass.mockResolvedValueOnce({ ok: false, error: "this device was removed from sharing" });

	await once();

	expect(JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]))).toEqual({
		ok: false,
		results: [
			{ peer_device_id: "peer-a", ok: false, error: "this device was removed from sharing" },
		],
	});
	expect(process.exitCode).toBe(1);
});

it("contacts no peer its coordinator provided while this device is removed from sharing", async () => {
	const coordinator = "https://coordinator.test";
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: coordinator, sync_coordinator_group: "group-a" }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	const db = connect(dbPath);
	db.prepare(
		`UPDATE sync_peers SET pinned_fingerprint = 'fp', discovered_via_coordinator_id = ?,
		 addresses_json = '["http://peer-a.invalid"]'`,
	).run(coordinator);
	recordCoordinatorDeviceRemoved(db, { coordinatorId: coordinator, groupIds: ["group-a"] });
	db.close();
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
	mocks.pass.mockImplementationOnce(runSyncPass);

	await once();

	expect(JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]))).toEqual({
		ok: false,
		results: [
			{ peer_device_id: "peer-a", ok: false, error: "this device was removed from sharing" },
		],
	});
	expect(fetch.mock.calls.filter(([url]) => String(url).includes("peer-a"))).toEqual([]);
});

it("goes on to the next peer when a pass throws, and fails with a plain message", async () => {
	let db = connect(dbPath);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, claimed_local_actor, created_at) VALUES ('peer-b', 0, 'now')",
	).run();
	db.close();
	// The real pass, in which the first thing it reads throws.
	mocks.pass.mockImplementationOnce((store, peer) =>
		runSyncPass(store, peer, {
			get keysDir(): never {
				throw new Error("unexpected");
			},
		}),
	);

	await syncCommand.parseAsync(["once", "--db-path", dbPath], { from: "user" });

	expect(vi.mocked(console.log).mock.calls.map(([line]) => line)).toEqual([
		"- peer-a: error: unexpected",
		"- peer-b: ok",
	]);
	expect(process.exitCode).toBe(1);
	db = connect(dbPath);
	expect(db.prepare("SELECT peer_device_id, error FROM sync_attempts").all()).toEqual([
		{ peer_device_id: "peer-a", error: "unexpected" },
	]);
	db.close();
});

it.each([
	["database disk image is malformed", "SQLITE_CORRUPT", "database disk image is malformed"],
	["database is locked", "SQLITE_BUSY", DATABASE_BUSY_MESSAGE],
])("prints no stack trace when the store fails with '%s'", async (text, code, message) => {
	mocks.pass.mockRejectedValue(Object.assign(new Error(text), { code }));

	await once();

	expect(vi.mocked(console.log).mock.calls).toEqual([
		[JSON.stringify({ error: "sync_failed", message })],
	]);
	expect(process.exitCode).toBe(1);
});
