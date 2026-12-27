import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDeviceQuestions, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordFirstAuthorKey } from "../../../core/src/memory-author-keys.js";
import { assign, pair } from "../../../core/src/memory-author-test-fixtures.js";
import { testSigner } from "../../../core/src/relay-server-test-fixtures.js";
import { syncCommand } from "./sync.js";

let dir: string;
let logged: string[];

const pathOf = (name: string) => join(dir, `${name}.sqlite`);

function withStore<T>(name: string, run: (store: MemoryStore) => T): T {
	const store = new MemoryStore(pathOf(name));
	try {
		return run(store);
	} finally {
		store.close();
	}
}

const questions = (name: string) =>
	withStore(name, (store) => listDeviceQuestions(store.db, store.actorId));
const openKinds = (name: string) => questions(name).map(({ kind }) => kind);
const paired = (name: string) =>
	withStore(name, ({ db }) => db.prepare("SELECT peer_device_id FROM sync_peers").pluck().all());

function fill(name: string): void {
	withStore(name, (store) => {
		store.db
			.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
				VALUES (?, 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`)
			.run(store.actorId);
		pair(store, "laptop", testSigner(3).publicKey);
		assign(store, "laptop");
	});
}

function changeKey(name: string): void {
	withStore(name, (store) => {
		store.db.transaction(() => recordFirstAuthorKey(store.db, "laptop"))();
		pair(store, "laptop", testSigner(4).publicKey);
	});
}

/** Runs `sync peers <command>` with its options after the command, or right after `peers`. */
async function runPeers(position: string, command: string, args: string[], options: string[]) {
	const words =
		position === "after" ? [command, ...args, ...options] : [...options, command, ...args];
	await syncCommand.parseAsync(["peers", ...words], { from: "user" });
	return JSON.parse(logged.join("\n"));
}

const named = () => ["--db-path", pathOf("named"), "--json"];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-peers-options-"));
	writeFileSync(join(dir, "config.json"), JSON.stringify({ sync_enabled: true }));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	vi.stubEnv("CODEMEM_DEVICE_ID", "desktop");
	vi.stubEnv("CODEMEM_DB", pathOf("default"));
	for (const name of ["default", "named"]) fill(name);
	logged = [];
	vi.spyOn(console, "log").mockImplementation((line) => {
		logged.push(String(line));
	});
	process.exitCode = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = undefined;
	rmSync(dir, { recursive: true, force: true });
});

describe.each(["after", "before"])("--db-path and --json written %s the subcommand", (position) => {
	it("unpairs in the named database only", async () => {
		const answer = await runPeers(position, "remove", ["laptop"], named());
		expect(answer).toMatchObject({ ok: true, peer_device_id: "laptop" });
		expect(paired("named")).toEqual([]);
		expect(paired("default")).toEqual(["laptop"]);
	});

	it.each([
		["confirm", "confirm_own_device"],
		["approve-key", "approve_key"],
	] as const)("%s answers in the named database only", async (command, kind) => {
		if (kind === "approve_key") for (const name of ["default", "named"]) changeKey(name);
		const question = questions("named").find((one) => one.kind === kind);
		const { fingerprint = "", revision = "" } = question ?? {};
		const agreed = ["laptop", "--key", fingerprint, "--revision", revision];
		const answer = await runPeers(position, command, agreed, named());
		expect(answer).toMatchObject({ peer_device_id: "laptop" });
		expect(openKinds("named")).not.toContain(kind);
		expect(openKinds("default")).toContain(kind);
	});
});

it("uses the database written after the subcommand when both are named", async () => {
	await syncCommand.parseAsync(
		["peers", "--db-path", pathOf("default"), "remove", "laptop", "--db-path", pathOf("named")],
		{ from: "user" },
	);
	expect(paired("named")).toEqual([]);
	expect(paired("default")).toEqual(["laptop"]);
});
