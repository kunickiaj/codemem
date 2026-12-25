import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pinLegacySourceTransport } from "../../../core/src/legacy-source-history-store.js";

const mocks = vi.hoisted(() => ({
	calls: [] as string[],
	refresh: vi.fn(),
	pass: vi.fn(),
}));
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

// Only the test attachment keeps a pinned source: a one-shot sync clears pins without it.
function pinSource(): void {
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
	const db = connect(dbPath);
	try {
		pinLegacySourceTransport(db, "https://coordinator.test", "group-a", new Set(["source-space"]));
	} finally {
		db.close();
	}
}

it("does not refresh before a one-shot sync when no source is pinned", async () => {
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
});

it("refreshes coordinator memberships before a one-shot sync with a pinned source", async () => {
	pinSource();
	await once();
	expect(mocks.calls).toEqual(["refresh:true", "pass:peer-a"]);
});

it("still syncs with a pinned source when the coordinator cannot be reached", async () => {
	pinSource();
	mocks.refresh.mockRejectedValueOnce(new Error("fetch failed"));
	await once();
	expect(mocks.calls).toEqual(["pass:peer-a"]);
	expect(process.exitCode).not.toBe(1);
});
