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
	decideInTeam,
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

const inTeam = { groupId: "group-a", teamId: "team-a", deviceId: "phone" };
const include = () => decideInTeam(coordinator, inTeam, "included");
const initialExitCode = process.exitCode;
let directory: string;
let coordinator: AdoptedCoordinator;
let messages: string[];

function setTerminal(isTTY: boolean) {
	vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY } as typeof process.stdin);
	for (const stream of [process.stdout, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-domain-give-back-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["laptop", "phone"],
		spaces: { "space-a": ["laptop", "phone"] },
	});
	coordinator.db
		.prepare("UPDATE enrolled_devices SET display_name = 'Work phone' WHERE device_id = 'phone'")
		.run();
	addTeam(coordinator, { ...inTeam, scopeIds: ["space-a"] });
	await decideInTeam(coordinator, inTeam, "excluded");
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

async function run(command: string, ...options: string[]) {
	const { dbPath, keysDir = "" } = coordinator.target.device;
	const paths = ["--db-path", dbPath, "--keys-dir", keysDir];
	await buildCoordinatorCommand().parseAsync(
		["domain", command, "group-a", "space-a", ...paths, ...options],
		{ from: "user" },
	);
	return messages.join("\n");
}
const giveBack = (...options: string[]) => run("give-back", ...options);
const fileGarden = () =>
	coordinator.db.exec(
		"INSERT INTO coordinator_project_spaces VALUES ('group-a', 'garden', 'space-a', '[]', 3, 'then')",
	);
const members = () => coordinator.membersOf("space-a");

it("shows who can return and why, asks about each device, and saves it", async () => {
	await include();
	fileGarden();
	const text = await giveBack();

	expect(text).toContain('Projects in this Space:\n  "garden"');
	expect(text).toContain(
		"Can get this Space back:\n  Work phone (phone), phone-person: excluded in team-a, included now, key ",
	);
	expect(text).toContain("including those written while it was out");
	expect(text).toContain("couldn't check whether a device was excluded before");
	expect(text).toContain("Saved.");
	expect(mocks.confirm.mock.calls.map(([{ message }]) => message)).toEqual([
		"Does every device with the coordinator's admin secret run 0.55 or newer?",
		"Give the Space back to Work phone (phone)?",
	]);
	expect(members()).toEqual(["laptop", "phone"]);
	expect(process.exitCode).toBeUndefined();
});

it.each([
	["the admin devices aren't updated", [false]],
	["the admin confirms no device", [true, false]],
])("saves nothing when %s", async (_when, answers) => {
	await include();
	for (const answer of answers) mocks.confirm.mockResolvedValueOnce(answer);
	expect(await giveBack()).toContain("Nothing was saved.");
	expect(members()).toEqual(["laptop"]);
});

it.each([
	["cancels a later question", Symbol.for("clack:cancel"), ["laptop"]],
	["declines a later device", false, ["laptop", "phone"]],
])("saves only finished answers when the admin %s", async (_what, answer, expected) => {
	const both = { ...inTeam, moreDeviceIds: ["tablet"] };
	coordinator = await adoptedCoordinator({
		directory: mkdtempSync(join(directory, "two-devices-")),
		groupId: "group-a",
		deviceIds: ["laptop", "phone", "tablet"],
		spaces: { "space-a": ["laptop", "phone", "tablet"] },
	});
	addTeam(coordinator, { ...both, scopeIds: ["space-a"] });
	await decideInTeam(coordinator, both, "excluded");
	await decideInTeam(coordinator, both, "included");
	expect(members()).toEqual(["laptop"]);
	vi.spyOn(p, "isCancel").mockImplementation((value) => typeof value === "symbol");
	mocks.confirm.mockImplementation(async ({ message }) =>
		message.startsWith("Give the Space back to tablet") ? answer : true,
	);

	await giveBack();

	expect(mocks.confirm).toHaveBeenCalledTimes(3);
	expect(members()).toEqual(expected);
});

it("only shows the preview without a terminal", async () => {
	await include();
	setTerminal(false);
	expect(await giveBack()).toContain("This was a preview.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("prints the preview as JSON and saves nothing", async () => {
	await include();
	fileGarden();
	expect(JSON.parse(await giveBack("--json"))).toMatchObject({
		group_id: "group-a",
		scope_id: "space-a",
		saved: false,
		devices: [{ device_id: "phone", reasons: [{ team_id: "team-a", problem: "device_excluded" }] }],
		not_returnable: [],
		projects: [{ project_name: "garden", revision: 3 }],
		refused_here: [],
		local_check: "no_records",
		warnings: [{ code: "access_given_back" }],
	});
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("saves nothing when a Project is filed in the Space during the questions", async () => {
	await include();
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (message.startsWith("Give")) fileGarden();
		return true;
	});
	const text = await giveBack();
	expect(text).toContain("No Projects in this Space.");
	expect(text).toContain("Something changed since the preview. Nothing was saved.");
	expect(process.exitCode).toBe(1);
	expect(members()).toEqual(["laptop"]);
});

it("says what has to happen first", async () => {
	expect(await giveBack()).toBe("No device can get this Space back.");
	await decideInTeam(coordinator, inTeam);
	messages.length = 0;
	expect(await giveBack()).toBe(
		"Can't get this Space back:\n  Work phone (phone): include it by name in team-a first",
	);
	expect(mocks.confirm).not.toHaveBeenCalled();
});

it("doesn't offer a device that this device refuses", async () => {
	await include();
	const db = connect(coordinator.target.device.dbPath);
	db.prepare(
		`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
		 generation, reason_code, created_at, updated_at)
		 VALUES ('https://git.example.test/acme/api.git', 'space-a', 'phone', 1, 'pending_revoke', 'then', 'then')`,
	).run();
	db.close();
	expect(await giveBack()).toContain(
		"This device refuses to give access to:\n  Work phone (phone): its access was",
	);
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("says that it doesn't know when the coordinator stops answering", async () => {
	await include();
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (message.startsWith("Give")) coordinator.fetch.mockRejectedValue(new TypeError("failed"));
		return true;
	});
	expect(await giveBack()).toContain("may or may not be saved");
	expect(process.exitCode).toBe(1);
});

it("warns before another change makes the loss permanent", async () => {
	const change = ["--remove-device", "laptop"];
	mocks.confirm.mockResolvedValue(false);
	const text = await run("access", ...change);
	expect(text).toContain(
		"Lost access before, and can't get this Space back after this change:\n  Work phone (phone)",
	);
	messages.length = 0;
	expect(JSON.parse(await run("access", ...change, "--json"))).toMatchObject({
		becomes_permanent: [
			{ device_id: "phone", reasons: [{ team_id: "team-a", problem: "device_excluded" }] },
		],
	});

	mocks.confirm.mockResolvedValue(true);
	await run("access", ...change);
	await include();
	messages.length = 0;
	expect(await giveBack()).toBe(
		"Can't get this Space back:\n  Work phone (phone): the Space's access was edited after this device lost it",
	);
});
