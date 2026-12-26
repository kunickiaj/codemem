import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin } from "@opencode/plugin";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

const recallIO = vi.hoisted(() => ({
	appendFile: vi.fn(async (_path: unknown, _data: unknown) => undefined),
	spawn: vi.fn(() => {
		throw new Error("Recall regression tests must not start subprocesses");
	}),
}));

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execSync: vi.fn(() => "test-version"),
	spawn: recallIO.spawn,
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
	appendFile: recallIO.appendFile,
	mkdir: vi.fn(async () => undefined),
}));

const adapterUrl = pathToFileURL(
	path.resolve(import.meta.dirname, "../.opencode/lib/opencode-v2-adapter.js"),
).href;
const adapter = await import(adapterUrl);
const runtimeUrl = pathToFileURL(
	path.resolve(import.meta.dirname, "../.opencode/lib/runtime.js"),
).href;
const runtimeModule = await import(runtimeUrl);
const hostContractUrl = pathToFileURL(
	path.resolve(import.meta.dirname, "../.opencode/lib/host-contract.js"),
).href;
const hostContract = await import(hostContractUrl);

function makeRuntime() {
	return {
		deactivate: vi.fn(),
		dispose: vi.fn(async () => undefined),
		handleEvent: vi.fn(async (_event: Record<string, unknown>) => undefined),
		handleToolResult: vi.fn(async () => undefined),
		reportDiagnostic: vi.fn(async () => undefined),
		sourceCheck: {
			unreadable: vi.fn(async (_sessionID: string, _parts: unknown[]) => new Set<unknown>()),
			replaceText: vi.fn(),
			knows: vi.fn(() => false),
		},
		transformMessages: vi.fn(
			async (
				_input: { sessionID?: string | null },
				_output: { messages?: Array<Record<string, unknown>> },
			): Promise<unknown> => ({ applied: false, surface: "message" }),
		),
		tools: {},
	};
}

const RECALL_TEXT = "[codemem context]\nRemember the adapter contract.";

function makeRecallRuntime(text = RECALL_TEXT) {
	const runtime = makeRuntime();
	runtime.transformMessages.mockImplementation(async (input, output) => {
		const messages = output.messages as Array<{
			info: { id?: string; role: string; sessionID?: string };
			parts: Array<Record<string, unknown>>;
		}>;
		const latestUser = messages.findLast((message) => message.info.role === "user");
		if (!latestUser?.info.id) return { applied: false, surface: "message" };
		latestUser.parts.push({
			id: `codemem-context-${latestUser.info.id}`,
			messageID: latestUser.info.id,
			metadata: { codemem: { attemptId: `attempt-${latestUser.info.id}` } },
			sessionID: input.sessionID,
			synthetic: true,
			text,
			type: "text",
		});
		return { applied: true, surface: "message" };
	});
	return runtime;
}

function userMessage(
	id: string | undefined,
	text: string,
): { id?: string; role: string; content: Array<Record<string, unknown>> } {
	return {
		...(id ? { id } : {}),
		role: "user",
		content: [{ type: "text", text }],
	};
}

function retainedRecallPart(messageID: string, text = RECALL_TEXT) {
	return {
		type: "text",
		text,
		metadata: {
			codemem: { v: 1, digest: "a".repeat(64), items: [] },
			codememPart: { v: 1, synthetic: true, id: `codemem-context-${messageID}` },
		},
	};
}

function recallText(message: { content: Array<Record<string, unknown>> } | undefined) {
	const part = message?.content.find((part) => {
		const metadata = part.metadata as Record<string, unknown> | undefined;
		return part.text === RECALL_TEXT && metadata?.codememPart != null;
	});
	return typeof part?.text === "string" ? part.text : undefined;
}

function makeContext(
	events: readonly unknown[] = [],
	options: {
		contextHookError?: Error;
		eventError?: Error;
		hookError?: Error;
		stuck?: boolean;
		stuckDispose?: boolean;
		stuckTransformDispose?: boolean;
		transformError?: Error;
	} = {},
) {
	const aborted = { value: false };
	const drained = { value: false };
	const contextDispose = vi.fn(async () => undefined);
	const hookDispose = vi.fn(async () => {
		if (options.stuckDispose) await new Promise(() => {});
	});
	const transformDispose = vi.fn(async () => {
		if (options.stuckTransformDispose) await new Promise(() => {});
	});
	const addedTools: Array<Record<string, unknown>> = [];
	let contextHook: ((input: Record<string, unknown>) => Promise<void>) | undefined;
	let toolHook: ((input: unknown) => Promise<void>) | undefined;
	let toolTransform:
		| ((editor: { add: (tool: Record<string, unknown>) => void }) => void)
		| undefined;
	const location = {
		directory: "/repo/worktree/nested",
		project: { id: "project", directory: "/repo/worktree", canonical: "/repo" },
	};
	const context = {
		location,
		event: {
			subscribe: async function* ({ signal }: { signal: AbortSignal }) {
				for (const event of events) yield event;
				drained.value = true;
				if (options.eventError) throw options.eventError;
				if (options.stuck) await new Promise(() => {});
				await new Promise<void>((_resolve, reject) => {
					const abort = () => {
						aborted.value = true;
						reject(new DOMException("aborted", "AbortError"));
					};
					if (signal.aborted) abort();
					else signal.addEventListener("abort", abort, { once: true });
				});
			},
		},
		session: {
			get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
				id: sessionID,
				projectID: location.project.id,
				location: { directory: location.directory },
			})),
			hook: vi.fn(
				async (name: string, callback: (input: Record<string, unknown>) => Promise<void>) => {
					if (name === "context" && options.contextHookError) throw options.contextHookError;
					if (name === "context") contextHook = callback;
					return { dispose: contextDispose };
				},
			),
		},
		tool: {
			hook: vi.fn(async (_name: string, callback: (input: unknown) => Promise<void>) => {
				if (options.hookError) throw options.hookError;
				toolHook = callback;
				return { dispose: hookDispose };
			}),
			transform: vi.fn(
				async (callback: (editor: { add: (tool: Record<string, unknown>) => void }) => void) => {
					if (options.transformError) throw options.transformError;
					toolTransform = callback;
					callback({ add: (tool) => addedTools.push(tool) });
					return { dispose: transformDispose };
				},
			),
		},
	};
	return {
		aborted,
		drained,
		addedTools,
		context,
		contextDispose,
		hookDispose,
		invokeContext: (input: Record<string, unknown>) => contextHook?.(input),
		invokeTool: (input: unknown) => toolHook?.(input),
		invokeTransform: () => toolTransform?.({ add: (tool) => addedTools.push(tool) }),
		transformDispose,
	};
}

type EventStream = Awaited<ReturnType<Plugin.Context["event"]["subscribe"]>>;
type OpenCodeEvent = EventStream extends AsyncIterable<infer Event> ? Event : never;
type InboxEvent = Extract<OpenCodeEvent, { type: "session.inbox.enqueued" }>;
type StepEndedEvent = Extract<OpenCodeEvent, { type: "session.step.ended" }>;
type ExecutionEvent = Extract<
	OpenCodeEvent,
	{ type: `session.execution.${"succeeded" | "failed" | "interrupted"}` }
>;

function assertToolHookContract(hook: Plugin.Context["tool"]["hook"]) {
	return hook("execute.after", (input) => {
		expectTypeOf(input.status).toEqualTypeOf<"completed" | "error">();
		expectTypeOf(input.sessionID).toBeString();
		expectTypeOf(input.tool).toBeString();
		if (input.status === "error") expectTypeOf(input.error).not.toBeNever();
	});
}

describe("pinned OpenCode 2 adapter types", () => {
	it("reads authoritative session location through the pinned SDK", () => {
		type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
		expectTypeOf<Session>().toMatchTypeOf<{
			id: string;
			projectID: string;
			location: { directory: string; workspaceID?: string };
		}>();
	});
	it("derives capture event and tool shapes from Plugin.Context", () => {
		expectTypeOf<InboxEvent["data"]>().toMatchTypeOf<{
			sessionID: string;
			inboxID: string;
			item: { type: string };
		}>();
		expectTypeOf<StepEndedEvent["data"]>().toMatchTypeOf<{
			sessionID: string;
			assistantMessageID: string;
			finish: string;
			tokens: object;
		}>();
		expectTypeOf<ExecutionEvent["data"]>().toMatchTypeOf<{ sessionID: string }>();
		expectTypeOf(assertToolHookContract).toBeFunction();
	});
});

const capturePrompt = (sessionID: string, id: string, directory?: string) => ({
	id,
	type: "session.inbox.enqueued",
	...(directory ? { location: { directory } } : {}),
	data: {
		sessionID,
		inboxID: id,
		item: { type: "user", payload: { text: `Synthetic ${sessionID} prompt` } },
	},
});

function supervisedHttpFixture() {
	const endpoint = "http://127.0.0.1:12345/chat/completions";
	const marker = `pending-context-${crypto.randomUUID()}`;
	const content = `prompt[codemem context]\n${marker}`;

	function primary(text = content, url = endpoint) {
		const body = JSON.stringify({ messages: [{ role: "user", content: text }] });
		const headers = { "content-type": "application/json", "content-length": String(body.length) };
		return {
			kind: "primary",
			sessionID: "session",
			request: new Request(url, { method: "POST", headers, body }),
		};
	}

	async function setup({
		enabled = true,
		ordinaryText,
		target = endpoint,
	}: {
		enabled?: boolean;
		ordinaryText?: string;
		target?: string;
	} = {}) {
		const { context } = makeContext([]);
		const release = vi.fn(async () => `${RECALL_TEXT} ✓`);
		const turn = {
			sessionID: "session",
			surface: "message",
			marker,
			enabled,
			release,
			ordinaryText,
		};
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRuntime(),
			supervisedHttpRecall: { endpoint: target, take: () => turn },
		})(context);
		const run = context.session.hook.mock.calls.find(([name]) => name === "http.request")?.[1];
		if (!run) throw new Error("Missing HTTP hook");
		return { run, cleanup, release, turn };
	}
	return { setup, primary, content, endpoint, marker };
}

describe("ordinary context during supervised Viewer delivery", () => {
	const { endpoint, primary } = supervisedHttpFixture();
	async function setup() {
		const fixture = makeContext();
		const runtime = makeRecallRuntime();
		const release = vi.fn(async () => `${RECALL_TEXT} corrected`);
		let pending: unknown;
		const channel = {
			endpoint,
			prepare: () => (snapshot: object) => {
				pending = { ...snapshot, enabled: true, release };
				return true;
			},
			take: () => {
				const turn = pending;
				pending = undefined;
				return turn;
			},
		};
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => ({ ...runtime, createViewerRecall: () => channel }),
			supervisedViewerEndpoint: endpoint,
		})(fixture.context);
		const run = fixture.context.session.hook.mock.calls.find(
			([name]) => name === "http.request",
		)?.[1];
		if (!run) throw new Error("Missing HTTP hook");
		async function stage(model: object | undefined) {
			const input = { model, sessionID: "session", messages: [userMessage("latest", "prompt")] };
			await fixture.invokeContext(input);
			expect(input.messages[0]?.content[1]?.text).toBe(RECALL_TEXT);
			return { model, ...primary(`prompt${RECALL_TEXT}`) };
		}
		return { stage, run, cleanup, release };
	}

	async function stageMismatch(
		reason: string,
		stage: Awaited<ReturnType<typeof setup>>["stage"],
		model: object,
	) {
		const input = await stage(reason === "missing" ? undefined : model);
		switch (reason) {
			case "endpoint":
				input.request = primary(`prompt${RECALL_TEXT}`, `${endpoint}?other`).request;
				break;
			case "encoding":
				input.request.headers.set("content-encoding", "gzip");
				break;
			case "cloned":
				input.model = {};
				break;
			case "reuse":
				await stage(model);
				break;
			case "overlap":
				await stage({});
				break;
			case "duplicate":
				input.request = primary(`${RECALL_TEXT}${RECALL_TEXT}`).request;
				break;
			case "abort":
				input.request = new Request(input.request, { signal: AbortSignal.abort() });
				break;
		}
		return input;
	}

	it.each([
		"bypass",
		"endpoint",
		"encoding",
		"cloned",
		"reuse",
		"overlap",
		"missing",
		"duplicate",
		"abort",
	])("keeps ordinary text and never releases for %s", async (reason) => {
		const { stage, run, cleanup, release } = await setup();
		try {
			const model = {};
			const input = await stageMismatch(reason, stage, model);
			const original = input.request;
			if (reason !== "bypass") await run(input);
			expect(input.request).toBe(original);
			expect(await original.text()).toContain(JSON.stringify(RECALL_TEXT).slice(1, -1));
			if (reason !== "bypass") await run({ model, ...primary(`prompt${RECALL_TEXT}`) });
			expect(release).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it.each(["fresh", "superseded"])("rechecks the %s request after release", async (mode) => {
		const { stage, run, cleanup, release } = await setup();
		try {
			const model = {};
			const input = await stage(model);
			if (mode === "superseded")
				release.mockImplementationOnce(async () => {
					await stage({});
					return `${RECALL_TEXT} corrected`;
				});
			await run(input);
			const expected = mode === "fresh" ? `${RECALL_TEXT} corrected` : RECALL_TEXT;
			expect(await input.request.text()).toBe(await primary(`prompt${expected}`).request.text());
			const retry = { model, ...primary(`prompt${RECALL_TEXT}`) };
			await run(retry);
			expect(await retry.request.text()).toBe(await primary(`prompt${RECALL_TEXT}`).request.text());
			expect(release).toHaveBeenCalledOnce();
		} finally {
			await cleanup();
		}
	});
});

it("keeps exact-turn feedback out of tools, events and the notification drain", async () => {
	const fixture = makeContext();
	const runtime = makeRuntime();
	const reviewTurn = vi.fn(async () => ({ targets: [{ excerpt: "private excerpt" }] }));
	const emit = vi.fn();
	const dispose = vi.fn();
	type Handler = (input: object, call: { signal: AbortSignal }) => Promise<unknown>;
	const services: Record<string, Record<string, Handler>> = {};
	Object.assign(fixture.context, {
		rpc: {
			register: async ({ id }: { id: string }, handlers: Record<string, Handler>) => {
				services[id] = handlers;
				return { dispose, events: { emit } };
			},
		},
	});
	const cleanup = await adapter.createOpenCodeV2Adapter({
		viewerContextRecall: true,
		createRuntime: async () => ({ ...runtime, reviewTurn }),
	})(fixture.context);
	const feedback = services["codemem.feedback"];
	const drain = services["codemem.notifications"]?.drain;
	if (!feedback?.listTurn || !drain) throw new Error("Missing RPC registration");
	const call = { signal: new AbortController().signal };
	const turn = { sessionId: "ses_one", messageId: "msg_one" };
	try {
		expect(Object.keys(feedback).sort()).toEqual([
			"listTurn",
			"rateTurn",
			"setTraining",
			"suggestTurn",
			"trainingPreferences",
		]);
		expect(await feedback.listTurn({ ...turn, messageId: " " }, call)).toEqual({
			unavailable: true,
		});
		fixture.context.session.get.mockResolvedValueOnce({
			id: turn.sessionId,
			projectID: "other",
			location: fixture.context.location,
		});
		expect(await feedback.listTurn(turn, call)).toEqual({ unavailable: true });
		expect(reviewTurn).not.toHaveBeenCalled();
		expect(await feedback.listTurn(turn, call)).toEqual({
			targets: [{ excerpt: "private excerpt" }],
		});
		expect(reviewTurn).toHaveBeenCalledWith(
			{ kind: "listTurn", ...turn },
			expect.objectContaining({ directory: fixture.context.location.directory }),
		);
		reviewTurn.mockImplementationOnce(async () => {
			fixture.context.location.directory = "/other";
			return { targets: [{ excerpt: "private excerpt" }] };
		});
		expect(await feedback.listTurn(turn, call)).toEqual({ unavailable: true });
		expect(await drain({}, call)).toEqual({ notices: [] });
		expect(fixture.addedTools).toEqual([]);
		for (const spy of [
			emit,
			runtime.handleEvent,
			runtime.handleToolResult,
			runtime.transformMessages,
			runtime.reportDiagnostic,
		])
			expect(spy).not.toHaveBeenCalled();
	} finally {
		await cleanup();
	}
	expect(dispose).toHaveBeenCalledTimes(2);
	expect(await feedback.listTurn(turn, call)).toEqual({ unavailable: true });
});

async function setupCorrection(surface: string) {
	const fixture = makeContext();
	const runtime = makeRecallRuntime();
	const transform = runtime.transformMessages.getMockImplementation();
	if (!transform) throw new Error("Missing fixture transform");
	let fresh = true;
	runtime.transformMessages.mockImplementation(async (input, output) => {
		await transform(input, output);
		return { applied: true, surface, viewerAttemptId: fresh ? "fresh" : undefined };
	});
	const releaseViewerContext = vi.fn(async () => "[codemem context]\nnew fact");
	const cleanup = await adapter.createOpenCodeV2Adapter({
		viewerContextRecall: true,
		createRuntime: async () => ({ ...runtime, releaseViewerContext }),
	})(fixture.context);
	const input = { sessionID: "session", system: [], messages: [userMessage("latest", "prompt")] };
	return {
		fixture,
		digest: () =>
			(
				runtime.transformMessages.mock.calls.at(-1) as unknown as [
					unknown,
					unknown,
					{ suppliedTurn: { digest: Promise<string> } },
				]
			)[2].suppliedTurn.digest,
		releaseViewerContext,
		sourceCheck: runtime.sourceCheck,
		cleanup,
		input,
		optOut: () => {
			fresh = false;
		},
	};
}

describe("Viewer corrections during context preparation", () => {
	it.each(["message", "system"])(
		"removes a returned correction on the next %s retrieval",
		async (surface) => {
			const { fixture, releaseViewerContext, cleanup, input, optOut, digest } =
				await setupCorrection(surface);
			try {
				expect(fixture.context.session.hook.mock.calls.map(([name]) => name)).toEqual(["context"]);
				await fixture.invokeContext(input);
				expect(JSON.stringify(input)).toContain("new fact");
				expect(await digest()).toBe(
					createHash("sha256").update("[codemem context]\nnew fact").digest("hex"),
				);
				const retry = structuredClone(input);
				optOut();
				await fixture.invokeContext(retry);
				expect(JSON.stringify(retry)).not.toContain("new fact");
				expect(JSON.stringify(retry)).toContain("Remember the adapter contract.");
				expect(await digest()).toBe(createHash("sha256").update(RECALL_TEXT).digest("hex"));
				expect(releaseViewerContext).toHaveBeenCalledOnce();
				expect(JSON.stringify(input)).toContain("new fact");
			} finally {
				await cleanup();
			}
		},
	);

	it("retains the ordinary pack on a failed Viewer check", async () => {
		const { fixture, releaseViewerContext, cleanup, input } = await setupCorrection("message");
		try {
			releaseViewerContext.mockRejectedValueOnce(new Error("Viewer unavailable"));
			await fixture.invokeContext(input);
			expect(releaseViewerContext).toHaveBeenCalledOnce();
			expect(recallText(input.messages[0])).toBe(RECALL_TEXT);
		} finally {
			await cleanup();
		}
	});
});

describe("the age of a Viewer correction", () => {
	it.each([
		["sends", 200, "[codemem context]\nnew fact"],
		["goes back from", 300, RECALL_TEXT],
		["goes back from", Number.NaN, RECALL_TEXT],
	])("%s a correction that is %s ms old after the last check", async (_label, waited, expected) => {
		const { fixture, sourceCheck, cleanup, input, digest } = await setupCorrection("message");
		let now = 1_000;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		sourceCheck.unreadable.mockImplementationOnce(async () => {
			now += waited;
			return new Set();
		});
		try {
			await fixture.invokeContext(input);
			expect(input.messages[0]?.content.at(-1)?.text).toBe(expected);
			expect(await digest()).toBe(createHash("sha256").update(expected).digest("hex"));
		} finally {
			clock.mockRestore();
			await cleanup();
		}
	});

	it("goes back to the ordinary pack when the Viewer's answer took too long", async () => {
		const { fixture, releaseViewerContext, cleanup, input } = await setupCorrection("message");
		let now = 1_000;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		releaseViewerContext.mockImplementationOnce(async () => {
			now += 300;
			return "[codemem context]\nnew fact";
		});
		try {
			await fixture.invokeContext(input);
			expect(recallText(input.messages[0])).toBe(RECALL_TEXT);
		} finally {
			clock.mockRestore();
			await cleanup();
		}
	});

	it("checks a corrected part as the pack that it replaced", async () => {
		const { fixture, sourceCheck, cleanup, input } = await setupCorrection("message");
		try {
			await fixture.invokeContext(input);
			expect(input.messages[0]?.content.at(-1)?.text).toBe("[codemem context]\nnew fact");
			expect(sourceCheck.unreadable).toHaveBeenCalledOnce();
			expect(sourceCheck.unreadable.mock.calls[0]?.[1]).toEqual([
				expect.objectContaining({ text: RECALL_TEXT }),
			]);
		} finally {
			await cleanup();
		}
	});

	it("reports nothing as supplied when the last check removes the part", async () => {
		const { fixture, sourceCheck, cleanup, input, digest } = await setupCorrection("message");
		sourceCheck.unreadable.mockImplementationOnce(async (_session, parts) => new Set(parts));
		try {
			await fixture.invokeContext(input);
			expect(recallText(input.messages[0])).toBeUndefined();
			expect(await digest()).toBe("none");
		} finally {
			await cleanup();
		}
	});
});

describe("supervised HTTP recall digest", () => {
	const { endpoint } = supervisedHttpFixture();

	it("hands the fresh attempt to preparation without copying it into the context", async () => {
		const runtime = makeRecallRuntime();
		const transform = runtime.transformMessages.getMockImplementation();
		if (!transform) throw new Error("Missing transform");
		runtime.transformMessages.mockImplementation(async (input, output) => {
			await transform(input, output);
			return { applied: true, surface: "message", viewerAttemptId: "fresh-viewer-id" };
		});
		const fixture = makeContext();
		const prepare = vi.fn();
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			supervisedHttpRecall: { endpoint, prepare, take: () => undefined },
		})(fixture.context);
		try {
			const messages = [userMessage("latest", "prompt")];
			await fixture.invokeContext({ sessionID: "session", messages });
			expect(prepare).toHaveBeenCalledExactlyOnceWith("session", "fresh-viewer-id");
			expect(JSON.stringify(messages)).not.toContain("fresh-viewer-id");
		} finally {
			await cleanup();
		}
	});

	it("binds the frozen staging snapshot to the exact ordinary UTF-8 bytes", async () => {
		const text = "[codemem context]\n  café 你好\r\n\t";
		const fixture = makeContext();
		const accept = vi.fn((_snapshot: { ordinaryText: string; ordinaryDigest: string }) => true);
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRecallRuntime(text),
			supervisedHttpRecall: { endpoint, prepare: async () => accept, take: () => undefined },
		})(fixture.context);
		try {
			await fixture.invokeContext({
				sessionID: "session",
				messages: [userMessage("latest", "prompt")],
			});
			const snapshot = accept.mock.calls[0]?.[0];
			if (!snapshot) throw new Error("Missing staged turn");
			expect(snapshot.ordinaryText).toBe(text);
			expect(snapshot.ordinaryDigest).toBe(
				"8ae95d4d068973944ea15efe4c752b9e41967ea002ac4887d9708ec56a480b2b",
			);
			expect(Reflect.set(snapshot, "ordinaryText", "changed")).toBe(false);
			expect(Reflect.set(snapshot, "ordinaryDigest", "changed")).toBe(false);
		} finally {
			await cleanup();
		}
	});
});

describe("supervised HTTP recall staging", () => {
	const { endpoint } = supervisedHttpFixture();

	it("keeps a changed system part when preparation finishes", async () => {
		const runtime = makeRecallRuntime();
		const transform = runtime.transformMessages.getMockImplementation();
		if (!transform) throw new Error("Missing recall transform");
		runtime.transformMessages.mockImplementation(async (input, output) => {
			await transform(input, output);
			return { applied: true, surface: "system" };
		});
		const fixture = makeContext();
		const system: Array<{ text: string }> = [];
		const accept = vi.fn(() => true);
		const prepare = vi.fn(async () => {
			const part = system.at(-1);
			if (!part) throw new Error("Missing system recall");
			part.text = "changed";
			return accept;
		});
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			supervisedHttpRecall: { endpoint, prepare, take: () => undefined },
		})(fixture.context);
		try {
			await fixture.invokeContext({
				sessionID: "session",
				messages: [userMessage("latest", "prompt")],
				system,
			});
			expect(system.at(-1)?.text).toBe("changed");
			expect(accept).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it.each([
		"ready",
		"declined",
		"failed",
		"changed",
		"moved",
		"duplicate",
		"session",
		"refused",
	] as const)("stages only the current outgoing copy when preparation is %s", async (mode) => {
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const input = { sessionID: "session", messages: [userMessage("latest", "prompt")] };
		const accept = vi.fn((_snapshot: { marker: string }) => mode !== "refused");
		const prepare = vi.fn(async () => {
			const parts = input.messages[0]?.content;
			if (!parts?.[1]) throw new Error("Missing ordinary recall");
			switch (mode) {
				case "failed":
					throw new Error("unavailable");
				case "declined":
					return;
				case "changed":
					parts[1].text = "changed";
					break;
				case "session":
					input.sessionID = "other";
					break;
				case "moved":
					input.messages.push(userMessage("next", "next"));
					break;
				case "duplicate":
					parts.push(retainedRecallPart("latest"));
					break;
			}
			return accept;
		});
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			supervisedHttpRecall: { endpoint, prepare, take: () => undefined },
		})(fixture.context);
		try {
			await fixture.invokeContext(input);
			expect(prepare).toHaveBeenCalledWith("session");
			expect(runtime.reportDiagnostic).not.toHaveBeenCalled();
			const canonical = runtime.transformMessages.mock.calls[0]?.[1];
			expect(canonical).toBeDefined();
			const outgoing = input.messages[0]?.content[1]?.text;
			expect(JSON.stringify(canonical)).not.toContain("pending-context-");
			if (mode !== "ready") {
				expect(accept).toHaveBeenCalledTimes(mode === "refused" ? 1 : 0);
				expect(JSON.stringify(input)).not.toContain("pending-context-");
				expect(outgoing).toBe(mode === "changed" ? "changed" : RECALL_TEXT);
				return;
			}
			expect(accept).toHaveBeenCalledOnce();
			const snapshot = accept.mock.calls[0]?.[0];
			if (!snapshot) throw new Error("Missing staged turn");
			expect(snapshot).toMatchObject({
				sessionID: "session",
				surface: "message",
				ordinaryText: RECALL_TEXT,
				marker: expect.stringMatching(/^pending-context-/),
			});
			expect(outgoing).toBe(`[codemem context]\n${snapshot.marker}`);
		} finally {
			await cleanup();
		}
	});
});

describe("supervised HTTP recall opt-out", () => {
	const { setup, primary, content } = supervisedHttpFixture();
	it("does not register an HTTP hook at standard startup", async () => {
		const { context } = makeContext([]);
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRuntime(),
		})(context);
		await cleanup();
		expect(context.session.hook.mock.calls.map(([name]) => name)).not.toContain("http.request");
	});

	it("restores ordinary recall when a turn is disabled during release", async () => {
		const { run, cleanup, release, turn } = await setup({ ordinaryText: RECALL_TEXT });
		release.mockImplementationOnce(async () => {
			turn.enabled = false;
			return `${RECALL_TEXT} ✓`;
		});
		const input = primary();
		await run(input);
		turn.enabled = true;
		await run(primary());
		await cleanup();
		expect(release).toHaveBeenCalledOnce();
		expect(await input.request.text()).toBe(await primary(`prompt${RECALL_TEXT}`).request.text());
	});

	it("honors a turn disabled while reading the request body", async () => {
		const { run, cleanup, release, turn } = await setup({ ordinaryText: RECALL_TEXT });
		const input = primary();
		const running = run(input);
		turn.enabled = false;
		await running;
		await cleanup();
		expect(release).not.toHaveBeenCalled();
		expect(await input.request.text()).toBe(await primary(`prompt${RECALL_TEXT}`).request.text());
	});

	it.each(["matching", "duplicate", "missing"] as const)(
		"restores only a unique marker on a disabled turn (%s)",
		async (reason) => {
			const { run, cleanup, release } = await setup({ enabled: false, ordinaryText: RECALL_TEXT });
			const texts = { matching: content, duplicate: content.repeat(2), missing: "prompt" };
			const input = primary(texts[reason]);
			const original = input.request;
			await run(input);
			await cleanup();
			expect(release).not.toHaveBeenCalled();
			if (reason === "matching")
				expect(await input.request.text()).toBe(
					await primary(`prompt${RECALL_TEXT}`).request.text(),
				);
			else expect(input.request).toBe(original);
		},
	);
});

describe("supervised Responses recall", () => {
	const { setup, primary, content, endpoint } = supervisedHttpFixture();
	const target = new URL("/responses", endpoint).href;
	function responsesBody(scenario: string) {
		if (scenario === "system")
			return JSON.stringify({ input: [{ type: "message", role: "developer", content }] });
		const context = { type: "input_text", text: content };
		const parts = [context];
		if (scenario === "earlier part") parts.push({ type: "input_text", text: "later" });
		if (scenario === "duplicate") parts.push(context);
		const role = scenario === "wrong role" ? "assistant" : "user";
		return JSON.stringify({ input: [{ type: "message", role, content: parts }] });
	}
	function responsesRequest(scenario: string, body: string) {
		const input = primary(content, target);
		if (scenario === "chat") return input;
		input.request = new Request(input.request, { body });
		input.request.headers.set("content-length", String(Buffer.byteLength(body)));
		if (scenario === "compressed") input.request.headers.set("content-encoding", "gzip");
		return input;
	}
	it.each([
		"current",
		"system",
		"off",
		"wrong role",
		"earlier part",
		"duplicate",
		"chat",
		"compressed",
	])("matches only the selected Responses input: %s", async (scenario) => {
		const { run, cleanup, release, turn } = await setup({
			target,
			ordinaryText: RECALL_TEXT,
			enabled: scenario !== "off",
		});
		const body = responsesBody(scenario);
		if (scenario === "system") turn.surface = "system";
		const input = responsesRequest(scenario, body);
		const original = input.request;
		await run(input);
		await cleanup();
		const adaptive = scenario === "current" || scenario === "system";
		expect(release).toHaveBeenCalledTimes(adaptive ? 1 : 0);
		if (!adaptive && scenario !== "off") {
			expect(input.request).toBe(original);
			return;
		}
		const text = adaptive ? `${RECALL_TEXT} ✓` : RECALL_TEXT;
		const expected = body.replace(JSON.stringify(content), JSON.stringify(`prompt${text}`));
		expect(await input.request.text()).toBe(expected);
		expect(input.request.headers.get("content-length")).toBe(String(Buffer.byteLength(expected)));
	});
});

describe("supervised HTTP recall", () => {
	const { setup, primary, content, endpoint, marker } = supervisedHttpFixture();
	it.each(["off", "session", "endpoint", "duplicate", "auxiliary", "disposed", "error"])(
		"withholds the candidate on %s",
		async (reason) => {
			const { run, cleanup, release } = await setup({ enabled: reason !== "off" });
			const input = primary(
				reason === "duplicate" ? content.repeat(2) : content,
				reason === "endpoint" ? `${endpoint}?other` : endpoint,
			);
			if (reason === "session") input.sessionID = "other";
			if (reason === "auxiliary") input.kind = "title";
			if (reason === "disposed") await cleanup();
			if (reason === "error") release.mockRejectedValueOnce(new Error("unavailable"));
			const original = input.request;
			await run(input);
			await cleanup();
			expect(input.request).toBe(original);
			expect(release).toHaveBeenCalledTimes(reason === "error" ? 1 : 0);
		},
	);

	it.each(["error", "empty", "invalid", "marker"])(
		"restores ordinary recall once on %s",
		async (reason) => {
			const ordinary = `${RECALL_TEXT} 你好`;
			const { run, cleanup, release } = await setup({ ordinaryText: ordinary });
			if (reason === "error") release.mockRejectedValueOnce(new Error("unavailable"));
			if (reason === "empty") release.mockResolvedValueOnce("[codemem context]\n ");
			if (reason === "invalid") release.mockResolvedValueOnce("invalid");
			if (reason === "marker") release.mockResolvedValueOnce(`[codemem context]\n${marker}`);
			const input = primary();
			const retry = primary();
			const original = retry.request;
			await run(input);
			await run(retry);
			await cleanup();
			const body = await input.request.text();
			expect(body).toBe(await primary(`prompt${ordinary}`).request.text());
			expect(input.request.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
			expect(retry.request).toBe(original);
			expect(release).toHaveBeenCalledOnce();
		},
	);

	it.each(["replaced", "aborted", "disposed"])(
		"skips fallback when the request is %s",
		async (reason) => {
			const { run, cleanup, release } = await setup({ ordinaryText: RECALL_TEXT });
			const input = primary();
			const controller = new AbortController();
			input.request = new Request(input.request, { signal: controller.signal });
			const expected = reason === "replaced" ? primary("other").request : input.request;
			release.mockImplementationOnce(async () => {
				if (reason === "replaced") input.request = expected;
				if (reason === "aborted") controller.abort();
				if (reason === "disposed") await cleanup();
				throw new Error("unavailable");
			});
			await run(input);
			if (reason !== "disposed") await cleanup();
			expect(release).toHaveBeenCalledOnce();
			expect(input.request).toBe(expected);
		},
	);

	it.each(["endpoint", "session", "encoding"])(
		"keeps the matching turn after an unrelated request (%s)",
		async (reason) => {
			const { run, cleanup, release } = await setup();
			const unrelated = primary(content, reason === "endpoint" ? `${endpoint}?other` : endpoint);
			if (reason === "session") unrelated.sessionID = "other";
			if (reason === "encoding") unrelated.request.headers.set("content-encoding", "gzip");
			await run(unrelated);
			expect(release).not.toHaveBeenCalled();
			const input = primary(`"你好"\n${content}`);
			await run(input);
			await cleanup();
			expect(release).toHaveBeenCalledOnce();
			expect(await input.request.text()).toBe(
				JSON.stringify({ messages: [{ role: "user", content: `"你好"\nprompt${RECALL_TEXT} ✓` }] }),
			);
		},
	);

	it("replaces only the outgoing copy once and counts UTF-8 bytes", async () => {
		const { run, cleanup, release } = await setup();
		const input = primary();
		const retry = primary();
		const original = input.request;
		await run(input);
		await run(retry);
		await cleanup();
		expect(release).toHaveBeenCalledOnce();
		const body = await input.request.text();
		expect(input.request.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
		expect(JSON.parse(body).messages[0].content).toBe(`prompt${RECALL_TEXT} ✓`);
		expect(await original.text()).toBe(await retry.request.text());
	});
});

describe("OpenCode 2 checkout provider", () => {
	it.each([undefined, false, "true", true])(
		"uses the runtime as receiver only for explicit viewer opt-in (%j)",
		async (checkoutViaViewer) => {
			const runtime = { ...makeRuntime(), createCheckoutShadow: vi.fn() };
			const cleanup = await adapter.createOpenCodeV2Adapter({
				createRuntime: async () => runtime,
				checkoutViaViewer,
			})(makeContext([]).context);
			try {
				if (checkoutViaViewer !== true) {
					expect(runtime.createCheckoutShadow).not.toHaveBeenCalled();
					return;
				}
				expect(runtime.createCheckoutShadow).toHaveBeenCalledExactlyOnceWith({
					root: "/repo/worktree",
					canonical: "/repo",
					directory: "/repo/worktree/nested",
				});
				expect(runtime.createCheckoutShadow.mock.contexts[0]).toBe(runtime);
			} finally {
				await cleanup();
			}
		},
	);

	it("prepares an owned inbox through the Viewer using the adapter timeout", async () => {
		const fixture = makeContext([capturePrompt("chat", "a", "/repo/worktree/nested")]);
		const manager = { prepare: vi.fn(), invalidate: vi.fn(), stop: vi.fn() };
		const runtime = { ...makeRuntime(), createCheckoutShadow: () => ({ manager }) };
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			checkoutViaViewer: true,
			eventTaskTimeoutMs: 500,
		})(fixture.context);
		try {
			await vi.waitFor(() =>
				expect(manager.prepare).toHaveBeenCalledExactlyOnceWith({
					directory: "/repo/worktree/nested",
					sessionID: "chat",
				}),
			);
			expect(manager.invalidate).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it("prefers an injected factory even when the viewer is requested", async () => {
		const runtime = { ...makeRuntime(), createCheckoutShadow: vi.fn() };
		const factory = vi.fn();
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			checkoutViaViewer: true,
			createCheckoutShadow: factory,
		})(makeContext([]).context);
		try {
			expect(factory).toHaveBeenCalledOnce();
			expect(runtime.createCheckoutShadow).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});
});

it("checks inbox ownership off the prompt path and invalidates on moves, deletion or ownership loss", async () => {
	const fixture = makeContext([
		capturePrompt("chat", "a", "/repo/worktree/nested"),
		{ type: "session.moved", data: { sessionID: "moved" } },
		{ type: "session.deleted", data: { sessionID: "deleted" } },
	]);
	const runtime = makeRuntime();
	const pending = Promise.withResolvers<void>();
	const invalidate = vi.fn();
	const checked = vi.fn();
	const prepare = vi.fn(async (id: string, owned: () => Promise<boolean>) => {
		checked(id, await owned());
		await pending.promise;
	});
	const start = vi.fn(() => ({ prepare, invalidate }));
	const cleanup = await adapter.createOpenCodeV2Adapter({
		viewerContextRecall: true,
		createRuntime: async () => ({ ...runtime, registration: { start } }),
	})(fixture.context);
	try {
		await vi.waitFor(() => expect(fixture.drained.value).toBe(true));
		expect(start).toHaveBeenCalledWith(
			expect.objectContaining({
				directory: "/repo/worktree/nested",
				root: "/repo/worktree",
				canonical: "/repo",
			}),
			expect.any(AbortSignal),
		);
		expect(checked).toHaveBeenCalledWith("chat", true);
		expect(fixture.context.session.get).toHaveBeenCalledWith(
			{ sessionID: "chat" },
			expect.anything(),
		);
		expect(invalidate).toHaveBeenCalledWith("moved");
		expect(invalidate).toHaveBeenCalledWith("deleted");
		await fixture.invokeContext({ sessionID: "chat", messages: [] });
		expect(runtime.transformMessages).toHaveBeenCalledOnce();
		fixture.context.session.get.mockResolvedValueOnce({
			id: "chat",
			projectID: "foreign",
			location: fixture.context.location,
		});
		await fixture.invokeContext({ sessionID: "chat", messages: [] });
		expect(invalidate).toHaveBeenCalledWith("chat");
	} finally {
		pending.resolve();
		await cleanup();
	}
});

describe("OpenCode 2 checkout shadow", () => {
	it("retires setup when the host project changes even if the session follows it", async () => {
		const fixture = makeContext();
		const manager = { read: vi.fn(), stop: vi.fn() };
		const factory = vi.fn(() => ({ manager, observe: vi.fn() }));
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRuntime(),
			createCheckoutShadow: factory,
		})(fixture.context);
		try {
			expect(factory).toHaveBeenCalledExactlyOnceWith({
				root: "/repo/worktree",
				canonical: "/repo",
				directory: "/repo/worktree/nested",
			});
			fixture.context.location.project.id = "other";
			await fixture.invokeContext({ sessionID: "moved", messages: [] });
			expect(manager.stop).toHaveBeenCalledOnce();
			fixture.context.location.project.id = "project";
			await fixture.invokeContext({ sessionID: "moved", messages: [] });
			expect(manager.read).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it.each(["directory", "project"] as const)(
		"skips setup preparation with blank %s",
		async (field) => {
			const fixture = makeContext([]);
			const { location } = fixture.context;
			if (field === "directory") location.directory = " ";
			else location.project.id = " ";
			const warm = vi.fn();
			const cleanup = await adapter.createOpenCodeV2Adapter({
				createRuntime: async () => makeRuntime(),
				createCheckoutShadow: () => ({ warm, manager: { stop: vi.fn() } }),
			})(fixture.context);
			await cleanup();
			expect(warm).not.toHaveBeenCalled();
		},
	);

	it("does not trust an inbox published before a move or in another location", async () => {
		const fixture = makeContext([
			capturePrompt("away", "a", "/repo/worktree/nested"),
			capturePrompt("foreign", "b", "/elsewhere"),
		]);
		fixture.context.session.get.mockResolvedValueOnce({
			id: "away",
			projectID: "project",
			location: { directory: "/elsewhere" },
		});
		const manager = { prepare: vi.fn(), invalidate: vi.fn(), stop: vi.fn() };
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRuntime(),
			createCheckoutShadow: () => ({ manager }),
		})(fixture.context);
		try {
			await vi.waitFor(() => expect(manager.invalidate).toHaveBeenCalledTimes(2));
			expect(manager.prepare).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it("deletion retires a pending ownership check even when the deleted session is unavailable", async () => {
		const sessionID = "deleted";
		const fixture = makeContext([
			capturePrompt(sessionID, "a", "/repo/worktree/nested"),
			{ type: "session.deleted", data: { sessionID } },
		]);
		const get = fixture.context.session.get;
		const gate = Promise.withResolvers<Awaited<ReturnType<typeof get>>>();
		get.mockImplementationOnce(() => gate.promise).mockRejectedValueOnce(new Error("deleted"));
		const manager = { prepare: vi.fn(), invalidate: vi.fn(), stop: vi.fn() };
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRuntime(),
			createCheckoutShadow: () => ({ manager }),
		})(fixture.context);
		try {
			await vi.waitFor(() => expect(fixture.drained.value).toBe(true));
			expect(manager.invalidate).toHaveBeenCalledWith(sessionID);
			gate.resolve({
				id: sessionID,
				projectID: "project",
				location: { directory: fixture.context.location.directory },
			});
			await new Promise((resolve) => setImmediate(resolve));
			expect(manager.prepare).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it("stops the manager on partial activation", async () => {
		const fixture = makeContext([], { hookError: new Error("registration failed") });
		const stop = vi.fn();
		const warm = vi.fn((_input: { signal: AbortSignal }) => {});
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => makeRuntime(),
			createCheckoutShadow: () => ({ warm, manager: { stop } }),
		});
		await expect(setup(fixture.context)).rejects.toThrow("registration failed");
		expect(warm.mock.calls[0]?.[0].signal.aborted).toBe(true);
		expect(stop).toHaveBeenCalledOnce();
	});
});

describe("OpenCode 2 session capture ownership", () => {
	it("captures each project's prompt and assistant only in its own instance", async () => {
		const events = [
			capturePrompt("session-alpha", "prompt-alpha", "/repo/alpha"),
			capturePrompt("session-beta", "prompt-beta", "/repo/beta"),
			{
				id: "answer-alpha",
				type: "session.text.ended",
				location: { directory: "/repo/alpha" },
				data: {
					sessionID: "session-alpha",
					assistantMessageID: "assistant-alpha",
					text: "Private alpha finding",
				},
			},
			{
				id: "answer-beta",
				type: "session.text.ended",
				location: { directory: "/repo/beta" },
				data: {
					sessionID: "session-beta",
					assistantMessageID: "assistant-beta",
					text: "Shared beta finding",
				},
			},
		];
		const alpha = makeContext(events);
		const beta = makeContext(events);
		alpha.context.location.directory = "/repo/alpha";
		beta.context.location.directory = "/repo/beta";
		const a = makeRuntime();
		const b = makeRuntime();
		const stopA = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => a })(
			alpha.context,
		);
		const stopB = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => b })(
			beta.context,
		);
		try {
			await vi.waitFor(() => {
				expect(a.handleEvent).toHaveBeenCalledTimes(3);
				expect(b.handleEvent).toHaveBeenCalledTimes(3);
			});
			expect(a.handleEvent.mock.calls.every(([event]) => event.sessionID === "session-alpha")).toBe(
				true,
			);
			expect(b.handleEvent.mock.calls.every(([event]) => event.sessionID === "session-beta")).toBe(
				true,
			);
			expect(JSON.stringify(a.handleEvent.mock.calls)).not.toContain("Shared beta finding");
			expect(JSON.stringify(b.handleEvent.mock.calls)).not.toContain("Private alpha finding");
		} finally {
			await stopA();
			await stopB();
		}
	});

	it.each(["another-project", "same-project-worktree"])(
		"ignores events from %s even when lookups are locally scoped",
		async () => {
			const f = makeContext([capturePrompt("foreign", "foreign-prompt", "/repo/other")]);
			const runtime = makeRuntime();
			const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
				f.context,
			);
			await vi.waitFor(() => expect(f.drained.value).toBe(true));
			await cleanup();
			expect(runtime.handleEvent).not.toHaveBeenCalled();
		},
	);

	it("does not cache an ownership decision across a session move", async () => {
		const f = makeContext([capturePrompt("moving", "first"), capturePrompt("moving", "second")]);
		f.context.session.get
			.mockResolvedValueOnce({
				id: "moving",
				projectID: "project",
				location: { directory: f.context.location.directory },
			})
			.mockResolvedValueOnce({
				id: "moving",
				projectID: "project",
				location: { directory: "/repo/other-worktree" },
			});
		const runtime = makeRuntime();
		const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
			f.context,
		);
		try {
			await vi.waitFor(() => expect(f.drained.value).toBe(true));
			expect(f.context.session.get).toHaveBeenCalledTimes(2);
			expect(runtime.handleEvent).toHaveBeenCalledTimes(2);
		} finally {
			await cleanup();
		}
	});
});

describe("OpenCode 2 session capture ownership failures", () => {
	it.each(["missing-api", "lookup-error", "wrong-session", "wrong-project"])(
		"does not capture when ownership is unavailable: %s",
		async (mode) => {
			const f = makeContext([capturePrompt("session-1", "prompt-1")]);
			if (mode === "missing-api")
				Object.defineProperty(f.context.session, "get", { value: undefined });
			if (mode === "lookup-error")
				f.context.session.get.mockRejectedValue(new Error("lookup failed"));
			if (mode === "wrong-session")
				f.context.session.get.mockResolvedValue({
					id: "wrong",
					projectID: "project",
					location: { directory: f.context.location.directory },
				});
			if (mode === "wrong-project")
				f.context.session.get.mockResolvedValue({
					id: "session-1",
					projectID: "other-project",
					location: { directory: f.context.location.directory },
				});
			const runtime = makeRuntime();
			const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
				f.context,
			);
			await vi.waitFor(() => expect(f.drained.value).toBe(true));
			await cleanup();
			expect(runtime.handleEvent).not.toHaveBeenCalled();
		},
	);

	it("does not capture tool results or inject recall for another session location", async () => {
		const f = makeContext();
		f.context.session.get.mockResolvedValue({
			id: "foreign",
			projectID: "project",
			location: { directory: "/repo/other" },
		});
		const runtime = makeRuntime();
		const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
			f.context,
		);
		try {
			await f.invokeTool({
				sessionID: "foreign",
				tool: "read",
				status: "completed",
				result: { output: "Private finding" },
			});
			await f.invokeContext({ sessionID: "foreign", messages: [] });
			expect(runtime.handleToolResult).not.toHaveBeenCalled();
			expect(runtime.transformMessages).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});
});

describe("OpenCode 2 workspace and delegated capture ownership", () => {
	it.each([true, false])(
		"matches workspace identity as well as directory (same=%s)",
		async (same) => {
			const event = capturePrompt("session-1", "prompt-1", "/repo/worktree/nested");
			Object.assign(event.location ?? {}, { workspaceID: same ? "workspace-a" : "workspace-b" });
			const f = makeContext([event]);
			Object.assign(f.context.location, { workspaceID: "workspace-a" });
			f.context.session.get.mockResolvedValue({
				id: "session-1",
				projectID: "project",
				location: Object.assign(
					{ directory: f.context.location.directory },
					{ workspaceID: "workspace-a" },
				),
			});
			const runtime = makeRuntime();
			const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
				f.context,
			);
			try {
				await vi.waitFor(() => expect(f.drained.value).toBe(true));
				expect(runtime.handleEvent).toHaveBeenCalledTimes(same ? 2 : 0);
				expect(f.context.session.get).not.toHaveBeenCalled();
			} finally {
				await cleanup();
			}
		},
	);

	it("does not replace invalid event location evidence with the instance default", async () => {
		const f = makeContext([capturePrompt("session-1", "prompt-1", "relative-directory")]);
		const runtime = makeRuntime();
		const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
			f.context,
		);
		try {
			await vi.waitFor(() => expect(f.drained.value).toBe(true));
			expect(runtime.handleEvent).not.toHaveBeenCalled();
			expect(f.context.session.get).not.toHaveBeenCalled();
			expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_session_ownership_unavailable");
		} finally {
			await cleanup();
		}
	});

	it("retains publication attribution when a queued event precedes the session's current location", async () => {
		const f = makeContext([capturePrompt("foreign", "prompt-1", "/repo/worktree/nested")]);
		f.context.session.get.mockResolvedValue({
			id: "foreign",
			projectID: "project",
			location: { directory: "/repo/other" },
		});
		const runtime = makeRuntime();
		const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
			f.context,
		);
		try {
			await vi.waitFor(() => expect(f.drained.value).toBe(true));
			expect(runtime.handleEvent).toHaveBeenCalledTimes(2);
			expect(f.context.session.get).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});

	it("captures a delegated session from its own location without inheriting its parent's location", async () => {
		const f = makeContext([capturePrompt("child-session", "child-prompt")]);
		f.context.session.get.mockResolvedValue(
			Object.assign(
				{
					id: "child-session",
					projectID: "project",
					location: { directory: f.context.location.directory },
				},
				{ parentID: "foreign-parent" },
			),
		);
		const runtime = makeRuntime();
		const cleanup = await adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime })(
			f.context,
		);
		try {
			await vi.waitFor(() => expect(f.drained.value).toBe(true));
			expect(runtime.handleEvent).toHaveBeenCalledTimes(2);
		} finally {
			await cleanup();
		}
	});
});

describe("OpenCode 2 event translation", () => {
	it("normalizes user, assistant, usage, and lifecycle events", () => {
		const user = adapter.translateV2Event({
			id: "event-user",
			type: "session.inbox.enqueued",
			data: {
				sessionID: "session-1",
				inboxID: "message-user",
				item: { type: "user", payload: { text: "Ship it" } },
			},
		});
		const assistant = adapter.translateV2Event({
			id: "event-text",
			type: "session.text.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				text: "Done",
			},
		});
		const usage = adapter.translateV2Event({
			type: "session.step.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				finish: "stop",
				tokens: { input: 4, output: 2, cache: { read: 1, write: 0 } },
			},
		});

		expect(user.map((event: { type: string }) => event.type)).toEqual([
			"message.updated",
			"message.part.updated",
		]);
		expect(user[1].part.text).toBe("Ship it");
		expect(assistant.map((event: { type: string }) => event.type)).toEqual([
			"message.part.updated",
		]);
		expect(assistant[0].part.text).toBe("Done");
		expect(usage[0].messageInfo).toMatchObject({ role: "assistant", finish: true });
		expect(usage[0].messageInfo.tokens.output).toBe(2);
		expect(
			adapter.translateV2Event({
				type: "session.execution.succeeded",
				data: { sessionID: "session-1" },
			})[0].type,
		).toBe("session.idle");
	});

	it("allowlists events and accumulates usage until a terminal step", () => {
		const translator = adapter.createV2EventTranslator();
		const first = translator.translate({
			type: "session.step.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				finish: "tool-calls",
				tokens: { input: 3, output: 2, reasoning: 1, cache: { read: 4, write: 1 } },
			},
		});
		const terminal = translator.translate({
			type: "session.step.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				finish: "stop",
				tokens: { input: 5, output: 7, reasoning: 2, cache: { read: 6, write: 3 } },
			},
		});

		expect(first).toEqual([]);
		expect(terminal).toHaveLength(1);
		expect(terminal[0].usage).toEqual({
			input: 8,
			output: 9,
			cache: { read: 10, write: 4 },
		});
		expect(translator.translate({ type: "session.text.delta", data: { text: "ignored" } })).toEqual(
			[],
		);
		for (const finish of ["stop", "length", "content-filter", "error", "unknown"]) {
			const terminalTranslator = adapter.createV2EventTranslator();
			expect(
				terminalTranslator.translate({
					type: "session.step.ended",
					data: {
						sessionID: "session-terminal",
						assistantMessageID: `message-${finish}`,
						finish,
						tokens: { input: 1, output: 1 },
					},
				}),
			).toHaveLength(1);
		}
	});
});

describe("OpenCode 2 assistant continuation translation", () => {
	it("finalizes one cumulative assistant message after a tool continuation", () => {
		const translator = adapter.createV2EventTranslator();
		const beforeTool = translator.translate({
			id: "text-before-tool",
			type: "session.text.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				text: "Checking. ",
			},
		});
		const toolStep = translator.translate({
			type: "session.step.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				finish: "tool-calls",
				tokens: { input: 1, output: 1 },
			},
		});
		const afterTool = translator.translate({
			id: "text-after-tool",
			type: "session.text.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				text: "Done.",
			},
		});
		const terminal = translator.translate({
			type: "session.step.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				finish: "stop",
				tokens: { input: 2, output: 2 },
			},
		});

		expect(beforeTool).toHaveLength(1);
		expect(beforeTool[0].part.text).toBe("Checking. ");
		expect(toolStep).toEqual([]);
		expect(afterTool).toHaveLength(1);
		expect(afterTool[0].part.text).toBe("Checking. Done.");
		expect(terminal).toHaveLength(1);
		expect(terminal[0].messageInfo).toMatchObject({
			id: "message-assistant",
			role: "assistant",
			finish: true,
		});
	});

	it("clears unfinished assistant text when a session ends", () => {
		const translator = adapter.createV2EventTranslator();
		translator.translate({
			id: "stale-text",
			type: "session.text.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				text: "Stale",
			},
		});
		translator.translate({
			type: "session.execution.interrupted",
			data: { sessionID: "session-1" },
		});

		const fresh = translator.translate({
			id: "fresh-text",
			type: "session.text.ended",
			data: {
				sessionID: "session-1",
				assistantMessageID: "message-assistant",
				text: "Fresh",
			},
		});

		expect(fresh[0].part.text).toBe("Fresh");
	});
});

describe("OpenCode 2 tool capture", () => {
	it("uses tool-call identity to distinguish otherwise identical captured events", () => {
		const createEvent = (toolCallID: string) =>
			runtimeModule.__testUtils.buildOpencodeAdapterEvent({
				sessionID: "session-1",
				event: {
					type: "tool.execute.after",
					tool: "read",
					args: { path: "/repo/file.ts" },
					result: "ok",
					error: null,
					tool_call_id: toolCallID,
					timestamp: "2026-09-10T12:00:00.000Z",
				},
			});

		expect(createEvent("tool-call-1").event_id).not.toBe(createEvent("tool-call-2").event_id);
	});
});

describe("OpenCode 2 notifications", () => {
	it("publishes runtime notices through the registered RPC bridge", async () => {
		const runtime = makeRuntime();
		const emit = vi.fn(async () => undefined);
		const rpcDispose = vi.fn(async () => undefined);
		let drain: (() => Promise<{ notices: unknown[] }>) | undefined;
		const fixture = makeContext();
		Object.assign(fixture.context, {
			rpc: {
				register: vi.fn(async (_definition, handlers) => {
					drain = handlers.drain;
					return { dispose: rpcDispose, events: { emit } };
				}),
			},
		});
		const createRuntime = vi.fn(
			async (_input: {
				host: {
					notify: ((notice: { message: string; variant: string }) => Promise<void>) | null;
				};
			}) => runtime,
		);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime,
		});
		const cleanup = await setup(fixture.context);
		const notify = createRuntime.mock.calls[0]?.[0].host.notify;

		await notify?.({ message: "Context injected", variant: "success" });

		expect(emit).toHaveBeenCalledWith(
			"notice",
			expect.objectContaining({ message: "Context injected", variant: "success" }),
		);
		await expect(drain?.()).resolves.toEqual({
			notices: [expect.objectContaining({ message: "Context injected", variant: "success" })],
		});
		await cleanup?.();
		expect(rpcDispose).toHaveBeenCalledOnce();
	});

	it("publishes an injection notice after real runtime recall", async () => {
		const fixture = await makeRuntimeRecallFixture();
		try {
			const input = { sessionID: "session-notice", messages: [userMessage("user-1", "Recall")] };

			await fixture.invokeContext(input);

			expect(injectedTexts(input.messages[0])).toHaveLength(1);
			expect(fixture.noticeEmit).toHaveBeenCalledWith(
				"notice",
				expect.objectContaining({
					message: "codemem injected · 1 items",
					variant: "info",
				}),
			);
		} finally {
			await fixture.dispose();
		}
	});
});

describe("OpenCode 2 memory tools", () => {
	it("registers shared memory tools with V2 schemas and results", async () => {
		const runtime = makeRuntime();
		const executeRecent = vi.fn(async ({ limit }: { limit?: number }) => `recent:${limit ?? 5}`);
		runtime.tools = {
			"mem-recent": {
				description: "Show recent codemem entries",
				args: { limit: { type: "number", optional: true } },
				execute: executeRecent,
			},
		};
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const tool = fixture.addedTools[0] as {
			execute: (args: unknown) => Promise<unknown>;
			input: unknown;
			name: string;
			options: unknown;
		};

		expect(tool.name).toBe("mem-recent");
		expect(tool.input).toEqual({
			type: "object",
			properties: { limit: { type: "number" } },
			additionalProperties: false,
		});
		expect(tool.options).toEqual({ codemode: false });
		await expect(tool.execute({ limit: 3 })).resolves.toEqual({ content: "recent:3" });
		expect(executeRecent).toHaveBeenCalledWith({ limit: 3 });
		await cleanup?.();
		expect(fixture.transformDispose).toHaveBeenCalledOnce();
	});
});

describe("OpenCode 2 automatic recall", () => {
	it("translates synthetic recall context onto the latest identified user message", async () => {
		// Arrange
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const input = {
			sessionID: "session-1",
			messages: [
				userMessage("user-1", "First prompt"),
				{ id: "assistant-1", role: "assistant", content: [{ type: "text", text: "Reply" }] },
				userMessage("user-2", "Latest prompt"),
			],
		};

		// Act
		await fixture.invokeContext(input);

		// Assert
		expect(runtime.transformMessages).toHaveBeenCalledOnce();
		expect(runtime.transformMessages).toHaveBeenCalledWith(
			{ sessionID: "session-1" },
			expect.objectContaining({
				messages: expect.arrayContaining([
					expect.objectContaining({
						info: expect.objectContaining({
							id: "user-2",
							role: "user",
							sessionID: "session-1",
						}),
					}),
				]),
			}),
			{
				deferDeliveryConfirmation: true,
				enableSystemSurface: true,
				pruneAbsentCacheEntries: false,
				requireLatestUserMessageID: true,
				cacheSuccessfulEmpty: true,
			},
		);
		expect(recallText(input.messages[2])).toBe(RECALL_TEXT);
		expect(recallText(input.messages[0])).toBeUndefined();
		await cleanup?.();
	});

	it("replays byte-identical recall for retries and tool continuations of one user turn", async () => {
		// Arrange
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const makeTurn = (includeToolContinuation = false) => ({
			sessionID: "session-1",
			messages: [
				userMessage("user-1", "Recall this"),
				...(includeToolContinuation
					? [
							{
								id: "assistant-1",
								role: "assistant",
								content: [{ type: "tool-call", id: "call-1", name: "read", input: {} }],
							},
							{
								id: "tool-1",
								role: "tool",
								content: [
									{
										type: "tool-result",
										id: "call-1",
										name: "read",
										result: { type: "text", value: "ok" },
									},
								],
							},
						]
					: []),
			],
		});
		const initial = makeTurn();
		const retry = makeTurn();
		const continuation = makeTurn(true);

		// Act
		await fixture.invokeContext(initial);
		await fixture.invokeContext(retry);
		await fixture.invokeContext(continuation);

		// Assert
		const recalled = [initial, retry, continuation].map((turn) => recallText(turn.messages[0]));
		expect(runtime.transformMessages).toHaveBeenCalledTimes(3);
		expect(recalled).toEqual([RECALL_TEXT, RECALL_TEXT, RECALL_TEXT]);
		await cleanup?.();
	});

	it("serializes retries of one turn without blocking a different turn", async () => {
		const runtime = makeRuntime();
		let releaseFirst: (() => void) | undefined;
		const firstPending = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		runtime.transformMessages.mockImplementation(async (input) => {
			if (input.sessionID === "session-1") await firstPending;
			return { applied: false, surface: "message" };
		});
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const first = fixture.invokeContext({
			sessionID: "session-1",
			messages: [userMessage("user-1", "First")],
		});
		const retry = fixture.invokeContext({
			sessionID: "session-1",
			messages: [userMessage("user-1", "Retry")],
		});
		const nextTurn = fixture.invokeContext({
			sessionID: "session-1",
			messages: [userMessage("user-2", "Next")],
		});

		await vi.waitFor(() => expect(runtime.transformMessages).toHaveBeenCalledTimes(2));
		expect(
			runtime.transformMessages.mock.calls.map(([, output]) => {
				const messages = output.messages as Array<{ info: { id?: string; role: string } }>;
				return messages.findLast((message) => message.info.role === "user")?.info.id;
			}),
		).toEqual(["user-1", "user-2"]);
		releaseFirst?.();
		await Promise.all([first, retry, nextTurn]);
		expect(runtime.transformMessages).toHaveBeenCalledTimes(3);
		await cleanup?.();
	});
});

describe("OpenCode 2 automatic recall turn safety", () => {
	it("treats a second identified user message as a new turn", async () => {
		// Arrange
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const firstTurn = {
			sessionID: "session-1",
			messages: [userMessage("user-1", "First prompt")],
		};
		const secondTurn = {
			sessionID: "session-1",
			messages: [
				userMessage("user-1", "First prompt"),
				{ id: "assistant-1", role: "assistant", content: [{ type: "text", text: "Reply" }] },
				userMessage("user-2", "Second prompt"),
			],
		};

		// Act
		await fixture.invokeContext(firstTurn);
		await fixture.invokeContext(secondTurn);

		// Assert
		expect(runtime.transformMessages).toHaveBeenCalledTimes(2);
		expect(recallText(firstTurn.messages[0])).toBe(RECALL_TEXT);
		expect(recallText(secondTurn.messages[0])).toBeUndefined();
		expect(recallText(secondTurn.messages[2])).toBe(RECALL_TEXT);
		await cleanup?.();
	});

	it("skips runtime recall when the latest user message has no ID", async () => {
		// Arrange
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const input = {
			sessionID: "session-1",
			messages: [userMessage("user-1", "Identified"), userMessage(undefined, "Unsafe latest")],
		};

		// Act
		await fixture.invokeContext(input);

		// Assert
		expect(runtime.transformMessages).toHaveBeenCalledWith(
			{ sessionID: "session-1" },
			expect.any(Object),
			{
				deferDeliveryConfirmation: true,
				enableSystemSurface: true,
				pruneAbsentCacheEntries: false,
				requireLatestUserMessageID: true,
				cacheSuccessfulEmpty: true,
			},
		);
		expect(input.messages.every((message) => recallText(message) === undefined)).toBe(true);
		await cleanup?.();
	});

	it("skips runtime recall when the latest user message ID is whitespace-only", async () => {
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const input = {
			sessionID: "session-1",
			messages: [userMessage("   ", "Unsafe latest")],
		};

		await fixture.invokeContext(input);

		const translated = runtime.transformMessages.mock.calls[0]?.[1].messages as Array<{
			info: { id?: string };
		}>;
		expect(translated[0]?.info.id).toBeUndefined();
		expect(recallText(input.messages[0])).toBeUndefined();
		await cleanup?.();
	});
});

describe("OpenCode 2 unidentified retained recall", () => {
	it("preserves marked context on an unidentified message", async () => {
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const retained = userMessage(undefined, "Unsafe latest");
		retained.content.push(retainedRecallPart("user-1"));
		const originalContent = structuredClone(retained.content);
		const input = {
			sessionID: "session-1",
			messages: [retained],
		};

		await fixture.invokeContext(input);

		expect(input.messages[0]?.content).toEqual(originalContent);
		await cleanup?.();
	});

	it("canonicalizes retained context before a later identified turn", async () => {
		const fixture = await makeRuntimeRecallFixture();
		try {
			const retainedText = runtimeModule.__testUtils.wrapInjectedContext(fixture.pack.pack_text);
			const earlier = {
				sessionID: "session-1",
				messages: [userMessage("user-1", "Historical prompt")],
			};
			await fixture.invokeContext(earlier);
			expect(injectedTexts(earlier.messages[0])).toEqual([retainedText]);
			fixture.retrieve.mockClear();
			// The host kept the part, but not the message's ID.
			const retained = userMessage(undefined, "Historical prompt");
			retained.content = earlier.messages[0]?.content ?? [];
			const originalContent = structuredClone(retained.content);
			const translated = adapter.translateV2Messages([retained], "session-1");

			expect(translated[0]?.info.id).toBeUndefined();
			expect(translated[0]?.parts[1]).toMatchObject({
				id: "codemem-context-user-1",
				messageID: null,
				sessionID: "session-1",
				synthetic: true,
			});

			const input = {
				sessionID: "session-1",
				messages: [retained, userMessage("user-2", "Next recall")],
			};
			await fixture.invokeContext(input);

			const request = fixture.retrieve.mock.calls[0]?.[0];
			expect(request?.context).not.toContain(retainedText);
			expect(injectedTexts(input.messages[1])).toEqual([]);
			expect(input.messages[0]?.content).toEqual(originalContent);
			expect(fixture.measurements()).toContainEqual(
				expect.objectContaining({ duplicates_omitted: 1 }),
			);
		} finally {
			await fixture.dispose();
		}
	});
});

describe("OpenCode 2 automatic recall surfaces and failures", () => {
	it("preserves retained recall when a later unidentified turn is skipped", async () => {
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const retained = userMessage("user-1", "Identified");
		retained.content.push(retainedRecallPart("user-1"));
		const input = {
			sessionID: "session-1",
			messages: [retained, userMessage(undefined, "Unsafe latest")],
		};

		await fixture.invokeContext(input);

		expect(recallText(input.messages[0])).toBe(RECALL_TEXT);
		expect(recallText(input.messages[1])).toBeUndefined();
		await cleanup?.();
	});

	it("does not promote a recall marker copied onto a different message", async () => {
		const translated = adapter.translateV2Messages(
			[
				{
					...userMessage("user-2", "New turn"),
					content: [retainedRecallPart("user-1")],
				},
			],
			"session-1",
		);

		expect(translated[0].parts).toEqual([]);
	});

	it("maps the legacy system surface onto V2 system parts", async () => {
		const runtime = makeRecallRuntime();
		runtime.transformMessages.mockImplementation(async (_input, output) => {
			const messages = output.messages as Array<{
				info: { id?: string; role: string };
				parts: Array<Record<string, unknown>>;
			}>;
			const latestUser = messages.findLast((message) => message.info.role === "user");
			latestUser?.parts.push({
				id: `codemem-context-${latestUser.info.id}`,
				metadata: { codemem: { v: 1, digest: "b".repeat(64), items: [] } },
				synthetic: true,
				text: RECALL_TEXT,
				type: "text",
			});
			return { applied: true, surface: "system" };
		});
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const input = {
			sessionID: "session-1",
			system: [{ type: "text", text: "base system" }],
			messages: [userMessage("user-1", "Recall")],
		};

		await fixture.invokeContext(input);

		expect(input.system).toHaveLength(2);
		expect(input.system[1]).toMatchObject({ text: RECALL_TEXT, type: "text" });
		expect(recallText(input.messages[0])).toBeUndefined();
		await cleanup?.();
	});

	it("contains adapter translation failures without breaking the context hook", async () => {
		const runtime = makeRuntime();
		runtime.transformMessages.mockRejectedValueOnce(new Error("translation failed"));
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);

		await expect(
			fixture.invokeContext({
				sessionID: "session-1",
				messages: [userMessage("user-1", "Recall")],
			}),
		).resolves.toBeUndefined();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_context_recall_failed");
		await cleanup?.();
	});

	it("marks deferred delivery failed when the host message array rejects mutation", async () => {
		const runtime = makeRecallRuntime();
		const completeDelivery = vi.fn();
		runtime.transformMessages.mockImplementationOnce(async (input, output) => {
			const messages = output.messages as Array<{
				info: { id?: string; role: string };
				parts: Array<Record<string, unknown>>;
			}>;
			const latestUser = messages.findLast((message) => message.info.role === "user");
			latestUser?.parts.push({
				id: `codemem-context-${latestUser.info.id}`,
				messageID: latestUser.info.id,
				sessionID: input.sessionID,
				synthetic: true,
				text: RECALL_TEXT,
				type: "text",
			});
			return { applied: true, completeDelivery, surface: "message" };
		});
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);
		const messages = Object.freeze([userMessage("user-1", "Recall")]);

		await expect(
			fixture.invokeContext({ sessionID: "session-1", messages }),
		).resolves.toBeUndefined();

		expect(completeDelivery).toHaveBeenCalledOnce();
		expect(completeDelivery).toHaveBeenCalledWith("failed");
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_context_recall_failed");
		await cleanup?.();
	});
});

describe("OpenCode 2 adapter lifecycle", () => {
	it("captures completed and failed tools without changing their outcomes", async () => {
		const runtime = makeRuntime();
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });
		const cleanup = await setup(fixture.context);

		await fixture.invokeTool({
			id: "tool-call-completed",
			status: "completed",
			sessionID: "session-1",
			tool: "read",
			input: { path: "/repo/worktree/file.ts" },
			result: { content: "ok" },
		});
		await fixture.invokeTool({
			id: "tool-call-failed",
			status: "error",
			sessionID: "session-1",
			tool: "read",
			input: { path: "/repo/worktree/missing.ts" },
			error: { message: "missing" },
		});
		await fixture.invokeTool({
			id: "tool-call-completed-repeat",
			status: "completed",
			sessionID: "session-1",
			tool: "read",
			input: { path: "/repo/worktree/file.ts" },
			result: { content: "ok" },
		});

		expect(runtime.handleToolResult).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ id: "tool-call-completed", tool: "read" }),
			{ output: "ok", error: null },
		);
		expect(runtime.handleToolResult).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ id: "tool-call-failed", tool: "read" }),
			{ output: null, error: { message: "missing" } },
		);
		expect(runtime.handleToolResult).toHaveBeenNthCalledWith(
			3,
			expect.objectContaining({ id: "tool-call-completed-repeat", tool: "read" }),
			{ output: "ok", error: null },
		);
		await cleanup?.();
	});

	it("preserves failed status when malformed input omits error details", () => {
		const translated = adapter.translateV2ToolResult({
			status: "error",
			sessionID: "session-1",
			tool: "read",
			input: {},
		});

		expect(translated.output).toEqual({
			output: null,
			error: {
				name: "CodememToolCaptureError",
				message: "OpenCode reported a failed tool without error details",
			},
		});
	});

	it("retains host-reported Code Mode identity without inventing a parent", () => {
		const { input } = adapter.translateV2ToolResult({
			id: "child",
			tool: "codemem_memory_get",
			codemode: true,
			messageID: "assistant",
		});
		expect(input).toMatchObject({ id: "child", codemode: true, messageID: "assistant" });
		expect(input).not.toHaveProperty("parentToolCallID");
	});

	it("marks the execute wrapper when host metadata reports a memory child", () => {
		const wrapper = adapter.translateV2ToolResult({
			tool: "execute",
			status: "completed",
			result: { metadata: { toolCalls: [{ tool: "codemem.memory_search_index" }] } },
		});
		expect(wrapper.input).toMatchObject({ executionWrapper: true, containsMemoryCalls: true });
		expect(adapter.translateV2ToolResult({ tool: "execute" }).input).not.toHaveProperty(
			"executionWrapper",
		);
	});

	it.each(["2.4.1", "2.5.0"])("pins the retrieval signatures on %s", (version) => {
		const tools = [
			{ id: "codemem_memory_search_index", options: { namespace: "codemem" } },
			{
				id: "codemem_memory_get_observations",
				options: { namespace: "codemem", codemode: { description: "retain custom description" } },
			},
			{ id: "codemem_memory_pack", options: { namespace: "codemem" } },
			{ id: "codemem_memory_search_index", options: { namespace: "unrelated" } },
		];
		const updates = tools.map((tool) => ({ ...tool }));
		const editor = {
			list: () => tools,
			update: vi.fn((id, mutate) => mutate(updates.find((tool) => tool.id === id))),
		};
		adapter.pinV2RetrievalCatalog(editor, version);
		expect(editor.update).toHaveBeenCalledTimes(2);
		expect(updates.map(({ options }) => options)).toEqual([
			{ namespace: "codemem", codemode: { pinned: true } },
			{
				namespace: "codemem",
				codemode: { description: "retain custom description", pinned: true },
			},
			{ namespace: "codemem" },
			{ namespace: "unrelated" },
		]);
	});

	it.each(["2.0.24", "2.4.0", undefined])(
		"leaves direct and older tool declarations alone (%s)",
		(version) => {
			const editor = {
				list: () => [
					{ id: "codemem_memory_search_index", options: { namespace: "codemem" } },
					{
						id: "codemem_memory_get_observations",
						options: { namespace: "codemem", codemode: false },
					},
				],
				update: vi.fn(),
			};
			adapter.pinV2RetrievalCatalog(editor, version);
			expect(editor.update).not.toHaveBeenCalled();
			adapter.pinV2RetrievalCatalog(editor, "2.4.1");
			expect(editor.update).toHaveBeenCalledExactlyOnceWith(
				"codemem_memory_search_index",
				expect.any(Function),
			);
		},
	);
});

describe("OpenCode 2 adapter lifecycle", () => {
	it("aborts event consumption and makes cleanup idempotent", async () => {
		const runtime = makeRuntime();
		const fixture = makeContext([{ type: "session.created", data: { sessionID: "session-1" } }]);
		const createRuntime = vi.fn(async () => runtime);
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime });
		const cleanup = await setup(fixture.context);
		await vi.waitFor(() => {
			expect(runtime.handleEvent).toHaveBeenCalledWith(
				expect.objectContaining({ type: "session.created", sessionID: "session-1" }),
			);
		});

		await Promise.all([cleanup?.(), cleanup?.()]);

		expect(fixture.aborted.value).toBe(true);
		expect(fixture.contextDispose).toHaveBeenCalledTimes(1);
		expect(fixture.hookDispose).toHaveBeenCalledTimes(1);
		expect(runtime.dispose).toHaveBeenCalledTimes(1);
		expect(createRuntime).toHaveBeenCalledWith(
			expect.objectContaining({
				location: {
					project: {
						...fixture.context.location.project,
						root: fixture.context.location.project.canonical,
					},
					directory: "/repo/worktree/nested",
					worktree: "/repo/worktree",
				},
			}),
		);
	});

	it("contains stream and capture failures with content-free diagnostics", async () => {
		const runtime = makeRuntime();
		runtime.handleEvent.mockRejectedValueOnce(new Error("capture failed"));
		runtime.reportDiagnostic.mockImplementation(async () => new Promise(() => {}));
		const waitForDiagnosticTask = vi.fn(async () => false);
		const fixture = makeContext([{ type: "session.created", data: { sessionID: "session-1" } }], {
			eventError: new Error("stream failed"),
		});
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForDiagnosticTask,
		});
		const cleanup = await setup(fixture.context);
		await vi.waitFor(() => {
			expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_event_stream_failed");
		});

		await expect(cleanup?.()).resolves.toBeUndefined();
		expect(waitForDiagnosticTask).toHaveBeenCalledTimes(2);
		expect(runtime.dispose).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_event_capture_failed");
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_event_stream_failed");
	});

	it("reports tool capture failures without changing tool outcomes", async () => {
		const runtime = makeRuntime();
		runtime.handleToolResult.mockRejectedValueOnce(new Error("capture failed"));
		runtime.reportDiagnostic.mockImplementation(async () => new Promise(() => {}));
		const waitForDiagnosticTask = vi.fn(async () => false);
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForDiagnosticTask,
		});
		const cleanup = await setup(fixture.context);

		await expect(
			fixture.invokeTool({
				status: "completed",
				sessionID: "session-1",
				tool: "read",
				input: {},
				result: { output: "ok" },
			}),
		).resolves.toBeUndefined();
		expect(waitForDiagnosticTask).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_tool_capture_failed");
		await cleanup?.();
	});
});

describe("OpenCode 2 adapter capture ordering", () => {
	it("keeps later events behind a capture that exceeded the host timeout", async () => {
		const runtime = makeRuntime();
		let releaseFirstCapture: (() => void) | undefined;
		runtime.handleEvent.mockImplementationOnce(
			async () =>
				new Promise<undefined>((resolve) => {
					releaseFirstCapture = () => resolve(undefined);
				}),
		);
		const fixture = makeContext([
			{ type: "session.created", data: { sessionID: "session-1" } },
			{ type: "session.execution.succeeded", data: { sessionID: "session-1" } },
		]);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			eventTaskTimeoutMs: 5,
		});
		const cleanup = await setup(fixture.context);
		await vi.waitFor(() => expect(runtime.handleEvent).toHaveBeenCalledOnce());

		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(runtime.handleEvent).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_event_capture_failed");

		releaseFirstCapture?.();
		await vi.waitFor(() => expect(runtime.handleEvent).toHaveBeenCalledTimes(2));
		await cleanup?.();
	});

	it("keeps tool captures behind an event that exceeded the host timeout", async () => {
		const runtime = makeRuntime();
		let releaseEventCapture: (() => void) | undefined;
		runtime.handleEvent.mockImplementationOnce(
			async () =>
				new Promise<undefined>((resolve) => {
					releaseEventCapture = () => resolve(undefined);
				}),
		);
		const fixture = makeContext([{ type: "session.created", data: { sessionID: "session-1" } }]);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			eventTaskTimeoutMs: 5,
		});
		const cleanup = await setup(fixture.context);
		await vi.waitFor(() => expect(runtime.handleEvent).toHaveBeenCalledOnce());

		await fixture.invokeTool({
			status: "completed",
			sessionID: "session-1",
			tool: "read",
			input: {},
			result: { output: "ok" },
		});
		expect(runtime.handleToolResult).not.toHaveBeenCalled();

		releaseEventCapture?.();
		await vi.waitFor(() => expect(runtime.handleToolResult).toHaveBeenCalledOnce());
		await cleanup?.();
	});

	it("keeps events behind a tool capture that exceeded the host timeout", async () => {
		const runtime = makeRuntime();
		let releaseToolCapture: (() => void) | undefined;
		let releaseEvent: (() => void) | undefined;
		runtime.handleToolResult.mockImplementationOnce(
			async () =>
				new Promise<undefined>((resolve) => {
					releaseToolCapture = () => resolve(undefined);
				}),
		);
		const fixture = makeContext();
		fixture.context.event.subscribe = async function* ({ signal }: { signal: AbortSignal }) {
			await new Promise<void>((resolve) => {
				releaseEvent = resolve;
			});
			if (signal.aborted) return;
			yield { type: "session.created", data: { sessionID: "session-1" } };
		};
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			eventTaskTimeoutMs: 5,
		});
		const cleanup = await setup(fixture.context);

		await fixture.invokeTool({
			status: "completed",
			sessionID: "session-1",
			tool: "read",
			input: {},
			result: { output: "ok" },
		});
		releaseEvent?.();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(runtime.handleEvent).not.toHaveBeenCalled();

		releaseToolCapture?.();
		await vi.waitFor(() => expect(runtime.handleEvent).toHaveBeenCalledOnce());
		await cleanup?.();
	});
});

describe("OpenCode 2 adapter capture timeout", () => {
	it("bounds stalled tool capture without holding the host hook", async () => {
		const runtime = makeRuntime();
		let releaseCapture: (() => void) | undefined;
		runtime.handleToolResult.mockImplementation(
			async () =>
				new Promise<undefined>((resolve) => {
					releaseCapture = () => resolve(undefined);
				}),
		);
		const waitForCaptureTask = vi.fn(async () => false);
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForCaptureTask,
		});
		const cleanup = await setup(fixture.context);

		await expect(
			fixture.invokeTool({
				status: "completed",
				sessionID: "session-1",
				tool: "read",
				input: {},
				result: { output: "ok" },
			}),
		).resolves.toBeUndefined();

		expect(waitForCaptureTask).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_tool_capture_failed");
		releaseCapture?.();
		await cleanup?.();
	});
});

describe("OpenCode 2 adapter setup", () => {
	it("keeps every adapter diagnostic in the runtime allowlist", () => {
		expect(new Set(runtimeModule.__testUtils.adapterDiagnosticCodes)).toEqual(
			new Set(Object.values(hostContract.V2_ADAPTER_DIAGNOSTICS)),
		);
	});

	it("bounds each session replay cache while refreshing reused entries", () => {
		const cache = new Map<string, { text: string }>();
		const { MAX_MESSAGE_INJECTION_CACHE_ENTRIES, setSessionMessageInjectionCacheEntry } =
			runtimeModule.__testUtils;
		for (let index = 0; index < MAX_MESSAGE_INJECTION_CACHE_ENTRIES; index += 1) {
			setSessionMessageInjectionCacheEntry(cache, `message-${index}`, { text: `${index}` });
		}
		setSessionMessageInjectionCacheEntry(cache, "message-0", { text: "refreshed" });
		setSessionMessageInjectionCacheEntry(cache, "message-overflow", { text: "overflow" });

		expect(cache.size).toBe(MAX_MESSAGE_INJECTION_CACHE_ENTRIES);
		expect(cache.get("message-0")).toEqual({ text: "refreshed" });
		expect(cache.has("message-1")).toBe(false);
	});

	it("disposes the runtime when context-hook registration fails", async () => {
		const runtime = makeRuntime();
		const fixture = makeContext([], { contextHookError: new Error("context unavailable") });
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });

		await expect(setup(fixture.context)).rejects.toThrow("context unavailable");
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});

	it("disposes the context registration and runtime after a later hook fails", async () => {
		// Arrange
		const runtime = makeRuntime();
		const fixture = makeContext([], { hookError: new Error("hook unavailable") });
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });

		// Act
		await expect(setup(fixture.context)).rejects.toThrow("hook unavailable");

		// Assert
		expect(fixture.contextDispose).toHaveBeenCalledOnce();
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});

	it("disposes completed registrations when memory-tool setup fails", async () => {
		// Arrange
		const runtime = makeRuntime();
		const fixture = makeContext([], { transformError: new Error("transform unavailable") });
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => runtime });

		// Act
		await expect(setup(fixture.context)).rejects.toThrow("transform unavailable");

		// Assert
		expect(fixture.contextDispose).toHaveBeenCalledOnce();
		expect(fixture.hookDispose).toHaveBeenCalledOnce();
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});

	it("bounds registration disposal when memory-tool setup fails", async () => {
		const runtime = makeRuntime();
		runtime.reportDiagnostic.mockImplementation(async () => new Promise(() => {}));
		const waitForDiagnosticTask = vi.fn(async () => false);
		const waitForRegistrationTask = vi.fn(async () => false);
		const fixture = makeContext([], {
			stuckDispose: true,
			transformError: new Error("transform unavailable"),
		});
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForDiagnosticTask,
			waitForRegistrationTask,
		});

		const result = await Promise.race([
			setup(fixture.context).then(
				() => "resolved",
				(error: Error) => error.message,
			),
			new Promise((resolve) => setTimeout(() => resolve("timed-out"), 25)),
		]);

		expect(result).toBe("transform unavailable");
		expect(waitForDiagnosticTask).toHaveBeenCalledOnce();
		expect(waitForRegistrationTask).toHaveBeenCalledTimes(2);
		expect(fixture.hookDispose).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_registration_cleanup_timeout");
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});

	it("skips hook registration when the shared runtime rejects activation", async () => {
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({ createRuntime: async () => null });

		expect(await setup(fixture.context)).toBeUndefined();
		expect(fixture.context.tool.hook).not.toHaveBeenCalled();
	});

	it("bounds RPC disposal when runtime activation fails", async () => {
		const fixture = makeContext();
		const rpcDispose = vi.fn(async () => new Promise<undefined>(() => {}));
		Object.assign(fixture.context, {
			rpc: {
				register: vi.fn(async () => ({ dispose: rpcDispose, events: { emit: vi.fn() } })),
			},
		});
		const waitForRegistrationTask = vi.fn(async () => false);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => {
				throw new Error("activation failed");
			},
			waitForRegistrationTask,
		});

		await expect(setup(fixture.context)).rejects.toThrow("activation failed");
		expect(rpcDispose).toHaveBeenCalledOnce();
		expect(waitForRegistrationTask).toHaveBeenCalledOnce();
	});

	it("bounds RPC disposal when runtime activation is rejected", async () => {
		const fixture = makeContext();
		const rpcDispose = vi.fn(async () => new Promise<undefined>(() => {}));
		Object.assign(fixture.context, {
			rpc: {
				register: vi.fn(async () => ({ dispose: rpcDispose, events: { emit: vi.fn() } })),
			},
		});
		const waitForRegistrationTask = vi.fn(async () => false);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => null,
			waitForRegistrationTask,
		});

		expect(await setup(fixture.context)).toBeUndefined();
		expect(rpcDispose).toHaveBeenCalledOnce();
		expect(waitForRegistrationTask).toHaveBeenCalledOnce();
	});
});

describe("OpenCode 2 adapter cleanup timeout", () => {
	it("bounds an in-flight context transform before disposing the runtime", async () => {
		const runtime = makeRuntime();
		let releaseContext: (() => void) | undefined;
		runtime.transformMessages.mockImplementation(
			async () =>
				new Promise((resolve) => {
					releaseContext = () => resolve({ applied: false, surface: "message" });
				}),
		);
		const waitForContextTask = vi.fn(async () => false);
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForContextTask,
		});
		const cleanup = await setup(fixture.context);
		const contextTask = fixture.invokeContext({
			sessionID: "session-1",
			messages: [userMessage("user-1", "Recall")],
		});
		await vi.waitFor(() => expect(runtime.transformMessages).toHaveBeenCalledOnce());

		await cleanup?.();

		expect(waitForContextTask).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_context_cleanup_timeout");
		expect(runtime.dispose).toHaveBeenCalledOnce();
		releaseContext?.();
		await contextTask;
	});

	it("deactivates the runtime before disposing around a stalled event handler", async () => {
		const runtime = makeRuntime();
		let releaseCapture: (() => void) | undefined;
		let active = true;
		runtime.deactivate.mockImplementation(() => {
			active = false;
		});
		runtime.handleEvent.mockImplementation(
			async () =>
				new Promise<undefined>((resolve) => {
					releaseCapture = () => {
						if (active) throw new Error("stale event handler remained active");
						resolve(undefined);
					};
				}),
		);
		const waitForCaptureTask = vi.fn(async () => false);
		const fixture = makeContext([{ type: "session.created", data: { sessionID: "session-1" } }]);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForCaptureTask,
		});
		const cleanup = await setup(fixture.context);
		await vi.waitFor(() => expect(runtime.handleEvent).toHaveBeenCalledOnce());

		await cleanup?.();
		releaseCapture?.();

		expect(runtime.deactivate).toHaveBeenCalledOnce();
		expect(runtime.deactivate.mock.invocationCallOrder[0]).toBeLessThan(
			runtime.dispose.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
		);
	});

	it("bounds stalled runtime disposal during cleanup", async () => {
		const runtime = makeRuntime();
		runtime.dispose.mockImplementation(async () => new Promise<undefined>(() => {}));
		const waitForRuntimeDisposalTask = vi.fn(async () => false);
		const fixture = makeContext();
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForRuntimeDisposalTask,
		});
		const cleanup = await setup(fixture.context);

		const result = await Promise.race([
			cleanup?.().then(() => "completed"),
			new Promise((resolve) => setTimeout(() => resolve("timed-out"), 25)),
		]);

		expect(result).toBe("completed");
		expect(waitForRuntimeDisposalTask).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_runtime_cleanup_timeout");
	});
});

describe("OpenCode 2 registration and stream cleanup timeout", () => {
	it("releases runtime ownership after bounded cleanup of a stuck registration", async () => {
		const runtime = makeRuntime();
		runtime.reportDiagnostic.mockImplementation(async () => new Promise(() => {}));
		const waitForDiagnosticTask = vi.fn(async () => false);
		const waitForRegistrationTask = vi.fn(async () => false);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForDiagnosticTask,
			waitForRegistrationTask,
		});
		const fixture = makeContext([], { stuckDispose: true });
		const cleanup = await setup(fixture.context);

		const result = await Promise.race([
			cleanup?.().then(() => "completed"),
			new Promise((resolve) => setTimeout(() => resolve("timed-out"), 25)),
		]);

		expect(result).toBe("completed");
		expect(waitForDiagnosticTask).toHaveBeenCalledOnce();
		expect(waitForRegistrationTask).toHaveBeenCalledTimes(3);
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_registration_cleanup_timeout");
		expect(runtime.dispose).toHaveBeenCalledOnce();
		await fixture.invokeTool({
			status: "completed",
			sessionID: "session-1",
			tool: "read",
			input: {},
			result: { output: "late" },
		});
		expect(runtime.handleToolResult).not.toHaveBeenCalled();
	});

	it("continues disposing hooks when the transform registration is stuck", async () => {
		const runtime = makeRuntime();
		let registrationWaits = 0;
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForRegistrationTask: async (task: Promise<void>) => {
				registrationWaits += 1;
				if (registrationWaits === 1) return false;
				await task;
				return true;
			},
		});
		const fixture = makeContext([], { stuckTransformDispose: true });
		const cleanup = await setup(fixture.context);

		await cleanup?.();

		expect(fixture.transformDispose).toHaveBeenCalledOnce();
		expect(fixture.hookDispose).toHaveBeenCalledOnce();
		expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_registration_cleanup_timeout");
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});

	it("disables transformed memory tools before bounded cleanup returns", async () => {
		const runtime = makeRuntime();
		const executeRecent = vi.fn(async () => "recent");
		let releaseRegistrationWait: (() => void) | undefined;
		const registrationWait = new Promise<void>((resolve) => {
			releaseRegistrationWait = resolve;
		});
		runtime.tools = {
			"mem-recent": {
				description: "Show recent codemem entries",
				args: {},
				execute: executeRecent,
			},
		};
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForRegistrationTask: async () => {
				await registrationWait;
				return false;
			},
		});
		const fixture = makeContext([], { stuckTransformDispose: true });
		const cleanup = await setup(fixture.context);
		const tool = fixture.addedTools[0] as { execute: (args: unknown) => Promise<unknown> };
		await expect(tool.execute({})).resolves.toEqual({ content: "recent" });

		const pendingCleanup = cleanup?.();
		fixture.invokeTransform();

		await expect(tool.execute({})).rejects.toThrow(
			"Codemem tool is unavailable after adapter cleanup",
		);
		expect(executeRecent).toHaveBeenCalledOnce();
		expect(fixture.addedTools).toHaveLength(1);
		releaseRegistrationWait?.();
		await pendingCleanup;
	});
});

describe("OpenCode 2 event stream cleanup timeout", () => {
	it("releases runtime ownership after bounded cleanup of a stuck stream", async () => {
		const firstRuntime = makeRuntime();
		firstRuntime.reportDiagnostic.mockImplementation(async () => new Promise(() => {}));
		const reloadedRuntime = makeRuntime();
		const runtimes = [firstRuntime, reloadedRuntime];
		const waitForDiagnosticTask = vi.fn(async () => false);
		const waitForEventTask = vi.fn(async () => false);
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: vi.fn(async () => runtimes.shift()),
			waitForDiagnosticTask,
			waitForEventTask,
		});
		const first = makeContext([], { stuck: true });
		const cleanup = await setup(first.context);

		await cleanup?.();
		const reloaded = makeContext();
		const reloadedCleanup = await setup(reloaded.context);
		const hookDisposeOrder = first.hookDispose.mock.invocationCallOrder[0];
		const runtimeDisposeOrder = firstRuntime.dispose.mock.invocationCallOrder[0];
		if (hookDisposeOrder === undefined || runtimeDisposeOrder === undefined) {
			throw new Error("Expected hook and runtime disposal calls");
		}

		expect(hookDisposeOrder).toBeLessThan(runtimeDisposeOrder);
		expect(waitForDiagnosticTask).toHaveBeenCalledOnce();
		expect(firstRuntime.reportDiagnostic).toHaveBeenCalledWith("v2_event_stream_cleanup_timeout");
		expect(reloaded.context.tool.hook).toHaveBeenCalled();
		await reloadedCleanup?.();
	});

	it("ignores a terminal step yielded after bounded cleanup completes", async () => {
		const runtime = makeRuntime();
		let releaseDelayedEvent: (() => void) | undefined;
		let markWaiting: (() => void) | undefined;
		let markDone: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			markWaiting = resolve;
		});
		const done = new Promise<void>((resolve) => {
			markDone = resolve;
		});
		const context = {
			location: {
				directory: "/repo/worktree",
				project: { id: "project", directory: "/repo/worktree", canonical: "/repo" },
			},
			event: {
				subscribe: async function* () {
					try {
						yield {
							type: "session.step.ended",
							data: {
								sessionID: "session-1",
								assistantMessageID: "message-1",
								finish: "tool-calls",
								tokens: { input: 2, output: 1 },
							},
						};
						await new Promise<void>((resolve) => {
							releaseDelayedEvent = resolve;
							markWaiting?.();
						});
						yield {
							type: "session.step.ended",
							data: {
								sessionID: "session-1",
								assistantMessageID: "message-1",
								finish: "stop",
								tokens: { input: 3, output: 4 },
							},
						};
					} finally {
						markDone?.();
					}
				},
			},
			session: {
				hook: vi.fn(async () => ({ dispose: vi.fn(async () => undefined) })),
			},
			tool: {
				hook: vi.fn(async () => ({ dispose: vi.fn(async () => undefined) })),
				transform: vi.fn(async () => ({ dispose: vi.fn(async () => undefined) })),
			},
		};
		const setup = adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForEventTask: async () => false,
		});
		const cleanup = await setup(context);
		await waiting;

		await cleanup?.();
		releaseDelayedEvent?.();
		await done;

		expect(runtime.handleEvent).not.toHaveBeenCalled();
		expect(runtime.dispose).toHaveBeenCalledOnce();
	});
});

function deferredRecall<Value>() {
	let resolve!: (value: Value) => void;
	const promise = new Promise<Value>((fulfill) => {
		resolve = fulfill;
	});
	return { promise, resolve };
}

function structuredRecallPack(items: Array<readonly [number, string]>) {
	let text = "## Summary\n";
	const renderedItems = items.map(([id, body]) => {
		const start = text.length;
		text += `[${id}] ${body}\n`;
		return {
			id,
			fingerprint: createHash("sha256").update(body).digest("hex"),
			spans: [{ start, end: text.length }],
		};
	});
	return {
		pack_text: text,
		rendered_items: renderedItems,
		items: renderedItems.map(({ id }) => ({ id })),
		metrics: { total_items: items.length },
	};
}

function injectedTexts(message: ReturnType<typeof userMessage> | undefined): string[] {
	return (message?.content ?? []).flatMap((part) => {
		const metadata = part.metadata as Record<string, unknown> | undefined;
		return metadata?.codememPart && typeof part.text === "string" ? [part.text] : [];
	});
}

interface RecallMeasurement {
	reason: string;
	new_tokens: number;
	retained_tokens: number;
	duplicates_omitted: number;
}

async function makeRuntimeRecallFixture(
	options: {
		generalLog?: string;
		logCounts?: string;
		surface?: "message" | "system";
		retainedTokenBudget?: number;
		createCheckoutShadow?: () => unknown;
		supervisedHttpRecall?: {
			endpoint: string;
			prepare: () => Promise<unknown>;
			take: () => unknown;
		};
	} = {},
) {
	for (const [name, value] of Object.entries({
		CODEMEM_PLUGIN_IGNORE: "0",
		CODEMEM_RAW_EVENTS: "0",
		CODEMEM_VIEWER: "1",
		CODEMEM_VIEWER_AUTO: "0",
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		CODEMEM_RUNNER: "codemem",
		CODEMEM_DB: "/repo/recall-test.sqlite",
		CODEMEM_PLUGIN_LOG: options.generalLog ?? "/repo/recall-test.log",
		CODEMEM_INJECT_LOG_COUNTS: options.logCounts ?? "",
		CODEMEM_PLUGIN_DEBUG: "0",
		CODEMEM_INJECT_CONTEXT: "1",
		CODEMEM_INJECT_SURFACE: options.surface ?? "message",
		CODEMEM_INJECT_TOKEN_BUDGET: "800",
		CODEMEM_INJECT_RETAINED_TOKEN_BUDGET: String(options.retainedTokenBudget ?? 0),
		CODEMEM_INJECT_HTTP_MAX_TIME_S: "60",
	})) {
		vi.stubEnv(name, value);
	}
	recallIO.appendFile.mockClear();
	recallIO.spawn.mockClear();
	const pack = structuredRecallPack([[1, "Remember the adapter contract."]]);
	const retrieve = vi.fn(async (_request: Record<string, unknown>) => pack);
	const ledger: Array<Record<string, unknown>> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname === "/api/prompt-pack-profile") {
				return Response.json({
					service: "codemem-viewer",
					protocol_version: 1,
					min_supported_protocol_version: 1,
					db_path: "/repo/recall-test.sqlite",
					identity_target: runtimeModule.__testUtils.buildViewerIdentityTarget(
						process.env,
						"/repo/worktree",
					),
				});
			}
			const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
			if (url.pathname === "/api/pack") return Response.json(await retrieve(request));
			if (url.pathname === "/api/prompt-pack-ledger") {
				ledger.push(request);
				return Response.json({ ok: true });
			}
			throw new Error(`Unexpected mocked Viewer route: ${url.pathname}`);
		}),
	);
	const fixture = makeContext();
	const noticeEmit = vi.fn(async () => undefined);
	Object.assign(fixture.context, {
		rpc: {
			register: vi.fn(async () => ({
				dispose: vi.fn(async () => undefined),
				events: { emit: noticeEmit },
			})),
		},
	});
	const setup = adapter.createOpenCodeV2Adapter({
		createCheckoutShadow: options.createCheckoutShadow,
		supervisedHttpRecall: options.supervisedHttpRecall,
	});
	const cleanup = await setup(fixture.context);
	return {
		...fixture,
		ledger,
		pack,
		retrieve,
		noticeEmit,
		measurements: (): RecallMeasurement[] =>
			recallIO.appendFile.mock.calls.flatMap(([, data]) => {
				const line = String(data);
				const marker = "inject.recall ";
				const start = line.indexOf(marker);
				return start < 0 ? [] : [JSON.parse(line.slice(start + marker.length))];
			}),
		dispose: async () => {
			try {
				await cleanup?.();
				expect(recallIO.spawn).not.toHaveBeenCalled();
			} finally {
				vi.unstubAllGlobals();
				vi.unstubAllEnvs();
			}
		},
	};
}

it("delivers identical runtime recall with shadow off, cold, ready or failing", async () => {
	const read = vi
		.fn()
		.mockReturnValueOnce(null)
		.mockReturnValueOnce({ version: "shadow-only" })
		.mockImplementationOnce(() => {
			throw new Error("unavailable");
		});
	const observe = vi.fn(async (_session: unknown, _facts: unknown) => {
		throw new Error("observer failed");
	});
	const pending = Promise.withResolvers<void>();
	const warm = vi
		.fn()
		.mockReturnValueOnce(pending.promise)
		.mockRejectedValueOnce(new Error("discovery failed"))
		.mockImplementationOnce(() => {
			throw new Error("unavailable");
		});
	const createCheckoutShadow = () => ({ warm, manager: { read, stop: vi.fn() }, observe });
	const delivered = [];
	for (const factory of [
		undefined,
		() => {
			throw new Error("store unavailable");
		},
		createCheckoutShadow,
		createCheckoutShadow,
		createCheckoutShadow,
	]) {
		const fixture = await makeRuntimeRecallFixture({ createCheckoutShadow: factory });
		try {
			const input = { sessionID: "session", messages: [userMessage("user", "Recall")] };
			await fixture.invokeContext(input);
			expect(fixture.retrieve).toHaveBeenCalledOnce();
			expect(JSON.stringify(fixture.retrieve.mock.calls)).not.toContain("shadow-only");
			delivered.push(injectedTexts(input.messages[0]));
		} finally {
			await fixture.dispose();
		}
	}
	pending.resolve();
	expect(warm).toHaveBeenCalledTimes(3);
	expect(delivered[0]).toHaveLength(1);
	expect(delivered.slice(1)).toEqual(Array(4).fill(delivered[0]));
	expect(observe.mock.calls.map(([, facts]) => facts)).toEqual([null, { version: "shadow-only" }]);
});

describe("OpenCode 2 retained recall regression coverage", () => {
	it.each(["message", "system"] as const)(
		"uses the active question after a checkpoint on %s",
		async (surface) => {
			const fixture = await makeRuntimeRecallFixture({ surface });
			try {
				const history = `<conversation-checkpoint>\n${"Historical setup.\n".repeat(50)}</conversation-checkpoint>`;
				for (const [index, prompt] of [
					"How do I grade proposals?",
					"Where are reports stored?",
				].entries()) {
					await fixture.invokeContext({
						sessionID: "session-1",
						system: [],
						messages: [userMessage("checkpoint", history), userMessage(`user-${index}`, prompt)],
					});
					const request = fixture.retrieve.mock.calls[index]?.[0];
					expect(request?.context).toContain(prompt);
					expect(request?.context).not.toMatch(/checkpoint|Historical setup|Remember the adapter/);
				}
			} finally {
				await fixture.dispose();
			}
		},
	);

	it("reconstructs cached historical recall before skipping a latest user without an ID", async () => {
		const fixture = await makeRuntimeRecallFixture();
		try {
			const initial = { sessionID: "session-1", messages: [userMessage("user-1", "Recall")] };
			await fixture.invokeContext(initial);
			const delivered = injectedTexts(initial.messages[0]);
			expect(delivered).toHaveLength(1);
			const next = {
				sessionID: "session-1",
				messages: [userMessage("user-1", "Recall"), userMessage(undefined, "Unidentified turn")],
			};
			await fixture.invokeContext(next);

			expect(fixture.retrieve).toHaveBeenCalledOnce();
			expect(injectedTexts(next.messages[1])).toEqual([]);
			expect(injectedTexts(next.messages[0])).toEqual(delivered);
		} finally {
			await fixture.dispose();
		}
	});

	it("preserves a newer overlapping turn's replay entry under older-history cache pressure", async () => {
		const fixture = await makeRuntimeRecallFixture();
		const olderPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
		const olderStarted = deferredRecall<void>();
		fixture.retrieve.mockImplementationOnce(async () => {
			olderStarted.resolve();
			return olderPack.promise;
		});
		const history = () =>
			Array.from(
				{ length: runtimeModule.__testUtils.MAX_MESSAGE_INJECTION_CACHE_ENTRIES },
				(_, index) => {
					const message = userMessage(`history-${index}`, "Historical prompt");
					message.content.push(retainedRecallPart(`history-${index}`));
					return message;
				},
			);
		let olderTask: Promise<void> | undefined;
		try {
			olderTask = fixture.invokeContext({
				sessionID: "session-1",
				messages: [...history(), userMessage("older", "Older pending recall")],
			});
			await olderStarted.promise;
			const newer = {
				sessionID: "session-1",
				messages: [...history(), userMessage("newer", "Newer recall")],
			};
			await fixture.invokeContext(newer);
			const delivered = injectedTexts(newer.messages.at(-1));
			expect(delivered).toHaveLength(1);
			olderPack.resolve(structuredRecallPack([[2, "Older result"]]));
			await olderTask;
			const replay = { sessionID: "session-1", messages: [userMessage("newer", "Newer recall")] };
			await fixture.invokeContext(replay);

			expect(injectedTexts(replay.messages[0])).toEqual(delivered);
			expect(fixture.retrieve).toHaveBeenCalledTimes(2);
		} finally {
			olderPack.resolve(fixture.pack);
			await olderTask;
			await fixture.dispose();
		}
	});
});

describe("OpenCode 2 retained recall cleanup and handoff regressions", () => {
	it("does not mutate host messages or hand off a delayed transform after cleanup times out", async () => {
		const runtime = makeRecallRuntime();
		const transform = runtime.transformMessages.getMockImplementation();
		const release = deferredRecall<void>();
		const started = deferredRecall<void>();
		const completeDelivery = vi.fn();
		runtime.transformMessages.mockImplementation(async (input, output) => {
			started.resolve();
			await release.promise;
			await transform?.(input, output);
			return { applied: true, surface: "message", completeDelivery };
		});
		const fixture = makeContext();
		const waitForContextTask = vi.fn(async () => false);
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
			waitForContextTask,
		})(fixture.context);
		const input = { sessionID: "session-1", messages: [userMessage("user-1", "Recall")] };
		const original = structuredClone(input.messages);
		const pending = fixture.invokeContext(input);
		try {
			await started.promise;
			await cleanup?.();
			expect(waitForContextTask).toHaveBeenCalledOnce();
			expect(runtime.deactivate).toHaveBeenCalledOnce();
			expect(runtime.dispose).toHaveBeenCalledOnce();
			expect(runtime.reportDiagnostic).toHaveBeenCalledWith("v2_context_cleanup_timeout");
			release.resolve();
			await pending;

			expect.soft(input.messages).toEqual(original);
			expect.soft(completeDelivery).not.toHaveBeenCalledWith("handed_off");
		} finally {
			release.resolve();
			await pending;
			await cleanup?.();
		}
	});

	it("retrieves fresh context on same-turn retry after the host handoff splice fails", async () => {
		const fixture = await makeRuntimeRecallFixture();
		try {
			const messages = Object.freeze([userMessage("user-1", "Recall")]);
			await fixture.invokeContext({ sessionID: "session-1", messages });
			await vi.waitFor(() => {
				expect(fixture.ledger).toContainEqual(
					expect.objectContaining({ action: "delivery", delivery_status: "failed" }),
				);
			});
			expect(injectedTexts(messages[0])).toEqual([]);
			const freshPack = structuredRecallPack([[2, "Fresh retrieval after rejected handoff"]]);
			fixture.retrieve.mockResolvedValue(freshPack);
			const retry = { sessionID: "session-1", messages: [userMessage("user-1", "Recall")] };
			await fixture.invokeContext(retry);

			expect.soft(fixture.retrieve.mock.calls.length).toBeGreaterThan(1);
			expect.soft(injectedTexts(retry.messages[0]).join("\n")).toContain("Fresh retrieval");
		} finally {
			await fixture.dispose();
		}
	});
});

it.each(["partial", "full"])(
	"stages only surviving context after %s duplicate removal",
	async (mode) => {
		const { endpoint, primary } = supervisedHttpFixture();
		const accept = vi.fn(
			(_snapshot: { ordinaryText: string; ordinaryDigest: string; marker: string }) => true,
		);
		const prepare = vi
			.fn(async (): Promise<typeof accept | undefined> => accept)
			.mockResolvedValueOnce(undefined);
		const release = vi.fn(async () => undefined);
		const fixture = await makeRuntimeRecallFixture({
			retainedTokenBudget: 800,
			supervisedHttpRecall: {
				endpoint,
				prepare,
				take: () => ({ ...accept.mock.calls[0]?.[0], enabled: true, release }),
			},
		});
		try {
			const sessionID = "session";
			const first = [userMessage("first", "First recall")];
			await fixture.invokeContext({ sessionID, messages: first });
			const retained = injectedTexts(first[0]);
			expect(retained).toHaveLength(1);
			if (mode === "partial")
				fixture.retrieve.mockResolvedValueOnce(
					structuredRecallPack([
						[1, "Remember the adapter contract."],
						[2, "New fact survives"],
					]),
				);
			const messages = [userMessage("first", "First recall"), userMessage("next", "Next recall")];
			await fixture.invokeContext({ sessionID, messages });
			expect(fixture.retrieve).toHaveBeenCalledTimes(2);
			expect(injectedTexts(messages[0])).toEqual(retained);
			expect(fixture.measurements()).toContainEqual(
				expect.objectContaining({ duplicates_omitted: 1 }),
			);
			if (mode === "full") {
				expect(prepare).toHaveBeenCalledOnce();
				expect(injectedTexts(messages[1])).toEqual([]);
				return;
			}
			const snapshot = accept.mock.calls[0]?.[0];
			if (!snapshot) throw new Error("Missing filtered context");
			expect(snapshot.ordinaryText).toContain("New fact survives");
			expect(snapshot.ordinaryText).not.toContain("Remember the adapter contract.");
			expect(snapshot.ordinaryDigest).toBe(
				createHash("sha256").update(snapshot.ordinaryText).digest("hex"),
			);
			const run = fixture.context.session.hook.mock.calls.find(
				([name]) => name === "http.request",
			)?.[1];
			if (!run) throw new Error("Missing HTTP hook");
			const input = primary(`prompt${injectedTexts(messages[1]).join("")}`);
			await run(input);
			expect(release).toHaveBeenCalledOnce();
			expect(await input.request.text()).toBe(
				await primary(`prompt${snapshot.ordinaryText}`).request.text(),
			);
		} finally {
			await fixture.dispose();
		}
	},
);

describe("OpenCode 2 retained recall overlap regressions", () => {
	it.each(["ample", "tight"] as const)(
		"re-filters overlapping recall against newly retained memories with a %s token budget",
		async (budget) => {
			const oldFact = "Previously retained fact ".repeat(8);
			const oldPack = structuredRecallPack([[1, oldFact]]);
			const mixedPack = structuredRecallPack([
				[1, oldFact],
				[2, "New fact survives"],
			]);
			const newOnlyPack = structuredRecallPack([[2, "New fact survives"]]);
			const { estimateTokens, wrapInjectedContext } = runtimeModule.__testUtils;
			const retainedTokenBudget =
				budget === "tight"
					? estimateTokens(wrapInjectedContext(oldPack.pack_text)) +
						estimateTokens(wrapInjectedContext(newOnlyPack.pack_text))
					: 800;
			const fixture = await makeRuntimeRecallFixture({ retainedTokenBudget });
			const olderPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
			const newerPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
			const olderStarted = deferredRecall<void>();
			const newerStarted = deferredRecall<void>();
			fixture.retrieve
				.mockImplementationOnce(async () => {
					olderStarted.resolve();
					return olderPack.promise;
				})
				.mockImplementationOnce(async () => {
					newerStarted.resolve();
					return newerPack.promise;
				});
			let olderTask: Promise<void> | undefined;
			let newerTask: Promise<void> | undefined;
			try {
				const older = { sessionID: "session-1", messages: [userMessage("older", "First recall")] };
				olderTask = fixture.invokeContext(older);
				await olderStarted.promise;
				const newer = {
					sessionID: "session-1",
					messages: [userMessage("older", "First recall"), userMessage("newer", "Next recall")],
				};
				newerTask = fixture.invokeContext(newer);
				await newerStarted.promise;
				olderPack.resolve(oldPack);
				await olderTask;
				expect(injectedTexts(older.messages[0])).toHaveLength(1);
				newerPack.resolve(mixedPack);
				await newerTask;

				expect(fixture.retrieve).toHaveBeenCalledTimes(2);
				expect(injectedTexts(newer.messages[0])).toEqual(injectedTexts(older.messages[0]));
				const latestText = injectedTexts(newer.messages[1]).join("\n");
				expect.soft(latestText).not.toContain(oldFact);
				expect.soft(latestText).toContain("New fact survives");
			} finally {
				olderPack.resolve(oldPack);
				newerPack.resolve(mixedPack);
				await Promise.all([olderTask, newerTask]);
				await fixture.dispose();
			}
		},
	);
});

describe("OpenCode 2 retained recall reverse-order regression", () => {
	it("re-filters an older overlapping turn against a newer committed memory", async () => {
		const sharedFact = "Shared reverse-order memory";
		const sharedPack = structuredRecallPack([[1, sharedFact]]);
		const fixture = await makeRuntimeRecallFixture();
		const olderPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
		const newerPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
		const olderStarted = deferredRecall<void>();
		const newerStarted = deferredRecall<void>();
		fixture.retrieve
			.mockImplementationOnce(async () => {
				olderStarted.resolve();
				return olderPack.promise;
			})
			.mockImplementationOnce(async () => {
				newerStarted.resolve();
				return newerPack.promise;
			});
		let olderTask: Promise<void> | undefined;
		let newerTask: Promise<void> | undefined;
		try {
			const older = { sessionID: "session-1", messages: [userMessage("older", "First recall")] };
			olderTask = fixture.invokeContext(older);
			await olderStarted.promise;
			const newer = {
				sessionID: "session-1",
				messages: [userMessage("older", "First recall"), userMessage("newer", "Next recall")],
			};
			newerTask = fixture.invokeContext(newer);
			await newerStarted.promise;
			expect(fixture.retrieve).toHaveBeenCalledTimes(2);

			newerPack.resolve(sharedPack);
			await newerTask;
			const newerDelivery = injectedTexts(newer.messages[1]);
			expect(newerDelivery).toHaveLength(1);
			expect(newerDelivery[0]).toContain(sharedFact);

			olderPack.resolve(sharedPack);
			await olderTask;
			expect(injectedTexts(older.messages[0])).toEqual([]);

			const replay = {
				sessionID: "session-1",
				messages: [userMessage("older", "First recall"), userMessage("newer", "Next recall")],
			};
			await fixture.invokeContext(replay);

			expect(fixture.retrieve).toHaveBeenCalledTimes(2);
			expect(injectedTexts(replay.messages[0])).toEqual([]);
			expect(injectedTexts(replay.messages[1])).toEqual(newerDelivery);
			const replayText = replay.messages.flatMap(injectedTexts).join("\n");
			expect(replayText.split(sharedFact).length - 1).toBe(1);
		} finally {
			olderPack.resolve(sharedPack);
			newerPack.resolve(sharedPack);
			await Promise.all([olderTask, newerTask]);
			await fixture.dispose();
		}
	});
});

describe("OpenCode 2 retained recall deferred-publication regression", () => {
	it("serializes finalization after concurrent retrievals resolve together", async () => {
		const sharedFact = "Shared deferred-publication memory";
		const sharedPack = structuredRecallPack([[1, sharedFact]]);
		const fixture = await makeRuntimeRecallFixture();
		const olderPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
		const newerPack = deferredRecall<ReturnType<typeof structuredRecallPack>>();
		const olderStarted = deferredRecall<void>();
		const newerStarted = deferredRecall<void>();
		fixture.retrieve
			.mockImplementationOnce(async () => {
				olderStarted.resolve();
				return olderPack.promise;
			})
			.mockImplementationOnce(async () => {
				newerStarted.resolve();
				return newerPack.promise;
			});
		let olderTask: Promise<void> | undefined;
		let newerTask: Promise<void> | undefined;
		try {
			const older = { sessionID: "session-1", messages: [userMessage("older", "First recall")] };
			olderTask = fixture.invokeContext(older);
			await olderStarted.promise;
			const newer = {
				sessionID: "session-1",
				messages: [userMessage("older", "First recall"), userMessage("newer", "Next recall")],
			};
			newerTask = fixture.invokeContext(newer);
			await newerStarted.promise;
			expect(fixture.retrieve).toHaveBeenCalledTimes(2);

			newerPack.resolve(sharedPack);
			olderPack.resolve(sharedPack);
			await Promise.all([olderTask, newerTask]);

			const concurrentDelivery = newer.messages.flatMap(injectedTexts);
			expect(concurrentDelivery).toHaveLength(1);
			expect(concurrentDelivery[0]).toContain(sharedFact);

			const replay = {
				sessionID: "session-1",
				messages: [userMessage("older", "First recall"), userMessage("newer", "Next recall")],
			};
			await fixture.invokeContext(replay);

			const replayDelivery = replay.messages.flatMap(injectedTexts);
			const replayText = replayDelivery.join("\n");
			expect(replayText.split(sharedFact).length - 1).toBe(1);
		} finally {
			olderPack.resolve(sharedPack);
			newerPack.resolve(sharedPack);
			await Promise.all([olderTask, newerTask]);
			await fixture.dispose();
		}
	});
});

describe("OpenCode 2 retained recall delivery regressions", () => {
	it.each(["", "0", "invalid"])(
		"keeps counts off without an explicit opt-in (%s)",
		async (logCounts) => {
			const fixture = await makeRuntimeRecallFixture({ generalLog: "0", logCounts });
			try {
				const messages = [userMessage("user-1", "Recall")];
				await fixture.invokeContext({ sessionID: "session-1", messages });
				expect(injectedTexts(messages[0])).toHaveLength(1);
				expect(fixture.measurements()).toEqual([]);
			} finally {
				await fixture.dispose();
			}
		},
	);

	it("records retained message counts on replay without enabling general logs", async () => {
		const fixture = await makeRuntimeRecallFixture({ generalLog: "0", logCounts: "1" });
		try {
			for (let i = 0; i < 2; i++) {
				const messages = [userMessage("user-1", "Recall my private prompt")];
				await fixture.invokeContext({ sessionID: "session-1", messages });
				expect(injectedTexts(messages[0])).toHaveLength(1);
			}
			await vi.waitFor(() => expect(fixture.measurements()).toHaveLength(2));
			const [initial, replay] = fixture.measurements();
			if (!initial || !replay) throw new Error("Expected initial and replay measurements");
			expect(initial.new_tokens).toBeGreaterThan(0);
			expect(replay.retained_tokens).toBe(initial.new_tokens);
			expect(replay.new_tokens).toBe(0);
			expect(recallIO.appendFile.mock.calls).toHaveLength(2);
			for (const [path, data] of recallIO.appendFile.mock.calls) {
				expect(String(path)).toMatch(/\/\.codemem\/plugin\.log$/);
				expect(String(data)).toMatch(
					/^\S+ inject\.recall \{"new_tokens":\d+,"retained_tokens":\d+,"duplicates_omitted":\d+,"reason":"[a-z_]+"\}\n$/,
				);
			}
		} finally {
			await fixture.dispose();
		}
	});

	it("keeps a custom general log as the only measurement destination", async () => {
		const fixture = await makeRuntimeRecallFixture({ logCounts: "yes" });
		try {
			await fixture.invokeContext({
				sessionID: "session-1",
				messages: [userMessage("u", "Recall")],
			});
			await vi.waitFor(() => expect(fixture.measurements()).toHaveLength(1));
			const calls = recallIO.appendFile.mock.calls.filter(([, data]) =>
				String(data).includes("inject.recall "),
			);
			expect(calls.map(([path]) => path)).toEqual(["/repo/recall-test.log"]);
		} finally {
			await fixture.dispose();
		}
	});

	it("records failed recall semantics instead of delivered tokens before a rejected V2 handoff", async () => {
		const fixture = await makeRuntimeRecallFixture({ generalLog: "0", logCounts: "true" });
		try {
			const messages = [userMessage("user-1", "Recall")];
			let beforeHandoff: RecallMeasurement[] = [];
			const splice = vi.spyOn(messages, "splice").mockImplementation(() => {
				beforeHandoff = fixture.measurements();
				throw new Error("Host rejected the handoff");
			});
			await fixture.invokeContext({ sessionID: "session-1", messages });
			expect(splice).toHaveBeenCalledOnce();
			await vi.waitFor(() => {
				expect(fixture.ledger).toContainEqual(
					expect.objectContaining({ action: "delivery", delivery_status: "failed" }),
				);
			});

			expect.soft(beforeHandoff.filter((entry) => entry.reason === "delivered")).toEqual([]);
			expect
				.soft(fixture.measurements())
				.toContainEqual(expect.objectContaining({ reason: "delivery_failed", new_tokens: 0 }));
			expect.soft(fixture.measurements().some((entry) => entry.new_tokens > 0)).toBe(false);

			splice.mockRestore();
			const retry = { sessionID: "session-1", messages: [userMessage("user-1", "Recall")] };
			await fixture.invokeContext(retry);
			expect(fixture.retrieve).toHaveBeenCalledTimes(2);
			expect(injectedTexts(retry.messages[0])).toHaveLength(1);
		} finally {
			await fixture.dispose();
		}
	});

	it("replaces retained markers in place among ordinary text and file parts", async () => {
		const runtime = makeRecallRuntime();
		const fixture = makeContext();
		const cleanup = await adapter.createOpenCodeV2Adapter({
			createRuntime: async () => runtime,
		})(fixture.context);
		try {
			const retained = userMessage("user-1", "Before retained context");
			retained.content.push(
				retainedRecallPart("user-1"),
				{ type: "text", text: "After retained context" },
				{ type: "file", mimeType: "text/plain", url: "file:///repo/example.txt" },
			);
			const originalParts = structuredClone(retained.content);
			const input = {
				sessionID: "session-1",
				messages: [retained, userMessage("user-2", "New context here")],
			};
			await fixture.invokeContext(input);

			expect(injectedTexts(input.messages[1])).toEqual([RECALL_TEXT]);
			expect(input.messages[1]?.content[0]).toEqual({ type: "text", text: "New context here" });
			expect(input.messages[0]?.content).toEqual(originalParts);
		} finally {
			await cleanup?.();
		}
	});
});

describe("OpenCode 2 retained recall system measurement regression", () => {
	it("excludes system transforms from counts-only logging", async () => {
		const fixture = await makeRuntimeRecallFixture({
			surface: "system",
			generalLog: "0",
			logCounts: "1",
		});
		try {
			const input = {
				sessionID: "session-1",
				system: [{ type: "text", text: "Base system" }],
				messages: [userMessage("user-1", "First recall")],
			};
			await fixture.invokeContext(input);
			expect(input.system).toHaveLength(2);
			expect(fixture.measurements()).toEqual([]);
		} finally {
			await fixture.dispose();
		}
	});

	it("excludes historical message-cache blocks absent from the V2 system handoff token count", async () => {
		const fixture = await makeRuntimeRecallFixture({ surface: "system" });
		try {
			const initial = {
				sessionID: "session-1",
				system: [{ type: "text", text: "Base system" }],
				messages: [userMessage("user-1", "First recall")],
			};
			await fixture.invokeContext(initial);
			expect(initial.system).toHaveLength(2);
			const latestPack = structuredRecallPack([[2, "Latest system context"]]);
			fixture.retrieve.mockResolvedValue(latestPack);
			const next = {
				sessionID: "session-1",
				system: [{ type: "text", text: "Base system" }],
				messages: [userMessage("user-1", "First recall"), userMessage("user-2", "Next recall")],
			};
			await fixture.invokeContext(next);
			expect(next.system).toHaveLength(2);
			expect(next.system[1]?.text).toContain("Latest system context");
			expect(next.system[1]?.text).not.toContain("Remember the adapter contract");
			expect(next.messages.flatMap(injectedTexts)).toEqual([]);
			await vi.waitFor(() => expect(fixture.measurements()).toHaveLength(2));
			const handedOffTokens = runtimeModule.__testUtils.estimateTokens(next.system[1]?.text);

			expect(fixture.measurements().at(-1)?.retained_tokens).toBe(handedOffTokens);
		} finally {
			await fixture.dispose();
		}
	});
});
