import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { teamWithAda } from "../../../core/src/team-with-ada-test-fixture.js";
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

const GROUP = "group-a";
const initialExitCode = process.exitCode;
let directory: string;
let coordinator: AdoptedCoordinator;
let team: string;
let messages: string[];

function setTerminal(isTTY: boolean) {
	vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY } as typeof process.stdin);
	Object.defineProperty(process.stderr, "isTTY", { value: isTTY, configurable: true });
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-remove-person-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", undefined);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "other"],
		spaces: { work: ["laptop", "other"], family: ["laptop"] },
	});
	const { remoteUrl, adminSecret, device } = coordinator.target;
	const db = connect(device.dbPath);
	team = teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP });
	db.close();
	mocks.readConfig.mockReturnValue({
		sync_coordinator_url: remoteUrl,
		sync_coordinator_admin_secret: adminSecret,
		sync_coordinator_groups: [GROUP],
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
	Reflect.deleteProperty(process.stderr, "isTTY");
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function removePerson(...options: string[]) {
	const { dbPath, keysDir = "" } = coordinator.target.device;
	const paths = ["--db-path", dbPath, "--keys-dir", keysDir];
	messages.length = 0;
	await buildCoordinatorCommand().parseAsync(
		["team", "remove-person", team, "ada", ...paths, ...options],
		{ from: "user" },
	);
	return messages.join("\n");
}
const questions = () => mocks.confirm.mock.calls.map(([{ message }]) => message as string);
const access = () => [coordinator.membersOf("work"), coordinator.membersOf("family")];
const UNCHANGED = [["laptop", "other"], ["laptop"]];

it("shows the Spaces, asks about those without the Team's Projects, and removes the person", async () => {
	const text = await removePerson();

	expect(text).toContain("Remove Ada from Core");
	expect(text).toContain("Has access to Spaces with this Team's Projects:\n  work: laptop");
	expect(text).toContain("Has access to other Spaces:\n  family: laptop");
	expect(text).toContain("Nobody knows who owns these devices.");
	expect(questions()).toEqual([
		"family has none of this Team's Projects. Take Ada's devices (laptop) out of it too?",
		"Remove Ada from Core and end their devices' access to these Spaces for good? This can't be undone.",
	]);
	expect(text).toContain("Ada is removed.");
	expect(process.exitCode).toBeUndefined();
	expect(access()).toEqual([["other"], []]);
});

it("leaves the devices in a Space that the admin keeps, and says so", async () => {
	const text = await removePerson("--keep-space", "family");
	expect(questions()).toHaveLength(1);
	expect(text).toContain("Not taken out, as you chose:\n  laptop in family");
	expect(text).toContain("can still end their access. Check each Space");
	expect(text).not.toContain("Kept access");
	expect(access()).toEqual([["other"], ["laptop"]]);
});

it("changes nothing when the admin stops at a question or says no", async () => {
	mocks.confirm.mockResolvedValueOnce(Symbol.for("clack:cancel"));
	vi.spyOn(p, "isCancel").mockImplementation((value) => typeof value === "symbol");
	expect(await removePerson()).toContain("Nothing was changed.");
	mocks.confirm.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	expect(await removePerson()).toContain("Nothing was changed.");
	expect(access()).toEqual(UNCHANGED);
	expect(process.exitCode).toBeUndefined();
});

it("names the devices that may still have access, exits with 1, and finishes in a second run", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (init.method === "POST" && url.endsWith("/scopes/work/audience"))
			throw new TypeError("fetch failed");
		return (await send?.(url, init)) as Response;
	});

	const text = await removePerson();

	expect(text).toContain("may still have access:\n  laptop in work: the coordinator didn't answer");
	expect(text).not.toContain("Ada is removed.");
	expect(process.exitCode).toBe(1);

	if (send) coordinator.fetch.mockImplementation(send);
	process.exitCode = undefined;
	const again = await removePerson();
	expect(again).toContain("Ada is already removed from Core, but still has access to Spaces.");
	expect(again).toContain("Ada is removed.");
	expect(process.exitCode).toBeUndefined();
	expect(access()).toEqual([["other"], []]);

	expect(await removePerson()).toContain("none of their known devices has its own access");
	expect(process.exitCode).toBeUndefined();
});

function onAdminDevice(sql: string) {
	const db = connect(coordinator.target.device.dbPath);
	db.exec(sql);
	db.close();
}

it("asks about a device that is also recorded as somebody else's", async () => {
	onAdminDevice(
		"INSERT INTO sync_peers(peer_device_id, actor_id, created_at) VALUES ('other', 'ada', 'then')",
	);
	coordinator.db.exec("UPDATE enrolled_devices SET identity_id = 'bob' WHERE device_id = 'other'");
	mocks.confirm.mockImplementation(async ({ message }) => !message.startsWith("other is also"));

	const text = await removePerson();

	expect(text).toContain("work: laptop, other");
	expect(questions()).toContain(
		"other is also recorded as a device of bob. Take it out of work anyway?",
	);
	expect(access()).toEqual([["other"], []]);
});

it("prints no control characters from a name", async () => {
	onAdminDevice("UPDATE actors SET display_name = 'Ada' || char(27) || '[2J'");
	coordinator.db.exec("UPDATE coordinator_scopes SET label = label || char(27) || '[2J'");
	const text = await removePerson("--keep-space", "family");
	expect(text).toContain("is removed.");
	expect([text, ...questions()].join("\n")).not.toContain("\u001b");
});

it("only shows the preview without a terminal", async () => {
	setTerminal(false);
	expect(await removePerson()).toContain("This was a preview.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(access()).toEqual(UNCHANGED);
});

it("prints the preview as JSON", async () => {
	expect(JSON.parse(await removePerson("--json"))).toEqual({
		team_id: team,
		identity_id: "ada",
		removed: false,
		already_removed: false,
		device_ids: ["laptop"],
		pending_invitation_ids: [],
		own_entries: {
			spaces: [
				{
					scope_id: "family",
					device_ids: ["laptop"],
					holds_team_projects: false,
					gains: [],
					loses: ["laptop"],
					refused_here: [],
					other_owners: [],
				},
				{
					scope_id: "work",
					device_ids: ["laptop"],
					holds_team_projects: true,
					gains: [],
					loses: ["laptop"],
					refused_here: [],
					other_owners: [],
				},
			],
			without_owner: [{ device_id: "other", scope_ids: ["work"] }],
			archived_scope_ids: [],
		},
	});
	expect(access()).toEqual(UNCHANGED);
});

it("refuses a Space to keep that the person's devices aren't in", async () => {
	expect(await removePerson("--keep-space", "wrok")).toContain("Check --keep-space.");
	expect(process.exitCode).toBe(2);
	expect(access()).toEqual(UNCHANGED);
});

it("doesn't let the person of the config given with --config remove themselves", async () => {
	const config = join(directory, "other-config.json");
	writeFileSync(config, JSON.stringify({ ...mocks.readConfig(), actor_id: "ada" }));
	expect(await removePerson("--config", config)).not.toContain("is removed.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	expect(access()).toEqual(UNCHANGED);
});
