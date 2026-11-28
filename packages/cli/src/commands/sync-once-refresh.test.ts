import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ calls: [] as string[], refresh: vi.fn(), pass: vi.fn() }));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	refreshConfiguredScopeMembershipCache: mocks.refresh,
	runSyncPass: mocks.pass,
}));
const { syncCommand } = await import("./sync.js");

let dir = "";
let dbPath = "";
const exitCode = process.exitCode;
beforeEach(() => {
	mocks.calls.length = 0;
	mocks.refresh.mockReset().mockImplementation(async (_db, _config, options) => {
		mocks.calls.push(`refresh:${options.onlyIfStale}`);
		return { status: "refreshed", coordinatorId: "c", groups: [] };
	});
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
	rmSync(dir, { recursive: true, force: true });
});

const once = () =>
	syncCommand.parseAsync(["once", "--db-path", dbPath, "--json"], { from: "user" });

it("refreshes coordinator memberships before each one-shot sync", async () => {
	await once();
	expect(mocks.calls).toEqual(["refresh:true", "pass:peer-a"]);
});

it("still syncs when the coordinator cannot be reached", async () => {
	mocks.refresh.mockRejectedValueOnce(new Error("fetch failed"));
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
	expect(process.exitCode).not.toBe(1);
});
