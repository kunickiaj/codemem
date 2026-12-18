import { execFile, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import type { learningExtraction } from "./learning-extraction.js";

export type Subscription = { cli: "claude" | "codex"; emptyDirectory: string };
export const subscriptionModels = { claude: "claude-haiku-5-5", codex: "gpt-6-luna" } as const;

function command(cli: Subscription["cli"], effort: "high") {
	if (cli === "claude")
		return [
			"-p",
			"--model",
			subscriptionModels.claude,
			"--effort",
			effort,
			"--no-session-persistence",
			"--safe-mode",
			"--tools",
			"",
			"--strict-mcp-config",
			"--output-format",
			"json",
		];
	return [
		"exec",
		...semanticIsolation(),
		"--ephemeral",
		"--ignore-user-config",
		"--skip-git-repo-check",
		"-s",
		"read-only",
		"-c",
		"project_doc_max_bytes=0",
		"-c",
		"features.shell_tool=false",
		"-c",
		`model_reasoning_effort="${effort}"`,
		"-m",
		subscriptionModels.codex,
		"--json",
		"-",
	];
}

function semanticIsolation() {
	const disabled = [
		"apps",
		"plugins",
		"remote_plugin",
		"plugin_sharing",
		"browser_use",
		"browser_use_external",
		"browser_use_full_cdp_access",
		"in_app_browser",
		"in_app_local_automation",
		"in_app_chat",
		"computer_use",
		"memories",
		"image_generation",
		"multi_agent",
		"hooks",
		"view_image",
		"skill_mcp_dependency_install",
		"shell_snapshot",
		"sleep_tool",
		"tool_suggest",
		"mcp_connection_sharing",
	];
	return [
		"--strict-config",
		"--enable",
		"skip_host_skill_discovery",
		// Codex emits the feature notice as a pre-turn error item in JSONL.
		"-c",
		"suppress_unstable_features_warning=true",
		"-c",
		'web_search="disabled"',
		...disabled.flatMap((feature) => ["--disable", feature]),
	];
}

export function parseSubscriptionResult(cli: Subscription["cli"], output: string): string {
	if (cli === "claude") {
		const reply = JSON.parse(output);
		if (
			reply.type !== "result" ||
			reply.subtype !== "success" ||
			reply.is_error !== false ||
			typeof reply.result !== "string" ||
			Object.keys(reply.modelUsage ?? {}).length !== 1 ||
			!Object.hasOwn(reply.modelUsage ?? {}, subscriptionModels.claude)
		)
			throw new Error("Unexpected extraction result");
		return reply.result;
	}
	const events = output
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const messages = events.filter(
		(event) => event.type === "item.completed" && event.item?.type === "agent_message",
	);
	// Some CLI versions omit the model entirely. A reported mismatch is never a valid trial.
	const models = events.flatMap((event) => [event.model, event.model_slug, event.turn?.model]);
	if (models.some((model) => model !== undefined && model !== subscriptionModels.codex))
		throw new InvalidSemanticReply("model_conflict");
	if (
		events.some((event) => event.type === "error" || event.type === "turn.failed") ||
		events.filter((event) => event.type === "turn.started").length !== 1 ||
		events.filter((event) => event.type === "turn.completed").length !== 1 ||
		events.at(-1)?.type !== "turn.completed"
	)
		throw new Error("Unexpected extraction result");
	if (!messages.length) throw new InvalidSemanticReply("missing_message");
	if (messages.length > 1) throw new InvalidSemanticReply("multiple_messages");
	if (typeof messages[0].item.text !== "string") throw new InvalidSemanticReply("invalid_text");
	return messages[0].item.text;
}

function subscriptionEnvironment() {
	const { HOME, USER, LOGNAME, SHELL, PATH, TMPDIR } = process.env;
	return {
		HOME,
		USER,
		LOGNAME,
		SHELL,
		PATH,
		TMPDIR,
		CODEMEM_PLUGIN_IGNORE: "1",
		CODEMEM_VIEWER: "0",
		CODEMEM_VIEWER_AUTO: "0",
	};
}

function statusArgs(cli: Subscription["cli"]) {
	if (cli === "claude") return ["auth", "status", "--json"];
	if (cli === "codex") return ["login", "status"];
	throw new Error("Unsupported subscription");
}

export function checkSubscription({ cli, emptyDirectory }: Subscription) {
	const result = spawnSync(cli, statusArgs(cli), {
		cwd: emptyDirectory,
		env: subscriptionEnvironment(),
		encoding: "utf8",
		timeout: 10000,
		maxBuffer: 65536,
	});
	if (result.status !== 0) return false;
	return subscribed(cli, result.stdout, result.stderr);
}

function subscribed(cli: Subscription["cli"], stdout: string, stderr: string) {
	if (cli === "codex") return `${stdout}${stderr}`.trim() === "Logged in using ChatGPT";
	const auth = JSON.parse(stdout);
	return (
		auth.loggedIn === true &&
		auth.authMethod === "claude.ai" &&
		auth.subscriptionType === "max" &&
		auth.apiProvider === "firstParty"
	);
}

type Extract = Parameters<typeof learningExtraction>[1];
type Request = Parameters<Extract>[0];

async function preflight({ cli, emptyDirectory }: Subscription, signal: AbortSignal) {
	signal.throwIfAborted();
	if (readdirSync(emptyDirectory).length) throw new Error("Extraction requires an empty directory");
	const env = subscriptionEnvironment();
	const output = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
		const child = execFile(
			cli,
			statusArgs(cli),
			{
				cwd: emptyDirectory,
				env,
				signal,
				timeout: 10_000,
				maxBuffer: 65536,
			},
			(error, stdout, stderr) => {
				if (error) reject(new Error("Subscription status unavailable"));
				else resolve({ stdout, stderr });
			},
		);
		child.stdin?.end();
	});
	signal.throwIfAborted();
	if (!subscribed(cli, output.stdout, output.stderr)) throw new Error("Subscription required");
	let used = false;
	return async (request: Request) => {
		if (used) throw new Error("Subscription preflight already used");
		used = true;
		const active = AbortSignal.any([signal, request.signal]);
		active.throwIfAborted();
		const reply = await subscriptionEnvelope({ cli, emptyDirectory }, env, {
			...request,
			signal: active,
		});
		active.throwIfAborted();
		try {
			const turn = semanticTurn(cli, reply);
			if (turn.text === null) throw new InvalidSemanticReply();
			return { ...turn, text: turn.text, usage: comparisonUsage(cli, reply) };
		} catch (error) {
			if (error instanceof InvalidSemanticReply) throw error;
			throw new InvalidSemanticReply();
		}
	};
}

/** One isolated CLI call. Never retry without the requested model, effort or isolation. */
async function subscriptionEnvelope(
	{ cli, emptyDirectory }: Subscription,
	env: ReturnType<typeof subscriptionEnvironment>,
	{ instructions, observation, reasoningEffort, signal }: Request,
) {
	signal.throwIfAborted();
	if (readdirSync(emptyDirectory).length) throw new Error("Extraction requires an empty directory");
	return new Promise<string>((resolve, reject) => {
		const child = execFile(
			cli,
			command(cli, reasoningEffort),
			{
				cwd: emptyDirectory,
				signal,
				timeout: 45_000,
				maxBuffer: 256 * 1024,
				env,
			},
			(error, stdout) => {
				if (error) reject(new Error("Subscription extraction unavailable"));
				else resolve(stdout);
			},
		);
		child.stdin?.on("error", reject);
		child.stdin?.end(`${instructions}\n\n${observation}`);
	});
}

/** No evidence crosses this boundary. The worker must renew permission after the check. */
export async function preflightExtraction(
	options: Subscription,
	signal: AbortSignal,
): Promise<Extract> {
	const run = await preflight(options, signal);
	return async (request) => (await run(request)).text;
}

function comparisonUsage(cli: Subscription["cli"], output: string) {
	const usage = turnMetadata(cli, output).at(-1)?.usage;
	const count = (n: unknown) =>
		typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
	let inputTokens = count(usage?.input_tokens);
	// Codex already includes cache hits in input_tokens. Claude reports them separately.
	if (cli === "claude" && inputTokens !== null) {
		for (const key of ["cache_read_input_tokens", "cache_creation_input_tokens"]) {
			if (usage[key] === undefined) continue;
			const extra = count(usage[key]);
			if (extra === null || !Number.isSafeInteger(inputTokens + extra))
				return { inputTokens: null, outputTokens: count(usage.output_tokens) };
			inputTokens += extra;
		}
	}
	return { inputTokens, outputTokens: count(usage?.output_tokens) };
}

/** Only the comparison worker supplies evidence, after renewing its source proofs. */
export async function preflightComparison(options: Subscription, signal: AbortSignal) {
	const { cli } = options;
	const run = await preflight(options, signal);
	return async ({ instructions, evidence }: { instructions: string; evidence: string }) => {
		const turn = await run({
			instructions,
			observation: evidence,
			reasoningEffort: "high",
			signal,
		});
		const metadata = {
			reportedModel: turn.model === "matched" ? subscriptionModels[cli] : null,
			requestedEffort: "high" as const,
			reportedEffort: turn.effort === "matched" ? ("high" as const) : null,
			...turn.usage,
		};
		if (!turn.text.trim()) throw new InvalidComparisonReply(metadata, "missing_message");
		try {
			return { proposal: JSON.parse(turn.text) as unknown, ...metadata };
		} catch {
			throw new InvalidComparisonReply(
				{ ...metadata, fencedJson: isFencedJson(turn.text) },
				"invalid_text",
			);
		}
	};
}

// Measure formatting separately without admitting the inner value as a proposal.
function isFencedJson(text: string) {
	const lines = text.trim().split(/\r?\n/);
	if (!/^```(?:json)?$/i.test(lines[0] ?? "") || lines.at(-1) !== "```") return false;
	try {
		JSON.parse(lines.slice(1, -1).join("\n"));
		return true;
	} catch {
		return false;
	}
}

type ComparisonMetadata = ReturnType<typeof comparisonUsage> & {
	fencedJson?: boolean;
	reportedModel: string | null;
	reportedEffort: "high" | null;
	requestedEffort: "high";
};

export function subscriptionExtraction(options: Subscription): Extract {
	const { run } = semanticSubscription(options);
	return async (request) => (await run(request)).text;
}

type Reported = "matched" | "missing" | "mismatch";
function reported(values: unknown[], expected: string): Reported {
	const fields = values.filter((value) => value !== undefined);
	if (!fields.length) return "missing";
	return fields.every((value) => value === expected) ? "matched" : "mismatch";
}

// Only these labels may cross the checkpoint boundary. JSON syntax errors can quote input.
export const replyDiagnostics = [
	"unclassified",
	"empty_output",
	"invalid_jsonl",
	"invalid_event",
	"provider_error",
	"unexpected_start",
	"unexpected_end",
	"unexpected_event",
	"unexpected_item",
	"model_conflict",
	"missing_message",
	"multiple_messages",
	"invalid_text",
] as const;
export class InvalidSemanticReply extends Error {
	constructor(readonly diagnostic: (typeof replyDiagnostics)[number] = "unclassified") {
		super(`Invalid completed semantic reply: ${diagnostic}`);
	}
}

/** Preserve usage for rejected answers without retaining the text or parser error. */
export class InvalidComparisonReply extends InvalidSemanticReply {
	constructor(
		readonly metadata: ComparisonMetadata,
		diagnostic: "invalid_text" | "missing_message",
	) {
		super(diagnostic);
	}
}

function codexEvent(line: string) {
	try {
		return JSON.parse(line);
	} catch {
		throw new InvalidSemanticReply("invalid_jsonl");
	}
}

function turnMetadata(cli: Subscription["cli"], output: string) {
	if (cli === "claude") {
		const reply = JSON.parse(output);
		if (reply.num_turns !== undefined && reply.num_turns !== 1)
			throw new Error("Unexpected semantic turns");
		return [reply];
	}
	return codexTurnMetadata(output);
}

function codexTurnMetadata(output: string) {
	if (!output.trim()) throw new InvalidSemanticReply("empty_output");
	const events = output.trim().split("\n").map(codexEvent);
	if (events.some((event) => typeof event?.type !== "string"))
		throw new InvalidSemanticReply("invalid_event");
	if (
		events.some(
			(event) =>
				event.type === "error" || event.type === "turn.failed" || event.item?.type === "error",
		)
	)
		throw new InvalidSemanticReply("provider_error");
	const thread = events[0]?.type === "thread.started" ? events.shift() : undefined;
	const start = events.shift();
	const end = events.pop();
	if (start?.type !== "turn.started") throw new InvalidSemanticReply("unexpected_start");
	if (end?.type !== "turn.completed") throw new InvalidSemanticReply("unexpected_end");
	for (const event of events) {
		if (!["item.started", "item.updated", "item.completed"].includes(event.type))
			throw new InvalidSemanticReply("unexpected_event");
		if (!["reasoning", "agent_message"].includes(event.item?.type))
			throw new InvalidSemanticReply("unexpected_item");
	}
	return thread ? [thread, start, end] : [start, end];
}

/** Only response metadata can attest settings. Never inspect the answer, argv or token counts. */
export function semanticTurn(cli: Subscription["cli"], output: string) {
	const metadata = turnMetadata(cli, output);
	const models: unknown[] = metadata.flatMap((event) => [
		event.model,
		event.model_slug,
		event.turn?.model,
		event.turn?.model_slug,
	]);
	if (cli === "claude") models.push(...Object.keys(metadata[0].modelUsage ?? {}));
	const efforts = metadata.flatMap((event) => [
		event.reasoning_effort,
		event.reasoningEffort,
		event.model_reasoning_effort,
		event.effort,
		event.turn?.reasoning_effort,
		event.turn?.reasoningEffort,
		event.turn?.model_reasoning_effort,
		event.turn?.effort,
	]);
	const model = reported(models, subscriptionModels[cli]);
	const effort = reported(efforts, "high");
	if (model === "mismatch" || effort === "mismatch") return { model, effort, text: null };
	return { model, effort, text: parseSubscriptionResult(cli, output) };
}

export function semanticSubscription({ cli, emptyDirectory }: Subscription) {
	return {
		cli,
		run: async (request: Request) => {
			const invoke = await preflight({ cli, emptyDirectory }, request.signal);
			const { model, effort, text } = await invoke(request);
			return { model, effort, text };
		},
	};
}
