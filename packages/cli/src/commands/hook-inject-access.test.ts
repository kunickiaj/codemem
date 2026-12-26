/* A prompt hook gives no pack when access to one of its memories ends while the store closes. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { buildClaudeHookInjection } from "./claude-hook-inject.js";
import { buildCodexHookInjection } from "./codex-hook-inject.js";
import { buildPiHookInjection } from "./pi-hook-inject.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-hook-access-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PLUGIN_LOG_PATH", join(dir, "plugin.log"));
	fixture = await openDeniableStore(dir);
});

afterEach(async () => {
	// The hooks log once their output is written.
	await new Promise(setImmediate);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const HOOKS = {
	claude: buildClaudeHookInjection,
	codex: buildCodexHookInjection,
	pi: buildPiHookInjection,
};

it.each(["claude", "codex", "pi"] as const)("gives no pack from the %s hook", async (name) => {
	const { store, spaces, dbPath, deny } = fixture;
	const authorizedTitle = store.get(spaces.authorizedId)?.title ?? "";
	const inject = async () => {
		const payload = {
			hook_event_name: "UserPromptSubmit",
			prompt: spaces.query,
			session_id: "fixture-session",
			project: "mixed-domain-fixture",
		};
		const fetchImpl = vi.fn().mockRejectedValue(new Error("no Viewer"));
		return JSON.stringify(await HOOKS[name](payload, { db: dbPath }, { fetchImpl } as never));
	};
	expect(await inject()).toContain(spaces.unauthorizedTitle);

	const flush = MemoryStore.prototype.flushPendingVectorWrites;
	const waited = vi
		.spyOn(MemoryStore.prototype, "flushPendingVectorWrites")
		.mockImplementationOnce(async function (this: MemoryStore) {
			await flush.call(this);
			deny();
		});
	const result = await inject();
	expect(waited).toHaveBeenCalled();
	expect(result).not.toContain(spaces.unauthorizedTitle);
	expect(result).not.toContain(authorizedTitle);

	// The next prompt gets what is still readable.
	expect(await inject()).toContain(authorizedTitle);
});

it.each(["claude", "codex", "pi"] as const)(
	"logs a pack of the %s hook after its output",
	async (name) => {
		const log = join(dir, "plugin.log");
		const payload = {
			hook_event_name: "UserPromptSubmit",
			prompt: fixture.spaces.query,
			session_id: "fixture-session",
			project: "mixed-domain-fixture",
		};
		const fetchImpl = vi.fn().mockRejectedValue(new Error("no Viewer"));
		const result = await HOOKS[name](payload, { db: fixture.dbPath }, { fetchImpl } as never);
		const logged = () => existsSync(log) && readFileSync(log, "utf8").includes("inject.pack.ok");
		expect(logged()).toBe(false);
		expect(JSON.stringify(result)).toContain(fixture.spaces.unauthorizedTitle);
		await new Promise(setImmediate);
		expect(logged()).toBe(true);
	},
);
