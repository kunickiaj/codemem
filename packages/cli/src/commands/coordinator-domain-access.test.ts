import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { checkAdoptedRefusedAccess, connect, rememberAdoptedCoordinatorGroup } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	claimedInvitation,
	giveOwner,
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
	directory = mkdtempSync(join(tmpdir(), "codemem-domain-access-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["laptop", "phone"],
		spaces: { "space-a": ["laptop"] },
	});
	coordinator.db
		.prepare("UPDATE enrolled_devices SET display_name = 'Work phone' WHERE device_id = 'phone'")
		.run();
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

async function access(...options: string[]) {
	const { dbPath, keysDir = "" } = coordinator.target.device;
	const paths = ["--db-path", dbPath, "--keys-dir", keysDir];
	await buildCoordinatorCommand().parseAsync(
		["domain", "access", "group-a", "space-a", ...paths, ...options],
		{ from: "user" },
	);
	return messages.join("\n");
}

const members = () => coordinator.membersOf("space-a");
/** Files a Project into the Space, as another admin's change would. */
const file = (name: string) =>
	coordinator.db
		.prepare(
			"INSERT INTO coordinator_project_spaces VALUES ('group-a', ?, 'space-a', '[]', 3, 'then')",
		)
		.run(name);
/** Changes the coordinator's answer to every request whose path ends with `end`. */
function answerWith(end: string, answer: (real: Response, init: RequestInit) => Promise<Response>) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const real = (await send?.(url, init)) as Response;
		return url.endsWith(end) ? answer(real, init) : real;
	});
}

it("shows who has access", async () => {
	expect(await access()).toBe("Has access:\n  laptop");
	expect(mocks.confirm).not.toHaveBeenCalled();
});

it("shows what a change does, asks, and saves it", async () => {
	const text = await access("--add-device", "phone", "--remove-device", "laptop");

	expect(text).toContain("Gets access:\n  Work phone (phone)\nLoses access:\n  laptop");
	expect(text).toContain("An admin can add it again later");
	expect(text).toContain("couldn't check whether a device was excluded before");
	expect(text).toContain("Saved.");
	expect(mocks.confirm.mock.calls.map(([{ message }]) => message)).toEqual([
		"Does every device with the coordinator's admin secret run 0.55 or newer?",
		"Save this change?",
	]);
	expect(members()).toEqual(["phone"]);
});

/** The laptop's person, with a pending email invitation to the Space. */
function inviteLaptopPerson() {
	giveOwner(coordinator, "laptop", "ada");
	return claimedInvitation(
		coordinator,
		{ groupId: "group-a", identityId: "ada" },
		{ kind: "space", destinationId: "space-a" },
	);
}

const takeLaptopOut = ["--add-device", "phone", "--remove-device", "laptop"];

it("says which email invitations a save cancels, before and after it", async () => {
	const invitation = inviteLaptopPerson();
	const text = await access(...takeLaptopOut);
	expect(text).toContain("Saving cancels 1 pending email invitation to this Space.");
	expect(text).toContain("Cancelled 1 pending email invitation to this Space.");
	// Before the question and after the save.
	expect(text.split("@example.").length).toBe(3);
	expect(invitation()).toBe("cancelled");
});

it("lists what may have been cancelled when the save's answer is lost, and saves once", async () => {
	inviteLaptopPerson();
	answerWith("/reviewed-projects", async () => {
		throw new Error("socket closed");
	});

	const text = await access(...takeLaptopOut);

	expect(text).toContain(
		"The invitation to this Space for this address may have been cancelled. Send it again if needed.",
	);
	expect(text).not.toContain("Cancelled 1 pending email invitation");
	expect(text.split("@example.").length).toBe(3);
	const saves = coordinator.fetch.mock.calls.filter(([url]) => url.endsWith("/reviewed-projects"));
	expect(saves).toHaveLength(1);
});

it("says in JSON what a save would cancel", async () => {
	inviteLaptopPerson();
	expect(JSON.parse(await access(...takeLaptopOut, "--json"))).toMatchObject({
		invitations: {
			checked: true,
			cancelled: 1,
			may_be_others: false,
			addresses: [expect.stringContaining("@")],
		},
	});
});

it.each([
	{ mayBeOthers: false, said: "Pending ones to this Space may stay open." },
	{
		mayBeOthers: true,
		said: "Nothing was saved. The coordinator couldn't check email invitations",
	},
])("handles unchecked invitations (may be others: $mayBeOthers)", async ({ mayBeOthers, said }) => {
	answerWith("/audience/preview", async (real) =>
		Response.json({
			...((await real.json()) as object),
			invitations: { checked: false, may_be_others: mayBeOthers },
		}),
	);
	expect(await access(...takeLaptopOut)).toContain(said);
	expect(mocks.confirm.mock.calls.length > 0).toBe(!mayBeOthers);
	expect(members()).toEqual(mayBeOthers ? ["laptop"] : ["phone"]);
});

it("shows the Projects filed in the Space, without control characters", async () => {
	setTerminal(false);
	expect(await access("--add-device", "phone")).toContain("No Projects in this Space.");
	file("garden\u001b[2J");
	messages.length = 0;
	expect(await access("--add-device", "phone")).toContain(
		'Projects in this Space:\n  "garden\\u{1b}[2J"',
	);
	messages.length = 0;
	expect(JSON.parse(await access("--add-device", "phone", "--json"))).toMatchObject({
		projects: [{ project_name: "garden\u001b[2J", revision: 3 }],
	});
});

it("prints names that differ only by an invisible character differently", async () => {
	setTerminal(false);
	file("garden");
	file("garden\u034f");
	expect(await access("--add-device", "phone")).toContain(
		'Projects in this Space:\n  "garden"\n  "garden\\u{34f}"',
	);
});

it.each<[string[], string]>([
	[["none"], 'Projects in this Space:\n  "none"'],
	[["alpha, beta"], 'Projects in this Space:\n  "alpha, beta"'],
	[["alpha", "beta"], 'Projects in this Space:\n  "alpha"\n  "beta"'],
])("shows %j so that it can't be read as another list", async (projects, shown) => {
	setTerminal(false);
	for (const project of projects) file(project);

	expect(await access("--add-device", "phone")).toContain(shown);
});

it("says to review again when the filed Projects changed", async () => {
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (message === "Save this change?") file("garden");
		return true;
	});
	expect(await access("--add-device", "phone")).toContain(
		"The Projects in this Space changed since the preview. Nothing was saved.",
	);
	expect(process.exitCode).toBe(1);
	expect(members()).toEqual(["laptop"]);
});

it("says to update codemem when the coordinator asks for it", async () => {
	answerWith("/reviewed-projects", async (_real, init) =>
		Response.json(
			{
				error: "codemem_update_required",
				request_nonce: new Headers(init.headers).get("X-Opencode-Nonce"),
			},
			{ status: 409 },
		),
	);
	expect(await access("--add-device", "phone")).toContain("Update codemem on this device");
	expect(process.exitCode).toBe(1);
});

it.each([
	["adds a device", ["--add-device", "phone"]],
	["takes one out", ["--remove-device", "laptop"]],
])("asks to update an older coordinator when a change %s", async (_what, change) => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!String(init.body).includes("returning_devices"))
			return (await send?.(url, init)) as Response;
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		return Response.json({ error: "audience_invalid", request_nonce: nonce }, { status: 400 });
	});
	expect(await access(...change)).toContain("Nothing was saved. This coordinator can't add");
	expect(process.exitCode).toBe(1);
	expect(members()).toEqual(["laptop"]);
});

describe("a device that lost the Space", () => {
	beforeEach(async () => {
		await access("--add-device", "phone");
		await access("--remove-device", "phone");
		expect(members()).toEqual(["laptop"]);
		messages.length = 0;
		mocks.confirm.mockClear();
	});

	it("gets it again with the ordinary option, after one confirmation", async () => {
		const text = await access("--add-device", "phone");
		expect(text).toMatch(
			/^Coordinator: .+\nGets access again:\n {2}Work phone \(phone\)\n {4}Lost this Space .+: an admin changed who has access\n {4}Key [0-9a-f]{64}\. Earlier key unknown\nIt gets the whole Space, including earlier memories\./u,
		);
		expect(text).not.toContain("Gets access:");
		expect(text).toContain("Saved.");
		expect(mocks.confirm.mock.calls.map(([{ message }]) => message)).toEqual(["Save this change?"]);
		expect(members()).toEqual(["laptop", "phone"]);
	});

	it("is described in the JSON preview, which saves nothing", async () => {
		expect(JSON.parse(await access("--add-device", "phone", "--json"))).toMatchObject({
			gains: ["phone"],
			returning: [
				{ device_id: "phone", recorded_as: "space_audience", reasons: [], removal: null },
			],
			can_return: [],
		});
		expect(members()).toEqual(["laptop"]);
	});

	it("stays out of a change about another device, which names the option", async () => {
		giveOwner(coordinator, "phone", "person-phone");
		addTeam(coordinator, {
			groupId: "group-a",
			teamId: "team-a",
			deviceId: "laptop",
			scopeIds: ["space-a"],
		});
		await storeRoster(
			coordinator,
			{ groupId: "group-a", teamId: "team-a" },
			{ people: ["person-phone"] },
		);
		mocks.confirm.mockResolvedValue(false);
		expect(await access("--remove-device", "laptop")).toContain(
			"Lost this Space before, and stays without access unless you name it with --add-device:\n  Work phone (phone)",
		);
	});
});

it.each([
	["the admin devices aren't updated", [false]],
	["the admin says no", [true, false]],
])("saves nothing when %s", async (_when, answers) => {
	for (const answer of answers) mocks.confirm.mockResolvedValueOnce(answer);
	expect(await access("--add-device", "phone")).toContain("Nothing was saved.");
	expect(members()).toEqual(["laptop"]);
	expect(process.exitCode).toBeUndefined();
});

it("only shows the preview without a terminal", async () => {
	setTerminal(false);
	expect(await access("--add-device", "phone")).toContain("This was a preview.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("asks nothing when the preview goes somewhere else than the terminal", async () => {
	Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
	expect(await access("--add-device", "phone")).toContain("This was a preview.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("prints the preview as JSON and saves nothing", async () => {
	expect(JSON.parse(await access("--add-device", "phone", "--json"))).toMatchObject({
		group_id: "group-a",
		scope_id: "space-a",
		saved: false,
		gains: ["phone"],
		loses: [],
		refused_here: [],
		local_check: "no_records",
		needs_upgrade_confirmation: true,
	});
	expect(members()).toEqual(["laptop"]);
});

it("prints who has access as JSON", async () => {
	expect(JSON.parse(await access("--json"))).toEqual({
		group_id: "group-a",
		scope_id: "space-a",
		revision: 1,
		devices_with_access: ["laptop"],
		device_ids: ["laptop"],
		identity_ids: [],
		team_ids: [],
		needs_review: [],
	});
});

it("prints no control characters from the coordinator or from an ID", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const answer = (await send?.(url, init)) as Response;
		if (!url.endsWith("/preview")) return answer;
		const body = (await answer.json()) as Record<string, unknown>;
		return Response.json({ ...body, warnings: [{ code: "x", message: "Look\u001b[2J here" }] });
	});
	const text = await access("--add-device", "phone");
	expect(text).toContain("Look [2J here");
	expect(text).not.toContain("\u001b");

	messages.length = 0;
	expect(await access("--add-device", "tab\u001b[2Jlet")).not.toContain("\u001b");
});

it("names a device that this device refuses, and doesn't offer to save", async () => {
	const db = connect(coordinator.target.device.dbPath);
	db.prepare(
		`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
		 generation, reason_code, created_at, updated_at)
		 VALUES ('https://git.example.test/acme/api.git', 'space-a', 'phone', 1, 'pending_revoke', 'then', 'then')`,
	).run();
	db.close();

	const text = await access("--add-device", "phone");

	expect(text).toContain(
		"This device refuses to give access to:\n  Work phone (phone): its access was taken away",
	);
	expect(text).toContain("This device's own sharing records refuse phone. Nothing was saved.");
	expect(process.exitCode).toBe(1);
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(members()).toEqual(["laptop"]);
});

it("says that it doesn't know when the coordinator stops answering", async () => {
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (message === "Save this change?")
			coordinator.fetch.mockRejectedValue(new TypeError("fetch failed"));
		return true;
	});
	expect(await access("--add-device", "phone")).toContain("may or may not be saved");
	expect(process.exitCode).toBe(1);
});

it("points to the older commands in a group that isn't adopted", async () => {
	coordinator.fetch.mockResolvedValue(
		Response.json({ error: "group_not_adopted" }, { status: 409 }),
	);
	expect(JSON.parse(await access("--json"))).toMatchObject({
		error: "group_not_adopted",
		message: expect.stringContaining("domain grant"),
	});
	expect(process.exitCode).toBe(1);
});

const team = { groupId: "group-a", teamId: "team-a" };
const ADA = "laptop-person";
/** Puts the laptop's person on the roster, with the laptop included. */
const teamOfAda = (deviceMode: "person_all_devices" | "reviewed_allowlist") =>
	storeRoster(coordinator, team, {
		deviceMode,
		people: [ADA],
		choices: { laptop: "included" },
	});

it("shares the Space with a Team, and says whom it covers now and later", async () => {
	addTeam(coordinator, { ...team, deviceId: "laptop", scopeIds: [] });
	await teamOfAda("reviewed_allowlist");

	const text = await access("--add-team", "team-a", "--add-device", "phone");

	expect(text).toContain("Gets access:\n  Work phone (phone)");
	expect(text).toContain("covers the device:\n  laptop");
	expect(text).toContain("Work phone (phone): sign-in required for Team or person access");
	expect(text).toContain(`People in Team team-a:\n  ${ADA}\n  New devices of these people get`);
	expect(text).toContain("once an admin includes them");
	expect(text).toContain("Saved.");
	expect(members()).toEqual(["laptop", "phone"]);

	messages.length = 0;
	expect(await access("--remove-team", "team-a")).toContain("name it with --add-device");
	expect(members()).toEqual(["phone"]);
});

it("refuses to add a Team on a coordinator that can't check it in the save", async () => {
	addTeam(coordinator, { ...team, deviceId: "laptop", scopeIds: [] });
	await teamOfAda("person_all_devices");
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const response = (await send?.(url, init)) as Response;
		if (!String(url).endsWith("/audience/preview")) return response;
		const { teams: _, ...body } = (await response.json()) as Record<string, unknown>;
		return Response.json(body);
	});
	const text = await access("--add-team", "team-a");
	expect(text).toContain("Nothing was saved. Update the coordinator, then run the command again.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	expect(await access()).not.toContain("Shared with");
});

it("shares the Space with a person, and stops sharing", async () => {
	giveOwner(coordinator, "laptop", ADA);
	const text = await access("--add-person", ADA);
	expect(text).toContain("No access changes.");
	expect(text).toContain("usually gets access when they sign in on it");
	messages.length = 0;
	expect(await access()).toBe(`Has access:\n  laptop\nShared with people:\n  ${ADA}`);

	await access("--remove-person", ADA);
	expect(members()).toEqual([]);
});

it("doesn't offer to save while a Team still has to review a device, and says what to do", async () => {
	addTeam(coordinator, { ...team, deviceId: "laptop", scopeIds: [] });
	await teamOfAda("reviewed_allowlist");
	await access("--add-device", "phone", "--add-team", "team-a");
	giveOwner(coordinator, "phone", ADA);
	messages.length = 0;
	mocks.confirm.mockClear();

	const text = await access("--add-device", "laptop");

	expect(text).toContain("so nothing can be saved:\n  Work phone (phone) (Team team-a)");
	expect(text).toContain("Include it in the Team, or remove it with --remove-device phone.");
	expect(text).not.toContain("An admin can undo that");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	expect(members()).toEqual(["laptop", "phone"]);
	messages.length = 0;
	expect(await access()).toContain("before this Space can be changed:\n  Work phone (phone)");
	messages.length = 0;
	expect(JSON.parse(await access("--add-team", "team-a", "--json"))).toMatchObject({
		needs_review: [{ device_id: "phone", team_id: "team-a" }],
		added_teams: [{ team_id: "team-a", device_mode: "reviewed_allowlist", identity_ids: [ADA] }],
	});
});

it("names the device whose owner has to sign in before a person can be added", async () => {
	giveOwner(coordinator, "laptop", ADA);
	coordinator.db
		.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = 'phone'")
		.run(ADA);
	expect(await access("--add-person", ADA)).toContain(
		"phone is enrolled for a person whom this change covers",
	);
	expect(process.exitCode).toBe(1);
});

it.each([
	[
		"a Team has no direct access listed",
		["--remove-team", "team-x"],
		"isn't shared with Team team-x",
	],
	[
		"a person has no direct access listed",
		["--remove-person", "eve"],
		"isn't shared with eve directly",
	],
	["nothing changes", ["--add-device", "laptop"], "No changes."],
	["a device isn't enrolled", ["--add-device", "tablet"], "tablet isn't enrolled"],
	[
		"a device has no direct access listed",
		["--remove-device", "phone"],
		"phone has no direct access listed",
	],
])("exits with 2 when %s", async (_when, options, message) => {
	expect(await access(...options)).toContain(message);
	expect(process.exitCode).toBe(2);
});

const shareWithAda = async () => {
	giveOwner(coordinator, "laptop", ADA);
	coordinator.db
		.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES ('space-a', 'identity', ?, NULL, NULL)",
		)
		.run(ADA);
};
const shareWithTeamOfAda = async () => {
	addTeam(coordinator, { ...team, deviceId: "laptop", scopeIds: ["space-a"] });
	await teamOfAda("person_all_devices");
};

it.each([
	["a Team", shareWithTeamOfAda, "Team team-a"],
	["its owner", shareWithAda, `person ${ADA}`],
])("says why a device keeps access through %s, and what ends it", async (_who, share, source) => {
	await share();

	const text = await access("--remove-device", "laptop");

	expect(text).toContain("No access changes.");
	expect(text).toContain(
		`Keeps access, because the Space is also shared with a Team or its owner:\n  laptop\nThe Space is shared with:\n  ${source}\n`,
	);
	expect(text).toContain("codemem coordinator team exclude <team> <device>");
	expect(text).toContain("--remove-person <person>");
	expect(members()).toEqual(["laptop"]);
});

it("says that a device had no access before its entry was removed", async () => {
	setTerminal(false);
	coordinator.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'laptop'");
	coordinator.db.exec("UPDATE coordinator_scope_memberships SET status = 'revoked'");

	const text = await access("--remove-device", "laptop");

	expect(text).toContain(
		"Has no access now, so only its direct access entry is removed:\n  laptop",
	);
	expect(text).not.toContain("Keeps access");
});

it("explains nothing when removing the device ends its access", async () => {
	expect(await access("--remove-device", "laptop")).not.toMatch(/Keeps access|Has no access now/);
	expect(members()).toEqual([]);
});

it("names the coordinator before it asks to save", async () => {
	const { remoteUrl, adminSecret } = coordinator.target;
	mocks.readConfig.mockReturnValue({
		sync_coordinator_url: `${remoteUrl}/`,
		sync_coordinator_admin_secret: adminSecret,
	});
	mocks.confirm.mockImplementation(async () => {
		expect(messages[0]).toBe(`Coordinator: ${remoteUrl}`);
		return true;
	});

	await access("--add-device", "phone");

	expect(mocks.confirm).toHaveBeenCalled();
});

/** Runs the command that the refused-access list prints for the laptop, and saves. */
async function runListed() {
	const { target } = coordinator;
	const db = connect(target.device.dbPath);
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: target.remoteUrl, groupId: "group-a" });
	db.prepare(
		`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
		 generation, reason_code, created_at, updated_at)
		 VALUES ('https://git.example.test/acme/api.git', 'space-a', 'laptop', 1, 'pending_revoke', 'then', 'then')`,
	).run();
	vi.stubEnv("CODEMEM_KEYS_DIR", target.device.keysDir);
	const { entries } = await checkAdoptedRefusedAccess(db, {
		syncCoordinatorUrl: target.remoteUrl,
		syncCoordinatorAdminSecret: target.adminSecret,
	});
	db.close();
	const words = entries[0]?.command?.split(" ").slice(2) ?? [];
	await buildCoordinatorCommand().parseAsync(
		[...words, "--db-path", target.device.dbPath, "--keys-dir", target.device.keysDir ?? ""],
		{ from: "user" },
	);
	return words.join(" ");
}

it.each([
	["a Team", shareWithTeamOfAda, "team exclude team-a laptop"],
	["its owner", shareWithAda, `--remove-person ${ADA} --remove-device laptop`],
	["direct access only", async () => {}, "--remove-device laptop"],
])(
	"ends access through %s with the command from the refused-access list",
	async (_who, share, command) => {
		await share();
		expect(members()).toEqual(["laptop"]);

		expect(await runListed()).toContain(command);

		expect(members()).toEqual([]);
	},
);
