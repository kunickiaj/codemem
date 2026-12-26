import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapPiEventPayload } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_PACK_TIMEOUT_MS } from "./client.js";
import type { PiExtensionConfig } from "./config.js";
import { defaultPiExtensionConfig } from "./config.js";
import codememPiExtension, {
	__setTestExecImpl,
	expectedToolNames,
	formatPiInjectionBlock,
	stableMessageEntryId,
} from "./index.js";
import { buildViewerIdentityTarget, resolveViewerDbPath } from "./viewer.js";

// Viewer startup bypasses __setTestExecImpl and calls spawn directly.
const { spawnMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(() => {
		throw new Error("subprocess disabled in extension tests");
	}),
}));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;

function createMockPi() {
	const handlers = new Map<string, Handler[]>();
	const tools: Array<{ name: string; execute: (...args: unknown[]) => unknown }> = [];
	const appended: Array<{ type: string; data: unknown }> = [];

	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(def: { name: string; execute: (...args: unknown[]) => unknown }) {
			tools.push(def);
		},
		appendEntry(customType: string, data?: unknown) {
			appended.push({ type: customType, data });
		},
	};

	return { pi, handlers, tools, appended };
}

function createMockCtx(
	overrides: {
		sessionId?: string;
		cwd?: string;
		entries?: unknown[];
		signal?: AbortSignal;
		/** When set, getLeafEntry returns this value (including null). */
		leafEntry?: { id?: string; type?: string } | null;
	} = {},
) {
	const sessionId = overrides.sessionId ?? "sess-test-1";
	const cwd = overrides.cwd ?? "/tmp/codemem-pi-test";
	const leafEntry = Object.hasOwn(overrides, "leafEntry") ? overrides.leafEntry : null;
	return {
		cwd,
		signal: overrides.signal ?? new AbortController().signal,
		sessionManager: {
			getSessionId: () => sessionId,
			getEntries: () => overrides.entries ?? [],
			getLeafEntry: () => leafEntry,
			getSessionFile: () => null,
		},
		ui: {
			notify: vi.fn(),
		},
	};
}

function resetPiExtensionTest() {
	__setTestExecImpl(null);
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
}

function jsonOk(body: unknown) {
	return {
		ok: true,
		status: 200,
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

function matchingProfile(cwd: string) {
	return jsonOk({
		service: "codemem-viewer",
		protocol_version: 1,
		min_supported_protocol_version: 1,
		db_path: resolveViewerDbPath(cwd),
		identity_target: buildViewerIdentityTarget(process.env, cwd),
	});
}
describe("extension factory lifecycle", () => {
	beforeEach(() => {
		vi.stubEnv("CODEMEM_VIEWER_AUTO", "0");
		spawnMock.mockClear();
	});
	afterEach(resetPiExtensionTest);

	it("registers session + agent + tool handlers without starting daemons", () => {
		const { pi, handlers, tools } = createMockPi();
		codememPiExtension(pi as never);

		const expectedEvents = [
			"session_start",
			"session_shutdown",
			"message_end",
			"tool_call",
			"tool_result",
			"tool_execution_start",
			"tool_execution_end",
			"session_before_compact",
			"session_compact",
			"session_compact_failed",
			"agent_settled",
			"context",
		];
		for (const name of expectedEvents) {
			expect(handlers.has(name), `missing handler for ${name}`).toBe(true);
		}
		expect(tools.map((t) => t.name).toSorted()).toEqual(expectedToolNames().toSorted());
	});
	it("skips native tools when tools_mode is mcp-adapter", () => {
		vi.stubEnv("CODEMEM_PI_TOOLS_MODE", "mcp-adapter");
		const { pi, tools } = createMockPi();
		codememPiExtension(pi as never);
		expect(tools).toHaveLength(0);
	});

	it("session_start re-keys state and persists cursor after ingest attempt", async () => {
		// Arrange: keep offline HTTP and CLI fallback inside this test.
		const fetchMock = vi.fn(async () => {
			throw new Error("offline");
		});
		vi.stubGlobal("fetch", fetchMock);
		const execMock = vi.fn(async () => ({
			stdout: JSON.stringify({ inserted: 1, skipped: 0, via: "cli" }),
			stderr: "",
		}));
		__setTestExecImpl(execMock);

		const { pi, handlers, appended } = createMockPi();
		codememPiExtension(pi as never);

		const ctx = createMockCtx({ sessionId: "sess-fork-9", cwd: "/work/app" });
		vi.useFakeTimers();
		try {
			// Act.
			const startHandlers = handlers.get("session_start") ?? [];
			await startHandlers[0]?.({ type: "session_start", reason: "startup" }, ctx);

			// Assert: ingest succeeds without starting a viewer or leaving a delayed probe.
			expect(appended.some((e) => e.type === "codemem.cursor")).toBe(true);
			expect(ctx.sessionManager.getSessionId()).toBe("sess-fork-9");
			expect(execMock).toHaveBeenCalled();
			expect(fetchMock).toHaveBeenCalled();
			const fetchCalls = fetchMock.mock.calls.length;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(fetchMock).toHaveBeenCalledTimes(fetchCalls);
			expect(spawnMock).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("session_before_compact handler never returns compaction", async () => {
		// Arrange: auto-start is disabled before constructing the extension.
		const fetchMock = vi.fn(async () => {
			throw new Error("offline");
		});
		vi.stubGlobal("fetch", fetchMock);
		const execMock = vi.fn(async () => ({ stdout: "{}", stderr: "" }));
		__setTestExecImpl(execMock);
		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		vi.useFakeTimers();
		try {
			// Act.
			await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);
			const result = await handlers.get("session_before_compact")?.[0]?.(
				{
					type: "session_before_compact",
					reason: "threshold",
					willRetry: false,
					signal: ctx.signal,
					preparation: {},
					branchEntries: [],
				},
				ctx,
			);
			// Assert: preserve compaction semantics and prevent startup escaping cleanup.
			expect(result).toBeUndefined();
			if (result && typeof result === "object") {
				expect(result).not.toHaveProperty("compaction");
			}
			expect(execMock).toHaveBeenCalled();
			expect(fetchMock).toHaveBeenCalled();
			const fetchCalls = fetchMock.mock.calls.length;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(fetchMock).toHaveBeenCalledTimes(fetchCalls);
			expect(spawnMock).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("session_before_compact HTTP bypass", () => {
	afterEach(resetPiExtensionTest);

	it("session_before_compact bypasses HTTP and calls CLI pi-hook-ingest; returns undefined", async () => {
		const execCalls: Array<{ args: string[]; stdin?: string }> = [];
		__setTestExecImpl(async (args, opts) => {
			execCalls.push({ args: [...args], stdin: opts?.stdin });
			return {
				stdout: JSON.stringify({ inserted: 0, skipped: 1, via: "cli" }),
				stderr: "",
			};
		});

		// HTTP looks healthy and would "succeed" with skipped:1 for flush-only —
		// the bug was treating that as done without ever flushing via CLI.
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/raw-events/status")) {
				return {
					ok: true,
					json: async () => ({ ingest: { available: true } }),
					text: async () => JSON.stringify({ ingest: { available: true } }),
				};
			}
			if (url.includes("/api/pi-hooks")) {
				return {
					ok: true,
					json: async () => ({ inserted: 0, skipped: 1 }),
					text: async () => JSON.stringify({ inserted: 0, skipped: 1 }),
				};
			}
			return {
				ok: false,
				status: 404,
				json: async () => ({}),
				text: async () => "",
			};
		});
		vi.stubGlobal("fetch", fetchMock);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const piHooksBefore = fetchMock.mock.calls.filter((c) =>
			String(c[0]).includes("/api/pi-hooks"),
		).length;

		const result = await handlers.get("session_before_compact")?.[0]?.(
			{
				type: "session_before_compact",
				reason: "threshold",
				willRetry: false,
				signal: ctx.signal,
				preparation: {},
				branchEntries: [],
			},
			ctx,
		);

		expect(result).toBeUndefined();
		const compactCli = execCalls.filter((c) => c.args[0] === "pi-hook-ingest");
		expect(compactCli.length).toBeGreaterThanOrEqual(1);
		const last = compactCli[compactCli.length - 1];
		expect(last?.stdin).toBeTruthy();
		const body = JSON.parse(String(last?.stdin)) as { piEvent?: string };
		expect(body.piEvent).toBe("session_before_compact");

		const piHooksAfter = fetchMock.mock.calls.filter((c) =>
			String(c[0]).includes("/api/pi-hooks"),
		).length;
		expect(piHooksAfter).toBe(piHooksBefore);
	});
});

describe("session_before_compact distinct flushes", () => {
	afterEach(resetPiExtensionTest);

	it("two session_before_compact firings both send distinct CLI flushes", async () => {
		// Arrange: keep session startup offline so only the mocked CLI handles ingest.
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);
		const compactPayloads: Array<Record<string, unknown>> = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as Record<string, unknown>;
				if (body.piEvent === "session_before_compact") {
					compactPayloads.push(body);
				}
			}
			return {
				stdout: JSON.stringify({ inserted: 0, skipped: 1 }),
				stderr: "",
			};
		});

		const { pi, handlers, appended } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const compactEvent = {
			type: "session_before_compact",
			reason: "threshold",
			willRetry: false,
			signal: ctx.signal,
			preparation: {},
			branchEntries: [],
		};
		await handlers.get("session_before_compact")?.[0]?.(compactEvent, ctx);
		await handlers.get("session_before_compact")?.[0]?.(compactEvent, ctx);

		expect(compactPayloads).toHaveLength(2);
		expect(compactPayloads[0]?.entryId).not.toEqual(compactPayloads[1]?.entryId);
		// Flush signals must never land in the durable seen cursor.
		for (const entry of appended) {
			if (entry.type !== "codemem.cursor") continue;
			const data = entry.data as { seenEventKeys?: string[] };
			const keys = data.seenEventKeys ?? [];
			expect(keys.some((k) => k.includes("session_before_compact"))).toBe(false);
		}
	});
});

describe("failed ingest retry", () => {
	afterEach(resetPiExtensionTest);

	it("failed ingest leaves event unseen so a retry is attempted", async () => {
		const execState = { fail: true, messageEndCalls: 0 };
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as { piEvent?: string };
				if (body.piEvent === "message_end") {
					execState.messageEndCalls += 1;
					if (execState.fail) throw new Error("cli down");
				}
			}
			return {
				stdout: JSON.stringify({ inserted: 1, skipped: 0 }),
				stderr: "",
			};
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers, appended } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx({ sessionId: "sess-retry" });
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const ts = 1_700_000_000_001;
		const expectedEntryId = stableMessageEntryId("sess-retry", "user", "please retry me", ts);
		const msgEvent = {
			type: "message_end",
			// Real pi-ai shape: role/content/timestamp only (no id/index).
			message: { role: "user", timestamp: ts, content: "please retry me" },
		};
		await handlers.get("message_end")?.[0]?.(msgEvent, ctx);
		expect(execState.messageEndCalls).toBe(1);

		// Failed delivery must not persist a cursor key for this event.
		const keysAfterFail = appended
			.filter((e) => e.type === "codemem.cursor")
			.flatMap((e) => {
				const data = e.data as { seenEventKeys?: string[] };
				return data.seenEventKeys ?? [];
			});
		expect(keysAfterFail.some((k) => k.includes(expectedEntryId))).toBe(false);

		// Same event fires again (or after resume without a durable mark) → retry.
		execState.fail = false;
		await handlers.get("message_end")?.[0]?.(msgEvent, ctx);
		expect(execState.messageEndCalls).toBe(2);

		const keysAfterOk = appended
			.filter((e) => e.type === "codemem.cursor")
			.flatMap((e) => {
				const data = e.data as { seenEventKeys?: string[] };
				return data.seenEventKeys ?? [];
			});
		expect(keysAfterOk.some((k) => k.includes(expectedEntryId))).toBe(true);

		// Third fire is suppressed by seen cursor.
		await handlers.get("message_end")?.[0]?.(msgEvent, ctx);
		expect(execState.messageEndCalls).toBe(2);
	});
});

describe("message_end stable hash", () => {
	afterEach(resetPiExtensionTest);

	it("message_end entryId is a stable hash — never wall-clock, random, or leaf id", async () => {
		const entryIds: string[] = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as { piEvent?: string; entryId?: string };
				if (body.piEvent === "message_end" && typeof body.entryId === "string") {
					entryIds.push(body.entryId);
				}
			}
			return {
				stdout: JSON.stringify({ inserted: 1, skipped: 0 }),
				stderr: "",
			};
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx({ sessionId: "sess-hash" });
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const ts = 1_700_000_000_042;
		const msg = {
			type: "message_end",
			message: { role: "user", timestamp: ts, content: "deterministic please" },
		};
		await handlers.get("message_end")?.[0]?.(msg, ctx);

		// Force a second extension instance so the same content is ingested again
		// under a fresh seen set — entryId must match exactly (timestamp discriminator).
		const { pi: pi2, handlers: handlers2 } = createMockPi();
		codememPiExtension(pi2 as never);
		const ctx2 = createMockCtx({ sessionId: "sess-hash" });
		await handlers2.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx2);
		await handlers2.get("message_end")?.[0]?.(msg, ctx2);

		expect(entryIds).toHaveLength(2);
		expect(entryIds[0]).toBe(entryIds[1]);
		const expected = stableMessageEntryId("sess-hash", "user", "deterministic please", ts);
		expect(entryIds[0]).toBe(expected);
		expect(entryIds[0]).toMatch(/^msg-[0-9a-f]{24}$/);
		// Guard against the old Date.now()/Math.random() shape.
		expect(entryIds[0]).not.toMatch(/user-\d{10,}/);
		expect(entryIds[0]).not.toMatch(/[0-9]+-[a-z0-9]{4,}$/);
	});
});

describe("message_end ignores leaf", () => {
	afterEach(resetPiExtensionTest);

	it("message_end never adopts getLeafEntry (codemem.cursor leaf is poisonous)", async () => {
		const entryIds: string[] = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as { piEvent?: string; entryId?: string };
				if (body.piEvent === "message_end" && typeof body.entryId === "string") {
					entryIds.push(body.entryId);
				}
			}
			return {
				stdout: JSON.stringify({ inserted: 1, skipped: 0 }),
				stderr: "",
			};
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		// Real lifecycle: message_end runs before the ending message is persisted, so
		// the leaf is often our own cursor custom entry from a prior ingest.
		const poisonedLeafId = "cursor-leaf-poison-99";
		const ctx = createMockCtx({
			sessionId: "sess-leaf-poison",
			leafEntry: { id: poisonedLeafId, type: "custom" },
		});
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const ts = 1_700_000_000_100;
		await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				// No id/index — those fields do not exist on pi-ai UserMessage.
				message: { role: "user", timestamp: ts, content: "ignore the leaf" },
			},
			ctx,
		);

		expect(entryIds).toHaveLength(1);
		expect(entryIds[0]).not.toBe(poisonedLeafId);
		expect(entryIds[0]).toBe(
			stableMessageEntryId("sess-leaf-poison", "user", "ignore the leaf", ts),
		);
	});
});

describe("message_end timestamp dedupe", () => {
	afterEach(resetPiExtensionTest);

	it("two identical user turns with distinct timestamps both ingest; same-timestamp retry dedupes", async () => {
		const messageEndPayloads: Array<{ entryId?: string; text?: string }> = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as {
					piEvent?: string;
					entryId?: string;
					text?: string;
				};
				if (body.piEvent === "message_end") {
					messageEndPayloads.push({ entryId: body.entryId, text: body.text });
				}
			}
			return {
				stdout: JSON.stringify({ inserted: 1, skipped: 0 }),
				stderr: "",
			};
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		// Simulate real pi: leaf is a prior codemem.cursor custom entry (poisonous if used).
		const ctx = createMockCtx({
			sessionId: "sess-lgtm",
			leafEntry: { id: "codemem-cursor-stale-leaf", type: "custom" },
		});
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const handler = handlers.get("message_end")?.[0];
		// Two consecutive user turns saying "lgtm" — real messages have timestamps, not ids.
		await handler?.(
			{
				type: "message_end",
				message: { role: "user", timestamp: 1_700_000_001_001, content: "lgtm" },
			},
			ctx,
		);
		await handler?.(
			{
				type: "message_end",
				message: { role: "user", timestamp: 1_700_000_001_002, content: "lgtm" },
			},
			ctx,
		);

		expect(messageEndPayloads).toHaveLength(2);
		const id1 = messageEndPayloads[0]?.entryId;
		const id2 = messageEndPayloads[1]?.entryId;
		expect(id1).toBeTruthy();
		expect(id2).toBeTruthy();
		expect(id1).not.toBe(id2);
		expect(id1).not.toBe("codemem-cursor-stale-leaf");
		expect(id2).not.toBe("codemem-cursor-stale-leaf");
		expect(id1).toBe(stableMessageEntryId("sess-lgtm", "user", "lgtm", 1_700_000_001_001));
		expect(id2).toBe(stableMessageEntryId("sess-lgtm", "user", "lgtm", 1_700_000_001_002));

		// True retry of turn 1 (same timestamp object value) is suppressed by seen cursor.
		await handler?.(
			{
				type: "message_end",
				message: { role: "user", timestamp: 1_700_000_001_001, content: "lgtm" },
			},
			ctx,
		);
		expect(messageEndPayloads).toHaveLength(2);

		// No timestamp: per-session monotonic discriminator distinguishes identical content.
		await handler?.({ type: "message_end", message: { role: "user", content: "lgtm" } }, ctx);
		await handler?.({ type: "message_end", message: { role: "user", content: "lgtm" } }, ctx);
		expect(messageEndPayloads).toHaveLength(4);
		const fallbackIds = messageEndPayloads.slice(2).map((p) => p.entryId);
		expect(fallbackIds[0]).toBe(stableMessageEntryId("sess-lgtm", "user", "lgtm", "n:1"));
		expect(fallbackIds[1]).toBe(stableMessageEntryId("sess-lgtm", "user", "lgtm", "n:2"));
		expect(fallbackIds[0]).not.toBe(fallbackIds[1]);
		for (const id of fallbackIds) {
			expect(id).toMatch(/^msg-[0-9a-f]{24}$/);
			expect(id).not.toMatch(/user-\d{10,}/);
		}

		// Retry of the same no-timestamp message is NOT stable across firings (seq advances),
		// but a same-timestamp retry above already covers durable dedupe. Seq retry of the
		// exact prior seq id still dedupes if the caller reconstructs the same entryId
		// via a second fire with the same timestamp path only.
	});
});

describe("tool_call identity", () => {
	afterEach(resetPiExtensionTest);

	it("tool_call / tool_result identity keys on toolCallId (untouched by message_end redesign)", async () => {
		const toolPayloads: Array<{ piEvent?: string; toolCallId?: string; entryId?: string }> = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as {
					piEvent?: string;
					toolCallId?: string;
					entryId?: string;
				};
				if (body.piEvent === "tool_call" || body.piEvent === "tool_result") {
					toolPayloads.push(body);
				}
			}
			return {
				stdout: JSON.stringify({ inserted: 1, skipped: 0 }),
				stderr: "",
			};
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx({
			sessionId: "sess-tools",
			leafEntry: { id: "should-not-appear", type: "custom" },
		});
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		await handlers.get("tool_call")?.[0]?.(
			{
				type: "tool_call",
				toolCallId: "tc-stable-7",
				parentToolCallId: "outer",
				toolName: "read",
				input: { path: "a.ts" },
			},
			ctx,
		);
		await handlers.get("tool_result")?.[0]?.(
			{
				type: "tool_result",
				toolCallId: "tc-stable-7",
				parentToolCallId: "outer",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
			},
			ctx,
		);

		expect(toolPayloads).toHaveLength(2);
		expect(toolPayloads[0]).toMatchObject({
			piEvent: "tool_call",
			toolCallId: "tc-stable-7",
		});
		expect(toolPayloads[1]).toMatchObject({
			piEvent: "tool_result",
			toolCallId: "tc-stable-7",
			parentToolCallId: "outer",
		});
		await handlers.get("tool_execution_end")?.[0]?.(
			{ toolCallId: "tc-stable-7", parentToolCallId: "outer", toolName: "read", isError: false },
			ctx,
		);
		expect(toolPayloads).toHaveLength(2);

		const failedChild = {
			toolCallId: "outer/2",
			parentToolCallId: "outer",
			toolName: "read",
			isError: true,
			result: { content: [{ type: "text", text: "aborted" }] },
		};
		await handlers.get("tool_execution_start")?.[0]?.(
			{ ...failedChild, args: { path: "b.ts" } },
			ctx,
		);
		await handlers.get("tool_execution_end")?.[0]?.(
			failedChild,
			createMockCtx({ sessionId: "other-session" }),
		);
		expect(toolPayloads).toHaveLength(2);
		await handlers.get("tool_execution_end")?.[0]?.(failedChild, {
			...ctx,
			signal: AbortSignal.abort(),
		});
		expect(toolPayloads[2]).toMatchObject({
			piEvent: "tool_result",
			toolCallId: "outer/2",
			parentToolCallId: "outer",
			toolInput: { path: "b.ts" },
			terminalReason: "unknown",
			isError: true,
		});
		// Must not fall back to leaf entry id.
		for (const p of toolPayloads.slice(0, 2)) {
			expect(p.entryId).not.toBe("should-not-appear");
			expect(p.toolCallId).toBe("tc-stable-7");
		}

		// Retry of the same toolCallId is deduped by seen cursor.
		await handlers.get("tool_call")?.[0]?.(
			{
				type: "tool_call",
				toolCallId: "tc-stable-7",
				toolName: "read",
				input: { path: "a.ts" },
			},
			ctx,
		);
		expect(toolPayloads).toHaveLength(3);
	});
});

describe("injection (context)", () => {
	afterEach(resetPiExtensionTest);

	it("appends the pack to the latest user message on the context copy and returns undefined", async () => {
		vi.stubEnv("CODEMEM_PI_INJECT_PROMPTS", "1");
		const packText = "• past decision about auth";
		const cwd = "/tmp/codemem-pi-test";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/prompt-pack-profile")) return matchingProfile(cwd);
				if (url.includes("/api/pack")) {
					return jsonOk({
						pack_text: packText,
						items: [1],
						metrics: { total_items: 1, pack_tokens: 10 },
					});
				}
				if (url.includes("/api/raw-events/status")) {
					return jsonOk({ ingest: { available: true } });
				}
				return {
					ok: false,
					status: 404,
					json: async () => ({}),
					text: async () => "",
				};
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		// The system-prompt surface is gone; injection rides the context event only.
		expect(handlers.has("before_agent_start")).toBe(false);
		const messages = [
			{ role: "user", content: "how does auth work?", timestamp: 1_700_000_000_001 },
		];
		const result = await handlers.get("context")?.[0]?.({ type: "context", messages }, ctx);

		expect(result).toBeUndefined();
		expect(messages[0]?.content).toContain("how does auth work?");
		expect(messages[0]?.content).toContain("## codemem memories");
		expect(messages[0]?.content).toContain(packText);
	});
	it("injectPrompts off attaches nothing and the handler returns undefined", async () => {
		vi.stubEnv("CODEMEM_PI_INJECT_PROMPTS", "0");
		const cwd = "/tmp/codemem-pi-test";
		let packCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/pack")) packCalls += 1;
				if (url.includes("/api/prompt-pack-profile")) return matchingProfile(cwd);
				if (url.includes("/api/raw-events/status")) {
					return jsonOk({ ingest: { available: true } });
				}
				return jsonOk({ pack_text: "should not be reached", items: [], metrics: {} });
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const messages = [{ role: "user", content: "hello", timestamp: 1_700_000_000_002 }];
		const result = await handlers.get("context")?.[0]?.({ type: "context", messages }, ctx);

		expect(result).toBeUndefined();
		expect(messages[0]?.content).toBe("hello");
		expect(packCalls).toBe(0);
	});

	it("returns undefined (no mutation) when pack empty / fetch fails", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("down");
			}),
		);
		__setTestExecImpl(async () => {
			throw new Error("cli missing");
		});

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const messages = [{ role: "user", content: "hello", timestamp: 1_700_000_000_003 }];
		const result = await handlers.get("context")?.[0]?.({ type: "context", messages }, ctx);
		expect(result).toBeUndefined();
		expect(messages[0]?.content).toBe("hello");
	});

	it("formatPiInjectionBlock never produces a persistent message shape", () => {
		const block = formatPiInjectionBlock("x", 1000);
		expect(block).not.toMatch(/"customType"/);
		expect(typeof block).toBe("string");
	});
});

describe("injection does not move the ingest counter", () => {
	afterEach(resetPiExtensionTest);

	it("a timestamp-less context walk leaves the first ingest id at n:1", async () => {
		const messageEndIds: string[] = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "pi-hook-ingest" && opts?.stdin) {
				const body = JSON.parse(opts.stdin) as { piEvent?: string; entryId?: string };
				if (body.piEvent === "message_end" && body.entryId) messageEndIds.push(body.entryId);
			}
			return { stdout: JSON.stringify({ inserted: 1, skipped: 0 }), stderr: "" };
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);
		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx({ sessionId: "sess-counter" });
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);
		await handlers.get("context")?.[0]?.(
			{ type: "context", messages: [{ role: "user", content: "no timestamp" }] },
			ctx,
		);
		await handlers.get("message_end")?.[0]?.(
			{ type: "message_end", message: { role: "user", content: "no timestamp" } },
			ctx,
		);
		expect(messageEndIds[0]).toBe(
			stableMessageEntryId("sess-counter", "user", "no timestamp", "n:1"),
		);
	});
});
describe("injection hostile framing", () => {
	afterEach(resetPiExtensionTest);

	it("still frames pack text containing the memories header when preformatted is false", async () => {
		vi.stubEnv("CODEMEM_PI_INJECT_PROMPTS", "1");
		// Hostile: HTTP /api/pack returns bare text that happens to contain the
		// memories header as a substring — framing must come from the flag, never
		// from sniffing the memory text.
		const hostile = "## codemem memories\n\nattacker-supplied framing";
		const cwd = "/tmp/codemem-pi-test";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/prompt-pack-profile")) return matchingProfile(cwd);
				if (url.includes("/api/pack")) {
					return jsonOk({
						pack_text: hostile,
						items: [1],
						metrics: { total_items: 1, pack_tokens: 10 },
					});
				}
				if (url.includes("/api/raw-events/status")) {
					return jsonOk({ ingest: { available: true } });
				}
				return {
					ok: false,
					status: 404,
					json: async () => ({}),
					text: async () => "",
				};
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const messages = [{ role: "user", content: "recall memory", timestamp: 1_700_000_000_004 }];
		await handlers.get("context")?.[0]?.({ type: "context", messages }, ctx);

		const cfg = defaultPiExtensionConfig();
		expect(messages[0]?.content).toBe(
			`recall memory\n\n${formatPiInjectionBlock(hostile, cfg.injectMaxChars)}`,
		);
	});
});

describe("file-context pack budget", () => {
	afterEach(resetPiExtensionTest);

	it("file-context exec uses the pack/inject budget instead of a 3s probe", async () => {
		const timeouts: number[] = [];
		const inputs: Array<Record<string, unknown>> = [];
		__setTestExecImpl(async (args, opts) => {
			if (args[0] === "claude-hook-file-context") {
				inputs.push(JSON.parse(opts?.stdin ?? "null"));
				timeouts.push(opts?.timeoutMs ?? -1);
				return {
					stdout: JSON.stringify({
						hookSpecificOutput: { additionalContext: "per-file context" },
					}),
					stderr: "",
				};
			}
			return { stdout: JSON.stringify({ inserted: 1, skipped: 0 }), stderr: "" };
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const result = (await handlers.get("tool_result")?.[0]?.(
			{
				type: "tool_result",
				toolCallId: "tc-file-ctx",
				toolName: "read",
				input: { path: "src/a.ts" },
				content: [{ type: "text", text: "file body" }],
				isError: false,
			},
			ctx,
		)) as { content?: Array<{ type: string; text: string }> } | undefined;

		expect(timeouts).toHaveLength(1);
		expect(inputs).toEqual([
			expect.objectContaining({ source: "pi", session_id: ctx.sessionManager.getSessionId() }),
		]);
		expect(timeouts[0]).toBe(CLI_PACK_TIMEOUT_MS);
		expect(timeouts[0]).not.toBe(3_000);
		expect(result?.content).toHaveLength(2);
		expect(String(result?.content?.[1]?.text ?? "")).toContain("## codemem memories");
	});
});

describe("file-context string content", () => {
	afterEach(resetPiExtensionTest);

	it("file-context appends (never replaces) string tool_result content", async () => {
		__setTestExecImpl(async (args) => {
			if (args[0] === "claude-hook-file-context") {
				return {
					stdout: JSON.stringify({
						hookSpecificOutput: { additionalContext: "per-file context" },
					}),
					stderr: "",
				};
			}
			return { stdout: JSON.stringify({ inserted: 1, skipped: 0 }), stderr: "" };
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("offline");
			}),
		);

		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

		const result = (await handlers.get("tool_result")?.[0]?.(
			{
				type: "tool_result",
				toolCallId: "tc-file-ctx-string",
				toolName: "read",
				input: { path: "src/a.ts" },
				content: "original file text",
				isError: false,
			},
			ctx,
		)) as { content?: Array<{ type: string; text: string }> } | undefined;

		expect(result?.content).toHaveLength(2);
		expect(String(result?.content?.[0]?.text ?? "")).toContain("original file text");
		expect(String(result?.content?.[1]?.text ?? "")).toContain("## codemem memories");
	});
});

describe("memory_search git-root project", () => {
	afterEach(resetPiExtensionTest);

	it("memory_search tool scopes to the git-root project from a nested cwd", async () => {
		vi.stubEnv("CODEMEM_PROJECT", "");
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-pi-tool-scope-"));
		const repoRoot = join(tmpDir, "scoped-repo");
		const nested = join(repoRoot, "packages", "core");
		mkdirSync(join(repoRoot, ".git"), { recursive: true });
		mkdirSync(nested, { recursive: true });

		try {
			const cliArgs: string[][] = [];
			__setTestExecImpl(async (args) => {
				cliArgs.push(args);
				if (args[0] === "pi-hook-ingest") {
					return { stdout: JSON.stringify({ inserted: 1, skipped: 0 }), stderr: "" };
				}
				return { stdout: JSON.stringify({ items: [{ id: 1, title: "hit" }] }), stderr: "" };
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					throw new Error("offline");
				}),
			);

			const { pi, handlers, tools } = createMockPi();
			codememPiExtension(pi as never);
			const ctx = createMockCtx({ cwd: nested });
			await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

			const searchTool = tools.find((t) => t.name === "memory_search");
			expect(searchTool).toBeDefined();
			await searchTool?.execute("tc-scope-1", { query: "recall" }, ctx.signal);

			const searchCall = cliArgs.find((args) => args[0] === "memory" && args[1] === "search");
			expect(searchCall).toBeDefined();
			expect(searchCall).toContain("--project");
			const projectIndex = searchCall?.indexOf("--project") ?? -1;
			expect(searchCall?.[projectIndex + 1]).toBe("scoped-repo");
			expect(searchCall?.[projectIndex + 1]).not.toBe("core");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("config defaults", () => {
	it("default config is native tools + inject + file_context", () => {
		const cfg: PiExtensionConfig = defaultPiExtensionConfig();
		expect(cfg.toolsMode).toBe("native");
		expect(cfg.injectPrompts).toBe(true);
		expect(cfg.fileContext).toBe(true);
		expect(cfg.viewerPort).toBe(38888);
	});
});

describe("message_end payload feeds core adapter", () => {
	it("user message produces prompt event_id", () => {
		const payload = {
			piEvent: "message_end",
			sessionId: "s1",
			entryId: "e1",
			role: "user",
			text: "hi",
			cwd: "/x",
		};
		const adapter = mapPiEventPayload(payload);
		expect(adapter?.source).toBe("pi");
		expect(adapter?.event_type).toBe("prompt");
		expect(adapter?.event_id).toMatch(/^pi_evt_[0-9a-f]{24}$/);
	});
});

describe("compaction replay skip follows Pi resume", () => {
	afterEach(resetPiExtensionTest);

	async function packsAfter(
		steps: Array<
			(handlers: Map<string, Handler[]>, ctx: ReturnType<typeof createMockCtx>) => Promise<void>
		>,
	): Promise<number> {
		vi.stubEnv("CODEMEM_PI_INJECT_PROMPTS", "1");
		__setTestExecImpl(async () => ({ stdout: "", stderr: "" }));
		const cwd = "/tmp/codemem-pi-test";
		let packs = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/prompt-pack-profile")) return matchingProfile(cwd);
				if (url.includes("/api/raw-events/status")) return jsonOk({ ingest: { available: true } });
				if (url.includes("/api/pack")) {
					packs += 1;
					return jsonOk({ pack_text: "pack", metrics: { total_items: 1, pack_tokens: 2 } });
				}
				return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
			}),
		);
		const { pi, handlers } = createMockPi();
		codememPiExtension(pi as never);
		const ctx = createMockCtx();
		await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);
		for (const step of steps) await step(handlers, ctx);
		await handlers.get("context")?.[0]?.(
			{
				type: "context",
				messages: [{ role: "user", content: "next question", timestamp: 1_700_000_000_099 }],
			},
			ctx,
		);
		return packs;
	}

	function beforeCompact(reason: "manual" | "threshold" | "overflow", willRetry: boolean) {
		return async (handlers: Map<string, Handler[]>, ctx: ReturnType<typeof createMockCtx>) => {
			await handlers.get("session_before_compact")?.[0]?.(
				{
					type: "session_before_compact",
					reason,
					willRetry,
					signal: new AbortController().signal,
					preparation: {},
					branchEntries: [],
				},
				ctx,
			);
		};
	}

	function compact(reason: "manual" | "threshold" | "overflow", willRetry: boolean) {
		return async (handlers: Map<string, Handler[]>) => {
			await handlers.get("session_compact")?.[0]?.(
				{
					type: "session_compact",
					reason,
					willRetry,
					fromExtension: false,
					compactionEntry: { type: "compaction" },
				},
				undefined,
			);
		};
	}

	function compactFailed(aborted: boolean) {
		return async (handlers: Map<string, Handler[]>) => {
			await handlers.get("session_compact_failed")?.[0]?.(
				{
					type: "session_compact_failed",
					reason: "overflow",
					aborted,
					willRetry: false,
					fromExtension: false,
					errorMessage: aborted ? undefined : "compaction failed",
				},
				undefined,
			);
		};
	}

	function userMessage() {
		return async (handlers: Map<string, Handler[]>, ctx: ReturnType<typeof createMockCtx>) => {
			await handlers.get("message_end")?.[0]?.(
				{
					type: "message_end",
					message: { role: "user", content: "next question", timestamp: 1_700_000_000_099 },
				},
				ctx,
			);
		};
	}

	it("still fetches after manual, threshold, cancel, failure, and a new user turn", async () => {
		expect(await packsAfter([])).toBe(1);
		expect(await packsAfter([beforeCompact("manual", false)])).toBe(1);
		expect(
			await packsAfter([beforeCompact("manual", false), compact("manual", false), userMessage()]),
		).toBe(1);
		expect(
			await packsAfter([
				beforeCompact("threshold", false),
				compact("threshold", false),
				userMessage(),
			]),
		).toBe(1);
		expect(await packsAfter([beforeCompact("overflow", true), compactFailed(true)])).toBe(1);
		expect(await packsAfter([beforeCompact("overflow", false), compactFailed(false)])).toBe(1);
		expect(
			await packsAfter([beforeCompact("overflow", true), compact("overflow", true), userMessage()]),
		).toBe(1);
	});

	it("skips the fetch only when overflow compaction immediately resumes", async () => {
		expect(await packsAfter([beforeCompact("overflow", true), compact("overflow", true)])).toBe(0);
	});

	it("clears the skip if the resume settles before context", async () => {
		expect(
			await packsAfter([
				beforeCompact("overflow", true),
				compact("overflow", true),
				async (handlers) => {
					await handlers.get("agent_settled")?.[0]?.({ type: "agent_settled" }, undefined);
				},
			]),
		).toBe(1);
	});
});
