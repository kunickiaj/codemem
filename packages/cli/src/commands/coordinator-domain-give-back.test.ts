import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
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
const members = () => coordinator.membersOf("space-a");

const text = async (...options: string[]) => {
	messages.length = 0;
	return run("give-back", ...options);
};

it("lists the devices that lost the Space, and saves nothing", async () => {
	expect(await text()).toContain(
		"Lost this Space, and its list doesn't give access now:\n  Work phone (phone)",
	);
	await include();

	const shown = await text();

	expect(shown).toContain(
		"Lost this Space, and is still on its list:\n  Work phone (phone), phone-person\n    Lost this Space ",
	);
	expect(shown).toContain(": a Team excluded it (team-a)\n");
	expect(shown).toContain("run the command again with its device ID");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("says when nobody has lost the Space", async () => {
	await include();
	await run("access", "--add-device", "phone");
	expect(await text()).toBe("No enrolled device has lost this Space.");
});

it("lists them as JSON", async () => {
	await include();
	expect(JSON.parse(await text("--json"))).toMatchObject({
		group_id: "group-a",
		scope_id: "space-a",
		saved: false,
		devices: [{ device_id: "phone", reasons: [{ team_id: "team-a", problem: "device_excluded" }] }],
		...{
			not_returnable: [],
			not_admitted: [],
			projects: [],
			refused_here: [],
			local_check: "no_records",
		},
		warnings: [],
	});
	await decideInTeam(coordinator, inTeam, "excluded");
	expect(JSON.parse(await text("--json"))).toMatchObject({
		devices: [],
		not_returnable: [],
		not_admitted: ["phone"],
	});
	expect(members()).toEqual(["laptop"]);
});

it("does with a device what adding it does", async () => {
	await include();
	const shown = await text("phone");
	expect(shown).toContain("Gets access again:\n  Work phone (phone), phone-person");
	expect(shown).toContain("Saved.");
	expect(mocks.confirm.mock.calls.map(([{ message }]) => message)).toEqual([
		"Does every device with the coordinator's admin secret run 0.55 or newer?",
		"Save this change?",
	]);
	expect(members()).toEqual(["laptop", "phone"]);
});
