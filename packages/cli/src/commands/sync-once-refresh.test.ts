import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareScopeServingStore } from "../../../core/src/scope-serving-proof-store.js";

const mocks = vi.hoisted(() => ({
	calls: [] as string[],
	refresh: vi.fn(),
	projectRefresh: vi.fn(),
	pass: vi.fn(),
}));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	refreshConfiguredScopeMembershipCache: mocks.refresh,
	refreshProjectMovesBeforeSync: mocks.projectRefresh,
	runSyncPass: mocks.pass,
}));
const { syncCommand } = await import("./sync.js");

let dir = "";
let dbPath = "";
const exitCode = process.exitCode;
beforeEach(() => {
	mocks.calls.length = 0;
	mocks.projectRefresh.mockReset().mockImplementation(async () => {
		mocks.calls.push("project-refresh");
	});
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
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it("checks Project moves before a one-shot sync even with no transitioned group", async () => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	await once();
	expect(mocks.calls).toEqual(["project-refresh", "pass:peer-a"]);
});

const once = () =>
	syncCommand.parseAsync(["once", "--db-path", dbPath, "--json"], { from: "user" });

/** The device-local transition step. Only a transitioned group needs this process's own refresh. */
function transition(): void {
	const db = connect(dbPath);
	try {
		prepareScopeServingStore(
			db,
			{
				coordinatorId: "https://coordinator.test",
				groupId: "group-a",
				generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
			},
			[],
		);
	} finally {
		db.close();
	}
}

it("does not refresh before a one-shot sync when no group has transitioned", async () => {
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
});

it("refreshes coordinator memberships before a one-shot sync of a transitioned store", async () => {
	transition();
	await once();
	expect(mocks.calls).toEqual(["refresh:true", "pass:peer-a"]);
});

it("still syncs a transitioned store when the coordinator cannot be reached", async () => {
	transition();
	mocks.refresh.mockRejectedValueOnce(new Error("fetch failed"));
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
	expect(process.exitCode).not.toBe(1);
});
