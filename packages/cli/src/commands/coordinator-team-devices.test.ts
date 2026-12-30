import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	decideInTeam,
	openCoordinator,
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
	directory = mkdtempSync(join(tmpdir(), "codemem-team-devices-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["phone"],
		spaces: { "space-a": ["phone"] },
	});
	coordinator.db
		.prepare("UPDATE enrolled_devices SET display_name = 'Work phone' WHERE device_id = 'phone'")
		.run();
	addTeam(coordinator, { ...inTeam, scopeIds: ["space-a"] });
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'device'");
	await decideInTeam(coordinator, inTeam);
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

async function run(command: "devices" | "include" | "exclude", ...options: string[]) {
	const { dbPath, keysDir = "" } = coordinator.target.device;
	const paths = ["--db-path", dbPath, "--keys-dir", keysDir];
	const device = command === "devices" ? [] : ["phone"];
	await buildCoordinatorCommand().parseAsync(
		["team", command, "team-a", ...device, ...paths, ...options],
		{ from: "user" },
	);
	return messages.join("\n");
}

it("lists the Team's devices by name", async () => {
	expect(await run("devices")).toContain("Work phone");
	expect(messages.join("\n")).toContain(": included");
	expect(mocks.confirm).not.toHaveBeenCalled();
});

it("names the next step when the coordinator doesn't manage access yet", async () => {
	coordinator = await openCoordinator({
		directory: mkdtempSync(join(directory, "open-")),
		groupId: "group-a",
		deviceIds: ["phone"],
		spaces: { "space-a": ["phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: [] });

	expect(await run("devices")).toContain(
		"The coordinator doesn't manage access yet. To change that, run: codemem coordinator group adopt <group>",
	);
});

it("shows who loses access, asks, then saves", async () => {
	const output = await run("exclude");

	expect(output).toContain("Space space-a\nLoses access:\n  Work phone");
	expect(output).toContain("Work phone");
	expect(coordinator.membersOf("space-a")).toEqual([]);
});

it("adds an excluded device back when it is included again", async () => {
	await run("exclude");
	messages.length = 0;

	const json = JSON.parse(await run("include", "--json"));
	expect(json.spaces).toMatchObject([
		{
			scope_id: "space-a",
			returning: [
				{ device_id: "phone", reasons: [{ team_id: "team-a", problem: "device_excluded" }] },
			],
			can_return: [],
		},
	]);
	expect(coordinator.membersOf("space-a")).toEqual([]);
	messages.length = 0;

	const output = await run("include");
	expect(output).toContain(
		"Space space-a\nGets access again:\n  Work phone (phone), phone-person\n    Lost this Space ",
	);
	expect(output).toContain("It gets the whole Space, including earlier memories.");
	expect(output).not.toContain("Gets access:");
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);
});

it("saves nothing without a yes", async () => {
	mocks.confirm.mockResolvedValue(false);
	await run("exclude");
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);
});

it("shows the person and the key that the choice is for", async () => {
	mocks.confirm.mockResolvedValue(false);
	expect(await run("exclude")).toMatch(
		/Choices to save on the coordinator:\n {2}Work phone.*phone-person.*: excluded\n {4}key [a-f0-9]{64}, ownership record phone-record/,
	);
});

it("saves nothing when the preview doesn't go to the terminal", async () => {
	Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
	await run("exclude");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);
});

it.each([
	["without a terminal", []],
	["as JSON", ["--json"]],
])("only previews %s", async (_name, options) => {
	setTerminal(false);
	await run("exclude", ...options);
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);
});

it("says why a choice is refused", async () => {
	expect(await run("include")).toContain("No changes.");
	expect(process.exitCode).toBe(2);
});

it("excludes a device whose key changed, then takes its own entry out on the next run", async () => {
	// The device also has its own entry, and the Team's inclusion is for another key.
	await decideInTeam(coordinator, inTeam, "included");
	coordinator.db.exec(
		`INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-a', 'device', device_id, key_fingerprint, NULL
		 FROM coordinator_team_device_choices`,
	);
	coordinator.db.exec(
		`UPDATE coordinator_team_device_choices SET key_fingerprint = '${"0".repeat(64)}'`,
	);

	const first = await run("exclude");
	expect(first).toContain(
		"The device is excluded from the Team. phone may still have direct access",
	);
	expect(first).toContain("run: codemem coordinator team exclude team-a phone --db-path ");
	expect(process.exitCode).toBe(1);
	const ownEntries = () =>
		coordinator.db
			.prepare("SELECT subject_id FROM coordinator_space_audience_entries WHERE kind = 'device'")
			.pluck()
			.all();
	// The exclusion itself ends access to a Space that names the Team. The entry is still there.
	expect(ownEntries()).toEqual(["phone"]);

	process.exitCode = undefined;
	await run("exclude");
	expect(process.exitCode).toBeUndefined();
	expect(ownEntries()).toEqual([]);
});

it("says in JSON that the own entries are still open", async () => {
	await decideInTeam(coordinator, inTeam, "included");
	coordinator.db.exec(
		`INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-a', 'device', device_id, key_fingerprint, NULL
		 FROM coordinator_team_device_choices`,
	);
	coordinator.db.exec(
		`UPDATE coordinator_team_device_choices SET key_fingerprint = '${"0".repeat(64)}'`,
	);

	const json = JSON.parse(await run("exclude", "--json"));

	expect(json.own_entries_unread).toMatchObject([
		{ device_id: "phone", command: expect.stringContaining("team exclude team-a phone") },
	]);
	expect(process.exitCode).toBe(1);
});

it("says which review blocks the preview when another Team's inclusion is outdated", async () => {
	await decideInTeam(coordinator, inTeam, "included");
	const other = { ...inTeam, teamId: "team-b" };
	coordinator.db
		.prepare(
			"INSERT INTO coordinator_team_group_bindings VALUES ('team-b', 'group-a', 'then', 'admin')",
		)
		.run();
	await decideInTeam(coordinator, other, "included");
	coordinator.db.exec(
		`INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-a', 'device', device_id, key_fingerprint, NULL
		 FROM coordinator_team_device_choices WHERE team_id = 'team-a';
		 DELETE FROM coordinator_space_audience_entries WHERE kind = 'team';
		 INSERT INTO coordinator_space_audience_entries VALUES ('space-a', 'team', 'team-b', NULL, NULL);
		 UPDATE coordinator_team_device_choices SET key_fingerprint = '${"0".repeat(64)}'
		 WHERE team_id = 'team-b'`,
	);

	const output = await run("exclude");

	expect(output).toContain("Nothing was saved. A Team that a Space is shared with includes phone");
	expect(process.exitCode).toBe(1);
});

it("gives no command to copy when a path can't be quoted for every shell", async () => {
	await decideInTeam(coordinator, inTeam, "included");
	coordinator.db.exec(
		`INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-a', 'device', device_id, key_fingerprint, NULL
		 FROM coordinator_team_device_choices`,
	);
	coordinator.db.exec(
		`UPDATE coordinator_team_device_choices SET key_fingerprint = '${"0".repeat(64)}'`,
	);

	const config = join(directory, "it's.json");
	const { remoteUrl, adminSecret } = coordinator.target;
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: remoteUrl,
			sync_coordinator_admin_secret: adminSecret,
		}),
		{ mode: 0o600 },
	);

	const json = JSON.parse(await run("exclude", "--json", "--config", config));

	expect(json.own_entries_unread).toEqual([{ device_id: "phone", command: null }]);
});
