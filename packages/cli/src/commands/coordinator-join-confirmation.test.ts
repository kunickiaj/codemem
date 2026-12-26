import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	encodeInvitePayload,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	initTestSchema,
	MemoryStore,
	updatePeerAddresses,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const prompts = vi.hoisted(() => ({ confirm: vi.fn(), write: vi.fn(), warn: vi.fn() }));
vi.mock("@clack/prompts", () => ({
	confirm: prompts.confirm,
	intro: prompts.write,
	outro: prompts.write,
	log: {
		info: prompts.write,
		message: prompts.write,
		success: prompts.write,
		error: prompts.write,
		warn: prompts.warn,
	},
}));

const WARNING =
	"Joining a coordinator permanently turns off syncing without a coordinator for this device's key";

let directory: string;
let fetchMock: ReturnType<typeof vi.fn>;
let isTTY: boolean | undefined;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-join-confirmation-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	fetchMock = vi.fn(async () => Response.json({ ok: true, status: "enrolled" }));
	vi.stubGlobal("fetch", fetchMock);
	isTTY = process.stdin.isTTY;
	process.exitCode = undefined;
});

afterEach(() => {
	if (existsSync(join(directory, "keys"))) chmodSync(join(directory, "keys"), 0o700);
	process.stdin.isTTY = isTTY as boolean;
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

function accept(...extra: string[]) {
	const invite = encodeInvitePayload({
		v: 1,
		kind: "coordinator_team_invite",
		coordinator_url: "https://coord.example.test",
		group_id: "team-a",
		policy: "auto_admit",
		token: "join-token",
		expires_at: "2099-01-01T00:00:00.000Z",
		team_name: "Team A",
	});
	const args = ["invitation", "accept", invite, "--db-path", join(directory, "mem.sqlite")];
	const flags = ["--keys-dir", join(directory, "keys"), ...extra];
	return buildCoordinatorCommand().parseAsync([...args, ...flags], { from: "user" });
}

it("refuses a JSON join without the confirmation flag and says how to confirm", async () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

	await accept("--json");

	expect(fetchMock).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	const output = JSON.parse(String(log.mock.calls[0]?.[0]));
	expect(output.message).toContain(WARNING);
	expect(output.message).toContain("--confirm-coordinator-join");
});

const LAPTOP_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILaptopFixtureKeyNotARealKey00000000000000";

/** A device paired with laptop that wrote one shared memory in the docs Project. */
function pairWithLaptop() {
	const db = connect(join(directory, "mem.sqlite"));
	initTestSchema(db);
	ensureDeviceIdentity(db, { keysDir: join(directory, "keys") });
	db.close();
	const store = new MemoryStore(join(directory, "mem.sqlite"));
	try {
		updatePeerAddresses(store.db, "laptop-id", ["127.0.0.1:7337"], {
			pinnedFingerprint: fingerprintPublicKey(LAPTOP_KEY),
			publicKey: LAPTOP_KEY,
			replaceTrust: true,
		});
		store.db
			.prepare("UPDATE sync_peers SET name = 'laptop' WHERE peer_device_id = 'laptop-id'")
			.run();
		const session = store.startSession({ cwd: directory, project: "docs" });
		store.remember(session, "discovery", "Docs note", "Docs body", 0.5, [], {
			visibility: "shared",
		});
	} finally {
		store.close();
	}
}

const LAPTOP_LOSS = [
	"After joining, these memories stay on this device and don't sync to these paired devices:",
	"- laptop: 1 memory (docs: 1)",
].join("\n");

it("lists in JSON the paired devices that stop receiving memories from this device", async () => {
	pairWithLaptop();
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

	await accept("--json");

	expect(fetchMock).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	const output = JSON.parse(String(log.mock.calls[0]?.[0]));
	expect(output.paired_devices).toEqual([
		{
			device_id: "laptop-id",
			name: "laptop",
			memories: 1,
			projects: [{ project: "docs", memories: 1 }],
		},
	]);
	expect(output.message).toContain(LAPTOP_LOSS);
});

it("shows the paired devices that stop receiving memories before asking in a terminal", async () => {
	pairWithLaptop();
	process.stdin.isTTY = true;
	prompts.warn.mockClear();
	prompts.confirm.mockReset().mockResolvedValue(false);

	await accept();

	expect(prompts.warn).toHaveBeenCalledWith(LAPTOP_LOSS);
	expect(prompts.warn.mock.invocationCallOrder[0]).toBeLessThan(
		prompts.confirm.mock.invocationCallOrder[0] ?? 0,
	);
	expect(fetchMock).not.toHaveBeenCalled();
});

it("joins with the confirmation flag", async () => {
	vi.spyOn(console, "log").mockImplementation(() => undefined);

	await accept("--json", "--confirm-coordinator-join");

	expect(fetchMock).toHaveBeenCalledOnce();
	expect(process.exitCode).toBeUndefined();
});

it.each([
	[true, 1],
	[false, 0],
])("asks in a terminal and joins only when confirmed (%s)", async (answer, joins) => {
	process.stdin.isTTY = true;
	prompts.confirm.mockResolvedValue(answer);

	await accept();

	expect(prompts.confirm).toHaveBeenCalledWith(
		expect.objectContaining({ message: expect.stringContaining(WARNING), initialValue: false }),
	);
	expect(fetchMock).toHaveBeenCalledTimes(joins);
});

it("says to unlock or repair the keychain when the join can't be recorded", async () => {
	const db = connect(join(directory, "mem.sqlite"));
	initTestSchema(db);
	ensureDeviceIdentity(db, { keysDir: join(directory, "keys") });
	db.close();
	chmodSync(join(directory, "keys"), 0o500);
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

	await accept("--json", "--confirm-coordinator-join");

	expect(fetchMock).not.toHaveBeenCalled();
	expect(JSON.parse(String(log.mock.calls[0]?.[0])).message).toBe(
		"codemem couldn't save this device's coordinator record. Unlock or repair the keychain, or make the codemem keys folder writable, then try again.",
	);
});
