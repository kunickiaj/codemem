import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { buildCoordinatorCommand } from "./coordinator.js";

const mocks = vi.hoisted(() => ({ readConfig: vi.fn(), confirm: vi.fn() }));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	readCodememConfigFile: mocks.readConfig,
}));
vi.mock("@clack/prompts", async (original) => ({
	...(await original<typeof import("@clack/prompts")>()),
	confirm: mocks.confirm,
}));

const team = { groupId: "group-a", teamId: "team-a" };
const ADA = "laptop-person";
const SHARE = /^Share \d+ Spaces? with Team/u;
const initialExitCode = process.exitCode;
let directory: string;
let coordinator: AdoptedCoordinator;
let messages: string[];

function setTerminal(isTTY: boolean) {
	vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY } as typeof process.stdin);
	for (const stream of [process.stdout, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
}

const roster = (rest: Partial<Parameters<typeof storeRoster>[2]> = {}) =>
	storeRoster(coordinator, team, { people: [ADA], ...rest });

/** The Team covers the laptop and the phone, which are Ada's. The tablet belongs to nobody. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-team-share-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["laptop", "phone", "tablet"],
		spaces: { site: ["laptop"], app: ["tablet"], docs: ["laptop", "phone"] },
	});
	coordinator.db.exec("UPDATE coordinator_scopes SET label = 'Website' WHERE scope_id = 'site'");
	addTeam(coordinator, { ...team, deviceId: "laptop", moreDeviceIds: ["phone"], scopeIds: [] });
	await roster();
	const { remoteUrl, adminSecret } = coordinator.target;
	mocks.readConfig.mockReturnValue({
		sync_coordinator_url: remoteUrl,
		sync_coordinator_admin_secret: adminSecret,
	});
	mocks.confirm.mockReset().mockResolvedValue(true);
	setTerminal(true);
	process.exitCode = undefined;
	messages = [];
	vi.spyOn(console, "log").mockImplementation((line) => void messages.push(String(line)));
	for (const level of ["info", "warn", "error", "success"] as const)
		vi.spyOn(p.log, level).mockImplementation((line) => void messages.push(String(line)));
});

afterEach(() => {
	process.exitCode = initialExitCode;
	for (const stream of [process.stdout, process.stderr]) Reflect.deleteProperty(stream, "isTTY");
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function run(...words: string[]) {
	messages.length = 0;
	const { dbPath, keysDir = "" } = coordinator.target.device;
	await buildCoordinatorCommand().parseAsync(
		[...words, "--db-path", dbPath, "--keys-dir", keysDir],
		{ from: "user" },
	);
	return messages.join("\n");
}
const share = (...words: string[]) => run("team", "share", "team-a", ...words);
const singleSpace = (space: string, ...options: string[]) =>
	run("domain", "access", "group-a", space, ...options);

/** The Spaces that name the Team, and how often each Space was saved. */
const shared = () =>
	coordinator.db
		.prepare(
			"SELECT scope_id FROM coordinator_space_audience_entries WHERE kind = 'team' ORDER BY scope_id",
		)
		.pluck()
		.all();
const revisions = () =>
	Object.fromEntries(
		coordinator.db
			.prepare("SELECT scope_id, revision FROM coordinator_managed_scopes")
			.raw()
			.all() as [string, number][],
	);
const questions = () => mocks.confirm.mock.calls.map(([{ message }]) => message as string);
/** Files a Project into the Space, as another admin's change would. */
const file = (space: string, name: string) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES ('group-a', ?, ?, '[]', 3, 'then')")
		.run(name, space);
/** Runs once the admin says yes to sharing, which is after every review. */
const beforeSave = (work: () => unknown) =>
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (SHARE.test(message)) await work();
		return true;
	});
/** Changes the coordinator's answer to every request that `matches`. */
function answerTo(
	matches: (url: string, init: RequestInit) => boolean,
	answer: (send: () => Promise<Response>) => Promise<Response>,
) {
	const send = coordinator.fetch.getMockImplementation() as typeof fetch;
	coordinator.fetch.mockImplementation((url, init) => {
		const real = () => send(url, init);
		return matches(String(url), init) ? answer(real) : real();
	});
}
const isSaveOf = (space: string) => (url: string) =>
	url.includes(`/${space}/`) && url.endsWith("/reviewed-projects");

it("reviews every Space on its own, asks once, and saves them all", async () => {
	file("site", "garden");
	const text = await share("site", "app", "docs");

	expect(text).toContain(`People in Team team-a:\n  ${ADA}\n  New devices of these people get`);
	expect(text.match(/People in Team/gu)).toHaveLength(1);
	expect(text).toContain("Website (site)\n  Gets access:\n    phone");
	expect(text).toContain('Projects in this Space:\n    "garden"');
	expect(text).toContain("app\n  Gets access:\n    laptop\n    phone");
	expect(text).toContain("docs\n  No device gets or loses access now.");
	expect(text).toContain("Shared 3 Spaces.");
	expect(questions().filter((question) => SHARE.test(question))).toEqual([
		"Share 3 Spaces with Team team-a?",
	]);
	expect(shared()).toEqual(["app", "docs", "site"]);
	expect(coordinator.membersOf("site")).toEqual(["laptop", "phone"]);
	expect(coordinator.membersOf("app")).toEqual(["laptop", "phone", "tablet"]);
	expect(process.exitCode).toBeUndefined();
});

it("says that a covered device now has the Space through the Team, and doesn't lose it", async () => {
	const text = await share("site");
	expect(text).toContain(
		"Keeps access, now through the Team. If the Team is removed from the Space later, it ends unless another Team or person covers the device:\n    laptop",
	);
	expect(text).not.toContain("Loses access");
	expect(text).toMatch(
		/keep a device's direct access.+domain access group-a SPACE --add-team team-a/u,
	);
	await singleSpace("site", "--remove-team", "team-a");
	expect(coordinator.membersOf("site")).toEqual([]);
});

it("skips a Space that is already shared with the Team, also when it is named twice", async () => {
	await share("site");
	const text = await share("site", "app", "app", "site");
	expect(text).toContain("Website (site)\n  Already shared with this Team.");
	expect(questions()).toContain("Share 1 Space with Team team-a?");
	expect(revisions()).toEqual({ site: 2, app: 2, docs: 1 });
	mocks.confirm.mockClear();

	expect(await share("site", "app")).toContain("There is nothing to save.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBeUndefined();
});

it("stops at a Space that changed after its review, and shares only the rest next time", async () => {
	beforeSave(() => file("app", "garden"));
	const text = await share("site", "app", "docs");

	expect(text).toContain("Shared 1 Space.");
	expect(text).toContain(
		"Saved:\n  Website (site)\nNot saved:\n  app: The Projects in this Space changed since the preview.\nNot started:\n  docs\nTo review",
	);
	expect(process.exitCode).toBe(1);
	expect(shared()).toEqual(["site"]);

	mocks.confirm.mockReset().mockResolvedValue(true);
	expect(await share("site", "app", "docs")).toContain('"garden"');
	expect(questions()).toContain("Share 2 Spaces with Team team-a?");
	expect(revisions()).toEqual({ site: 2, app: 2, docs: 2 });
});

it("saves nothing for a Team that changed after the review", async () => {
	beforeSave(() => roster({ choices: { phone: "excluded" } }));
	expect(await share("site", "app")).toContain(
		"Not saved:\n  Website (site): Somebody changed the Team since the preview.\nNot started:\n  app",
	);
	expect(shared()).toEqual([]);
});

it("asks nothing when the Team changed between two reviews", async () => {
	let isChanged = false;
	answerTo(
		(url) => !isChanged && url.includes("/app/"),
		async (send) => {
			isChanged = true;
			await roster({ choices: { phone: "excluded" } });
			return send();
		},
	);
	expect(await share("site", "app")).toContain("Somebody changed Team team-a since the preview.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
});

it("doesn't start the next Space while it can't confirm one", async () => {
	answerTo(isSaveOf("app"), async () => {
		throw new TypeError("fetch failed");
	});
	const text = await share("site", "app", "docs");
	expect(text).toContain(
		"Saved:\n  Website (site)\nThe coordinator didn't answer, so this may or may not be saved:\n  app\nNot started:\n  docs",
	);
	expect(process.exitCode).toBe(1);
	expect(shared()).toEqual(["site"]);
});

it("goes on after a lost answer when the Space shows that it was saved", async () => {
	answerTo(isSaveOf("site"), async (send) => {
		await send();
		throw new TypeError("fetch failed");
	});
	expect(await share("site", "app")).toContain("Shared 2 Spaces.");
	expect(shared()).toEqual(["app", "site"]);
});

it("leaves out a Space in which a device would lose access, and names its own command", async () => {
	await roster({ choices: { phone: "excluded" } });
	const text = await share("site", "docs");

	expect(text).toMatch(
		/docs\n {2}Not included: A device would lose access\. To share it anyway, run: codemem coordinator domain access group-a docs --add-team team-a --db-path .+\n {2}Sharing it would change:\n {2}Loses access:\n {4}phone: a Team excludes it/u,
	);
	expect(text).toContain("Shared 1 Space.");
	expect(questions()).toContain("Share 1 Space with Team team-a?");
	expect(shared()).toEqual(["site"]);
	expect(coordinator.membersOf("docs")).toEqual(["laptop", "phone"]);
	expect(process.exitCode).toBe(1);
});

it("leaves out a Space in which a device still needs a review in its Team", async () => {
	await roster({ deviceMode: "reviewed_allowlist", choices: { laptop: "included" } });
	const text = await share("site", "docs");
	expect(text).toContain("docs\n  Not included: First include the devices in their Team");
	expect(text).not.toContain("Loses access:");
	expect(shared()).toEqual(["site"]);
	expect(process.exitCode).toBe(1);
});

function refusePhoneInSite() {
	const db = connect(coordinator.target.device.dbPath);
	db.prepare(
		`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
		 generation, reason_code, created_at, updated_at)
		 VALUES ('https://git.example.test/acme/api.git', 'site', 'phone', 1, 'pending_revoke', 'then', 'then')`,
	).run();
	db.close();
}

it("leaves out a Space for which this device refuses a device", async () => {
	refusePhoneInSite();
	const text = await share("site", "app");
	expect(text).toContain(
		"Website (site)\n  Not included: This device's own sharing records refuse",
	);
	expect(shared()).toEqual(["app"]);
	expect(process.exitCode).toBe(1);
});

it("names the Space when this device starts to refuse a device after the review", async () => {
	beforeSave(refusePhoneInSite);
	const text = await share("docs", "site", "app");
	expect(text).toContain(
		"Not saved:\n  Website (site): This device's own sharing records now refuse one of these devices.\nNot started:\n  docs\n  app",
	);
	expect(process.exitCode).toBe(1);
	expect(shared()).toEqual([]);
});

it("leaves out a Space that somebody changes while it is reviewed", async () => {
	answerTo(
		(url) => url.endsWith("/app/audience/preview"),
		async () => Response.json({ error: "audience_revision_conflict" }, { status: 409 }),
	);
	const text = await share("site", "app");
	expect(text).toContain("app\n  Not included: Somebody else changed this Space.");
	expect(shared()).toEqual(["site"]);
	expect(process.exitCode).toBe(1);
});

it("asks nothing when every Space is left out", async () => {
	const text = await share("gone");
	expect(text).toContain("gone\n  Not included: The group has no active Space with this ID.");
	expect(text).toContain("There is nothing to save.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
});

it("stops the review when the coordinator can't be reached", async () => {
	answerTo(
		(url) => url.includes("/app/"),
		async () => Response.json({ error: "server_error" }, { status: 500 }),
	);
	expect(await share("site", "app")).toContain("couldn't be reached");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
});

it.each([
	["the admin devices aren't updated", [false]],
	["the admin says no", [true, false]],
])("saves nothing when %s", async (_when, answers) => {
	for (const answer of answers) mocks.confirm.mockResolvedValueOnce(answer);
	expect(await share("site", "app")).toContain("Nothing was saved.");
	expect(mocks.confirm).toHaveBeenCalledTimes(answers.length);
	expect(shared()).toEqual([]);
});

it("only shows the preview without a terminal", async () => {
	setTerminal(false);
	expect(await share("site", "app")).toContain("This was a preview. Nothing was saved.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(shared()).toEqual([]);
});

it("prints the preview as JSON and saves nothing", async () => {
	await singleSpace("app", "--add-team", "team-a");
	await roster({ choices: { phone: "excluded" } });
	expect(JSON.parse(await share("site", "app", "docs", "gone", "--json"))).toMatchObject({
		group_id: "group-a",
		team_id: "team-a",
		saved: false,
		spaces: [
			{ scope_id: "site", state: "ready", gains: [], replaced_device_ids: ["laptop"] },
			{ scope_id: "app", state: "already_shared" },
			{
				scope_id: "docs",
				state: "left_out",
				reason: "device_loses_access",
				loses: ["phone"],
				command: expect.stringContaining("domain access group-a docs --add-team team-a"),
			},
			{ scope_id: "gone", state: "left_out", reason: "space_not_found", command: null },
		],
	});
	expect(shared()).toEqual(["app"]);
	expect(process.exitCode).toBe(1);
});

it("leaves out a Space whose device has another key than its entry", async () => {
	coordinator.db.exec(
		`UPDATE coordinator_space_audience_entries SET key_fingerprint = '${"0".repeat(64)}' WHERE subject_id = 'tablet'`,
	);
	const text = await share("app", "site");
	expect(text).toContain(
		"app\n  Not included: The Space lists tablet with another key or owner than it has now.",
	);
	expect(shared()).toEqual(["site"]);
	expect(process.exitCode).toBe(1);
});

it("doesn't offer an option that this command lacks for a device that lost the Space", async () => {
	coordinator.db.exec(
		"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = 'tablet'",
	);
	const text = await share("app");
	expect(text).toContain("Lost this Space before, and stays without access:\n    tablet");
	expect(coordinator.membersOf("app")).toEqual(["laptop", "phone"]);
});
