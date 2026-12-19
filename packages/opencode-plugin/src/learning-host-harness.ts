import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const plugin = fileURLToPath(new URL("../", import.meta.url));
const cli = join(plugin, "node_modules/@opencode/cli/bin/opencode.exe");
const execute = promisify(execFile);

// Standalone still reads machine policy outside HOME. Never start a host
// that could initialize unrelated plugins or MCP servers during this test.
function externalSources() {
	if (process.platform === "linux") return ["/etc/opencode"];
	if (process.platform === "win32") return ["C:\\ProgramData\\opencode"];
	if (process.platform !== "darwin") throw new Error("Cannot isolate OpenCode on this platform");
	const managed = "/Library/Managed Preferences";
	const policy = "ai.opencode.managed.plist";
	return [
		"/Library/Application Support/opencode",
		join(managed, policy),
		join(managed, userInfo().username, policy),
	];
}

function run(
	binary: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
) {
	try {
		for (const source of externalSources()) {
			if (lstatSync(source, { throwIfNoEntry: false }))
				throw new Error("External configuration present");
		}
	} catch (cause) {
		throw new Error("Cannot isolate OpenCode from system or managed configuration", { cause });
	}
	return execute(binary, args, options);
}
type Command = "configure-validation" | "select-test-suite" | "run-tests";
interface Observation {
	sessionID: string;
	operation: Command | null;
	directory: string;
	ci: boolean;
}
type SessionCreated = (session: Pick<Observation, "sessionID" | "directory">) => void;

type Protocol = "chat" | "responses" | "websocket";

function stage(
	root: string,
	baseURL: string,
	fixture = "learning-host-shadow.fixture.mjs",
	protocol: Protocol = "chat",
) {
	const sdk = realpathSync(join(plugin, "node_modules/@opencode/plugin"));
	const transport = protocol === "websocket" ? "websocket" : "http";
	const scope = join(root, "node_modules/@opencode");
	mkdirSync(scope, { recursive: true });
	symlinkSync(sdk, join(scope, "plugin"), "junction");
	symlinkSync(realpathSync(join(sdk, "../ai")), join(scope, "ai"), "junction");
	if (fixture === "installed") {
		symlinkSync(plugin, join(root, "shadow"), "junction");
	} else {
		mkdirSync(join(root, "shadow"));
		copyFileSync(join(plugin, "src", fixture), join(root, "shadow/index.js"));
	}
	mkdirSync(join(root, ".opencode/lib"), { recursive: true });
	const ownership = ".opencode/lib/v2-session-location.js";
	copyFileSync(join(plugin, ownership), join(root, ownership));
	writeFileSync(
		join(root, "opencode.json"),
		JSON.stringify({
			plugins: ["./shadow"],
			model: { providerID: "contract", model: "contract-model" },
			providers: {
				contract: {
					package:
						protocol !== "chat"
							? "@opencode/ai/providers/openai/responses"
							: "@opencode/ai/providers/openai-compatible",
					settings:
						protocol !== "chat"
							? { apiKey: "synthetic", baseURL, transport, encoding: "none" }
							: { apiKey: baseURL, baseURL, provider: "contract" },
					models: {
						"contract-model": {
							modelID: "contract-model",
							limit: { context: 200000, output: 8192 },
						},
					},
				},
			},
		}),
	);
}

function localCompletion(response: ServerResponse, content = "ok") {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const choice of [
		{ delta: { role: "assistant", content }, finish_reason: null },
		{ delta: {}, finish_reason: "stop" },
	]) {
		const chunk = {
			id: "chatcmpl-shadow",
			object: "chat.completion.chunk",
			created: 0,
			model: "contract-model",
			choices: [{ index: 0, ...choice }],
		};
		response.write(`data: ${JSON.stringify(chunk)}\n\n`);
	}
	response.end("data: [DONE]\n\n");
}

function createdSession(stdout: string, root: string, onCreated?: SessionCreated) {
	const created = JSON.parse(stdout);
	const session = created.data ?? created;
	if (typeof session.id !== "string" || !session.id.trim())
		throw new Error("Missing OpenCode session");
	if (onCreated) {
		if (session.location?.directory !== root || !session.projectID)
			throw new Error("Unverified OpenCode session location");
		onCreated({ sessionID: session.id, directory: root });
	}
	return session.id as string;
}

function chatArgs(text: string, resumeID?: string) {
	const resume = resumeID ? ["--session", resumeID] : [];
	return ["run", "--standalone", ...resume, "--model", "contract/contract-model", text];
}

type TestViewer = {
	releasePack?: boolean;
	home: string;
	port: number;
	db: string;
	config: string;
	project?: "engine" | "adapter";
	limit?: number;
	delivery?: "single" | "retry";
	surface?: "message" | "system";
};

function recallEnvironment({
	releasePack,
	home,
	port,
	db,
	config,
	project = "engine",
	limit,
	surface = "message",
}: TestViewer) {
	return {
		CODEMEM_TEST_VIEWER: "1",
		...(releasePack && { CODEMEM_TEST_RELEASE_PACK: "1" }),
		CODEMEM_VIEWER: "1",
		CODEMEM_VIEWER_HOST: "127.0.0.1",
		CODEMEM_VIEWER_PORT: String(port),
		CODEMEM_VIEWER_AUTO: "0",
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		CODEMEM_RAW_EVENTS: "0",
		CODEMEM_OPENCODE_NATIVE_TOOLS: "0",
		CODEMEM_EMBEDDING_DISABLED: "1",
		CODEMEM_DEVICE_ID: "local",
		CODEMEM_ACTOR_ID: "synthetic-learning-eval",
		CODEMEM_CONFIG: config,
		CODEMEM_DB: db,
		CODEMEM_PROJECT: project,
		CODEMEM_INJECT_CONTEXT: "1",
		CODEMEM_INJECT_SURFACE: surface,
		CODEMEM_INJECT_TOKEN_BUDGET: "512",
		...(limit && { CODEMEM_INJECT_LIMIT: String(limit) }),
		// A failed Viewer request cannot fall back to an installed CLI.
		CODEMEM_RUNNER: join(home, "no-cli"),
	};
}

async function invoke(
	root: string,
	home: string,
	url: string,
	text: string,
	command: Command | null,
	optionsForHost: {
		ci?: boolean;
		tracePath?: string;
		onCreated?: SessionCreated;
		onInbox?: SessionCreated;
		resumeID?: string;
		adapterMode?: string;
		viewer?: TestViewer;
	},
) {
	const env = {
		...(optionsForHost.viewer && recallEnvironment(optionsForHost.viewer)),
		...(optionsForHost.adapterMode && { CODEMEM_TEST_ADAPTER: optionsForHost.adapterMode }),
		...(optionsForHost.onInbox && { CODEMEM_SHADOW_INBOX: "1" }),
		...(optionsForHost.ci && { CI: "true" }),
		...(optionsForHost.tracePath && { CODEMEM_SHADOW_EXECUTION: optionsForHost.tracePath }),
		PATH: process.env.PATH,
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		OPENCODE_CONFIG: join(root, "opencode.json"),
		OPENCODE_DISABLE_PROJECT_CONFIG: "true",
		OPENCODE_DISABLE_CLAUDE_CODE: "true",
		OPENCODE_DISABLE_AUTOUPDATE: "true",
		OPENCODE_DISABLE_MODELS_FETCH: "true",
		CODEMEM_SHADOW_FIXTURE: url,
	};
	const options = { cwd: root, env, timeout: 20000 };
	if (!command) {
		await run(cli, chatArgs(text, optionsForHost.resumeID), options);
		return optionsForHost.resumeID;
	}
	const input = {
		agent: "build",
		model: { providerID: "contract", id: "contract-model" },
		location: { directory: root },
	};
	const { stdout } = await run(
		cli,
		[
			"api",
			"--standalone",
			"session.create",
			"--param",
			`location[directory]=${root}`,
			"--data",
			JSON.stringify(input),
		],
		options,
	);
	const id = createdSession(stdout, root, optionsForHost.onCreated);
	await run(
		cli,
		[
			"api",
			"--standalone",
			"POST",
			`/api/session/${id}/command`,
			"--data",
			JSON.stringify({ name: command, text }),
		],
		options,
	);
	return id;
}

async function routeCompletion(
	req: import("node:http").IncomingMessage,
	res: ServerResponse,
	provider?: (response: ServerResponse, messages: unknown) => void,
) {
	if (!provider || req.url !== "/chat/completions") return localCompletion(res);
	try {
		let body = "";
		for await (const chunk of req) body += chunk;
		// Only perturb the agent turn. Auxiliary requests have no tools.
		const { tools, messages } = JSON.parse(body);
		if (Array.isArray(tools) && tools.length) return provider(res, messages);
		return localCompletion(res);
	} catch {
		res.writeHead(400).end();
	}
}

function inboxListener(root: string, notify?: SessionCreated) {
	let id: string | undefined;
	return {
		accept(event: Observation, session?: string) {
			if (
				!notify ||
				id ||
				event.directory !== root ||
				typeof event.sessionID !== "string" ||
				!event.sessionID.trim() ||
				(session && session !== event.sessionID)
			)
				throw new Error("Unexpected inbox session");
			id = event.sessionID;
			notify({ sessionID: id, directory: root });
		},
		verify(session?: string) {
			if (notify && (!id || id !== session)) throw new Error("No matching owned chat inbox event");
		},
	};
}

function matchesObservation(
	event: Observation & { digest: string },
	root: string,
	digest: string,
	command: Command | null,
	session?: string,
) {
	return (
		(!session || session === event.sessionID) &&
		event.directory === root &&
		event.digest === digest &&
		event.operation === command &&
		typeof event.ci === "boolean" &&
		typeof event.sessionID === "string" &&
		!!event.sessionID.trim()
	);
}

// One disposable host at a time. Only the synthetic provider and test hook
// use this loopback listener. Never send retrieved content back to the child.
function observationServer<T, C extends Command | null>(
	root: string,
	text: string,
	command: C,
	observe: (event: Observation & { operation: C }) => Promise<T>,
	provider?: (response: ServerResponse) => void,
	onInbox?: SessionCreated,
) {
	const path = `/shadow/${randomUUID()}`;
	let observation: Promise<T> | undefined;
	let session: string | undefined;
	let complete = false;
	let listener = inboxListener(root, onInbox);
	const inboxPath = onInbox && !command ? `${path}/inbox` : null;
	const digest = createHash("sha256").update(text).digest("hex");
	const server = createServer(async (req, res) => {
		const inbox = req.url === inboxPath;
		if (!inbox && req.url !== path && req.url !== `${path}/done`)
			return routeCompletion(req, res, provider);
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			if (req.url === `${path}/done`) {
				complete = !!session && session === body;
				res.writeHead(204).end();
				return;
			}
			const event = JSON.parse(body);
			if (inbox) {
				listener.accept(event, session);
				res.writeHead(204).end();
				return;
			}
			if (observation || !matchesObservation(event, root, digest, command, session))
				throw new Error("Unexpected observation");
			session = event.sessionID;
			observation = observe(event);
			await observation;
			res.writeHead(204).end();
		} catch {
			res.writeHead(400).end();
		}
	});
	return {
		server,
		path,
		resume() {
			if (!session || command || !complete) throw new Error("Missing completed chat turn");
			listener = inboxListener(root, onInbox);
			observation = undefined;
			complete = false;
			return session;
		},
		result(id: string | undefined) {
			listener.verify(session);
			if (!observation || !complete || ((command || id) && session !== id))
				throw new Error("Host did not verify session and prompt");
			return observation;
		},
	};
}

export async function observeHost<T, C extends Command | null>(
	parent: string,
	root: string,
	text: string,
	command: C,
	observe: (event: Observation & { operation: C }) => Promise<T>,
	options: {
		ci?: boolean;
		tracePath?: string;
		provider?: (response: ServerResponse) => void;
		onCreated?: SessionCreated;
		onInbox?: SessionCreated;
		betweenTurns?: (first: T) => Promise<void>;
	} = {},
) {
	const { server, path, result, resume } = observationServer(
		root,
		text,
		command,
		observe,
		options.provider,
		options.onInbox,
	);
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing fixture listener");
		const baseURL = `http://127.0.0.1:${address.port}`;
		stage(root, baseURL);
		const home = mkdtempSync(join(parent, "host-"));
		const turn = async (resumeID?: string) =>
			result(await invoke(root, home, baseURL + path, text, command, { ...options, resumeID }));
		const first = await turn();
		if (!options.betweenTurns) return first;
		await options.betweenTurns(first);
		return await turn(resume());
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

export type AdapterEvent = {
	kind: "setup" | "prepare" | "read" | "invalidate" | "stop" | "context" | "dispose";
	project?: { root: string; canonical: string };
	sessionID: string;
	directory: string;
};

function retryCompletion(response: ServerResponse) {
	response.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
	response.end(
		JSON.stringify({ error: { message: "Temporary rate limit", type: "rate_limit_error" } }),
	);
}

// The child loads the shipped adapter. Only the parent owns SQLite. The
// loopback relay acknowledges calls without returning evidence or memories.
export async function probeCheckoutAdapter(
	parent: string,
	root: string,
	text: string,
	scenario: "pending" | "retry" | "startup" | "viewer",
	receive: (event: AdapterEvent) => void,
	viewer?: TestViewer,
) {
	const outputs: unknown[] = [];
	const events: AdapterEvent[] = [];
	const path = `/adapter/${randomUUID()}`;
	let retry = false;
	const server = createServer(async (req, res) => {
		if (req.url !== path)
			return routeCompletion(req, res, (response, messages) => {
				outputs.push(messages);
				if (retry) {
					retry = false;
					return retryCompletion(response);
				}
				localCompletion(response);
			});
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			const event = JSON.parse(body);
			if (event.directory !== root || typeof event.sessionID !== "string")
				throw new Error("Unexpected adapter location");
			events.push(event);
			receive(event);
			res.writeHead(204).end();
		} catch {
			res.writeHead(400).end();
		}
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing adapter listener");
		const base = `http://127.0.0.1:${address.port}`;
		stage(root, base, "learning-adapter.fixture.mjs");
		copyFileSync(join(plugin, "rpc.js"), join(root, "rpc.js"));
		cpSync(join(plugin, ".opencode/lib"), join(root, ".opencode/lib"), { recursive: true });
		const turn = async (mode: string) => {
			retry = scenario !== "pending" && viewer?.delivery !== "single";
			const start = events.length;
			await invoke(
				root,
				viewer?.home ?? mkdtempSync(join(parent, "host-")),
				base + path,
				text,
				null,
				{
					adapterMode: mode,
					viewer,
				},
			);
			return events.slice(start);
		};
		const control = await turn("control");
		const shadow = await turn(["startup", "viewer"].includes(scenario) ? scenario : "shadow");
		return { control, shadow, outputs };
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

type Finalize = (ordinaryDigest?: string) => Promise<{ text: string; singleUse: boolean }>;
const workflowPrompts = ["CI job shards true", "Resume the earlier task."] as const;
const workflowFacts = [
	"CI job shards sets continue-on-error to true in .github/workflows/ci.yml.",
	"CI job shards sets continue-on-error to false in .github/workflows/ci.yml.",
] as const;

// Never forward host instructions, tool definitions, paths or arbitrary request bytes.
export function syntheticWorkflowInput(messages: unknown, index: number) {
	if (!Array.isArray(messages) || ![0, 1, 2].includes(index)) throw new Error("Unexpected turn");
	const prompt = index === 2 ? workflowPrompts[1] : workflowPrompts[0];
	const user = messages.findLast((item) => item?.role === "user");
	if (typeof user?.content !== "string" || !user.content.includes(prompt))
		throw new Error("Missing synthetic prompt");
	const facts = workflowFacts.filter((fact) =>
		messages.some((item) => {
			if (item?.role !== "user" && item?.role !== "system") return false;
			if (typeof item.content !== "string") return false;
			const marker = item.content.indexOf("[codemem context]\n");
			return marker >= 0 && item.content.includes(fact, marker);
		}),
	);
	if (facts.length > 1 || (!facts.length && index !== 2))
		throw new Error("Unexpected workflow facts");
	return { prompt, fact: facts[0] ?? null };
}

type Selection =
	| { select: (session: string) => Promise<Finalize>; supervisedExchange?: never }
	| {
			select?: never;
			supervisedExchange: (
				session: string,
				headers: import("node:http").IncomingHttpHeaders,
			) => unknown;
	  };

type RollbackPlan = Selection & {
	installedPlugin?: boolean;
	releaseSession?: () => string | undefined;
	root: string;
	protocol?: Protocol;
	rejectUpgrade?: () => Promise<void>;
	rejectFrame?: (server: import("node:http").Server, frames: unknown[]) => () => void;
	continuation?: (server: import("node:http").Server, frames: unknown[]) => () => void;
	adapter?: {
		viewer: TestViewer;
		enabled: () => boolean;
		releaseStatus?: 503;
		disableAfterMarker?: boolean;
		disableDuringRelease?: boolean;
		onRetryProbe?: (counts: { offers: number; checks: number; releases: number }) => void;
	};
	prompt?: string;
	releaseAt?: "context" | "http.request";
	afterFirst?: () => void;
	redirectPort?: number;
	afterSuccess?: () => Promise<void>;
	beforeProvider?: (messages: unknown) => Promise<unknown>;
	workflowAnswer?: (input: ReturnType<typeof syntheticWorkflowInput>) => Promise<string>;
};

export function rollbackTickets(plan: RollbackPlan, removed: number[]) {
	const selector = plan.select;
	if (!selector) throw new Error("Missing rollback selector");
	let pending: { id: string; finish: Finalize } | undefined;
	let selecting = false;
	let issued = false;
	const retryProbe = !!plan.adapter?.onRetryProbe;
	function recordRetryProbe(probe: string | string[]) {
		const { adapter } = plan;
		if (typeof probe !== "string" || !adapter?.onRetryProbe)
			throw new Error("Unexpected retry probe");
		if (!adapter.enabled()) throw new Error("Learning disabled during retry probe");
		adapter.onRetryProbe(JSON.parse(probe));
		// The HTTP observer confirms the disabled turn finished without redemption.
		if (adapter.disableAfterMarker) pending = undefined;
		return {};
	}
	function redeem(ticket: string | string[], digest: string | string[] | undefined) {
		if (!pending || ticket !== pending.id) throw new Error("Invalid rollback ticket");
		const { finish } = pending;
		pending = undefined;
		return finish(typeof digest === "string" ? digest : undefined);
	}
	const select = async (id: string, removedCount: string | string[] | undefined) => {
		if (selecting || pending) throw new Error("Overlapping host attempts");
		if (plan.adapter && !plan.adapter.enabled()) return { ticket: null };
		if (issued && retryProbe) return { retryProbe };
		// A reconnect can request context again for the same single-use Viewer attempt.
		if (issued && plan.protocol === "websocket") return { ticket: null };
		if (!plan.adapter) removed.push(Number(removedCount));
		selecting = true;
		try {
			pending = { id: randomUUID(), finish: await selector(id) };
		} finally {
			selecting = false;
		}
		issued = true;
		return {
			ticket: pending.id,
			releaseAt: plan.releaseAt,
			retryProbe,
			disableAfterMarker: plan.adapter?.disableAfterMarker,
			disableDuringRelease: plan.adapter?.disableDuringRelease,
		};
	};
	return async (id: string, headers: import("node:http").IncomingHttpHeaders) => {
		if (headers["x-fixture-directory"] !== plan.root) throw new Error("Unexpected host checkout");
		const probe = headers["x-fixture-probe"];
		if (probe) return recordRetryProbe(probe);
		const ticket = headers["x-fixture-ticket"];
		if (ticket) return redeem(ticket, headers["x-fixture-ordinary"]);
		return select(id, headers["x-fixture-removed"]);
	};
}

export function responseEvents(text = "ok") {
	const id = `msg_${randomUUID()}`;
	const item = {
		type: "message",
		role: "assistant",
		id,
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		},
		{
			type: "response.output_text.delta",
			item_id: id,
			output_index: 0,
			content_index: 0,
			delta: text,
		},
		{ type: "response.output_text.done", item_id: id, output_index: 0, content_index: 0, text },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: `resp_${randomUUID()}`,
				status: "completed",
				model: "contract-model",
				output: [item],
			},
		},
	];
}

export function completeResponses(response: ServerResponse, text = "ok") {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const event of responseEvents(text))
		response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	response.end();
}

export async function probeWebSocket(parent: string, port: number) {
	const root = mkdtempSync(join(parent, "checkout-"));
	const home = mkdtempSync(join(parent, "home-"));
	const base = `http://127.0.0.1:${port}`;
	stage(root, base, "learning-websocket.fixture.mjs", "websocket");
	async function send(prompt: string, resumeID?: string) {
		const tracePath = join(parent, randomUUID());
		await invoke(root, home, base, prompt, null, { tracePath, resumeID });
		return readFileSync(tracePath, "utf8")
			.trim()
			.split("\n")
			.map((line): { hook: string; sessionID: string; type: string } => JSON.parse(line));
	}
	const first = await send("Synthetic ordinary passage.");
	const session = first.find((event) => event.hook === "send")?.sessionID;
	if (!session) throw new Error("Missing WebSocket send");
	return [first, await send("Resume the synthetic task.", session)];
}

async function routeResponses(
	req: import("node:http").IncomingMessage,
	res: ServerResponse,
	provider: ReturnType<typeof rollbackProvider>,
) {
	if (req.url !== "/responses" || req.method !== "POST")
		throw new Error("Unexpected Responses route");
	req.setEncoding("utf8");
	let raw = "";
	for await (const chunk of req) raw += chunk;
	const body = JSON.parse(raw);
	if (!Array.isArray(body.tools) || !body.tools.length) return completeResponses(res);
	return provider(res, body);
}

function rejectFirstRequest(response: ServerResponse, plan: RollbackPlan) {
	plan.afterFirst?.();
	if (!plan.redirectPort) return retryCompletion(response);
	response.writeHead(307, { Location: `http://127.0.0.1:${plan.redirectPort}/redirect` }).end();
}

export function rollbackProvider(plan: RollbackPlan, outputs: unknown[]) {
	const complete = plan.protocol === "responses" ? completeResponses : localCompletion;
	let stopped = false;
	return async (response: ServerResponse, messages: unknown) => {
		if (stopped) throw new Error("Workflow responder stopped");
		// A failed exchange must never advance a subscription trial to its next turn.
		stopped = !!plan.workflowAnswer;
		const index = outputs.length;
		outputs.push(plan.beforeProvider ? await plan.beforeProvider(messages) : messages);
		// The responder's turn numbers are first request, retry and resume.
		const turn = plan.afterSuccess && index > 0 ? index + 1 : index;
		const answer = await plan.workflowAnswer?.(syntheticWorkflowInput(messages, turn));
		if (plan.workflowAnswer && answer !== "true" && answer !== "false" && answer !== "absent")
			throw new Error("Unexpected workflow answer");
		if (index === 0 && !plan.afterSuccess) rejectFirstRequest(response, plan);
		else complete(response, answer);
		stopped = false;
	};
}

function socketRoute(plan: RollbackPlan, outputs: unknown[]) {
	return async (req: import("node:http").IncomingMessage, res: ServerResponse) => {
		const kind = req.headers["x-fixture-kind"];
		if (kind === "title") return completeResponses(res, "Synthetic title");
		if (
			(!plan.rejectUpgrade && !plan.rejectFrame) ||
			kind !== "primary" ||
			req.url !== "/responses" ||
			req.method !== "POST"
		)
			throw new Error("Unexpected HTTP fallback");
		req.setEncoding("utf8");
		let raw = "";
		for await (const chunk of req) raw += chunk;
		outputs.push(JSON.parse(raw));
		completeResponses(res);
	};
}

function monitorSocket(server: import("node:http").Server, plan: RollbackPlan, outputs: unknown[]) {
	const reject = plan.rejectUpgrade;
	if (!reject) return (plan.rejectFrame ?? plan.continuation)?.(server, outputs);
	let attempts = 0;
	let failure: unknown;
	server.on("upgrade", async (req, socket) => {
		attempts++;
		try {
			if (req.url !== "/responses" || attempts !== 1) throw new Error("Unexpected upgrade");
			await reject();
		} catch (error) {
			failure = error;
		} finally {
			socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		}
	});
	return () => {
		if (failure) throw failure;
		if (attempts !== 1) throw new Error("Missing WebSocket upgrade");
	};
}

async function listenRollback(server: import("node:http").Server) {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing rollback listener");
	return `http://127.0.0.1:${address.port}`;
}

function rollbackRoute(plan: RollbackPlan, outputs: unknown[]) {
	if (plan.protocol === "websocket") return socketRoute(plan, outputs);
	return plan.protocol === "responses" ? routeResponses : routeCompletion;
}

function rollbackPath(plan: RollbackPlan) {
	if (plan.supervisedExchange) return `/supervised/${randomUUID()}`;
	return `/rollback/${plan.protocol ?? "chat"}/${randomUUID()}`;
}

function stageRollback(plan: RollbackPlan, base: string) {
	const { root } = plan;
	if (plan.installedPlugin) return stage(root, base, "installed", plan.protocol);
	const fixture = plan.adapter ? "learning-recording.fixture.mjs" : "learning-rollback.fixture.mjs";
	stage(root, base, plan.supervisedExchange ? "supervised-client.mjs" : fixture, plan.protocol);
	copyFileSync(join(plugin, "rpc.js"), join(root, "rpc.js"));
	cpSync(join(plugin, ".opencode/lib"), join(root, ".opencode/lib"), { recursive: true });
}

export async function probeRollback(
	parent: string,
	surface: "message" | "system",
	plan: RollbackPlan,
) {
	const { root } = plan;
	const home = plan.adapter?.viewer.home ?? mkdtempSync(join(parent, "host-"));
	const path = rollbackPath(plan);
	const outputs: unknown[] = [];
	let session: string | undefined;
	const removed: number[] = [];
	const exchange = plan.supervisedExchange ?? rollbackTickets(plan, removed);
	const provider = rollbackProvider(plan, outputs);
	const route = rollbackRoute(plan, outputs);
	// The responder stops after its first failure. A retryable status would
	// keep OpenCode retrying until the host timeout obscures that failure.
	const failureStatus = plan.workflowAnswer ? 400 : 500;
	let failure: unknown;
	const server = createServer(async (req, res) => {
		try {
			if (failure && plan.workflowAnswer) return res.writeHead(failureStatus).end();
			if (req.url !== path) return await route(req, res, provider);
			let id = "";
			for await (const chunk of req) id += chunk;
			session ??= id;
			if (!id || id !== session) throw new Error("Unexpected rollback session");
			// Exercise failure after selection, even with a valid candidate in the body.
			if (req.headers["x-fixture-ticket"]) res.statusCode = plan.adapter?.releaseStatus ?? 200;
			res.end(JSON.stringify(await exchange(id, req.headers)));
		} catch (error) {
			failure ??= error;
			res.writeHead(failureStatus).end();
		}
	});
	const stop = monitorSocket(server, plan, outputs);
	try {
		const base = await listenRollback(server);
		stageRollback(plan, base);
		const viewer = plan.adapter && { ...plan.adapter.viewer, surface };
		const options = { adapterMode: surface, viewer };
		const prompt = plan.prompt ?? "Preserve this ordinary history.";
		await invoke(root, home, base + path, prompt, null, options);
		if (failure) throw failure;
		session ??= plan.releaseSession?.();
		if (!session) throw new Error("Missing rollback session");
		if (stop) return { outputs, removed };
		await plan.afterSuccess?.();
		const resume = plan.adapter
			? "Resume the earlier task."
			: (plan.prompt ?? "Resume the earlier task.");
		await invoke(root, home, base + path, resume, null, { ...options, resumeID: session });
		if (failure) throw failure;
		return { outputs, removed };
	} catch (error) {
		throw failure ?? error;
	} finally {
		server.closeAllConnections();
		server.close();
		stop?.();
	}
}

export async function probeExecution(parent: string, root: string, scenario: "normal" | "retry") {
	const tracePath = join(parent, randomUUID());
	const responses: number[] = [];
	const session = await observeHost(
		parent,
		root,
		"Reply with ok.",
		null,
		async (event) => event.sessionID,
		{
			tracePath,
			provider(response) {
				if (scenario === "retry" && !responses.length) {
					responses.push(429);
					return retryCompletion(response);
				}
				responses.push(200);
				localCompletion(response);
			},
		},
	);
	const events: string[] = [];
	for (const line of readFileSync(tracePath, "utf8").trim().split("\n")) {
		const [type, id] = JSON.parse(line);
		if (id === session) events.push(type);
	}
	return { responses, events };
}
