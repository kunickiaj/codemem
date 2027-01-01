/** Accepting a Team invitation link in the terminal, against a coordinator that answers as told. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => ({ lines: [] as string[], confirm: vi.fn() }));
vi.mock("@clack/prompts", () => {
	const write = (text: string) => void shown.lines.push(text);
	const log = { info: write, message: write, success: write, error: write, warn: write };
	return { confirm: shown.confirm, intro: write, outro: write, log };
});
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
// Keep device keys out of OS key stores; config writes still need file-metadata tools.
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		execFileSync: vi.fn((command: string, ...rest: unknown[]) => {
			if (command === "security" || command === "secret-tool")
				throw new Error("external key stores forbidden");
			return Reflect.apply(actual.execFileSync, actual, [command, ...rest]);
		}),
	};
});

import { parsePersonInvitationLink } from "@codemem/core";
import { buildCoordinatorCommand } from "./coordinator.js";
import {
	type AcceptLinkOptions,
	acceptInvitationLink,
} from "./coordinator-invitation-accept-link.js";

const COORDINATOR = "https://coordinator.example.test";
const TOKEN = "t".repeat(43);
const LINK = `${COORDINATOR}/person-invitations/v1#${TOKEN}`;
const NEEDED = { status: "sign_in_needed", sign_in_tried: false };
const WRONG = { status: "sign_in_needed", sign_in_tried: true };
const APPROVED = {
	status: "approved",
	coordinator_id: "coordinator",
	invitation_id: "invitation",
	expires_at: "2099-01-01T00:00:00.000Z",
};
const WAITING = { ...APPROVED, status: "waiting" };
const JOINED = { status: "joined", group_id: "group-a", identity_id: "identity-a" };
const ATTEMPT = `invite-link:${"a".repeat(64)}`;
type Json = Record<string, unknown>;

let dir: string;
let answers: Record<string, Json[]>;
let sent: Array<[string, Json]>;
let terminal: [boolean | undefined, boolean | undefined];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-accept-link-"));
	// A device that uses this coordinator already, so its address needs no lookup.
	writeFileSync(join(dir, "config.json"), JSON.stringify({ sync_coordinator_url: COORDINATOR }));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	vi.stubEnv("CODEMEM_ACTOR_ID", undefined);
	vi.stubEnv("CODEMEM_DEVICE_ID", undefined);
	shown.lines = [];
	shown.confirm.mockReset().mockResolvedValue(true);
	sent = [];
	answers = {};
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const name = String(url).split("/").at(-1) ?? "";
		sent.push([name, JSON.parse(String(init?.body))]);
		const queue = answers[name] ?? [];
		const answer = queue.length > 1 ? queue.shift() : queue[0];
		if (!answer) return Response.json({}, { status: 503 });
		return Response.json({ version: 1, ...answer }, { status: Number(answer.http ?? 200) });
	});
	terminal = [process.stdin.isTTY, process.stderr.isTTY];
	process.stdin.isTTY = true;
	process.stderr.isTTY = true;
	process.exitCode = undefined;
});
afterEach(() => {
	[process.stdin.isTTY, process.stderr.isTTY] = terminal as [boolean, boolean];
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

async function accept(opts: AcceptLinkOptions = {}, value = LINK) {
	const link = parsePersonInvitationLink(value);
	if (!link) throw new Error("not a link");
	shown.lines = [];
	process.exitCode = undefined;
	await acceptInvitationLink(link, { dbPath: join(dir, "mem.sqlite"), ...opts });
	expect(shown.lines.join("\n")).not.toContain(TOKEN);
	return { text: shown.lines.join("\n"), exitCode: process.exitCode };
}

const deliver = (url: string) =>
	new Promise((resolve, reject) => {
		get(url, (answer) => resolve(answer.resume().statusCode)).on("error", reject);
	});

describe("accepting a Team invitation link in the terminal", () => {
	it("shows the device and a private browser link, then waits for an admin", async () => {
		answers.status = [NEEDED, NEEDED, WAITING];
		answers["sign-ins"] = [{ sign_in_id: "sign-in-a" }];
		const { text, exitCode } = await accept();
		expect(text).toMatch(
			/Coordinator: coordinator\.example\.test\nDevice name: .+\nDevice key: SHA256:/u,
		);
		expect(text).toContain("Only continue there if both match.");
		expect(text).toContain(`${COORDINATOR}/auth/person-invitations/start?attempt_id=sign-in-a&`);
		expect(text).toContain("Waiting for approval");
		expect(text).toContain("Run this command again");
		expect(exitCode).toBeUndefined();
		// The next run asks nothing and needs no sign-in.
		shown.confirm.mockClear();
		const again = await accept();
		expect(again.text).not.toContain("/auth/");
		expect(shown.confirm).not.toHaveBeenCalled();
	});

	it.each([
		["another account", WRONG, "Use the account you were invited with."],
		["an invitation that ended", { http: 404, error: "invitation_unavailable" }, "can’t be used"],
	])("says what to do after %s", async (_name, answer, expected) => {
		answers.status = [NEEDED, answer];
		answers["sign-ins"] = [{ sign_in_id: "sign-in-a" }];
		const { text, exitCode } = await accept();
		expect(text).toContain(expected);
		expect(exitCode).toBe(1);
	});

	it("tries a link again that the coordinator refused before", async () => {
		answers.status = [{ http: 404, error: "invitation_unavailable" }];
		expect((await accept()).text).toContain("can’t be used");
		shown.confirm.mockClear();
		answers.status = [WAITING];
		const { text, exitCode } = await accept();
		expect(text).toContain("Waiting for approval");
		expect(shown.confirm).not.toHaveBeenCalled();
		expect(exitCode).toBeUndefined();
	});

	it("waits for the new sign-in after one with the wrong account", async () => {
		answers.status = [WRONG, NEEDED, NEEDED, WAITING];
		answers["sign-ins"] = [{ sign_in_id: "sign-in-a" }];
		const { text, exitCode } = await accept();
		expect(text).toContain("Waiting for approval");
		expect(exitCode).toBeUndefined();
	});

	it("joins after the approval, and names the Team then", async () => {
		answers.status = [APPROVED];
		answers["join-sign-ins"] = [{ attempt_id: ATTEMPT, expires_at_ms: Date.now() + 60_000 }];
		answers.joins = [{ result: "joined", team_name: "Design", access: "all" }];
		const running = accept();
		await vi.waitFor(() => expect(shown.lines.join("")).toContain("/auth/link/start?"));
		answers.status = [JOINED];
		const redirect = sent.find(([name]) => name === "join-sign-ins")?.[1].loopback_redirect;
		const completion = Buffer.alloc(32, 9).toString("base64url");
		await deliver(`${redirect}?${new URLSearchParams({ attempt_id: ATTEMPT, completion })}`);
		const { text, exitCode } = await running;
		expect(text).toContain("You joined Design");
		expect(text).toContain("restart it to start syncing");
		expect(text).not.toMatch(/identity-a|group-a/u);
		expect(exitCode).toBeUndefined();
		expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toMatchObject({
			actor_id: "identity-a",
			sync_coordinator_group: "group-a",
		});
	});

	it("says what accepting turns off for good, and contacts nobody after a no", async () => {
		shown.confirm.mockResolvedValue(false);
		expect(await accept()).toEqual({ text: "Invitation not accepted.", exitCode: 1 });
		const { message } = shown.confirm.mock.calls[0]?.[0] ?? {};
		expect(message).toContain("even if nobody approves you");
		expect(sent).toEqual([]);
	});

	it("replaces an open invitation only when the person agrees", async () => {
		answers.status = [WAITING];
		await accept();
		shown.confirm.mockClear().mockResolvedValue(false);
		sent = [];
		const other = `${COORDINATOR}/person-invitations/v1#${"u".repeat(43)}`;
		expect(await accept({}, other)).toEqual({ text: "Invitation not accepted.", exitCode: 1 });
		expect(sent).toEqual([]);
		shown.confirm.mockResolvedValue(true);
		expect((await accept({}, other)).text).toContain("Waiting for approval");
	});

	it("says why it stopped when the coordinator can't be reached", async () => {
		const { text, exitCode } = await accept();
		expect(text).toContain("codemem couldn’t reach the coordinator.");
		expect(exitCode).toBe(1);
	});

	it("explains another coordinator without contacting it", async () => {
		const { text, exitCode } = await accept({}, LINK.replace("coordinator.", "other."));
		expect(text).toContain("It may already use another coordinator");
		expect(exitCode).toBe(1);
		expect(sent).toEqual([]);
	});

	it("needs a terminal and refuses options of the older codes", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		expect((await accept({ json: true })).exitCode).toBe(2);
		expect(JSON.parse(String(log.mock.calls[0]?.[0])).error).toBe("interactive_flow_only");
		expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
		const refused = await accept({ deviceName: "Laptop" });
		expect(refused.text).toContain("Invitation links don't use");
		process.stdin.isTTY = false;
		expect((await accept()).exitCode).toBe(2);
		expect(sent).toEqual([]);
	});

	it("isn't reachable while links are off", async () => {
		const args = ["invitation", "accept", LINK, "--db-path", join(dir, "mem.sqlite")];
		await buildCoordinatorCommand().parseAsync(args, { from: "user" });
		expect(process.exitCode).toBe(1);
		expect(shown.lines.join("")).not.toContain("Device key");
		expect(sent).toEqual([]);
	});
});
