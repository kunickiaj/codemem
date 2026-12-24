/* With only an older install's store, the Viewer reports the default path that plugins expect, and
 * commands find the store where it is. They must still recognize it as the same store. Every path
 * here is in the temporary home that the test setup gives this process. */
import { existsSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildViewerIdentityTarget,
	DEFAULT_DB_PATH,
	MemoryStore,
	PROMPT_TRANSPORT_PROTOCOL_RANGE,
	reportedDbPath,
} from "@codemem/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { preflightRetry } from "./capture-recovery-http.js";
import { runClaudeFileContextTransport } from "./claude-hook-file-context-transport.js";
import { buildCodexHookInjection } from "./codex-hook-inject.js";
import { buildPiHookInjection } from "./pi-hook-inject.js";
import {
	buildMaintenanceWorkerArgs,
	commandHasExactDbPath,
	runServeInvocation,
	stopExistingViewer,
} from "./serve.js";
import {
	type ResolvedServeInvocation,
	resolveStartServeInvocation,
	resolveStopRestartInvocation,
} from "./serve-invocation.js";

const OLDER = join(homedir(), ".codemem.sqlite");
const ATTEMPT = "018f2db4-f9d3-7a22-8d18-000000000001";
/** The Viewer that serves the older store. It has no ingest to offer. */
const request: typeof fetch = async (input) => {
	const profile = {
		service: "codemem-viewer",
		protocol_version: PROMPT_TRANSPORT_PROTOCOL_RANGE.protocolVersion,
		min_supported_protocol_version: PROMPT_TRANSPORT_PROTOCOL_RANGE.minSupportedProtocolVersion,
		db_path: DEFAULT_DB_PATH,
		identity_target: buildViewerIdentityTarget(),
	};
	const pack = { pack_text: "Rotate the signing key", metrics: { total_items: 1 } };
	return Response.json(String(input).endsWith("/api/prompt-pack-profile") ? profile : pack);
};

function removeOlderStore(): void {
	if (!OLDER.startsWith(tmpdir()) || existsSync(DEFAULT_DB_PATH))
		throw new Error(`${homedir()} is not this test process's own empty home`);
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${OLDER}${suffix}`, { force: true });
}

beforeAll(() => {
	removeOlderStore();
	new MemoryStore(OLDER).close();
});
afterAll(removeOlderStore);

beforeEach(() => {
	vi.stubEnv("CODEMEM_DB", undefined);
	vi.stubEnv("CODEMEM_CODEX_LOCAL_PACK_ONLY", undefined);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

const hook = {
	hook_event_name: "UserPromptSubmit",
	session_id: "s",
	cwd: "/work/api",
	project: "api",
	prompt: "rotate the signing key",
};
const deps = () => ({
	fetchImpl: request,
	buildLocalPack: async () => {
		throw new Error("the Viewer was not used");
	},
});

it("gives the hooks what the Viewer returns", async () => {
	const codex = await buildCodexHookInjection(hook, {}, deps());
	expect(JSON.stringify(codex)).toContain("Rotate the signing key");
	expect(await buildPiHookInjection(hook, {}, deps())).toContain("Rotate the signing key");
});

it("accepts a file context request for the path that the plugin expects", () => {
	const skip = {
		action: "skip",
		reason: "stat_failed",
		attempt_id: ATTEMPT,
		request_id: `claude-file-context/cli/${ATTEMPT}`,
		source_session_id: "s",
		ledger_enabled: false,
		identity_target: buildViewerIdentityTarget(),
	};
	expect(runClaudeFileContextTransport({ ...skip, db_path: DEFAULT_DB_PATH }, {})).toMatchObject({
		ok: true,
	});
	expect(() => runClaudeFileContextTransport({ ...skip, db_path: "/other.sqlite" }, {})).toThrow(
		"file-context target mismatch",
	);
});

it("lets a capture be sent again to either path", async () => {
	const retry = (db_path: string) =>
		preflightRetry(
			"http://127.0.0.1:38888",
			{ db_path, identity_target: buildViewerIdentityTarget() },
			request,
		);
	await expect(retry(DEFAULT_DB_PATH)).rejects.toThrow("advertise available ingest");
	await expect(retry(OLDER)).rejects.toThrow("advertise available ingest");
	await expect(retry("/other.sqlite")).rejects.toThrow("does not serve the selected database");
});

it("starts a background Viewer that reports the same path, and a worker that a stop recognizes", async () => {
	const startViewer = vi.fn(async () => {});
	const invocation = resolveStartServeInvocation({ host: "127.0.0.1", port: "38904" });
	await runServeInvocation(invocation, {
		nativeRuntimeAllowsServeStart: async () => true,
		stopExistingViewer,
		startViewer,
	});
	expect(startViewer).toHaveBeenCalledWith({ ...invocation, dbPath: DEFAULT_DB_PATH });

	const worker = buildMaintenanceWorkerArgs("cli.js", { ...invocation, dbPath: DEFAULT_DB_PATH });
	expect(commandHasExactDbPath(worker.join(" "), OLDER)).toBe(true);
});

describe.each<[string, (dbPath?: string) => ResolvedServeInvocation]>([
	["start", (dbPath) => resolveStartServeInvocation({ host: "127.0.0.1", port: "38904", dbPath })],
	[
		"restart",
		(dbPath) =>
			resolveStopRestartInvocation("restart", { host: "127.0.0.1", port: "38904", dbPath }),
	],
])("the path that a Viewer reports after a %s", (_mode, resolveInvocation) => {
	it.each([
		["the older path", OLDER, undefined, OLDER],
		["the older path from the home directory", "~/.codemem.sqlite", undefined, OLDER],
		["the default path", DEFAULT_DB_PATH, undefined, DEFAULT_DB_PATH],
		["the default path over CODEMEM_DB", DEFAULT_DB_PATH, OLDER, DEFAULT_DB_PATH],
		["the older path over CODEMEM_DB", OLDER, DEFAULT_DB_PATH, OLDER],
		["no path", undefined, undefined, DEFAULT_DB_PATH],
		["no path but CODEMEM_DB", undefined, OLDER, OLDER],
	])("is the requested one for %s", async (_name, dbPath, environment, reported) => {
		vi.stubEnv("CODEMEM_DB", environment);
		const startViewer = vi.fn(async (_invocation: ResolvedServeInvocation) => {});

		await runServeInvocation(resolveInvocation(dbPath), {
			nativeRuntimeAllowsServeStart: async () => true,
			stopExistingViewer,
			startViewer,
		});

		const started = startViewer.mock.calls[0]?.[0].dbPath;
		expect(started).toBe(reported);
		// The started Viewer keeps its path in CODEMEM_DB, and opens the store where it is.
		vi.stubEnv("CODEMEM_DB", started ?? undefined);
		expect(reportedDbPath(OLDER)).toBe(reported);
	});
});
