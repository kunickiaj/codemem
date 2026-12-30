import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdoptedCoordinator, openCoordinator } from "./adopted-coordinator-test-fixture.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { coordinatorDirectGrantAction } from "./coordinator-actions.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { GROUP_ID as GROUP, NOW, PROJECT, quarantinedTeam } from "./team-recovery-test-fixtures.js";

/** Holds the Project of the Team on this device. */
const SPACE = "scope-engineering";

let directory: string;
let deviceDb: InstanceType<typeof Database>;
let coordinatorPath: string;

/** This device's records: an active Team that includes `device-a` and left `device-x` out. */
async function sharingRecords() {
	const db = new Database(":memory:");
	await quarantinedTeam(db);
	db.exec(`UPDATE policy_teams SET status = 'active', migration_state = 'completed';
		UPDATE legacy_team_setup_drafts
		 SET finish_digest = (SELECT finish_digest FROM legacy_team_setup_completions);
		UPDATE project_recipients SET status = 'active', migration_state = 'completed'`);
	db.prepare(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
		 source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
	).run(PROJECT, PROJECT, SPACE, NOW, NOW);
	return db;
}

async function withStore<T>(run: (store: BetterSqliteCoordinatorStore) => Promise<T>): Promise<T> {
	const store = new BetterSqliteCoordinatorStore(coordinatorPath);
	try {
		return await run(store);
	} finally {
		await store.close();
	}
}

beforeEach(async () => {
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	directory = mkdtempSync(join(tmpdir(), "codemem-direct-grant-"));
	coordinatorPath = join(directory, "coordinator.sqlite");
	deviceDb = await sharingRecords();
	await withStore(async (store) => {
		await store.createGroup(GROUP);
		for (const id of ["device-a", "device-x"]) await store.enrollDevice(GROUP, deviceKey(id));
		await store.createScope({ scopeId: SPACE, label: "Engineering", groupId: GROUP });
	});
});

afterEach(() => {
	deviceDb.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const grant = (deviceId: string) =>
	coordinatorDirectGrantAction({
		dbPath: coordinatorPath,
		remoteUrl: "",
		adminSecret: "",
		deviceDb,
		effectId: `grant-${deviceId}`,
		groupId: GROUP,
		scopeId: SPACE,
		deviceId,
	});

const members = () =>
	withStore(async (store) =>
		(await store.listScopeMemberships(SPACE, false)).map((row) => row.device_id),
	);

const KEPT_OUT = `Nothing was saved. This device's sharing records keep device device-x out of Space "Engineering" (${SPACE}).`;

it.each([
	["its Team's setup", "", "It was excluded when its Team was set up."],
	[
		"a recovery of its Team",
		`INSERT INTO policy_team_recovery_exclusions (team_id, device_id, key_fingerprint, reason,
		 excluded_at) SELECT team_id, 'device-x', 'print', 'removed_from_group', 'then'
		 FROM policy_teams`,
		"It was excluded when its Team was recovered.",
	],
])("refuses a device that %s excluded, and suggests no removal", async (_name, sql, why) => {
	deviceDb.exec(sql);

	const run = grant("device-x");

	await expect(run).rejects.toMatchObject({
		code: "device_refused_here",
		refused: [{ deviceId: "device-x", scopeId: SPACE }],
	});
	await expect(run).rejects.toThrow(KEPT_OUT);
	await expect(run).rejects.toThrow(why);
	await expect(run).rejects.not.toThrow(/revoke|remove|permanent/iu);
	expect(await members()).toEqual([]);
});

it("names the way out where there is one, and grants once it is taken", async () => {
	const decide = deviceDb.prepare(
		"UPDATE policy_team_device_decisions SET decision = ? WHERE device_id = 'device-a'",
	);
	decide.run("excluded");
	await expect(grant("device-a")).rejects.toThrow("Include it there, then try again.");

	decide.run("included");

	await expect(grant("device-a")).resolves.toMatchObject({ device_id: "device-a" });
});

it("grants as before on a device without sharing records", async () => {
	deviceDb.exec("DELETE FROM policy_teams; DELETE FROM project_recipients");
	deviceDb.exec("DELETE FROM project_scope_mappings; DELETE FROM identity_devices");

	await expect(grant("device-x")).resolves.toMatchObject({ device_id: "device-x" });
});

/* The same against a hosted coordinator, which answers over HTTP. */
describe("a hosted coordinator", () => {
	let hosted: AdoptedCoordinator;

	beforeEach(async () => {
		hosted = await openCoordinator({
			directory,
			groupId: GROUP,
			deviceIds: ["device-a", "device-x"],
			spaces: { [SPACE]: [] },
		});
	});

	const remoteGrant = (deviceId: string) =>
		coordinatorDirectGrantAction({
			remoteUrl: hosted.target.remoteUrl,
			adminSecret: hosted.target.adminSecret,
			deviceDb,
			effectId: `grant-${deviceId}`,
			groupId: GROUP,
			scopeId: SPACE,
			deviceId,
		});

	it("refuses there too", async () => {
		await expect(remoteGrant("device-x")).rejects.toMatchObject({ code: "device_refused_here" });

		expect(hosted.membersOf(SPACE)).toEqual([]);
	});

	it("grants a device that this device admits", async () => {
		await expect(remoteGrant("device-a")).resolves.toMatchObject({ device_id: "device-a" });
	});

	it("saves nothing when the Space list can't be read", async () => {
		const send = hosted.fetch.getMockImplementation();
		hosted.fetch.mockImplementation(async (url, init) =>
			url.includes("/scopes?")
				? Response.json({ error: "unavailable" }, { status: 503 })
				: ((await send?.(url, init)) as Response),
		);

		await expect(remoteGrant("device-a")).rejects.toThrow("unavailable");

		expect(hosted.membersOf(SPACE)).toEqual([]);
	});

	it("saves nothing when the Space list leaves the Space out", async () => {
		const send = hosted.fetch.getMockImplementation();
		hosted.fetch.mockImplementation(async (url, init) =>
			url.includes("/scopes?")
				? Response.json({ items: [] })
				: ((await send?.(url, init)) as Response),
		);

		await expect(remoteGrant("device-a")).rejects.toThrow("scope_not_found");

		expect(hosted.membersOf(SPACE)).toEqual([]);
	});

	it("grants on the coordinator that it checked, when the settings change meanwhile", async () => {
		const config = join(directory, "config.json");
		// Keeps what else is in the file, such as the address that each secret belongs to.
		const configure = (url: string, secret: string) =>
			writeFileSync(
				config,
				JSON.stringify({
					...(existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) : {}),
					sync_coordinator_url: url,
					sync_coordinator_admin_secret: secret,
				}),
			);
		configure(hosted.target.remoteUrl, hosted.target.adminSecret);
		vi.stubEnv("CODEMEM_CONFIG", config);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
		const send = hosted.fetch.getMockImplementation();
		hosted.fetch.mockImplementation(async (url, init) => {
			if (url.includes("/scopes?")) configure("https://other.example.invalid", "other-admin");
			return (await send?.(url, init)) as Response;
		});

		await coordinatorDirectGrantAction({
			deviceDb,
			effectId: "grant-device-a",
			groupId: GROUP,
			scopeId: SPACE,
			deviceId: "device-a",
		});

		const urls = hosted.fetch.mock.calls.map(([url]) => String(url));
		expect(urls.filter((url) => !url.startsWith(hosted.target.remoteUrl))).toEqual([]);
		expect(hosted.membersOf(SPACE)).toEqual(["device-a"]);
	});
});
