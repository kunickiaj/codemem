/* The prompt hooks record which memories they gave out when no Viewer answers. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildClaudeHookInjection } from "./claude-hook-inject.js";
import { buildCodexHookInjection } from "./codex-hook-inject.js";
import { recordWaitMs } from "./hook-pack.js";
import { buildPiHookInjection } from "./pi-hook-inject.js";

const HOOKS = {
	claude: buildClaudeHookInjection,
	codex: buildCodexHookInjection,
	pi: buildPiHookInjection,
};
const NAMES = ["claude", "codex", "pi"] as const;
const TITLE = "Gateway decision";

let dir: string;
let dbPath: string;
let memoryId: number;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-hook-pack-"));
	dbPath = join(dir, "mem.sqlite");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	vi.stubEnv("CODEMEM_PLUGIN_LOG_PATH", join(dir, "plugin.log"));
	vi.stubEnv("CODEMEM_CLAUDE_HOOK_CONTEXT_DIR", join(dir, "claude"));
	withStore((store) => {
		const session = store.startSession({ cwd: dir, project: "atlas" });
		memoryId = store.remember(session, "decision", TITLE, "Use port 7443");
	});
});

afterEach(async () => {
	// The hooks log once their output is written.
	await new Promise(setImmediate);
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

function withStore(work: (store: MemoryStore) => void): void {
	const store = new MemoryStore(dbPath);
	work(store);
	store.close();
}

async function prompt(name: (typeof NAMES)[number], text = "gateway"): Promise<string> {
	const payload = {
		hook_event_name: "UserPromptSubmit",
		prompt: text,
		project: "atlas",
		[name === "pi" ? "sessionId" : "session_id"]: "conversation",
	};
	const fetchImpl = vi.fn().mockRejectedValue(new Error("no Viewer"));
	return JSON.stringify(await HOOKS[name](payload, { db: dbPath }, { fetchImpl } as never));
}

function recorded(): unknown[] {
	const db = connect(dbPath);
	try {
		return db
			.prepare(`SELECT source, stream_id, source_session_id, memory_id FROM retrieval_attempts
				LEFT JOIN retrieval_exposures USING (attempt_id)`)
			.all();
	} finally {
		db.close();
	}
}

it.each(NAMES)(
	"records the memories of a pack with its conversation in the %s hook",
	async (name) => {
		expect(await prompt(name)).toContain(TITLE);
		expect(recorded()).toEqual([
			{
				source: name,
				stream_id: "conversation",
				source_session_id: "conversation",
				memory_id: memoryId,
			},
		]);
	},
);

it.each(NAMES)("records nothing for a pack without a memory in the %s hook", async (name) => {
	withStore((store) => store.forget(memoryId));
	expect(await prompt(name)).not.toContain(TITLE);
	expect(recorded()).toEqual([]);
});

it.each(NAMES)(
	"gives the pack out of the %s hook in time when the database is busy",
	async (name) => {
		const other = connect(dbPath);
		const build = MemoryStore.prototype.buildMemoryPackWithTraceAsync;
		vi.spyOn(MemoryStore.prototype, "buildMemoryPackWithTraceAsync").mockImplementationOnce(
			async function (this: MemoryStore, ...args) {
				other.exec("BEGIN IMMEDIATE");
				return build.apply(this, args);
			},
		);
		try {
			expect(await prompt(name)).toContain(TITLE);
		} finally {
			other.exec("ROLLBACK");
			other.close();
			vi.restoreAllMocks();
		}
		expect(recorded()).toEqual([]);
		const log = join(dir, "plugin.log");
		const logged = existsSync(log) ? readFileSync(log, "utf8") : "";
		expect(logged).toContain(`${name} pack given out without a record: storage_unavailable`);
		for (const word of [TITLE, "7443", "conversation"]) expect(logged).not.toContain(word);
	},
);

it("waits for the record only as long as the plugin still waits for the pack", () => {
	expect(recordWaitMs(8_000, 1_000)).toBe(500);
	expect(recordWaitMs(1_500, 900)).toBe(300);
	expect(recordWaitMs(1_500, 1_400)).toBe(0);
	vi.stubEnv("CODEMEM_HOOK_DEADLINE_MS", String(Date.now() + 500));
	expect(recordWaitMs(8_000, 0)).toBeGreaterThan(100);
	expect(recordWaitMs(8_000, 0)).toBeLessThanOrEqual(200);
});

it.skipIf(process.platform === "win32").each([
	["claude", 8_000],
	["codex", 700],
] as const)("the %s plugin tells the command when it stops waiting", async (name, limit) => {
	const script = new URL(
		`../../../../plugins/${name}/scripts/user-prompt-hook.mjs`,
		import.meta.url,
	);
	const hook = await import(script.href);
	const seen = join(dir, "deadline");
	writeFileSync(
		join(dir, "codemem"),
		`#!/bin/sh\necho "$CODEMEM_HOOK_DEADLINE_MS" > "${seen}"\necho '{}'\n`,
		{
			mode: 0o700,
		},
	);
	const env = { HOME: dir, PATH: dir };
	const start = Date.now();
	if (name === "codex") hook.runCompatibilityFallback("{}", env, performance.now() + limit);
	else
		await hook.runClaudeUserPromptHook(
			JSON.stringify({ session_id: "conversation", prompt: "gateway", cwd: dir }),
			{
				env,
				fetchImpl: vi.fn().mockRejectedValue(new Error("no Viewer")),
				spawnIngestion() {},
				writeOutput() {},
			},
		);
	const deadline = Number(readFileSync(seen, "utf8"));
	expect(deadline).toBeGreaterThan(start + limit - 100);
	expect(deadline).toBeLessThanOrEqual(Date.now() + limit);
});
