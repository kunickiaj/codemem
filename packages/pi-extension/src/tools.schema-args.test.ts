import { MEMORY_TOOL_CONTRACTS } from "@codemem/memory-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DATABASE_BUSY_MESSAGE } from "../../cli/src/database-busy.js";
import { ForgetNotSavedError } from "../../core/src/forget-not-saved.js";
import { PiCodememClient } from "./client.js";
import { defaultPiExtensionConfig } from "./config.js";
import { registerMemoryTools } from "./tools.js";
import { buildViewerIdentityTarget, createViewerRuntime, resolveViewerDbPath } from "./viewer.js";

const offlineConfig = { ...defaultPiExtensionConfig(), viewerEnabled: false };
const onlineConfig = defaultPiExtensionConfig({ viewerEnabled: true, viewerAutoStart: false });

type ToolDef = {
	name: string;
	description: string;
	parameters: { properties?: Record<string, unknown> };
	execute: (
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
	) => Promise<{
		content: Array<{ type: string; text: string }>;
		details: Record<string, unknown>;
	}>;
};

function jsonOk(body: unknown, status = 200) {
	return {
		ok: true,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	};
}

function jsonErr(status: number, body: unknown) {
	return {
		ok: false,
		status,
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

function installTools(client: PiCodememClient): Record<string, ToolDef> {
	const defs: ToolDef[] = [];
	registerMemoryTools({ registerTool: (def: ToolDef) => defs.push(def) } as never, client);
	return Object.fromEntries(defs.map((def) => [def.name, def]));
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("native tools use canonical CLI paths", () => {
	const cases = [
		{ tool: "memory_search", params: { query: "auth" }, path: ["memory", "search"] },
		{
			tool: "memory_search_index",
			params: { query: "auth" },
			path: ["memory-tool", "memory_search_index"],
		},
		{ tool: "memory_recent", params: {}, path: ["memory", "list"] },
		{ tool: "memory_pack", params: { context: "auth" }, path: ["memory", "pack"] },
		{ tool: "memory_distill_candidates", params: {}, path: ["memory", "distill"] },
	];

	it.each(cases)("$tool invokes $path", async ({ tool, params, path }) => {
		// Arrange: generic fake output must not hide an obsolete command path.
		const execImpl = vi.fn(async (_args: string[]) => ({
			stdout: tool === "memory_search_index" ? '{"ok":true,"result":{"items":[]}}' : "{}",
			stderr: "",
		}));
		const client = new PiCodememClient(offlineConfig, createViewerRuntime(), { execImpl });
		// Act
		const result = await installTools(client)[tool].execute("canonical", params, undefined);
		// Assert
		expect(execImpl).toHaveBeenCalledTimes(1);
		expect(execImpl.mock.calls[0]?.[0].slice(0, 2)).toEqual(path);
		expect(result.details.isError).toBeUndefined();
	});

	it.each(cases)(
		"$tool reports CLI failure without retrying an alias",
		async ({ tool, params, path }) => {
			// Arrange
			const calls: string[][] = [];
			const client = new PiCodememClient(offlineConfig, createViewerRuntime(), {
				execImpl: async (args) => {
					calls.push([...args]);
					throw new Error("CLI unavailable");
				},
			});
			// Act
			const result = await installTools(client)[tool].execute("canonical", params, undefined);
			// Assert
			expect(calls).toHaveLength(1);
			expect(calls[0].slice(0, 2)).toEqual(path);
			expect(result.details.isError).toBe(true);
		},
	);
});

describe("memory_search_index result", () => {
	const largeText = '💡\u0001\\"'.repeat(10_000);
	const row = {
		id: 11,
		kind: "discovery",
		title: `Auth ${largeText}`,
		score: 0.5,
		created_at: "2026-11-01T12:00:00Z",
		session_id: 7,
		body: "full body",
		metadata: { facts: [largeText] },
	};
	const payload = { items: [row, { ...row, id: 12 }] };

	it.each(["HTTP", "CLI"] as const)("caps the model-facing text from %s", async (transport) => {
		const cwd = process.cwd();
		let requestedUrl: URL | undefined;
		const offline = transport === "CLI";
		vi.stubEnv("CODEMEM_PROJECT", "env-project");
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/prompt-pack-profile") return matchingProfile(cwd);
				if (url.pathname === "/api/raw-events/status")
					return jsonOk({ ingest: { available: true } });
				requestedUrl = url;
				return jsonOk(payload);
			}),
		);
		const execImpl = vi.fn(async (_args: string[], _opts?: { stdin?: string }) => ({
			stdout: JSON.stringify({ ok: true, result: payload }),
			stderr: "",
		}));
		const client = new PiCodememClient(
			offline ? offlineConfig : onlineConfig,
			createViewerRuntime(),
			{
				cwd,
				execImpl,
			},
		);

		const result = await installTools(client).memory_search_index.execute(
			"index",
			{ query: "auth", project: "explicit-project", kind: "discovery", limit: 1 },
			undefined,
		);

		const text = result.content[0]?.text ?? "";
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512);
		expect(JSON.parse(text)).toEqual({
			items: [
				{
					id: row.id,
					kind: row.kind,
					title: expect.stringMatching(/^Auth .*…$/su),
					score: row.score,
					created_at: row.created_at,
					session_id: row.session_id,
					metadata: {},
				},
			],
		});
		expect(result.details.value).toEqual(JSON.parse(text));
		if (offline) {
			expect(execImpl.mock.calls[0]?.[0]).toEqual(["memory-tool", "memory_search_index"]);
			expect(JSON.parse(execImpl.mock.calls[0]?.[1]?.stdin ?? "")).toEqual({
				query: "auth",
				limit: 1,
				project: "env-project",
				kind: "discovery",
			});
		} else {
			expect(execImpl).not.toHaveBeenCalled();
			expect(requestedUrl?.pathname).toBe("/api/memories/search_index");
			expect(requestedUrl?.searchParams.get("project")).toBe("explicit-project");
		}
	});
});

describe("memory_pack schema keeps project and drops kind", () => {
	it("memory_pack schema keeps project and drops kind", () => {
		const client = new PiCodememClient(offlineConfig, createViewerRuntime(), {
			execImpl: async () => ({ stdout: "{}", stderr: "" }),
		});
		const tools = installTools(client);
		const properties = tools.memory_pack.parameters.properties ?? {};
		expect(properties).toHaveProperty("project");
		expect(properties).not.toHaveProperty("kind");
	});
});

describe("memory_pack forwards project on HTTP and CLI", () => {
	it("memory_pack forwards project on HTTP and CLI", async () => {
		const cwd = process.cwd();
		const dbPath = resolveViewerDbPath(cwd);
		const identity = buildViewerIdentityTarget(process.env, cwd);
		let packBody: Record<string, unknown> | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/raw-events/status") {
					return jsonOk({ ingest: { available: true } });
				}
				if (url.pathname === "/api/prompt-pack-profile") {
					return jsonOk({
						service: "codemem-viewer",
						protocol_version: 1,
						min_supported_protocol_version: 1,
						db_path: dbPath,
						identity_target: identity,
					});
				}
				if (url.pathname === "/api/pack" && (init?.method ?? "GET").toUpperCase() === "POST") {
					packBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					return jsonOk({ pack_text: "http pack", metrics: { total_items: 1, pack_tokens: 2 } });
				}
				return jsonErr(404, {});
			}),
		);
		const httpClient = new PiCodememClient(onlineConfig, createViewerRuntime(), {
			cwd,
			execImpl: async () => {
				throw new Error("CLI should not run");
			},
		});
		await installTools(httpClient).memory_pack.execute(
			"t1",
			{ context: "auth", project: "codemem" },
			undefined,
		);
		expect(packBody?.project).toBe("codemem");

		const cliArgs: string[][] = [];
		const cliClient = new PiCodememClient(offlineConfig, createViewerRuntime(), {
			execImpl: async (args) => {
				cliArgs.push([...args]);
				return { stdout: JSON.stringify({ pack_text: "cli pack" }), stderr: "" };
			},
		});
		await installTools(cliClient).memory_pack.execute(
			"t2",
			{ context: "auth", project: "codemem" },
			undefined,
		);
		const packArgs = cliArgs.find((args) => args[0] === "memory" && args[1] === "pack") ?? [];
		expect(packArgs.slice(0, 3)).toEqual(["memory", "pack", "auth"]);
		expect(packArgs).toContain("--project");
		expect(packArgs).toContain("codemem");
	});
});

describe("memory_get and memory_get_observations forward kind+project over HTTP", () => {
	it("memory_get and memory_get_observations forward kind+project over HTTP", async () => {
		const cwd = process.cwd();
		const bodies: Record<string, unknown>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/raw-events/status") {
					return jsonOk({ ingest: { available: true } });
				}
				if (url.pathname === "/api/prompt-pack-profile") {
					return matchingProfile(cwd);
				}
				if (url.pathname === "/api/memories/expand") {
					bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					return jsonOk({
						observations: [{ id: 3, kind: "decision", project: "codemem" }],
						anchors: [{ id: 3, kind: "decision", project: "codemem" }],
					});
				}
				return jsonErr(404, {});
			}),
		);
		const client = new PiCodememClient(onlineConfig, createViewerRuntime(), {
			cwd,
			execImpl: async () => {
				throw new Error("CLI should not run");
			},
		});
		const tools = installTools(client);
		await tools.memory_get.execute(
			"t1",
			{ memory_id: 3, kind: "decision", project: "codemem" },
			undefined,
		);
		await tools.memory_get_observations.execute(
			"t2",
			{ ids: [3], kind: "decision", project: "codemem" },
			undefined,
		);
		expect(bodies).toHaveLength(2);
		for (const body of bodies) {
			expect(body.kind).toBe("decision");
			expect(body.project).toBe("codemem");
		}
	});
});

describe("memory_get CLI rejects kind/project mismatches as not_found", () => {
	it("memory_get CLI rejects kind/project mismatches as not_found", async () => {
		const client = new PiCodememClient(offlineConfig, createViewerRuntime(), {
			execImpl: async () => ({
				stdout: JSON.stringify({
					id: 3,
					kind: "feature",
					project: "other",
					title: "shown",
				}),
				stderr: "",
			}),
		});
		const result = await installTools(client).memory_get.execute(
			"t1",
			{ memory_id: 3, kind: "decision", project: "codemem" },
			undefined,
		);
		expect(result.details.isError).toBe(true);
		expect(result.content[0]?.text).toMatch(/not_found/);
	});
});

describe("memory_forget HTTP forwards kind+project and does not CLI-delete on not_found", () => {
	it("memory_forget HTTP forwards kind+project and does not CLI-delete on not_found", async () => {
		const cwd = process.cwd();
		let forgetBody: Record<string, unknown> | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/raw-events/status") {
					return jsonOk({ ingest: { available: true } });
				}
				if (url.pathname === "/api/prompt-pack-profile") {
					return matchingProfile(cwd);
				}
				if (url.pathname === "/api/memories/forget") {
					forgetBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					return jsonErr(404, { error: "not_found" });
				}
				return jsonErr(404, {});
			}),
		);
		const cliArgs: string[][] = [];
		const client = new PiCodememClient(onlineConfig, createViewerRuntime(), {
			cwd,
			execImpl: async (args) => {
				cliArgs.push([...args]);
				return { stdout: JSON.stringify({ status: "ok" }), stderr: "" };
			},
		});
		const result = await installTools(client).memory_forget.execute(
			"t1",
			{ memory_id: 3, kind: "decision", project: "codemem" },
			undefined,
		);
		expect(forgetBody?.kind).toBe("decision");
		expect(forgetBody?.project).toBe("codemem");
		expect(result.details.isError).toBe(true);
		expect(result.content[0]?.text).toMatch(/not_found/);
		expect(cliArgs.some((args) => args[0] === "memory" && args[1] === "forget")).toBe(false);
	});
});

describe("memory_forget CLI skips forget when show does not match kind/project", () => {
	it("memory_forget CLI skips forget when show does not match kind/project", async () => {
		const cliArgs: string[][] = [];
		const client = new PiCodememClient(offlineConfig, createViewerRuntime(), {
			execImpl: async (args) => {
				cliArgs.push([...args]);
				return {
					stdout: JSON.stringify({ id: 3, kind: "feature", project: "other" }),
					stderr: "",
				};
			},
		});
		const result = await installTools(client).memory_forget.execute(
			"t1",
			{ memory_id: 3, kind: "decision", project: "codemem" },
			undefined,
		);
		expect(cliArgs.some((args) => args[0] === "memory" && args[1] === "show")).toBe(true);
		expect(cliArgs.some((args) => args[0] === "memory" && args[1] === "forget")).toBe(false);
		expect(result.details.isError).toBe(true);
		expect(result.content[0]?.text).toMatch(/not_found/);
	});
});

describe("memory_forget CLI rejections", () => {
	const lookup = JSON.stringify({ id: 3, kind: "decision", project: "codemem" });
	const notSaved = new ForgetNotSavedError(null);

	/** The error execFile gives for `codemem memory forget 3 --json`, which exits 1 when it fails. */
	const rejected = (stdout: string, exit: Record<string, unknown> = {}) =>
		Object.assign(new Error("Command failed: codemem memory forget 3 --json"), {
			code: 1,
			killed: false,
			signal: null,
			stdout,
			stderr: "fixture_stderr_detail",
			...exit,
		});

	async function forgetRejectedAt(action: "show" | "forget", rejection: Error) {
		const calls: string[] = [];
		const client = new PiCodememClient(offlineConfig, createViewerRuntime(), {
			execImpl: async (args) => {
				calls.push(args[1] ?? "");
				if (args[1] === action) throw rejection;
				return { stdout: lookup, stderr: "" };
			},
		});
		const forget = installTools(client).memory_forget;
		if (!forget) throw new Error("memory_forget is not registered");
		const params = { memory_id: 3, kind: "decision", project: "codemem" };
		const result = await forget.execute("t1", params, undefined);
		return { calls, result };
	}

	it.each([
		["a failed save", notSaved.message],
		["a busy database", DATABASE_BUSY_MESSAGE],
	])("shows only the CLI's advice after %s, and does not try again", async (_cause, message) => {
		const payload = JSON.stringify({ error: notSaved.code, message });

		const { calls, result } = await forgetRejectedAt(
			"forget",
			rejected(`fixture_log_line\n${payload}\n`),
		);

		expect(result).toEqual({
			content: [{ type: "text", text: message }],
			details: { isError: true, code: notSaved.code },
		});
		expect(calls).toEqual(["show", "forget"]);
	});

	it.each([
		"forget_memory_moved",
		"forget_history_uncertain",
		"forget_device_not_yours",
		"sync_rebootstrap_in_progress",
		"forget_failed",
	])("shows the CLI's advice and code for %s, and does not try again", async (error) => {
		const payload = JSON.stringify({ error, message: "Fixture advice." });

		const { calls, result } = await forgetRejectedAt("forget", rejected(payload));

		expect(result).toEqual({
			content: [{ type: "text", text: "Fixture advice." }],
			details: { isError: true, code: error },
		});
		expect(calls).toEqual(["show", "forget"]);
	});

	const unconfirmed = {
		content: [
			{
				type: "text",
				text: "codemem couldn't confirm that this memory was forgotten. Check the memory before trying again.",
			},
		],
		details: { isError: true, code: "forget_unconfirmed" },
	};
	const safe = JSON.stringify({ error: notSaved.code, message: notSaved.message });
	it.each([
		["another code", JSON.stringify({ error: "not_found", message: "fixture_stdout_detail" })],
		["plain output", "forget_not_saved fixture_stdout_detail"],
		["no message", JSON.stringify({ error: notSaved.code })],
		["an unreadable message", JSON.stringify({ error: notSaved.code, message: { detail: 1 } })],
		["another exit status", safe, { code: 2 }],
		["a cancelled command", safe, { code: null, killed: true, signal: "SIGTERM" }],
	])("gives no command output for %s", async (_case, stdout, exit?) => {
		const rejection = rejected(stdout, exit);

		const { calls, result } = await forgetRejectedAt("forget", rejection);

		expect(result).toEqual(unconfirmed);
		expect(calls).toEqual(["show", "forget"]);
	});

	it("says nothing was forgotten when the lookup before the Forget fails", async () => {
		const { calls, result } = await forgetRejectedAt("show", rejected(safe));

		expect(result).toEqual({
			content: [
				{
					type: "text",
					text: "codemem couldn't read this memory, so it wasn't forgotten. Check the memory ID, then try again.",
				},
			],
			details: { isError: true, code: "forget_not_saved" },
		});
		expect(calls).toEqual(["show"]);
	});

	it("reports not_found when the lookup finds no memory", async () => {
		const missing = JSON.stringify({ error: "not_found", message: "Memory 3 not found" });

		const { calls, result } = await forgetRejectedAt("show", rejected(missing));

		expect(result.content).toEqual([{ type: "text", text: "not_found" }]);
		expect(calls).toEqual(["show"]);
	});
});

describe("memory_forget device notice", () => {
	const notice =
		/inactive on this device\. Earlier copies may still be readable on other devices\. This is not secure erasure\./;

	it("is in the tool description and the learn guidance", async () => {
		const tools = installTools(new PiCodememClient(offlineConfig, createViewerRuntime()));

		const learn = await tools.memory_learn.execute("t1", {}, undefined);
		const guidance = JSON.parse(learn.content[0]?.text ?? "") as {
			forget: { how: string[]; examples: string[] };
			recommended_system_prompt: string;
		};

		expect(tools.memory_forget.description).toBe(MEMORY_TOOL_CONTRACTS.memory_forget.description);
		expect(tools.memory_forget.description).toMatch(notice);
		expect(guidance.forget.how.join("\n")).toMatch(notice);
		expect(guidance.forget.examples).toContain("memory_forget(memory_id=123)");
		expect(guidance.recommended_system_prompt).toContain("memory_forget(memory_id=123)");
		expect(guidance.recommended_system_prompt).not.toContain("memory.forget");
		expect(guidance.recommended_system_prompt).toMatch(notice);
	});
});

describe("memory_remember forwards confidence on HTTP and CLI", () => {
	it("memory_remember forwards confidence on HTTP and CLI", async () => {
		const cwd = process.cwd();
		let rememberBody: Record<string, unknown> | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/raw-events/status") {
					return jsonOk({ ingest: { available: true } });
				}
				if (url.pathname === "/api/prompt-pack-profile") {
					return matchingProfile(cwd);
				}
				if (url.pathname === "/api/memories/remember") {
					rememberBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					return jsonOk({ id: 8 });
				}
				return jsonErr(404, {});
			}),
		);
		const httpClient = new PiCodememClient(onlineConfig, createViewerRuntime(), {
			cwd,
			execImpl: async () => {
				throw new Error("CLI should not run");
			},
		});
		await installTools(httpClient).memory_remember.execute(
			"t1",
			{ kind: "decision", title: "t", body: "b", confidence: 0.9 },
			undefined,
		);
		expect(rememberBody?.confidence).toBe(0.9);

		const cliArgs: string[][] = [];
		const cliClient = new PiCodememClient(offlineConfig, createViewerRuntime(), {
			execImpl: async (args) => {
				cliArgs.push([...args]);
				return { stdout: JSON.stringify({ id: 8 }), stderr: "" };
			},
		});
		await installTools(cliClient).memory_remember.execute(
			"t2",
			{ kind: "decision", title: "t", body: "b", confidence: 0.9 },
			undefined,
		);
		const rememberArgs =
			cliArgs.find((args) => args[0] === "memory" && args[1] === "remember") ?? [];
		expect(rememberArgs).toContain("--confidence");
		expect(rememberArgs).toContain("0.9");
	});
});

describe("memory_forget replies", () => {
	const lookup = JSON.stringify({ id: 3, kind: "decision", project: "codemem" });
	const unconfirmed = { isError: true, code: "forget_unconfirmed" };

	/** Runs a Forget against a Viewer that answers `reply`, or through the CLI without one. */
	async function forget(
		cli: (action: string) => string,
		reply?: { status: number; body: unknown },
	) {
		const cwd = process.cwd();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/raw-events/status") {
					return jsonOk({ ingest: { available: true } });
				}
				if (url.pathname === "/api/prompt-pack-profile") return matchingProfile(cwd);
				if (url.pathname !== "/api/memories/forget" || !reply) return jsonErr(404, {});
				return reply.status < 300 ? jsonOk(reply.body) : jsonErr(reply.status, reply.body);
			}),
		);
		const client = new PiCodememClient(
			reply ? onlineConfig : offlineConfig,
			createViewerRuntime(),
			{
				cwd,
				execImpl: async (args) => ({ stdout: cli(args[1] ?? ""), stderr: "" }),
			},
		);
		const tool = installTools(client).memory_forget;
		if (!tool) throw new Error("memory_forget is not registered");
		return tool.execute("t1", { memory_id: 3 }, undefined);
	}
	const answering = (output: string) => (action: string) => (action === "show" ? lookup : output);

	it.each(["", "fixture_stdout_detail", "<html>fixture</html>", '{"status":"other"}'])(
		"does not report success for the CLI output %j",
		async (output) => {
			const result = await forget(answering(output));

			expect(result.details).toEqual(unconfirmed);
			expect(result.content[0]?.text).not.toContain("fixture");
		},
	);

	it.each([
		{ status: 200, body: "<html>fixture</html>" },
		{ status: 500, body: { error: "fixture_detail", code: "fixture_code" } },
	])("hides an unreadable Viewer reply with status $status", async (reply) => {
		const result = await forget(answering(""), reply);

		expect(result.details).toEqual(unconfirmed);
		expect(result.content[0]?.text).not.toContain("fixture");
	});

	it.each([
		'{"status":"ok","error":"fixture_stdout_detail"}',
		'{"id":3,"status":"forgotten","error":"fixture_stdout_detail"}',
		'{"id":4,"status":"forgotten"}',
		'{"status":"ok"}',
	])("does not report success for the contradictory CLI output %j", async (output) => {
		const result = await forget(answering(output));

		expect(result.details).toEqual(unconfirmed);
		expect(result.content[0]?.text).not.toContain("fixture");
	});

	it("does not report success for a Viewer reply that also holds an error", async () => {
		const reply = { status: 200, body: { status: "ok", error: "fixture_detail" } };

		const result = await forget(answering(""), reply);

		expect(result.details).toEqual(unconfirmed);
	});

	it("keeps the sync recovery advice when the CLI can't look the memory up", async () => {
		const reply = { status: 409, body: { error: "sync_rebootstrap_in_progress" } };
		const missing = () => {
			throw new Error("spawn codemem ENOENT");
		};

		const result = await forget(missing, reply);

		expect(result.details).toEqual({ isError: true, code: "sync_rebootstrap_in_progress" });
		expect(result.content[0]?.text).toContain("Run `codemem sync attempts`");
	});

	it("reports success for the replies the CLI and Viewer give", async () => {
		const cli = await forget(answering('{"id":3,"status":"forgotten"}'));
		const viewer = await forget(answering(""), { status: 200, body: { status: "ok" } });

		expect(cli.details.isError).toBeUndefined();
		expect(viewer.details.isError).toBeUndefined();
	});

	it("doesn't ask the CLI after the Viewer said that the memory's device is someone else's", async () => {
		const body = { error: "Fixture refusal.", code: "forget_device_not_yours" };
		const cli = vi.fn(answering('{"id":3,"status":"forgotten"}'));

		const result = await forget(cli, { status: 403, body });

		expect(cli).not.toHaveBeenCalled();
		expect(result).toEqual({
			content: [{ type: "text", text: "Fixture refusal." }],
			details: { isError: true, code: "forget_device_not_yours" },
		});
	});

	it("keeps the Viewer's refusal when the CLI can't look the memory up", async () => {
		const reply = { status: 409, body: { error: "Fixture refusal.", code: "forget_memory_moved" } };
		const missing = () => {
			throw new Error("spawn codemem ENOENT");
		};

		const result = await forget(missing, reply);

		expect(result).toEqual({
			content: [{ type: "text", text: "Fixture refusal." }],
			details: { isError: true, code: "forget_memory_moved" },
		});
	});
});

describe("memory_remember with a private memory", () => {
	it("goes through the CLI, which refuses the option where it is too old to keep it", async () => {
		const cwd = process.cwd();
		const posted: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = new URL(String(input));
				if (url.pathname === "/api/raw-events/status")
					return jsonOk({ ingest: { available: true } });
				if (url.pathname === "/api/prompt-pack-profile") return matchingProfile(cwd);
				posted.push(url.pathname);
				return jsonOk({ id: 8 });
			}),
		);
		const cliArgs: string[][] = [];
		const client = new PiCodememClient(onlineConfig, createViewerRuntime(), {
			cwd,
			execImpl: async (args) => {
				cliArgs.push([...args]);
				return { stdout: JSON.stringify({ id: 8 }), stderr: "" };
			},
		});

		await installTools(client).memory_remember.execute(
			"t1",
			{ kind: "decision", title: "t", body: "b", visibility: "private" },
			undefined,
		);

		expect(posted).not.toContain("/api/memories/remember");
		const remember = cliArgs.find((args) => args[1] === "remember") ?? [];
		expect(
			remember.slice(remember.indexOf("--visibility"), remember.indexOf("--visibility") + 2),
		).toEqual(["--visibility", "private"]);
	});
});
