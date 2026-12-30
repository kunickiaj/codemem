import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AdoptedCoordinator, adoptedCoordinator } from "./adopted-coordinator-test-fixture.js";
import {
	checkAndKeepRefusedAccess,
	readRefusedAccessReport,
	refreshRefusedAccess,
} from "./adopted-refused-access-report.js";
import {
	ADMIN_SECRET_BINDINGS_KEY,
	INVITED_COORDINATOR_URL_KEY,
	recordAdminSecretAddressAtStart,
} from "./coordinator-admin-secret-binding.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { connect, type Database } from "./db.js";
import { readCodememConfigFile } from "./observer-config.js";
import { putRecipientPolicyDenyOverlay } from "./recipient-policy-reconciliation.js";

const GROUP = "group-a";
const OTHER = "https://other.invalid";
let directory: string;
let coordinator: AdoptedCoordinator;
let url: string;
let db: Database;

const save = (config: object) =>
	writeFileSync(join(directory, "config.json"), JSON.stringify(config));
const configured = (more: object = {}) => ({
	sync_coordinator_url: url,
	sync_coordinator_group: GROUP,
	...more,
});
const source = (now = new Date()) => ({
	db,
	dbPath: coordinator.target.device.dbPath,
	config: readCodememConfigFile(),
	now,
});

/** An admin device with its secret in the environment. The laptop's person was removed. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "refused-access-address-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop"],
		spaces: { "space-a": ["laptop"] },
	});
	url = coordinator.target.remoteUrl;
	vi.stubEnv("CODEMEM_KEYS_DIR", coordinator.target.device.keysDir);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", coordinator.target.adminSecret);
	db = connect(coordinator.target.device.dbPath);
	save(configured());
	refuseLaptop();
});
afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** A removal that the coordinator never got, so the check also reads who the Space lists. */
function refuseLaptop() {
	putRecipientPolicyDenyOverlay(db, {
		canonicalProjectIdentity: "https://git.example.invalid/team/project.git",
		scopeId: "space-a",
		deviceId: "laptop",
		generation: 1,
		reasonCode: "pending_revoke",
		now: new Date(Date.now() + 60_000).toISOString(),
	});
}

/** The secret's record from now on names another address, as another process could write it. */
function recordForOtherAddress() {
	const [entry] = readCodememConfigFile()[ADMIN_SECRET_BINDINGS_KEY] as object[];
	save(configured({ [ADMIN_SECRET_BINDINGS_KEY]: [{ ...entry, url: OTHER }] }));
}

it("checks the secret's address before every request of the check, not only the first", async () => {
	const { fetch } = coordinator;
	await checkAndKeepRefusedAccess(source());
	const route = "/v1/admin/groups/group-a/scopes";
	expect(fetch.mock.calls.map(([sent]) => new URL(sent).pathname)).toEqual([
		route,
		"/v1/admin/devices",
		"/v1/admin/team-member-removals",
		route,
		`${route}/space-a/members`,
		`${route}/space-a/audience`,
	]);
	const answer = fetch.getMockImplementation() as NonNullable<
		ReturnType<typeof fetch.getMockImplementation>
	>;
	for (let allowed = 1; allowed <= 6; allowed++) {
		db.exec("DELETE FROM adopted_coordinator_groups");
		save(configured());
		recordAdminSecretAddressAtStart();
		fetch.mockClear();
		fetch.mockImplementation(async (sent, init) => {
			if (fetch.mock.calls.length === allowed) recordForOtherAddress();
			return answer(sent, init);
		});

		await checkAndKeepRefusedAccess(source());

		expect(fetch).toHaveBeenCalledTimes(allowed);
	}
});

it.each([
	["came from an invitation", "invited_address", () => ({ [INVITED_COORDINATOR_URL_KEY]: url })],
	[
		"isn't the one that the secret is recorded for",
		"other_address",
		() => {
			recordAdminSecretAddressAtStart();
			const { [ADMIN_SECRET_BINDINGS_KEY]: records } = readCodememConfigFile();
			return { [ADMIN_SECRET_BINDINGS_KEY]: records, sync_coordinator_url: OTHER };
		},
	],
])("asks nothing and says why when the address %s", async (_name, reason, more) => {
	save(configured(more()));

	await refreshRefusedAccess(source());
	const report = await checkAndKeepRefusedAccess(source());

	expect(coordinator.fetch).not.toHaveBeenCalled();
	expect(report).toMatchObject({ state: "secret_not_sent", reason });
});

it("doesn't show an earlier check as today's when the secret may no longer be sent", async () => {
	await checkAndKeepRefusedAccess(source());
	recordForOtherAddress();

	expect(await checkAndKeepRefusedAccess(source())).toMatchObject({ state: "secret_not_sent" });
});

it("uses a kept check only for the configured and adopted groups that it covered", async () => {
	await checkAndKeepRefusedAccess(source());
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	const asked = () => checkAndKeepRefusedAccess(source());
	expect(await asked()).toMatchObject({
		state: "checked",
		withoutSecret: true,
		entries: [{ deviceId: "laptop" }],
	});

	save(configured({ sync_coordinator_groups: [GROUP, "group-b"] }));
	expect(await asked()).toEqual({ state: "no_admin_secret" });
	expect(readRefusedAccessReport(source())).toEqual({ state: "no_admin_secret" });

	save(configured());
	expect(await asked()).toMatchObject({ state: "checked" });
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: url, groupId: "group-c" });
	expect(await asked()).toEqual({ state: "no_admin_secret" });
});

it("says why when the address stops being allowed during the check", async () => {
	const { fetch } = coordinator;
	recordAdminSecretAddressAtStart();
	const answer = fetch.getMockImplementation() as (
		...sent: Parameters<typeof fetch>
	) => ReturnType<typeof fetch>;
	for (const allowed of [1, 3, 5]) {
		save(configured());
		recordAdminSecretAddressAtStart();
		fetch.mockClear();
		fetch.mockImplementation(async (sent, init) => {
			if (fetch.mock.calls.length === allowed) recordForOtherAddress();
			return answer(sent, init);
		});
		expect(await checkAndKeepRefusedAccess(source())).toMatchObject({ state: "secret_not_sent" });
	}
	save(configured());
	expect(readRefusedAccessReport(source())).toEqual({ state: "not_checked" });
});

it("records no address for the secret when there is no group to ask about", async () => {
	save({ sync_coordinator_url: url });

	expect(await checkAndKeepRefusedAccess(source())).toEqual({ state: "no_adopted_group" });

	expect(coordinator.fetch).not.toHaveBeenCalled();
	expect(readCodememConfigFile()).toEqual({ sync_coordinator_url: url });
});

it("checks again on the next turn when a group was adopted during the check", async () => {
	const { fetch } = coordinator;
	const answer = fetch.getMockImplementation() as (
		...sent: Parameters<typeof fetch>
	) => ReturnType<typeof fetch>;
	fetch.mockImplementation(async (sent, init) => {
		if (String(sent).endsWith("/members"))
			rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: url, groupId: "group-c" });
		return answer(sent, init);
	});
	await refreshRefusedAccess(source());
	expect(readRefusedAccessReport(source())).toEqual({ state: "not_checked" });
	fetch.mockClear();

	await refreshRefusedAccess(source());

	const asked = fetch.mock.calls.map(([sent]) => String(sent));
	expect(asked.some((sent) => sent.includes("group-c"))).toBe(true);
	expect(readRefusedAccessReport(source())).toMatchObject({ uncheckedGroups: ["group-c"] });
});
