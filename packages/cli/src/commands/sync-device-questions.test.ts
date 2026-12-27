import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { fingerprintPublicKey, listDeviceQuestions, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordFirstAuthorKey } from "../../../core/src/memory-author-keys.js";
import { assign, pair } from "../../../core/src/memory-author-test-fixtures.js";
import { testSigner } from "../../../core/src/relay-server-test-fixtures.js";
import { createStatusCommand } from "./status.js";
import { buildDeviceQuestionCommands } from "./sync-device-questions.js";
import { buildSyncPairCommand } from "./sync-pair.js";

vi.mock("@clack/prompts", async (original) => ({
	...(await original<typeof import("@clack/prompts")>()),
	confirm: vi.fn(async () => true),
	log: { success: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), message: vi.fn() },
}));

const authorCheck = vi.hoisted(() => ({ on: undefined as boolean | undefined }));
vi.mock("../../../core/src/memory-author-switch.js", async (original) => {
	const actual = await original<typeof import("../../../core/src/memory-author-switch.js")>();
	return {
		get MEMORY_AUTHOR_CHECK_ENABLED() {
			return authorCheck.on ?? actual.MEMORY_AUTHOR_CHECK_ENABLED;
		},
	};
});

const OLD = testSigner(3).publicKey;
const NEW = testSigner(4).publicKey;
const NAME = "Desk\u001b[2J laptop";
let dir: string;
let dbPath: string;
let logged: string[];

function withStore<T>(run: (store: MemoryStore) => T): T {
	const store = new MemoryStore(dbPath);
	try {
		return run(store);
	} finally {
		store.close();
	}
}

const open = () =>
	withStore((store) =>
		listDeviceQuestions(store.db, store.actorId).map(({ kind, deviceId }) => `${kind} ${deviceId}`),
	);
const shown = () =>
	Object.values(p.log)
		.flatMap((log) => vi.mocked(log).mock.calls.map(([text]) => String(text)))
		.join("\n");
const json = () => JSON.parse(logged.at(-1) ?? "null");

async function run(name: string, ...args: string[]) {
	const command = [...buildDeviceQuestionCommands(), buildSyncPairCommand()].find(
		(candidate) => candidate.name() === name,
	);
	if (!command) throw new Error(`${name} missing`);
	await command.parseAsync([...args, "--db-path", dbPath], { from: "user" });
}

async function listedRevision(command: string): Promise<string> {
	await run(command, "--json");
	return json().devices[0].revision;
}

function terminal(isTTY: boolean) {
	for (const stream of [process.stdin, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
}

function changeLaptopKey(store: MemoryStore) {
	store.db.transaction(() => recordFirstAuthorKey(store.db, "laptop"))();
	pair(store, "laptop", NEW);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-device-questions-"));
	dbPath = join(dir, "mem.sqlite");
	writeFileSync(join(dir, "config.json"), JSON.stringify({ sync_enabled: true }));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	vi.stubEnv("CODEMEM_DEVICE_ID", "desktop");
	withStore((store) => {
		store.db
			.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
				VALUES (?, 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`)
			.run(store.actorId);
		pair(store, "laptop", OLD);
		assign(store, "laptop");
		store.db.prepare("UPDATE sync_peers SET name = ?").run(NAME);
	});
	logged = [];
	vi.spyOn(console, "log").mockImplementation((line) => {
		logged.push(String(line));
	});
	vi.mocked(p.confirm).mockClear().mockResolvedValue(true);
	for (const log of Object.values(p.log)) vi.mocked(log).mockClear();
	process.exitCode = undefined;
	terminal(false);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	authorCheck.on = undefined;
	terminal(false);
	process.exitCode = undefined;
	rmSync(dir, { recursive: true, force: true });
});

describe("sync peers confirm", () => {
	it("lists the devices that wait, without letting a name control the terminal", async () => {
		await run("confirm");
		expect(shown()).toContain(fingerprintPublicKey(OLD));
		expect(shown()).toContain("Desk [2J laptop");
		expect(shown()).not.toContain("\u001b");
		expect(open()).toEqual(["confirm_own_device laptop"]);
	});

	it("lists a device that nothing assigns apart, and confirms it", async () => {
		withStore((store) => pair(store, "tablet", NEW));

		await run("confirm");

		const [asked, other] = vi.mocked(p.log.info).mock.calls.map(([text]) => String(text));
		expect(asked).toContain("laptop");
		expect(asked).not.toContain("tablet");
		expect(other).toContain("Confirm one only if you use it yourself:");
		expect(other).toContain(fingerprintPublicKey(NEW));
		terminal(true);
		await run("confirm", "tablet");
		expect(open()).toEqual(["confirm_own_device laptop"]);
		expect(shown()).toContain("run `codemem sync peers remove tablet`");
		expect(shown()).toContain("Answer on your other devices too.");
	});

	it("shows the key, asks, and stores the answer", async () => {
		terminal(true);
		await run("confirm", "laptop");
		expect(shown()).toContain(fingerprintPublicKey(OLD));
		expect(p.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
		expect(open()).toEqual([]);
	});

	it.each([false, Symbol("cancelled")])("stores nothing when the answer is %s", async (reply) => {
		terminal(true);
		vi.mocked(p.confirm).mockResolvedValue(reply as boolean);
		await run("confirm", "laptop");
		expect(open()).toEqual(["confirm_own_device laptop"]);
	});

	it("stores nothing when the key changes while the question is open", async () => {
		terminal(true);
		vi.mocked(p.confirm).mockImplementation(async () => {
			withStore((store) => pair(store, "laptop", NEW));
			return true;
		});
		await run("confirm", "laptop");
		expect(process.exitCode).toBe(1);
		expect(open()).toEqual(["confirm_own_device laptop"]);
	});

	it("doesn't ask without a terminal", async () => {
		await run("confirm", "laptop");
		expect(p.confirm).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
		expect(open()).toEqual(["confirm_own_device laptop"]);
	});

	it("needs the exact key and revision without a terminal", async () => {
		const [now, other] = [fingerprintPublicKey(OLD), fingerprintPublicKey(NEW)];
		const revision = await listedRevision("confirm");
		for (const [error, ...named] of [
			["key_required"],
			["key_required", "--key", now],
			["key_required", "--revision", revision],
			["key_mismatch", "--key", other, "--revision", revision],
			["device_changed", "--key", now, "--revision", "0".repeat(64)],
		] as string[][]) {
			await run("confirm", "laptop", "--json", ...named);
			expect(json().error).toBe(error);
		}
		expect(open()).toEqual(["confirm_own_device laptop"]);

		await run("confirm", "laptop", "--json", "--key", now, "--revision", revision);
		expect(json()).toMatchObject({ ok: true, peer_device_id: "laptop" });
		expect(open()).toEqual([]);
	});

	it("refuses the revision from before the device was paired again with the same key", async () => {
		const revision = await listedRevision("confirm");
		withStore((store) => {
			store.db.prepare("DELETE FROM sync_peers").run();
			pair(store, "laptop", OLD);
			store.db.prepare("UPDATE sync_peers SET name = ?").run(NAME);
		});
		const key = fingerprintPublicKey(OLD);
		await run("confirm", "laptop", "--json", "--key", key, "--revision", revision);
		expect(json().error).toBe("device_changed");
		expect(open()).toEqual(["confirm_own_device laptop"]);
	});

	it("refuses a device it has no question about, and a name that two devices have", async () => {
		await run("confirm", "tablet", "--json");
		expect(json().error).toBe("nothing_to_answer");
		withStore((store) => {
			pair(store, "phone", NEW);
			assign(store, "phone");
			store.db.prepare("UPDATE sync_peers SET name = 'Same'").run();
		});
		await run("confirm", "Same", "--json");
		expect(json().error).toBe("ambiguous_peer");
	});
});

describe("sync peers approve-key", () => {
	beforeEach(() => withStore(changeLaptopKey));

	it("shows the earlier and the new key, and leaves the device to be confirmed", async () => {
		terminal(true);
		await run("approve-key", "laptop");
		expect(shown()).toContain(`earlier key: ${fingerprintPublicKey(OLD)}`);
		expect(shown()).toContain(`new key:     ${fingerprintPublicKey(NEW)}`);
		expect(open()).toEqual(["confirm_own_device laptop"]);
	});

	it("refuses the revision from before the earlier key changed", async () => {
		const revision = await listedRevision("approve-key");
		withStore((store) => {
			store.db.prepare("UPDATE memory_author_keys SET fingerprint = 'SHA256:another'").run();
		});
		const key = fingerprintPublicKey(NEW);
		await run("approve-key", "laptop", "--json", "--key", key, "--revision", revision);
		expect(json().error).toBe("device_changed");
		expect(open()).toContain("approve_key laptop");
	});
});

describe("sync pair with a device that had another key", () => {
	const payload = JSON.stringify({
		device_id: "laptop",
		fingerprint: fingerprintPublicKey(NEW),
		public_key: NEW,
		addresses: ["127.0.0.1:1"],
	});
	beforeEach(() => withStore(changeLaptopKey));

	it("asks about the key after the pairing", async () => {
		terminal(true);
		await run("pair", "--accept", payload);
		expect(p.confirm).toHaveBeenCalledOnce();
		expect(open()).not.toContain("approve_key laptop");
	});

	it("doesn't let the device ID control the terminal", async () => {
		await run("pair", "--accept", payload.replace('"laptop"', '"lap\\u001b[2Jtop"'));
		expect(shown()).toContain("Paired with lap [2Jtop");
		expect(shown()).not.toContain("\u001b");
	});

	it("never approves it by itself, and says how to", async () => {
		await run("pair", "--accept", payload);
		expect(shown()).toContain("codemem sync peers approve-key");
		await run("pair", "--accept", payload, "--json");
		expect(json()).toEqual({ ok: true, peer_device_id: "laptop", needs_key_approval: true });
		expect(open()).toContain("approve_key laptop");
	});
});

describe("status", () => {
	async function attention(): Promise<string[]> {
		let output = "";
		const command = createStatusCommand({
			writeStdout: (text) => {
				output = text;
			},
			fetch: vi.fn(async () => {
				throw new Error("offline");
			}),
		});
		await command.parseAsync(["--db-path", dbPath, "--json"], { from: "user" });
		return JSON.parse(output).attention.map((item: { code: string }) => item.code);
	}

	it("asks while a question is open and sync is on", async () => {
		withStore(changeLaptopKey);
		expect(await attention()).toEqual(
			expect.arrayContaining(["device_key_changed", "own_device_unconfirmed"]),
		);
		writeFileSync(join(dir, "config.json"), JSON.stringify({ sync_enabled: false }));
		expect(await attention()).not.toContain("own_device_unconfirmed");
	});

	it("stops asking after the answer", async () => {
		terminal(true);
		await run("confirm", "laptop");
		const codes = await attention();
		expect(codes).not.toContain("own_device_unconfirmed");
		expect(codes).not.toContain("device_key_changed");
	});
});

describe("an answer makes sync read again what the laptop was refused", () => {
	const position = () =>
		withStore(({ db }) =>
			db.prepare("SELECT last_applied_cursor FROM replication_cursors_v2").pluck().all(),
		);
	/** The laptop's memories were read up to here, and one of them was refused. */
	function refused(store: MemoryStore) {
		store.db.exec(`INSERT INTO replication_cursors_v2(peer_device_id, scope_id, last_applied_cursor,
				updated_at) VALUES ('laptop', 'space', '2026|op', '2026-01-01');
			INSERT INTO refused_memory_text(peer_device_id, scope_id, entity_id, clock_rev, clock_updated_at,
				clock_device_id, reason, refused_at) VALUES ('laptop', 'space', '', 0, '', '', '', '2026-01-01')`);
	}
	const KINDS = [
		["confirm", OLD],
		["approve-key", NEW],
	] as const;

	it.each(KINDS)("given to %s in the terminal", async (command, key) => {
		authorCheck.on = true;
		withStore((store) => {
			if (key === NEW) changeLaptopKey(store);
			refused(store);
		});
		terminal(true);
		await run(command, "laptop");
		expect(position()).toEqual([null]);
	});

	it.each(KINDS)("given to %s with --json", async (command, key) => {
		authorCheck.on = true;
		withStore((store) => {
			if (key === NEW) changeLaptopKey(store);
			refused(store);
		});
		const agreed = [
			"--key",
			fingerprintPublicKey(key),
			"--revision",
			await listedRevision(command),
		];
		expect(position()).toEqual(["2026|op"]);
		await run(command, "laptop", ...agreed, "--json");
		expect(position()).toEqual([null]);
	});
});
