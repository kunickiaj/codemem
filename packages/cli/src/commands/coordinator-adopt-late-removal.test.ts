import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect, coordinatorRecordTeamMemberRemovalAction } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	giveOwner,
	openCoordinator,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { checkAdoptedRefusedAccess } from "../../../core/src/adopted-refused-access.js";
import { buildCoordinatorCommand } from "./coordinator.js";

/*
 * Another admin removes a person after `group adopt` has checked for the last time, from a Team that
 * isn't connected to the group. The coordinator refuses to save over a removal that it already has.
 * The check after the save names one that arrived later, which an older coordinator also lets
 * through before it. The coordinator and the requests are real.
 */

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
const SPACE = "space-a";
const initialExitCode = process.exitCode;
let directory: string;
let coordinator: AdoptedCoordinator;
let messages: string[];

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-late-removal-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	const deviceIds = ["phone", "desktop"];
	const spaces = { [SPACE]: deviceIds };
	coordinator = await openCoordinator({ directory, groupId: GROUP, deviceIds, spaces });
	giveOwner(coordinator, "phone", "ada");
	giveOwner(coordinator, "desktop", "bob");
	const { remoteUrl, adminSecret, device } = coordinator.target;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	mocks.readConfig.mockReturnValue({
		sync_coordinator_url: remoteUrl,
		sync_coordinator_admin_secret: adminSecret,
	});
	mocks.confirm.mockReset().mockResolvedValue(true);
	for (const stream of [process.stdin, process.stdout, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
	process.exitCode = undefined;
	messages = [];
	vi.spyOn(console, "log").mockImplementation((line) => void messages.push(String(line)));
	for (const level of ["info", "warn", "error", "success"] as const)
		vi.spyOn(p.log, level).mockImplementation((line) => void messages.push(`${level}: ${line}`));
});

afterEach(() => {
	process.exitCode = initialExitCode;
	for (const stream of [process.stdin, process.stdout, process.stderr])
		Reflect.deleteProperty(stream, "isTTY");
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function run(...command: string[]) {
	messages = [];
	const paths = ["--db-path", coordinator.target.device.dbPath];
	await buildCoordinatorCommand().parseAsync([...command, ...paths], { from: "user" });
	return messages.join("\n");
}

/** Runs this once, right before or after the coordinator handles the request to save. */
function atTheSave(when: "before" | "after", change: () => Promise<unknown>) {
	const answer = coordinator.fetch.getMockImplementation();
	let isDone = false;
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!answer) throw new Error("no coordinator");
		if (isDone || !new URL(url).pathname.endsWith("/adoption")) return answer(url, init);
		isDone = true;
		if (when === "before") await change();
		const response = await answer(url, init);
		if (when === "after") await change();
		return response;
	});
	return () => isDone;
}

const removeAda = () =>
	coordinatorRecordTeamMemberRemovalAction(coordinator.target, {
		groupId: GROUP,
		teamId: "team-elsewhere",
		identityId: "ada",
		removedByDeviceId: null,
	});

async function leftAccess() {
	const { remoteUrl, adminSecret, device } = coordinator.target;
	const db = connect(device.dbPath);
	try {
		const config = { syncCoordinatorUrl: remoteUrl, syncCoordinatorAdminSecret: adminSecret };
		const { entries, uncheckedGroups } = await checkAdoptedRefusedAccess(db, config);
		expect(uncheckedGroups).toEqual([]);
		return entries.map(({ scopeId, deviceId, reason }) => ({ scopeId, deviceId, reason }));
	} finally {
		db.close();
	}
}

it("saves nothing over a removal recorded right before the save", async () => {
	const isRemoved = atTheSave("before", removeAda);
	const output = await run("group", "adopt", GROUP);

	expect(isRemoved()).toBe(true);
	expect(output).not.toContain("success:");
	expect(process.exitCode).toBe(1);
	expect(coordinator.db.prepare("SELECT state FROM coordinator_group_access").all()).toEqual([]);
	expect(coordinator.membersOf(SPACE)).toEqual(["desktop", "phone"]);
});

it("names, lists and can end access of a person removed right after the save", async () => {
	const isRemoved = atTheSave("after", removeAda);
	const output = await run("group", "adopt", GROUP);

	expect(isRemoved()).toBe(true);
	expect(mocks.confirm.mock.calls.map(([{ message }]) => message)).not.toContain(
		"Give these devices of removed people access?",
	);
	const command = `domain access ${GROUP} ${SPACE} --remove-device phone`;
	expect(output).toContain(`phone, of ada: "${SPACE}"`);
	expect(output).toContain(`To end the access: codemem coordinator ${command}`);
	expect(output).not.toContain("success:");
	expect(process.exitCode).toBe(1);
	expect(coordinator.membersOf(SPACE)).toEqual(["desktop", "phone"]);
	expect(await leftAccess()).toEqual([
		{ scopeId: SPACE, deviceId: "phone", reason: "person_removed" },
	]);

	await run(...command.split(" "));
	expect(coordinator.membersOf(SPACE)).toEqual(["desktop"]);
	expect(await leftAccess()).toEqual([]);
});

it("reports a finished adoption when nobody was removed", async () => {
	expect(await run("group", "adopt", GROUP)).toContain("success: The coordinator now manages");
	expect(process.exitCode).toBeUndefined();
	expect(await leftAccess()).toEqual([]);
});
