import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect as connectDb,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	initTestSchema,
	MemoryStore,
	updatePeerAddresses,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncCommand } from "./sync.js";

let dir = "";
let configPath = "";
let exitCode: typeof process.exitCode;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-sync-connect-url-"));
	configPath = join(dir, "config.json");
	exitCode = process.exitCode;
	process.exitCode = undefined;
});

afterEach(() => {
	process.exitCode = exitCode;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

/** Runs `sync connect <url>` and returns what it printed. */
async function connect(url: string, ...extra: string[]) {
	const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const command = syncCommand.commands.find((candidate) => candidate.name() === "connect");
	if (!command) throw new Error("sync connect command missing");
	for (const option of command.options) {
		command.setOptionValueWithSource(option.attributeName(), undefined, "default");
	}
	await command.parseAsync(
		[url, "--config", configPath, "--db-path", join(dir, "mem.sqlite"), ...extra],
		{ from: "user" },
	);
	return written.mock.calls.map(([chunk]) => String(chunk)).join("");
}

const savedUrl = () =>
	existsSync(configPath)
		? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>).sync_coordinator_url
		: undefined;

it.each([
	["http://coordinator.example.test", "The coordinator URL must use https://."],
	["coordinator.example.test", "The coordinator URL must start with https://."],
])("refuses %s and saves nothing", async (url, message) => {
	const printed = await connect(url);

	expect(printed).toContain(message);
	expect(process.exitCode).toBe(1);
	expect(savedUrl()).toBeUndefined();
});

it.each(["https://coordinator.example.test", "http://127.0.0.1:7347"])("saves %s", async (url) => {
	await connect(url);

	expect(process.exitCode).toBeUndefined();
	expect(savedUrl()).toBe(url);
});

it("saves a plain-http coordinator on another host once the switch is on", async () => {
	vi.stubEnv("CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP", "1");

	await connect("http://coordinator.example.test");

	expect(process.exitCode).toBeUndefined();
	expect(savedUrl()).toBe("http://coordinator.example.test");
});

const LAPTOP_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILaptopFixtureKeyNotARealKey00000000000000";

/** A store paired with laptop that wrote one shared memory in the docs Project. */
function pairWithLaptop() {
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	const db = connectDb(join(dir, "mem.sqlite"));
	initTestSchema(db);
	ensureDeviceIdentity(db, { keysDir: join(dir, "keys") });
	db.close();
	const store = new MemoryStore(join(dir, "mem.sqlite"));
	try {
		updatePeerAddresses(store.db, "laptop-id", ["127.0.0.1:7337"], {
			pinnedFingerprint: fingerprintPublicKey(LAPTOP_KEY),
			publicKey: LAPTOP_KEY,
			replaceTrust: true,
		});
		store.db
			.prepare("UPDATE sync_peers SET name = 'laptop' WHERE peer_device_id = 'laptop-id'")
			.run();
		const session = store.startSession({ cwd: dir, project: "docs" });
		store.remember(session, "discovery", "Docs note", "Docs body", 0.5, [], {
			visibility: "shared",
		});
	} finally {
		store.close();
	}
}

it("refuses without a terminal when paired devices would stop receiving memories", async () => {
	// Arrange
	pairWithLaptop();
	const isTTY = process.stdin.isTTY;
	process.stdin.isTTY = false;

	try {
		// Act
		const printed = await connect("https://coordinator.example.test");

		// Assert
		expect(printed).toContain("- laptop: 1 memory (docs: 1)");
		expect(printed).toContain("--confirm-coordinator-join");
		expect(process.exitCode).toBe(1);
		expect(savedUrl()).toBeUndefined();
	} finally {
		process.stdin.isTTY = isTTY;
	}
});

it("connects with the confirmation flag when paired devices would stop receiving memories", async () => {
	pairWithLaptop();

	await connect("https://coordinator.example.test", "--confirm-coordinator-join");

	expect(process.exitCode).toBeUndefined();
	expect(savedUrl()).toBe("https://coordinator.example.test");
});

it("counts connecting to the saved address as the user's choice of an invitation's address", async () => {
	const url = "https://coordinator.example.test";
	writeFileSync(
		configPath,
		JSON.stringify({ sync_coordinator_url: url, sync_coordinator_url_from_invitation: url }),
	);

	await connect(url);

	expect(process.exitCode).toBeUndefined();
	expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ sync_coordinator_url: url });
});
