import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GROUPS, openTwoGroups, spaceOf, type TwoGroups } from "./group-refusal-test-fixtures.js";
import { refreshCoordinatorForDaemon, runTickOnce } from "./sync-daemon.js";

let f: TwoGroups;
beforeEach(async () => {
	f = await openTwoGroups();
	await f.refresh();
	f.requests.length = 0;
});
afterEach(() => {
	f.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const refreshAsDaemon = () => refreshCoordinatorForDaemon(f.store.db, f.dbPath, f.keysDir);
const memberships = () =>
	f.store.db
		.prepare("SELECT scope_id, status FROM scope_memberships ORDER BY scope_id")
		.all() as Array<{ scope_id: string; status: string }>;

/** A paired device that can't be reached. */
function pairLaptop(): void {
	f.store.db
		.prepare(`INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, public_key,
			addresses_json, created_at) VALUES ('laptop', 'fingerprint', 'key', ?, '2026-12-01')`)
		.run(JSON.stringify(["http://laptop.example.test:7337"]));
}

it("asks every group for memberships although one refuses this device's presence", async () => {
	await f.setEnabled("team-a", false);
	await expect(refreshAsDaemon()).rejects.toThrow("coordinator presence failed (403");

	expect(f.requests).toContain("/v1/scopes team-a");
	expect(f.requests).toContain("/v1/scopes team-b");
	expect(f.refusals()).toMatchObject([{ group_id: "team-a", reason: "device_disabled" }]);
	expect([f.shows("team-a"), f.shows("team-b")]).toEqual([false, true]);
	// The refusal alone ends no membership.
	expect(memberships()).toEqual(
		GROUPS.map((groupId) => ({ scope_id: spaceOf(groupId), status: "active" })),
	);
});

it("notices the end of a Space in another group while one group refuses this device", async () => {
	await f.setEnabled("team-a", false);
	await f.coordinator.revokeScopeMembership({
		scopeId: spaceOf("team-b"),
		deviceId: f.deviceId,
		effectId: "end",
	});
	await expect(refreshAsDaemon()).rejects.toThrow("coordinator presence failed");
	expect(f.shows("team-b")).toBe(false);
});

it("reports the presence failure, also when the memberships can't even be asked for", async () => {
	vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
		if (!String(input).endsWith("/v1/presence")) throw new Error("coordinator down");
		f.store.db.exec("CREATE TABLE legacy_source_transport_sources(unreadable)");
		throw new Error("presence down");
	});
	await expect(refreshAsDaemon()).rejects.toThrow("presence down");
});

it("shows the memories again in the first refresh after the group accepts the device", async () => {
	await f.setEnabled("team-a", false);
	await expect(refreshAsDaemon()).rejects.toThrow("coordinator presence failed");
	expect(f.shows("team-a")).toBe(false);
	await f.setEnabled("team-a", true);
	await refreshAsDaemon();
	expect([f.refusals(), f.shows("team-a")]).toEqual([[], true]);
});

it.each([
	{ relay: true, paired: true },
	{ relay: true, paired: false },
	{ relay: false, paired: true },
	{ relay: false, paired: false },
])("a tick asks both groups and deletes nothing: %o", async ({ relay, paired }) => {
	f.configure({ relay });
	if (paired) pairLaptop();
	const stored = () => [
		f.store.db.prepare("SELECT id, active, deleted_at FROM memory_items ORDER BY id").all(),
		memberships(),
	];
	const before = stored();
	const tick = () => runTickOnce(f.dbPath, f.keysDir);
	await f.setEnabled("team-a", false);
	await tick();
	expect(stored()).toEqual(before);
	expect([f.shows("team-a"), f.shows("team-b")]).toEqual([false, true]);
	const attempts = f.store.db.prepare("SELECT COUNT(*) FROM sync_attempts").pluck().get();
	expect(Number(attempts) > 0).toBe(paired);

	await f.coordinator.revokeScopeMembership({
		scopeId: spaceOf("team-b"),
		deviceId: f.deviceId,
		effectId: "end",
	});
	await tick();
	expect(f.shows("team-b")).toBe(false);
});

it("lifts the refusal in the part of a tick that comes before the sync", async () => {
	await f.setEnabled("team-a", false);
	const shown: boolean[] = [];
	const beforeSync = () => void shown.push(f.shows("team-a"));
	const tick = () => runTickOnce(f.dbPath, f.keysDir, undefined, beforeSync);
	await tick();
	await f.setEnabled("team-a", true);
	await tick();
	expect(shown).toEqual([false, true]);
});
