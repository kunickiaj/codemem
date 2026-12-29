import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect, type Database } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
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

const GROUP = "group-a";
const TEAM = "team-core";
const initialExitCode = process.exitCode;
let directory: string;
let coordinator: AdoptedCoordinator;
let messages: string[];

function setTerminal(isTTY: boolean, stdout = isTTY) {
	Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true });
	vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY } as typeof process.stdin);
	Object.defineProperty(process.stderr, "isTTY", { value: isTTY, configurable: true });
}

function onDevice(change: (db: Database) => void) {
	const db = connect(coordinator.target.device.dbPath);
	try {
		change(db);
	} finally {
		db.close();
	}
}

/** Records on this device that the Team is in the group. */
const recordGroup = (groupId: string) =>
	onDevice((db) => {
		db.prepare(
			`INSERT INTO policy_team_coordinator_links (team_id, coordinator_id, group_id, source, recorded_at)
			 VALUES (?, ?, ?, 'team_create', 'then')`,
		).run(TEAM, coordinator.target.remoteUrl, groupId);
	});

/** A Team invitation from before the coordinator kept which group a Team is in. */
const invite = (groupId: string) =>
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_invites (invite_id, group_id, token, policy, expires_at, created_at,
			  invite_kind, policy_team_id) VALUES (?, ?, ?, 'auto_admit', 'later', 'then', 'team_member', ?)`,
		)
		.run(`invite-${groupId}`, groupId, `token-${groupId}`, TEAM);

const bind = (groupId: string) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(TEAM, groupId);

const archive = (groupId: string) =>
	coordinator.db.prepare("UPDATE groups SET archived_at = 'then' WHERE group_id = ?").run(groupId);

const connections = () =>
	coordinator.db.prepare("SELECT team_id, group_id FROM coordinator_team_group_bindings").all();

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-connect-team-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", undefined);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop"],
		spaces: { work: ["laptop"] },
	});
	for (const [groupId, archivedAt] of [
		["group-b", null],
		["group-old", "then"],
		["group-odd", ""],
	])
		coordinator.db
			.prepare(
				"INSERT INTO groups (group_id, display_name, archived_at, created_at) VALUES (?, ?, ?, 'then')",
			)
			.run(groupId, groupId, archivedAt);
	onDevice((db) => {
		db.prepare(
			`INSERT INTO policy_teams (team_id, display_name, status, idempotency_key, provenance,
			  revision, migration_state, created_at, updated_at)
			 VALUES (?, 'Core', 'active', 'key', 'test', 'r1', 'user_managed', 'then', 'then')`,
		).run(TEAM);
	});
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
	Reflect.deleteProperty(process.stderr, "isTTY");
	Reflect.deleteProperty(process.stdout, "isTTY");
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function connectTeam(team = TEAM, group = GROUP, ...options: string[]) {
	messages.length = 0;
	await buildCoordinatorCommand().parseAsync(
		["team", "connect", team, group, "--db-path", coordinator.target.device.dbPath, ...options],
		{ from: "user" },
	);
	return messages.join("\n");
}

it("shows the Team and the group, asks, and connects them", async () => {
	const text = await connectTeam();

	expect(text).toContain(
		`Team:        Core (${TEAM})\nGroup:       ${GROUP}\nCoordinator: https://coordinator.invalid\n`,
	);
	expect(text).toContain("the Team has 0 people and refuses 0 devices permanently");
	expect(
		mocks.confirm.mock.calls.map(([{ message, initialValue }]) => [message, initialValue]),
	).toEqual([
		[
			`Connect the Team ${TEAM} to the group ${GROUP} on https://coordinator.invalid? This can't be undone.`,
			false,
		],
	]);
	expect(text).toContain("Core is connected to this group.");
	expect(connections()).toEqual([{ team_id: TEAM, group_id: GROUP }]);
	expect(coordinator.membersOf("work")).toEqual(["laptop"]);

	expect(await connectTeam()).toBe("Core is already connected to this group.");
	expect(mocks.confirm).toHaveBeenCalledTimes(1);
	expect(process.exitCode).toBeUndefined();
});

it("connects a Team that this device already has in the group", async () => {
	recordGroup(GROUP);
	expect(await connectTeam()).toContain("Core is connected to this group.");
});

it.each([false, Symbol.for("clack:cancel")])(
	"changes nothing when the answer is %s",
	async (no) => {
		mocks.confirm.mockResolvedValue(no);
		expect(await connectTeam()).toContain("Nothing was changed.");
		expect(connections()).toEqual([]);
		expect(process.exitCode).toBeUndefined();
	},
);

it("only shows the preview with --json or without a terminal", async () => {
	expect(JSON.parse(await connectTeam(TEAM, GROUP, "--json"))).toEqual({
		team_id: TEAM,
		group_id: GROUP,
		coordinator: "https://coordinator.invalid",
		connected: false,
		people: 0,
		refused_for_good: [],
	});
	setTerminal(false);
	expect(await connectTeam()).toContain("This was a preview. Nothing was changed.");
	setTerminal(true, false);
	expect(await connectTeam()).toContain("This was a preview. Nothing was changed.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(connections()).toEqual([]);
});

const REFUSALS: [string, { before?: () => void; team?: string; group?: string }, string][] = [
	["a Team in another group", { before: () => bind("group-b") }, "connected to the group group-b."],
	[
		"a Team that several groups invited people to",
		{
			before: () => {
				invite(GROUP);
				invite("group-b");
			},
		},
		"More than one group has invited people to this Team. Connecting it could give them access",
	],
	[
		"an unconnected Team that the group invited people to",
		{ before: () => invite(GROUP) },
		"This group has already invited people to this Team. Connecting it could give them access",
	],
	[
		"a Team that this device has in another group",
		{ before: () => recordGroup("group-b") },
		"This device has the Team in another group.",
	],
	[
		"a Team that this device has in two groups",
		{
			before: () => {
				recordGroup(GROUP);
				recordGroup("group-b");
			},
		},
		"This device has the Team in more than one group",
	],
	[
		"a Team that this device doesn't have",
		{ team: "team-x" },
		"This device doesn't have this Team.",
	],
	["an unknown group", { group: "group-x" }, "The coordinator doesn't have this group."],
	["an archived group", { group: "group-old" }, "This group is archived."],
	["a group archived at an empty time", { group: "group-odd" }, "This group is archived."],
];

it.each(REFUSALS)("refuses %s without asking", async (_case, { before, team, group }, message) => {
	before?.();
	const stored = connections();
	expect(await connectTeam(team, group)).toContain(message);
	expect(process.exitCode).toBe(1);
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(connections()).toEqual(stored);
});

it("says when this device's database can't be read", async () => {
	const missing = join(directory, "missing.sqlite");
	expect(await connectTeam(TEAM, GROUP, "--db-path", missing)).toContain(
		"Check the database path.",
	);
	expect(process.exitCode).toBe(1);
});

it("says that an older coordinator has to be updated", async () => {
	coordinator.fetch.mockResolvedValue(new Response("404 Not Found", { status: 404 }));
	expect(await connectTeam()).toBe("This coordinator can't connect a Team yet. Update it.");
	expect(process.exitCode).toBe(1);
});

it.each<[string, () => void, string]>([
	["another group connected the Team", () => bind("group-b"), "connected to the group group-b."],
	["the group was archived", () => archive(GROUP), "This group is archived."],
	["the group invited somebody", () => invite(GROUP), "already invited people to this Team"],
	["this device has it elsewhere", () => recordGroup("group-b"), "in another group."],
	[
		"this device changed its coordinator",
		() =>
			mocks.readConfig.mockReturnValue({
				sync_coordinator_url: "https://other.invalid",
				sync_coordinator_admin_secret: coordinator.target.adminSecret,
			}),
		"This device now uses another coordinator.",
	],
])("connects nothing when, after the question, %s", async (_case, change, message) => {
	let stored: unknown;
	mocks.confirm.mockImplementation(async () => {
		change();
		stored = connections();
		return true;
	});
	expect(await connectTeam()).toContain(message);
	expect(process.exitCode).toBe(1);
	expect(connections()).toEqual(stored);
	const asked = coordinator.fetch.mock.calls.map(([url]) => new URL(url).origin);
	expect(new Set(asked)).toEqual(new Set([coordinator.target.remoteUrl]));
});

it("lets the coordinator refuse a Team that was connected elsewhere right before the write", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (init.method === "POST") bind("group-b");
		return (await send?.(url, init)) ?? new Response();
	});
	expect(await connectTeam()).toContain("This Team is connected to another group.");
	expect(connections()).toEqual([{ team_id: TEAM, group_id: "group-b" }]);
});

it("says how to check when the answer to the write is lost", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const answer = await send?.(url, init);
		if (!answer || init.method === "POST") throw new Error("connection lost");
		return answer;
	});
	expect(await connectTeam()).toContain("Run it again to see whether the Team is connected.");
	expect(process.exitCode).toBe(1);
	expect(await connectTeam()).toBe("Core is already connected to this group.");
});
