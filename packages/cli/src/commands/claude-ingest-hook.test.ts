import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsyncFailure = vi.hoisted(() => ({ after: -1 }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
		fsyncSync(fd: number) {
			if (fsyncFailure.after === 0) throw new Error("fixture sync failure");
			if (fsyncFailure.after > 0) fsyncFailure.after -= 1;
			fs.fsyncSync(fd);
		},
	};
});

const ingestHook = await import(
	new URL("../../../../plugins/claude/scripts/ingest-hook.mjs", import.meta.url).href
);

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

let root: string;
let env: Record<string, string>;
let payload: Record<string, unknown>;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "codemem-claude-ingest-hook-"));
	env = {
		HOME: root,
		CODEMEM_DB: join(root, "mem.sqlite"),
		CODEMEM_PROJECT: "codemem",
		CODEMEM_CLAUDE_HOOK_CONTEXT_DIR: join(root, "state"),
		CODEMEM_VIEWER_HOST: "127.0.0.1",
		CODEMEM_VIEWER_PORT: "38888",
	};
	payload = {
		hook_event_name: "UserPromptSubmit",
		session_id: "claude-session",
		prompt: "check the fixture",
		cwd: root,
		timestamp: "2026-08-16T00:00:00.000Z",
	};
});

afterEach(() => {
	fsyncFailure.after = -1;
	vi.unstubAllGlobals();
	rmSync(root, { recursive: true, force: true });
});

describe("Claude ingest HTTP acknowledgements", () => {
	// A durable HTTP acknowledgement must not launch another ingest process.
	it.each([
		{ status: 202, body: { accepted: 1, queued: 1 } },
		{ status: 202, body: { accepted: 0, queued: 0 } },
		{ status: 200, body: { inserted: 1, skipped: 0 } },
		{ status: 200, body: { inserted: 0, skipped: 1 } },
	])("does not launch CLI fallback after HTTP $status $body", async ({ status, body }) => {
		// Arrange
		const fetchImpl = vi.fn(async () => jsonResponse(body, status));
		vi.stubGlobal("fetch", fetchImpl);
		const runFallback = vi.fn(() => true);

		// Act
		const result = await ingestHook.runClaudeIngestHook({
			env,
			readInput: async () => JSON.stringify(payload),
			runFallback,
			now: () => 0,
		});

		// Assert
		expect(result).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(runFallback).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "null", body: null },
		{ label: "array", body: [] },
		{ label: "primitive", body: true },
		{ label: "empty object", body: {} },
		{ label: "missing queued", body: { accepted: 1 } },
		{ label: "missing accepted", body: { queued: 1 } },
		{ label: "boolean accepted", body: { accepted: true, queued: 1 } },
		{ label: "string queued", body: { accepted: 1, queued: "1" } },
		{ label: "missing skipped", body: { inserted: 1 } },
		{ label: "missing inserted", body: { skipped: 1 } },
		{ label: "string inserted", body: { inserted: "1", skipped: 0 } },
		{ label: "boolean skipped", body: { inserted: 1, skipped: false } },
		{ label: "mixed shapes", body: { accepted: 1, skipped: 0 } },
		{ label: "malformed JSON", malformed: true },
		{ label: "HTTP failure with valid counts", body: { accepted: 1, queued: 1 }, status: 503 },
		{ label: "network failure", networkFailure: true },
	])("uses CLI fallback for $label", async ({ body, status, malformed, networkFailure }) => {
		// Arrange
		const fetchImpl = vi.fn(async () => {
			if (networkFailure) throw new Error("fixture connection failure");
			if (malformed) return new Response("{", { status: 202 });
			return jsonResponse(body, status ?? 202);
		});
		vi.stubGlobal("fetch", fetchImpl);
		const runFallback = vi.fn(() => true);

		// Act
		const result = await ingestHook.runClaudeIngestHook({
			env,
			readInput: async () => JSON.stringify(payload),
			runFallback,
			now: () => 0,
		});

		// Assert
		expect(result).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(runFallback).toHaveBeenCalledExactlyOnceWith(
			"codemem",
			["enqueue-raw-event", "--db-path", join(root, "mem.sqlite")],
			expect.any(String),
			undefined,
		);
	});
});

describe("Claude ingest SessionEnd acknowledgements", () => {
	it.each([
		{ label: "queued", status: 202, body: { accepted: 1, queued: 1 } },
		{ label: "legacy", status: 200, body: { inserted: 1, skipped: 0 } },
	])("does not retry an accepted $label SessionEnd response", async ({ status, body }) => {
		// Arrange
		const fetchImpl = vi.fn(async (_input: string | URL, _init?: RequestInit) =>
			jsonResponse(body, status),
		);
		vi.stubGlobal("fetch", fetchImpl);
		const runFallback = vi.fn(() => true);

		// Act
		const result = await ingestHook.runClaudeIngestHook({
			env,
			readInput: async () => JSON.stringify({ ...payload, hook_event_name: "SessionEnd" }),
			runFallback,
			now: () => 0,
		});

		// Assert
		expect(result).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
			headers: { "X-Codemem-Boundary-Flush": "1" },
		});
		expect(runFallback).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "accepted", body: { accepted: 1, queued: 1 }, fallbackCalls: 0 },
		{ label: "invalid", body: { accepted: true, queued: 1 }, fallbackCalls: 1 },
	])("handles a $label enqueue-only SessionEnd retry", async ({ body, fallbackCalls }) => {
		// Arrange
		const fetchImpl = vi.fn(async (_input: string | URL, _init?: RequestInit) =>
			jsonResponse(body, 202),
		);
		fetchImpl.mockImplementationOnce(async () => {
			throw new Error("fixture boundary timeout");
		});
		vi.stubGlobal("fetch", fetchImpl);
		const runFallback = vi.fn(() => true);

		// Act
		const result = await ingestHook.runClaudeIngestHook({
			env,
			readInput: async () => JSON.stringify({ ...payload, hook_event_name: "SessionEnd" }),
			runFallback,
			now: () => 0,
		});

		// Assert
		expect(result).toBe(0);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		const firstRequest = fetchImpl.mock.calls[0]?.[1];
		const retryRequest = fetchImpl.mock.calls[1]?.[1];
		expect(new Headers(firstRequest?.headers).get("X-Codemem-Boundary-Flush")).toBe("1");
		expect(new Headers(retryRequest?.headers).has("X-Codemem-Boundary-Flush")).toBe(false);
		expect(retryRequest?.body).toBe(firstRequest?.body);
		expect(runFallback).toHaveBeenCalledTimes(fallbackCalls);
	});
});

describe("Claude capture during a Viewer outage", () => {
	it("clears the saved event only after the CLI acknowledges the payload's database", async () => {
		const spool = join(root, ".codemem", "claude-raw-event-spool");
		const runFallback = vi.fn(
			(_command: string, _args: string[]) => readdirSync(spool).length === 1,
		);
		const result = await ingestHook.runClaudeIngestHook({
			env: { ...env, CODEMEM_DB: "relative.sqlite" },
			readInput: async () => JSON.stringify(payload),
			postEnvelope: async () => false,
			runFallback,
		});
		expect(result).toBe(0);
		expect(runFallback.mock.calls).toEqual([
			[
				"codemem",
				["enqueue-raw-event", "--db-path", join(root, "relative.sqlite")],
				expect.any(String),
				undefined,
			],
		]);
		expect(readdirSync(spool)).toEqual([]);
	});

	it.each([0, 1])("reports failed retention if spool sync %d fails", async (beforeFailure) => {
		fsyncFailure.after = beforeFailure;
		const result = await ingestHook.runClaudeIngestHook({
			env,
			readInput: async () => JSON.stringify(payload),
			postEnvelope: async () => false,
			runFallback: () => false,
		});
		expect(result).toBe(1);
	});

	it("retains failed events without trying npx and drains after durable acknowledgment", async () => {
		const spool = join(root, ".codemem", "claude-raw-event-spool");
		const runFallback = vi.fn((_command: string) => false);
		const postEnvelope = vi.fn<(_body: string) => Promise<boolean | "rejected">>(async () => false);
		const run = (prompt: string, hookEnv = env) =>
			ingestHook.runClaudeIngestHook({
				env: hookEnv,
				readInput: async () => JSON.stringify({ ...payload, prompt }),
				now: () => 0,
				runFallback,
				postEnvelope,
			});

		expect(await run("first <private>fixture-private-text</private>")).toBe(0);
		expect(await run("second")).toBe(0);
		expect(runFallback.mock.calls.map(([command]) => command)).toEqual(["codemem", "codemem"]);
		const retained = readdirSync(spool);
		expect(retained).toHaveLength(2);
		for (const name of retained) expect(statSync(join(spool, name)).mode & 0o777).toBe(0o600);
		const originalBodies = retained.map((name) => readFileSync(join(spool, name), "utf8"));
		expect(originalBodies.join("\n")).not.toContain("fixture-private-text");
		expect(originalBodies.toSorted()).toEqual(
			postEnvelope.mock.calls.map(([body]) => body).toSorted(),
		);

		postEnvelope.mockClear().mockResolvedValue(true);
		expect(await run("other target", { ...env, CODEMEM_DB: join(root, "other.sqlite") })).toBe(0);
		expect(postEnvelope).toHaveBeenCalledTimes(1);
		expect(readdirSync(spool)).toEqual(retained);

		postEnvelope.mockClear().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		expect(await run("failed retry")).toBe(0);
		expect(readdirSync(spool)).toEqual(retained);

		postEnvelope.mockClear();
		expect(await run("Viewer recovered")).toBe(0);
		expect(postEnvelope).toHaveBeenCalledTimes(2);
		expect(originalBodies).toContain(postEnvelope.mock.calls[1]?.[0]);
		expect(readdirSync(spool)).toHaveLength(1);

		postEnvelope.mockResolvedValueOnce(true).mockResolvedValueOnce("rejected");
		expect(await run("Viewer rejected old event")).toBe(0);
		expect(readdirSync(spool)).toEqual([expect.stringMatching(/^rejected-/)]);
		postEnvelope.mockClear();
		expect(await run("do not retry rejected event")).toBe(0);
		expect(postEnvelope).toHaveBeenCalledTimes(1);
	});

	it("does not add files when the spool is full", async () => {
		const spool = join(root, ".codemem", "claude-raw-event-spool");
		mkdirSync(spool, { recursive: true, mode: 0o700 });
		for (let index = 0; index < 256; index += 1) writeFileSync(join(spool, `pending-${index}`), "");
		const result = await ingestHook.runClaudeIngestHook({
			env,
			readInput: async () => JSON.stringify(payload),
			postEnvelope: async () => false,
			runFallback: () => false,
		});
		expect(result).toBe(1);
		expect(readdirSync(spool)).toHaveLength(256);
	});
});
