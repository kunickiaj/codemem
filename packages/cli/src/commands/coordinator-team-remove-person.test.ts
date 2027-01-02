import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	claimedInvitation,
	giveOwner,
	limiterWithClock,
	offerEmailInvitations,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { teamWithAda } from "../../../core/src/team-with-ada-test-fixture.js";
import { buildCoordinatorCommand } from "./coordinator.js";
import { emailInvitationsDone, incompleteText, removalPreviewText } from "./team-removal-text.js";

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
let clock: ReturnType<typeof limiterWithClock>;

function setTerminal(isTTY: boolean) {
	vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY } as typeof process.stdin);
	for (const stream of [process.stdout, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-remove-person-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", undefined);
	clock = limiterWithClock();
	coordinator = await adoptedCoordinator({
		limiter: clock.limiter,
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
	for (const stream of [process.stdout, process.stderr]) Reflect.deleteProperty(stream, "isTTY");
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const removePerson = (...options: string[]) => remove("ada", ...options);

async function remove(person: string, ...options: string[]) {
	const { dbPath, keysDir = "" } = coordinator.target.device;
	const paths = ["--db-path", dbPath, "--keys-dir", keysDir];
	messages.length = 0;
	await buildCoordinatorCommand().parseAsync(
		["team", "remove-person", team, person, ...paths, ...options],
		{ from: "user" },
	);
	return messages.join("\n");
}
const questions = () => mocks.confirm.mock.calls.map(([{ message }]) => message as string);
const access = () => [coordinator.membersOf("work"), coordinator.membersOf("family")];
/** Files a Project into a Space, as another admin's change would. */
const file = (name: string) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, 'work', '[]', 3, 'then')")
		.run(GROUP, name);
const UNCHANGED = [["laptop", "other"], ["laptop"]];

it("shows the Spaces, asks about those without the Team's Projects, and removes the person", async () => {
	const text = await removePerson();

	expect(text).toContain("Remove Ada from Core");
	expect(text).toContain("Has access to Spaces with this Team's Projects:\n  work: laptop");
	expect(text).toContain("Has access to other Spaces:\n  family: laptop");
	expect(text).toContain("Devices with no known owner.");
	expect(questions()).toEqual([
		"family has none of this Team's Projects. Remove direct access to it for Ada's devices (laptop) too?",
		"Remove Ada from Core and end their devices' access to these Spaces? The removal from the Team can't be undone.",
	]);
	expect(text).toContain("Ada is removed.");
	expect(process.exitCode).toBeUndefined();
	expect(access()).toEqual([["other"], []]);
});

it("leaves the devices in a Space that the admin keeps, and says so", async () => {
	const text = await removePerson("--keep-space", "family");
	expect(questions()).toHaveLength(1);
	expect(text).toContain("Direct access kept, as you chose:\n  laptop in family");
	expect(text).toContain("Access that ended through the Team: 0");
	expect(text).not.toContain("Kept access");
	expect(text).not.toContain("still lists it");
	expect(access()).toEqual([["other"], ["laptop"]]);
});

it("says when the coordinator didn't save what the admin kept", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) =>
		url.endsWith("/kept-access")
			? new Response("404 Not Found", { status: 404 })
			: ((await send?.(url, init)) as Response),
	);

	const text = await removePerson("--keep-space", "family");

	expect(text).toContain(
		"The coordinator couldn't save that you kept this access, so codemem sync doctor still lists it:\n  laptop in family",
	);
	expect(text).toContain("Ada is removed.");
	expect(process.exitCode).toBeUndefined();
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
		if (init.method === "POST" && url.endsWith("/scopes/work/audience/reviewed-projects"))
			throw new TypeError("fetch failed");
		return (await send?.(url, init)) as Response;
	});

	const text = await removePerson();

	expect(text).toContain(
		"1 device may still have access in 1 Space:\n  laptop in work: the coordinator didn't answer",
	);
	expect(text).toContain("Run this command again to finish the removal.");
	expect(text).not.toContain("Ada is removed.");
	expect(process.exitCode).toBe(1);

	if (send) coordinator.fetch.mockImplementation(send);
	process.exitCode = undefined;
	const again = await removePerson();
	expect(again).toContain(
		"Ada is already removed from Core, but some Spaces are still shared with them or their devices.",
	);
	expect(again).toContain("Ada is removed.");
	expect(process.exitCode).toBeUndefined();
	expect(access()).toEqual([["other"], []]);

	expect(await removePerson()).toContain("no Space names them or one of their known devices");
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
		"other is also recorded as a device of bob. Remove its direct access to work anyway?",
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

it("asks nothing when the preview goes somewhere else than the terminal", async () => {
	Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
	expect(await removePerson()).toContain("This was a preview.");
	expect(mocks.confirm).not.toHaveBeenCalled();
	expect(access()).toEqual(UNCHANGED);
});

it("says what the removal itself ends, also where the admin keeps the device", async () => {
	const { db } = coordinator;
	const sharing = { groupId: GROUP, teamId: team };
	giveOwner(coordinator, "other", "ada");
	db.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')").run(
		team,
		GROUP,
	);
	await storeRoster(coordinator, sharing, {
		deviceMode: "reviewed_allowlist",
		people: ["ada"],
		choices: { other: "included" },
	});
	db.exec("DELETE FROM coordinator_space_audience_entries WHERE subject_id = 'other'");
	const share = db.prepare(
		"INSERT INTO coordinator_space_audience_entries VALUES (?, ?, ?, NULL, NULL)",
	);
	for (const scopeId of ["work", "family"]) share.run(scopeId, "team", team);
	giveOwner(coordinator, "laptop", "ada");

	const text = await removePerson("--keep-space", "family");

	expect(text).toContain("because only the Team gives it:\n  work: other");
	expect(text).toContain("fix this first:\n  laptop in family: a Team hasn't reviewed it");
	expect(text).toContain("Access that ended through the Team: 3");
	expect(text).toContain(
		"although you kept its direct access:\n  laptop in family: a Team hasn't reviewed it",
	);
	expect(access()).toEqual([[], []]);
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
					projects: [],
					other_owners: [],
				},
				{
					scope_id: "work",
					device_ids: ["laptop"],
					holds_team_projects: true,
					gains: [],
					loses: ["laptop"],
					refused_here: [],
					projects: [],
					other_owners: [],
				},
			],
			without_owner: [{ device_id: "other", scope_ids: ["work"] }],
			archived_scope_ids: [],
		},
		team_access: {
			ended: 0,
			spaces: [],
			other_teams_keep: true,
			lost: [],
			truncated: false,
			shared_directly_scope_ids: [],
		},
		email_invitations: { checked: true, cancelled: 0, spaces_open: 0 },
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

it("counts a loss that another Team doesn't prevent, and that can't be named", () => {
	const laptop = { deviceId: "laptop", displayName: "Laptop" };
	const text = removalPreviewText({
		state: "ready",
		teamId: "team",
		identityId: "ada",
		teamName: "Core",
		displayName: "Ada",
		devices: [laptop],
		pendingInvitations: [],
		expectedDigest: "digest",
		teamAccess: {
			ended: 1,
			spaces: [{ scopeId: "both", label: "Both", ends: [], throughOthers: [laptop] }],
			otherTeamsKeep: false,
			lost: [],
			isTruncated: false,
			sharedDirectly: [],
		},
	});
	expect(text).toContain("May keep access");
	expect(text).toContain("Access also ends in 1 more case.");
});

it("shows the Projects filed in each Space, without control characters", async () => {
	setTerminal(false);
	file("garden\u001b[2J");

	const text = await removePerson();

	expect(text).toContain(
		'Projects in these Spaces:\n  family: no Projects\n  work:\n    "garden\\u{1b}[2J"',
	);
	expect(text).not.toContain("weren't checked");
});

it("says to review again when a Project was filed during the removal", async () => {
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (message.startsWith("Remove Ada")) {
			const send = coordinator.fetch.getMockImplementation();
			coordinator.fetch.mockImplementation(async (url, init) => {
				if (url.endsWith("/v1/admin/team-member-removals")) file("garden");
				return (await send?.(url, init)) as Response;
			});
		}
		return true;
	});

	const text = await removePerson();

	expect(text).toContain("laptop in work: the Projects in the Space changed");
	expect(process.exitCode).toBe(1);
	expect(coordinator.membersOf("work")).toContain("laptop");
});

it("says to update codemem when a save asks for it", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!url.endsWith("/scopes/work/audience/reviewed-projects"))
			return (await send?.(url, init)) as Response;
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		const body = { error: "codemem_update_required", request_nonce: nonce };
		return Response.json(body, { status: 409 });
	});

	expect(await removePerson()).toContain("laptop in work: update codemem on this device");
	expect(process.exitCode).toBe(1);
});

it("says once that an older coordinator doesn't check Projects, and removes the person", async () => {
	const send = coordinator.fetch.getMockImplementation();
	const planned = new Map<string, Record<string, unknown>>();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const [space = ""] = url.split("/audience");
		if (init.method === "POST" && url.endsWith("/audience")) {
			// The older save. It takes the devices' entries out and checks no Projects.
			coordinator.db
				.prepare(
					"DELETE FROM coordinator_space_audience_entries WHERE scope_id = ? AND subject_id = 'laptop'",
				)
				.run(space.split("/").at(-1));
			const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
			const body = planned.get(space) ?? {};
			const revision = Number(body.revision) + 1;
			return Response.json({ ...body, revision, commit_id: "older", request_nonce: nonce });
		}
		const real = (await send?.(url, init)) as Response;
		if (!url.endsWith("/audience/preview")) return real;
		const { projects: _, ...body } = (await real.json()) as Record<string, unknown>;
		planned.set(space, body);
		return Response.json(body);
	});

	const text = await removePerson();

	expect(text.split("weren't checked")).toHaveLength(2);
	expect(text).not.toContain("Projects in these Spaces:");
	expect(text).toContain("Ada is removed.");
});

const LIMIT =
	"The coordinator limits admin requests each minute, counted across all admin devices.";

it("waits for the coordinator's request limit, and says how many Spaces are done", async () => {
	clock.skipWaits();
	let refusals = 0;
	clock.limiter.check = () => {
		const isFirstDone = coordinator.membersOf("family").length === 0;
		const allowed = refusals === 3 || !isFirstDone;
		if (!allowed) refusals += 1;
		return { allowed, retryAfterS: 2 };
	};

	const text = await removePerson();

	expect(text).toContain(
		`${LIMIT} This continues in about a minute. To stop, press Ctrl+C.\nSpaces done: 1 of 2`,
	);
	expect(text.split(LIMIT)).toHaveLength(2);
	expect(text).toContain("Ada is removed.");
	expect(process.exitCode).toBeUndefined();
	expect(access()).toEqual([["other"], []]);
});

it("names the limit when the coordinator still refuses after the wait", async () => {
	clock.skipWaits();
	clock.limiter.check = () => ({ allowed: false, retryAfterS: 2 });

	const text = await removePerson();

	expect(text).toContain(`${LIMIT} Wait about a minute, then run the command again.`);
	expect(process.exitCode).toBe(1);
	expect(access()).toEqual(UNCHANGED);
});

const openEntry = (deviceId: string, scopeId: string) => ({ deviceId, scopeId, problem: null });

it("counts each device and Space once", () => {
	const remaining = [
		openEntry("laptop", "work"),
		openEntry("laptop", "family"),
		openEntry("desktop", "family"),
	];
	const result = { complete: false, checked: true, kept: [], remaining };

	expect(incompleteText(result, new Map())).toMatch(
		/^2 devices may still have access in 2 Spaces:\n/,
	);
});

it("gives no count when the Spaces couldn't be read again", () => {
	const remaining = [openEntry("laptop", "work")];
	const result = { complete: false, checked: false, kept: [], remaining };
	const text = incompleteText(result, new Map());

	expect(text).toContain("At least these devices may still have access:");
	expect(text).not.toMatch(/\d devices? may/);
	expect(incompleteText(null, new Map())).not.toMatch(/\d devices?/);
});

const inviteAda = (id: string, kind?: "team" | "space") =>
	claimedInvitation(coordinator, { groupId: GROUP, identityId: "ada" }, { id, kind });

it("says how many email invitations the removal cancels, before and after", async () => {
	inviteAda("to-a-team");
	inviteAda("to-a-space", "space");
	mocks.confirm.mockImplementation(async ({ message }) => {
		if (message.startsWith("Remove Ada")) inviteAda("late");
		return true;
	});

	const text = await removePerson();

	expect(text).toContain(
		"2 email invitations for Ada will be cancelled, including any to Spaces and other Teams.",
	);
	expect(text).not.toContain("isn't connected to");
	expect(text).toContain("Email invitations cancelled: 3");
	expect(text).toContain("Ada is removed.");
});

it("says nothing about email invitations when none was found", async () => {
	const text = await removePerson();
	expect(text).toContain("Ada is removed.");
	expect(text).not.toMatch(/email invitation|isn't connected to/iu);
});

it("says which invitations stay open when the coordinator offers email invitations", async () => {
	offerEmailInvitations(coordinator);
	const text = await removePerson();
	expect(text).toContain(
		"An invitation to an address that isn't connected to Ada's account stays open.",
	);
	expect(text).not.toMatch(/email invitation/iu);
});

it("names email invitations to Spaces that an older coordinator leaves open", () => {
	const preview = {
		teamName: "Core",
		displayName: "Ada",
		devices: [],
		pendingInvitations: [],
		emailInvitations: { checked: true, cancelled: 0, spacesOpen: 2 },
	};
	expect(removalPreviewText(preview as never)).toContain(
		"No email invitations for Ada will be cancelled.\n2 email invitations to Spaces stay open.",
	);
	expect(emailInvitationsDone({ checked: true, cancelled: 0, spacesOpen: 2 })).toBe(
		"Email invitations cancelled: 0\n2 email invitations to Spaces are still open.",
	);
});

it("says when the coordinator couldn't check email invitations", async () => {
	coordinator.db.exec("DROP TABLE coordinator_person_invitation_sign_ins");

	const text = await removePerson();

	const unchecked = "The coordinator couldn't check email invitations for Ada. Pending ones may";
	expect(text).toContain(`${unchecked} stay open.`);
	expect(text).toContain(`${unchecked} still be open. Run this command again to check them.`);
	expect(text).not.toContain("Email invitations cancelled");
	expect(text).toContain("Ada is removed.");
});

it("finishes a removal that left only an email invitation open", async () => {
	await removePerson();
	const state = inviteAda("left-open");

	const text = await removePerson();

	expect(text).toContain(
		"Ada is already removed from Core, but still has pending email invitations.",
	);
	expect(text).toContain("Email invitations cancelled: 1");
	expect(state()).toBe("cancelled");
});

it("runs a removal again when email invitations couldn't be checked", async () => {
	await removePerson();
	coordinator.db.exec("DROP TABLE coordinator_person_invitation_sign_ins");

	const text = await removePerson();

	expect(text).toContain(
		"Ada is already removed from Core, but may still have pending email invitations.",
	);
	expect(text).toContain("The coordinator couldn't check email invitations for Ada.");
});

/** Zoe joined with `other`. Only the coordinator has her in the Team. */
async function zoeJoins() {
	giveOwner(coordinator, "laptop", "ada");
	giveOwner(coordinator, "other", "zoe");
	coordinator.db
		.prepare("UPDATE enrolled_devices SET display_name = ? WHERE device_id = 'other'")
		.run("Zoe\u001b[2J phone");
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(team, GROUP);
	await storeRoster(coordinator, { groupId: GROUP, teamId: team }, { people: ["ada", "zoe"] });
}

it("removes somebody whom this device has no record of", async () => {
	await zoeJoins();

	const text = await remove("zoe");

	expect(text).toContain("Remove Zoe [2J phone (zoe) from Core");
	expect(text).toContain("Zoe [2J phone (zoe) is removed.");
	expect(process.exitCode).toBeUndefined();
	expect(access()).toEqual([["laptop"], ["laptop"]]);
});

it("says that nobody has the ID only when the coordinator does, and names who is in the Team", async () => {
	expect(await remove("nobody")).toContain("This device has no record of this person in the Team");
	await zoeJoins();
	const text = await remove("nobody");
	expect(text).toContain("This person isn't in the Team. The coordinator's member list has:");
	expect(text).toContain("\n  zoe: Zoe [2J phone (zoe)");

	coordinator.fetch.mockRejectedValue(new TypeError("fetch failed"));
	expect(await remove("zoe")).toContain("The coordinator couldn't be reached");
	expect(process.exitCode).toBe(1);
});
