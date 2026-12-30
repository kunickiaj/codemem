import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import {
	firstSelection,
	reviewSpaces,
	type SpaceShare,
	saveShares,
	selectedShares,
	shareCalls,
} from "../../../ui/src/tabs/share-spaces-flow.js";
import { createApp } from "../index.js";

/* The page's own steps for sharing several Spaces, against this server and a real coordinator. */

const team = { groupId: "group-a", teamId: "team-a" };
const PEOPLE = ["laptop-person"];
const spaces = ["site", "app", "docs"].map((spaceId) => ({
	groupId: "group-a",
	spaceId,
	name: spaceId,
}));
let directory: string;
let store: MemoryStore;
let coordinator: AdoptedCoordinator;

/** The Team covers the laptop and the phone. The tablet belongs to nobody. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "share-spaces-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["laptop", "phone", "tablet"],
		spaces: { site: ["laptop"], app: ["tablet"], docs: ["laptop", "phone"] },
	});
	const { remoteUrl, adminSecret, device } = coordinator.target;
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			sync_coordinator_url: remoteUrl,
			sync_coordinator_groups: ["group-a"],
			sync_coordinator_admin_secret: adminSecret,
		}),
	);
	addTeam(coordinator, { ...team, deviceId: "laptop", moreDeviceIds: ["phone"], scopeIds: [] });
	await storeRoster(coordinator, team, { people: PEOPLE });
	store = new MemoryStore(device.dbPath);
	const app = createApp({ storeFactory: () => store });
	const ask = coordinator.fetch.getMockImplementation() as typeof fetch;
	vi.stubGlobal("window", globalThis);
	vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
		url.startsWith("/api/") ? app.request(url, init) : ask(url, init),
	);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const context = {
	calls: shareCalls,
	run: <T>(send: (follow: object) => Promise<T>) => send({}),
	onSpace: () => {},
};
const review = () => reviewSpaces({ spaces, teamId: "team-a" }, context);
const save = (shares: readonly SpaceShare[]) =>
	saveShares(selectedShares(shares, firstSelection(shares)), {
		...context,
		adminDevicesUpgraded: true,
	});
const idsOf = (list: readonly { spaceId: string }[]) => list.map(({ spaceId }) => spaceId);
const shared = () =>
	coordinator.db
		.prepare(
			"SELECT scope_id FROM coordinator_space_audience_entries WHERE kind = 'team' ORDER BY scope_id",
		)
		.pluck()
		.all();
const revisionOf = (scopeId: string) =>
	coordinator.db
		.prepare("SELECT revision FROM coordinator_managed_scopes WHERE scope_id = ?")
		.pluck()
		.get(scopeId);
/** Files a Project into the Space, as another admin's change would. */
const file = (scopeId: string) =>
	coordinator.db
		.prepare(
			"INSERT INTO coordinator_project_spaces VALUES ('group-a', 'garden', ?, '[]', 3, 'then')",
		)
		.run(scopeId);

it("shares every Space that was reviewed", async () => {
	const shares = await review();
	expect(shares).toMatchObject([
		{ state: "ready", throughTeam: [{ deviceId: "laptop" }], blocked: null },
		{ state: "ready", throughTeam: [], blocked: null },
		{ state: "ready", throughTeam: [{ deviceId: "laptop" }, { deviceId: "phone" }] },
	]);
	expect(await save(shares)).toMatchObject({ stopped: null, notStarted: [] });
	expect(shared()).toEqual(["app", "docs", "site"]);
	expect(coordinator.membersOf("site")).toEqual(["laptop", "phone"]);
	expect(coordinator.membersOf("app")).toEqual(["laptop", "phone", "tablet"]);
});

it("stops at a Space that changed after its review, and a new review does only the rest", async () => {
	const shares = await review();
	file("app");
	const outcome = await save(shares);
	expect(idsOf(outcome.saved)).toEqual(["site"]);
	expect(outcome.stopped).toMatchObject({ space: { spaceId: "app" }, isRefusal: true });
	expect(outcome.stopped?.message).toContain("The Projects in this Space changed");
	expect(idsOf(outcome.notStarted)).toEqual(["docs"]);
	expect(shared()).toEqual(["site"]);

	const again = await review();
	expect(again.map(({ state }) => state)).toEqual(["already_shared", "ready", "ready"]);
	expect(idsOf((await save(again)).saved)).toEqual(["app", "docs"]);
	expect(revisionOf("site")).toBe(2);
});

it("saves nothing for a Team that changed after the review", async () => {
	const shares = await review();
	await storeRoster(coordinator, team, { people: PEOPLE, choices: { phone: "excluded" } });
	expect(await save(shares)).toMatchObject({ saved: [], stopped: { isRefusal: true } });
	expect(shared()).toEqual([]);
});

it("doesn't select a Space in which the Team ends a device's access", async () => {
	await storeRoster(coordinator, team, { people: PEOPLE, choices: { phone: "excluded" } });
	const shares = await review();
	expect(shares[2]).toMatchObject({ preview: { loses: [{ shortId: "phone" }] } });
	expect(idsOf((await save(shares)).saved)).toEqual(["site", "app"]);
	expect(coordinator.membersOf("docs")).toEqual(["laptop", "phone"]);
});

it("names the Space whose device has another key than its entry", async () => {
	coordinator.db.exec(
		`UPDATE coordinator_space_audience_entries SET key_fingerprint = '${"0".repeat(64)}' WHERE subject_id = 'tablet'`,
	);
	const shares = await review();
	expect(shares[1]).toMatchObject({
		state: "left_out",
		reason: expect.stringContaining("Choose Change access on this Space"),
	});
	expect(idsOf((await save(shares)).saved)).toEqual(["site", "docs"]);
});
