import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, readCodememConfigFile } from "@codemem/core";
import * as server from "@codemem/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { linkTeamToCoordinatorGroup } from "../../../core/src/team-member-removal-test-fixtures.js";
import { keepSecretChecked } from "../admin-secret-options.js";
import {
	createServeCoordinatorMaintenanceDependencies,
	runServeCoordinatorMaintenance,
} from "./serve.js";
import { printRefusedAccess, readRefusedAccess } from "./sync-doctor-refused-access.js";

const GROUP = "group-a";
const SECRET = "CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET";
let directory: string;
let coordinator: AdoptedCoordinator;
let store: MemoryStore;

const save = (config: object) =>
	writeFileSync(join(directory, "config.json"), JSON.stringify({ sync_enabled: true, ...config }));

/** An admin device with Teams in a group that somebody adopted from another device. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "adoption-environment-secret-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["phone"],
		spaces: { "space-a": ["phone"] },
	});
	const { device, remoteUrl } = coordinator.target;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	save({ sync_coordinator_url: remoteUrl, sync_coordinator_group: GROUP });
	store = new MemoryStore(device.dbPath);
	for (const candidateId of ["team-a", "team-b"])
		linkTeamToCoordinatorGroup(store.db, { candidateId, coordinatorId: remoteUrl, groupId: GROUP });
});
afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const turn = () =>
	runServeCoordinatorMaintenance(store, createServeCoordinatorMaintenanceDependencies(server));
const adopted = () =>
	store.db.prepare("SELECT group_id FROM adopted_coordinator_groups").pluck().all();

const sentWithSecret = () =>
	coordinator.fetch.mock.calls.filter(([, init]) =>
		new Headers(init.headers).has("X-Codemem-Coordinator-Admin"),
	);

it("records an adoption on the first turn with the secret only in the environment and no invitation", async () => {
	vi.stubEnv(SECRET, coordinator.target.adminSecret);
	const invitations = coordinator.db.prepare("SELECT count(*) FROM coordinator_invites").pluck();
	expect(invitations.get()).toBe(0);
	expect(adopted()).toEqual([]);

	await turn();

	expect(adopted()).toEqual([GROUP]);
});

it("asks nothing in a turn when an invitation wrote the address", async () => {
	vi.stubEnv(SECRET, coordinator.target.adminSecret);
	const { remoteUrl } = coordinator.target;
	save({
		sync_coordinator_url: remoteUrl,
		sync_coordinator_group: GROUP,
		sync_coordinator_url_from_invitation: remoteUrl,
	});

	await turn().catch(() => null);

	expect(sentWithSecret()).toEqual([]);
	expect(adopted()).toEqual([]);
});

it("doesn't send the environment's secret to an address that it doesn't belong to", async () => {
	vi.stubEnv(SECRET, coordinator.target.adminSecret);
	await turn();
	coordinator.fetch.mockClear();
	const { sync_coordinator_admin_secret_bindings } = readCodememConfigFile();
	save({
		sync_coordinator_url: "https://other.invalid",
		sync_coordinator_group: GROUP,
		sync_coordinator_admin_secret_bindings,
	});

	await turn().catch(() => null);

	expect(coordinator.fetch).not.toHaveBeenCalled();
});

it("sends a saved secret without a record to no other address, and doctor says why", async () => {
	const { remoteUrl, adminSecret } = coordinator.target;
	save({
		sync_coordinator_url: remoteUrl,
		sync_coordinator_group: GROUP,
		sync_coordinator_admin_secret: adminSecret,
	});
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "https://other.invalid");
	const config = readCodememConfigFile();
	const issues: string[] = [];

	const report = await readRefusedAccess({ db: store.db, dbPath: store.dbPath, config }, issues);
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	printRefusedAccess(report, {});
	await turn().catch(() => null);

	expect(sentWithSecret()).toEqual([]);
	expect(report).toMatchObject({ state: "secret_not_sent", reason: "unconfirmed_address" });
	expect(issues).toEqual(["coordinator admin secret not sent"]);
	expect(log.mock.calls[0]?.[0]).toContain(
		"didn't check whether removed or excluded devices still have access. Codemem didn't send the coordinator admin secret, because",
	);
	expect(readCodememConfigFile()).toEqual(config);
});

/** The secret in the config is replaced, and the variable names another address. */
function rotateSecret() {
	save({
		sync_coordinator_url: coordinator.target.remoteUrl,
		sync_coordinator_group: GROUP,
		sync_coordinator_admin_secret: "rotated",
	});
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "https://other.invalid");
}
const saveSecret = () =>
	save({
		sync_coordinator_url: coordinator.target.remoteUrl,
		sync_coordinator_group: GROUP,
		sync_coordinator_admin_secret: coordinator.target.adminSecret,
	});

it("keeps doctor's secret from another address when the config changes right after the read", async () => {
	saveSecret();
	const read = readCodememConfigFile();
	rotateSecret();
	const config = keepSecretChecked(read);

	const report = await readRefusedAccess({ db: store.db, dbPath: store.dbPath, config }, []);

	expect(sentWithSecret()).toEqual([]);
	expect(report).toMatchObject({ state: "secret_not_sent" });
	expect(readCodememConfigFile()).not.toHaveProperty("sync_coordinator_admin_secret_bindings");
});

it("keeps the service's secret from another address when the config changes right after the read", async () => {
	saveSecret();
	const { refreshRefusedAccess } = createServeCoordinatorMaintenanceDependencies(server);
	const { db, dbPath } = store;
	// The check takes the database after it has read the config.
	const changing = {
		dbPath,
		get db() {
			rotateSecret();
			return db;
		},
	} as MemoryStore;

	await refreshRefusedAccess?.(changing);

	expect(readCodememConfigFile()).toHaveProperty("sync_coordinator_admin_secret", "rotated");
	expect(sentWithSecret()).toEqual([]);
});
