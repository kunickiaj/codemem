/* No request with text of stored memories goes to a model once access to them ended. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askWhileReadable, SourcesUnavailableError } from "./held-sources.js";
import { ObserverClient } from "./observer-client.js";

const sent = vi.hoisted(() => ({ process: vi.fn(), fetch: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFile: sent.process,
	spawn: sent.process,
}));
vi.mock("@opencode/client/service", () => ({
	Service: { discover: async () => ({ url: "http://127.0.0.1:4101" }), headers: () => ({}) },
}));

beforeEach(() => {
	sent.process.mockReset().mockImplementation(() => {
		throw new Error("started a process");
	});
	sent.fetch.mockReset().mockRejectedValue(new Error("sent a request"));
	vi.stubGlobal("fetch", sent.fetch);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const clientFor = (runtime: string, provider: string) =>
	new ObserverClient({
		observerProvider: provider,
		observerModel: "fixture-model",
		observerRuntime: runtime,
		observerApiKey: "fixture-key",
		observerBaseUrl: null,
		observerMaxChars: 12_000,
		observerMaxTokens: 4_000,
		observerHeaders: {},
		observerAuthSource: "auto",
		observerAuthFile: null,
		observerAuthCommand: [],
		observerAuthTimeoutMs: 1500,
		observerAuthCacheTtlS: 300,
	});

type StreamingClient = {
	_fetchSSE(...args: unknown[]): Promise<unknown>;
};

describe("a request to a model", () => {
	const requests: Array<[string, () => Promise<unknown>]> = [
		["the OpenAI API", () => clientFor("api_http", "openai").observe("system", "user")],
		["the Anthropic API", () => clientFor("api_http", "anthropic").observe("system", "user")],
		[
			"structured output",
			() => clientFor("api_http", "openai").observeStructuredJson("system", "user", "name", {}),
		],
		[
			"a streaming account",
			() =>
				(clientFor("api_http", "openai") as unknown as StreamingClient)._fetchSSE(
					"https://example.test",
					{},
					{},
					() => null,
					{ providerLabel: "Fixture", authErrorMessage: "" },
				),
		],
		["the OpenCode service", () => clientFor("opencode_v2", "openai").observe("system", "user")],
		["the Claude CLI", () => clientFor("claude_sidecar", "anthropic").observe("system", "user")],
		["the Codex CLI", () => clientFor("codex_sidecar", "openai").observe("system", "user")],
	];

	it.each(requests)("isn't sent through %s after access ended", async (_, request) => {
		const calls = () => sent.fetch.mock.calls.length + sent.process.mock.calls.length;
		await askWhileReadable(() => true, request).catch(() => undefined);
		expect(calls()).toBeGreaterThan(0);
		sent.fetch.mockClear();
		sent.process.mockClear();

		let readable = true;
		const answer = askWhileReadable(
			() => readable,
			() => {
				readable = false;
				return request();
			},
		);
		await expect(answer).rejects.toThrow(SourcesUnavailableError);
		expect(calls()).toBe(0);
	});

	it("isn't repeated after access ended during the first one", async () => {
		let readable = true;
		sent.fetch.mockImplementation(async () => {
			readable = false;
			return new Response("{}", { status: 401 });
		});
		const request = () => clientFor("api_http", "openai").observe("system", "user");
		await expect(askWhileReadable(() => readable, request)).rejects.toThrow(
			SourcesUnavailableError,
		);
		expect(sent.fetch).toHaveBeenCalledTimes(1);
	});

	it("doesn't log what the CLI said about the prompt after access ended", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let readable = true;
		let ends = false;
		sent.process.mockImplementation((_file, _args, _options, done) => {
			readable = !ends;
			queueMicrotask(() =>
				done(Object.assign(new Error("exit 1"), { code: 1 }), "", "prompt-text"),
			);
			return { stdin: { on: () => {}, end: () => {} } };
		});
		const request = () => clientFor("claude_sidecar", "anthropic").observe("system", "user");
		await askWhileReadable(() => readable, request);
		expect(warn.mock.calls.join()).toContain("prompt-text");
		warn.mockClear();
		ends = true;
		await expect(askWhileReadable(() => readable, request)).rejects.toThrow(
			SourcesUnavailableError,
		);
		expect(warn).toHaveBeenCalled();
		expect(warn.mock.calls.join()).not.toContain("prompt-text");
	});

	it("keeps its own error while the memories are readable", async () => {
		const ask = () => Promise.reject(new Error("no connection"));
		await expect(askWhileReadable(() => true, ask)).rejects.toThrow("no connection");
	});
});
