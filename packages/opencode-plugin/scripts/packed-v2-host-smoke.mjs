import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { linkLockedPluginDependencies } from "./lib/locked-plugin-dependencies.mjs";

const packageRoot = process.cwd();
const workspaceRoot = resolve(packageRoot, "..", "..");
const pinnedVersion = "2.4.3";
const advisoryVersion = process.env.CODEMEM_OPENCODE_V2_VERSION;
const hostVersion = advisoryVersion ?? pinnedVersion;
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/u;
if (hostVersion.trim() !== hostVersion || !exactVersion.test(hostVersion)) {
	throw new Error("CODEMEM_OPENCODE_V2_VERSION must be an exact semver version");
}
const contextMarker = "codemem-v2-context-hook-applied";
const packedPluginTarget = "./node_modules/@codemem/opencode-plugin";
const packedFixtureTarget = "./node_modules/@codemem/opencode-plugin/v2-contract-fixture";
const tempDir = mkdtempSync(join(tmpdir(), "codemem-opencode-v2-contract-"));
let providerServer;
let hostProcess;

function fail(message, result) {
	if (result?.stdout) process.stderr.write(result.stdout);
	if (result?.stderr) process.stderr.write(result.stderr);
	throw new Error(message);
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd ?? packageRoot,
		encoding: "utf8",
		env: options.env ?? process.env,
		timeout: options.timeoutMs ?? 300_000,
	});
	if (result.error) fail(`Command failed: ${command} ${args.join(" ")}`, result);
	if (result.status !== 0) fail(`Command failed: ${command} ${args.join(" ")}`, result);
	return result;
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

async function assertStatelessGenerationRoute(response, model) {
	if (response.status !== 404 && response.status !== 405) return;
	const rejection = response.status === 404 ? await response.json().catch(() => null) : null;
	assert(
		rejection?._tag === "ModelNotFoundError" &&
			rejection.providerID === model.providerID &&
			rejection.modelID === model.id,
		`Pinned V2 host lacks stateless generation (${response.status})`,
	);
}

function installPackedContract(installDir, tarball) {
	mkdirSync(installDir, { recursive: true });
	writeFileSync(join(installDir, "package.json"), JSON.stringify({ private: true }), "utf8");
	if (advisoryVersion !== undefined) {
		// The advisory beta job intentionally exercises versions outside the lockfile.
		run("npm", ["install", tarball, `@opencode/plugin@${hostVersion}`], { cwd: installDir });
		return;
	}
	const installedPackageRoot = join(installDir, packedPluginTarget);
	mkdirSync(installedPackageRoot, { recursive: true });
	run("tar", ["-xf", tarball, "--strip-components=1", "-C", installedPackageRoot]);
	linkLockedPluginDependencies({
		workspaceRoot,
		packageRoot,
		installedPackageRoot,
		tempDir,
		run: (command, args, cwd) => run(command, args, { cwd }),
	});
	const sdk = realpathSync(join(installedPackageRoot, "node_modules", "@opencode", "plugin"));
	const sdkManifest = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"));
	assert(sdkManifest.version === hostVersion, `Locked OpenCode SDK must match host ${hostVersion}`);
	// OpenCode resolves the provider from the project. Expose the SDK and the provider
	// from the SDK's pnpm dependency scope, which npm previously hoisted for us.
	const scope = join(installDir, "node_modules", "@opencode");
	mkdirSync(scope, { recursive: true });
	symlinkSync(sdk, join(scope, "plugin"), "junction");
	symlinkSync(realpathSync(join(sdk, "..", "ai")), join(scope, "ai"), "junction");
}

function isExpectedProjectPath(value, expectedPath) {
	return (
		typeof value === "string" &&
		existsSync(value) &&
		realpathSync(value) === realpathSync(expectedPath)
	);
}

function readPluginEntries(result) {
	const response = JSON.parse(result.stdout);
	assert(Array.isArray(response.data), "Pinned host returned an invalid plugin registry response");
	return response.data;
}

function assertActiveLocalPlugin(entries, id, pathSuffix) {
	const plugin = entries.find((entry) => entry.id === id);
	assert(plugin, `Pinned host did not register checkout plugin ${id}: ${JSON.stringify(entries)}`);
	assert(plugin.state?.status === "active", `Checkout plugin ${id} did not activate`);
	assert(
		plugin.source?.type === "local" && plugin.source.path?.endsWith(pathSuffix),
		`Checkout plugin ${id} was not loaded from ${pathSuffix}`,
	);
}

function assertPackedNotificationCompanion(entries) {
	const plugin = entries.find((entry) => entry.id === "codemem");
	assert(
		plugin,
		`Pinned host did not register the packed Codemem plugin: ${JSON.stringify(entries)}`,
	);
	assert(plugin.state?.status === "active", "Packed Codemem plugin did not activate");
	assert(plugin.features?.server === true, "Packed Codemem server component was not discovered");
	assert(plugin.features?.tui === true, "Packed Codemem TUI companion was not discovered");
	assert(plugin.features?.rpc === true, "Packed Codemem RPC contract was not discovered");
}

function runAsync(command, args, options = {}) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd ?? packageRoot,
			env: options.env ?? process.env,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		let timedOut = false;
		const timeoutMs = options.timeoutMs ?? 300_000;
		let forceKill;
		const timeout = setTimeout(() => {
			timedOut = true;
			child.kill();
			forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
		}, timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timeout);
			clearTimeout(forceKill);
			reject(error);
		});
		child.on("close", (status) => {
			clearTimeout(timeout);
			clearTimeout(forceKill);
			const result = { status, stdout, stderr };
			if (timedOut) {
				reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`));
				return;
			}
			if (status !== 0) {
				reject(new Error(`Command failed: ${command} ${args.join(" ")}\n${stdout}${stderr}`));
				return;
			}
			resolvePromise(result);
		});
	});
}

async function startProvider(projectDir) {
	let attempts = 0;
	let primaryAttempts = 0;
	let heldPrimary;
	let lintTarget;
	const observations = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		if (!request.url?.endsWith("/chat/completions")) {
			response.writeHead(404).end();
			return;
		}
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const requestKind = request.headers["x-codemem-contract-kind"];
		observations.push({
			kind: requestKind,
			hasContextMarker: JSON.stringify(body.messages).includes(contextMarker),
			messages: body.messages?.map((message) => ({
				role: message.role,
				mentionsLintFeedback: JSON.stringify(message.content).includes("[lint-feedback]"),
				mentionsFailure: JSON.stringify(message.content).includes("failure"),
				mentionsSystemContract: JSON.stringify(message.content).includes(
					"codemem-v2-system-part-contract",
				),
				mentionsMessageContract: JSON.stringify(message.content).includes(
					"codemem-v2-message-part-contract",
				),
			})),
			tools: body.tools
				?.filter((tool) => tool.function?.name === "read")
				.map((tool) => ({
					name: tool.function?.name,
					description: tool.function?.description,
				})),
			toolNames: body.tools?.map((tool) => tool.function?.name).filter(Boolean),
		});
		attempts += 1;
		if (requestKind === "primary") primaryAttempts += 1;
		if (requestKind === "primary" && heldPrimary) {
			const gate = heldPrimary;
			heldPrimary = undefined;
			gate.entered.resolve();
			await gate.released.promise;
		}
		if (requestKind === "primary" && primaryAttempts === 1) {
			response.writeHead(429, {
				"content-type": "application/json",
				"retry-after-ms": "1",
			});
			response.end(
				JSON.stringify({ error: { message: "contract retry", type: "rate_limit_error" } }),
			);
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const messages = Array.isArray(body.messages) ? body.messages : [];
		const latestUserIndex = messages.findLastIndex((message) => message.role === "user");
		const messagesAfterPrompt = messages.slice(latestUserIndex + 1);
		const hasToolResult = messagesAfterPrompt.some((message) => message.role === "tool");
		const requestFailure = JSON.stringify(messages.at(latestUserIndex)).includes("failure");
		const requestLintFeedback = JSON.stringify(messages.at(latestUserIndex)).includes(
			"lint feedback checkout probe",
		);
		const selectedTool =
			requestKind === "primary"
				? body.tools?.find((tool) =>
						tool.function?.name === (requestLintFeedback ? "edit" : "read"),
					)?.function?.name
				: undefined;
		if (!hasToolResult && selectedTool) {
			let toolArguments = {
				path: requestFailure
					? join(projectDir, "missing-contract-file")
					: join(projectDir, "package.json"),
			};
			if (requestLintFeedback) {
				toolArguments = {
					filePath: lintTarget,
					oldString: "export const lintFeedbackHostSmoke = 1;",
					newString: "export const lintFeedbackHostSmoke: any = 1;",
				};
			}
			// Built outside the template literal: CodeQL's JavaScript extractor
			// fails to parse this object when it is inlined in `${...}`.
			const toolCallChunk = {
				id: "chatcmpl-contract-tool",
				object: "chat.completion.chunk",
				created: 0,
				model: "contract-model",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: requestFailure ? "call-contract-error" : "call-contract-completed",
									type: "function",
									function: { name: selectedTool, arguments: JSON.stringify(toolArguments) },
								},
							],
						},
						finish_reason: null,
					},
				],
			};
			response.write(`data: ${JSON.stringify(toolCallChunk)}\n\n`);
			response.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-contract-tool",
					object: "chat.completion.chunk",
					created: 0,
					model: "contract-model",
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				})}\n\n`,
			);
			response.end("data: [DONE]\n\n");
			return;
		}
		const responseText =
			requestKind === "compaction"
				? "## Objective\n- Verify the OpenCode 2 contract\n\n## Next Move\n1. Continue"
				: "contract-ok";
		response.write(
			`data: ${JSON.stringify({
				id: "chatcmpl-contract",
				object: "chat.completion.chunk",
				created: 0,
				model: "contract-model",
				choices: [
					{
						index: 0,
						delta: { role: "assistant", content: responseText },
						finish_reason: null,
					},
				],
			})}\n\n`,
		);
		response.write(
			`data: ${JSON.stringify({
				id: "chatcmpl-contract",
				object: "chat.completion.chunk",
				created: 0,
				model: "contract-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			})}\n\n`,
		);
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolvePromise);
	});
	const address = server.address();
	assert(address && typeof address === "object", "Local provider did not bind a TCP port");
	return {
		attempts: () => attempts,
		baseURL: `http://127.0.0.1:${address.port}/v1`,
		holdNextPrimary: () => {
			const entered = Promise.withResolvers();
			const released = Promise.withResolvers();
			heldPrimary = { entered, released };
			return {
				waitUntilBlocked: async () => {
					let timeout;
					try {
						await Promise.race([
							entered.promise,
							new Promise((_, reject) => {
								timeout = setTimeout(
									() => reject(new Error("Primary request did not reach the steering barrier")),
									10_000,
								);
							}),
						]);
					} finally {
						clearTimeout(timeout);
					}
				},
				release: () => {
					heldPrimary = undefined;
					released.resolve();
				},
			};
		},
		observations: () => observations,
		primaryAttempts: () => primaryAttempts,
		setLintTarget: (target) => {
			lintTarget = target;
		},
		server,
	};
}

async function waitForPlugins(host, directory, env, expectedIDs) {
	let entries = [];
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const url = new URL("/api/plugin", host.baseURL);
		url.searchParams.set("location[directory]", directory);
		const response = await fetch(url, {
			headers: {
				Authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`,
			},
		});
		assert(response.ok, `Plugin inventory returned HTTP ${response.status}`);
		entries = (await response.json()).data;
		assert(Array.isArray(entries), "Pinned host returned an invalid plugin registry response");
		assert(
			!entries.some((entry) => entry.state?.status === "failed"),
			`Plugin activation failed: ${JSON.stringify(entries)}`,
		);
		if (expectedIDs.every((id) => entries.some(
			(entry) => entry.id === id && entry.state?.status === "active",
		))) return;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
	}
	throw new Error(`Plugin activation timed out: ${JSON.stringify(entries)}\n${host.output()}`);
}

async function inspectStandalonePlugins(opencode2, directory, env, expectedIDs) {
	const isolatedHost = await startHost(opencode2, directory, env);
	try {
		await waitForPlugins(isolatedHost, directory, env, expectedIDs);
	} finally {
		await stopHost(isolatedHost.child);
		hostProcess = undefined;
	}
	return { stdout: isolatedHost.output(), stderr: "" };
}

function closeServer(server) {
	return new Promise((resolvePromise, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolvePromise();
		});
	});
}

async function startHost(opencode2, projectDir, env) {
	const child = spawn(opencode2, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], {
		cwd: projectDir,
		env,
	});
	hostProcess = child;
	let output = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (child.exitCode !== null) throw new Error(`Pinned host exited during startup\n${output}`);
		const match = output.match(/server listening on (http:\/\/\S+)/);
		if (!match) {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
			continue;
		}
		const baseURL = match[1];
		try {
			const response = await fetch(`${baseURL}/api/info`, {
				headers: {
					Authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`,
				},
			});
			if (response.ok) return { baseURL, child, output: () => output };
		} catch {
			// The server has not bound the port yet.
		}
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
	}
	try {
		await stopHost(child);
	} catch {
		process.stderr.write("Warning: unable to stop the pinned host after failed startup\n");
	}
	throw new Error(`Pinned host did not start\n${output}`);
}

async function promptHost(opencode2, host, sessionID, text, options) {
	await runAsync(
		opencode2,
		[
			"api",
			"--server",
			host.baseURL,
			"POST",
			`/api/session/${sessionID}/prompt`,
			"--data",
			JSON.stringify({ text }),
		],
		options,
	);
	if (options.waitForIdle === false) return;
	await runAsync(
		opencode2,
		["api", "--server", host.baseURL, "POST", `/api/experimental/session/${sessionID}/wait`],
		options,
	);
}

async function generateHost(opencode2, host, sessionID, options) {
	await runAsync(
		opencode2,
		[
			"api",
			"--server",
			host.baseURL,
			"POST",
			`/api/session/${sessionID}/generate`,
			"--data",
			JSON.stringify({ prompt: "contract generation probe" }),
		],
		options,
	);
	await runAsync(
		opencode2,
		["api", "--server", host.baseURL, "POST", `/api/experimental/session/${sessionID}/wait`],
		options,
	);
}

async function compactHost(opencode2, host, sessionID, options) {
	await runAsync(
		opencode2,
		[
			"api",
			"--server",
			host.baseURL,
			"POST",
			`/api/session/${sessionID}/compact`,
			"--data",
			JSON.stringify({}),
		],
		options,
	);
	await runAsync(
		opencode2,
		["api", "--server", host.baseURL, "POST", `/api/experimental/session/${sessionID}/wait`],
		options,
	);
}

async function stopHost(child) {
	if (child.exitCode !== null) return;
	const closed = once(child, "close");
	child.kill();
	const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
	let stopTimeoutID;
	const stopTimeout = new Promise((_, reject) => {
		stopTimeoutID = setTimeout(() => reject(new Error("Pinned host did not stop")), 10_000);
	});
	try {
		await Promise.race([closed, stopTimeout]);
	} finally {
		clearTimeout(forceKill);
		clearTimeout(stopTimeoutID);
	}
}

function readContractRecords(reportPath, hostResult) {
	if (!existsSync(reportPath)) {
		fail("Pinned OpenCode 2 host did not activate the contract plugin", hostResult);
	}
	return readFileSync(reportPath, "utf8")
		.split(/\r?\n/u)
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function readContractRecordsEventually(reportPath, hostResult, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			return readContractRecords(reportPath, hostResult);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
	}
	throw new Error(`Pinned host contract report remained incomplete for ${timeoutMs}ms`);
}

async function waitForNewContractPhases(
	reportPath,
	phases,
	startIndex,
	hostResult,
	timeoutMs = 10_000,
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const records = await readContractRecordsEventually(reportPath, hostResult, timeoutMs);
		const newRecords = records.slice(startIndex);
		if (phases.every((phase) => newRecords.some((record) => record.phase === phase))) {
			return newRecords;
		}
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
	}
	throw new Error(`Pinned host did not dispatch new ${phases.join("/")} hooks within ${timeoutMs}ms`);
}

async function runAuxiliaryWithoutContext({ reportPath, hostResult, phases, label, operation }) {
	const recordsBefore = await readContractRecordsEventually(reportPath, hostResult);
	await operation();
	const operationRecords = await waitForNewContractPhases(
		reportPath,
		phases,
		recordsBefore.length,
		hostResult,
	);
	const contextCount = operationRecords.filter((record) => record.phase === "context").length;
	assert(
		contextCount === 0,
		`Pinned host dispatched ${contextCount} context hooks during ${label}`,
	);
}

try {
	run("pnpm", ["pack", "--pack-destination", tempDir]);
	const tarballs = readdirSync(tempDir).filter((name) => name.endsWith(".tgz"));
	assert(tarballs.length === 1, `pnpm pack produced ${tarballs.length} plugin tarballs`);
	const tarball = join(tempDir, tarballs[0]);

	const installDir = join(tempDir, "install");
	installPackedContract(installDir, tarball);
	const installedSource = join(installDir, packedPluginTarget, "src");

	const installedFixture = join(
		installedSource,
		"opencode-v2-contract-fixture.ts",
	);
	assert(existsSync(installedFixture), "Packed plugin is missing the OpenCode 2 contract fixture");
	for (const excludedSource of [
		"lint-feedback.ts",
		"lint-feedback-core.ts",
		"lint-feedback-loader.ts",
		"lint-feedback-v2.ts",
	]) {
		assert(
			!existsSync(join(installedSource, excludedSource)),
			`Packed plugin includes repository-only ${excludedSource}`,
		);
	}

	const projectDir = installDir;
	const homeDir = join(tempDir, "home");
	mkdirSync(homeDir, { recursive: true });
	const reportPath = join(tempDir, "contract-report.jsonl");
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: homeDir,
		XDG_CONFIG_HOME: join(homeDir, ".config"),
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		CODEMEM_RAW_EVENTS: "0",
		CODEMEM_VIEWER: "0",
		CODEMEM_OPENCODE_V2_CONTRACT_REPORT: reportPath,
		OPENCODE_DISABLE_AUTOUPDATE: "true",
		OPENCODE_DISABLE_MODELS_FETCH: "true",
		OPENCODE_SERVER_PASSWORD: randomBytes(32).toString("base64url"),
	};
	for (const name of ["TMPDIR", "LANG", "LC_ALL", "SYSTEMROOT", "COMSPEC", "PATHEXT"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	const provider = await startProvider(projectDir);
	providerServer = provider.server;
	writeFileSync(
		join(projectDir, "opencode.json"),
		JSON.stringify({
			model: { providerID: "contract", model: "contract-model" },
			plugin: [packedPluginTarget],
			plugins: [
				{
					package: packedFixtureTarget,
					options: { contract: true },
				},
			],
			providers: {
				contract: {
					package: "@opencode/ai/providers/openai-compatible",
					settings: {
						apiKey: provider.baseURL,
						baseURL: provider.baseURL,
						provider: "contract",
					},
					models: {
						"contract-model": {
							modelID: "contract-model",
							limit: { context: 200000, output: 8192 },
						},
					},
				},
			},
		}),
		"utf8",
	);

	const opencode2 = resolve(
		workspaceRoot,
		"packages/opencode-plugin/node_modules/@opencode/cli/bin/opencode.exe",
	);
	assert(existsSync(opencode2), "Pinned @opencode/cli did not install the opencode binary");
	const version = run(opencode2, ["--version"], { cwd: projectDir, env }).stdout.trim();
	assert(
		version === `opencode v${hostVersion}`,
		`Pinned host reported ${JSON.stringify(version)}, expected opencode v${hostVersion}`,
	);
	const checkoutHomeDir = join(tempDir, "checkout-home");
	const checkoutLintFixture = join(
		workspaceRoot,
		`packages/opencode-plugin/src/lint-feedback-host-smoke-${randomBytes(8).toString("hex")}.ts`,
	);
	mkdirSync(checkoutHomeDir, { recursive: true });
	const checkoutEnv = {
		...env,
		HOME: checkoutHomeDir,
		XDG_CONFIG_HOME: join(checkoutHomeDir, ".config"),
		CODEMEM_OPENCODE_V2_CONTRACT_REPORT: join(tempDir, "checkout-contract-report.jsonl"),
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			model: { providerID: "contract", model: "contract-model" },
			plugin: [packageRoot],
			providers: {
				contract: {
					package: "@opencode/ai/providers/openai-compatible",
					settings: {
						apiKey: provider.baseURL,
						baseURL: provider.baseURL,
						provider: "contract",
					},
					models: {
						"contract-model": {
							modelID: "contract-model",
							limit: { context: 200000, output: 8192 },
						},
					},
				},
			},
		}),
	};
	let checkoutHost;
	let checkoutLintFixtureCreated = false;
	try {
		writeFileSync(checkoutLintFixture, "export const lintFeedbackHostSmoke = 1;\n", {
			encoding: "utf8",
			flag: "wx",
		});
		checkoutLintFixtureCreated = true;
		provider.setLintTarget(checkoutLintFixture);
		checkoutHost = await startHost(opencode2, workspaceRoot, checkoutEnv);
		const model = { providerID: "contract", id: "contract-model" };
		const generated = await fetch(`${checkoutHost.baseURL}/api/experimental/generate`, {
			method: "POST",
			headers: {
				Authorization: `Basic ${Buffer.from(`opencode:${checkoutEnv.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ model, prompt: "Reply OK." }),
		});
		// The fixture has no active account for this model; a model rejection is
		// acceptable here, but an absent one-shot route is not.
		await assertStatelessGenerationRoute(generated, model);
		await waitForPlugins(checkoutHost, workspaceRoot, checkoutEnv, [
			"codemem-source-checkout-v1", "codemem", "codemem-lint-feedback",
		]);
		const pluginResult = run(opencode2, [
			"api",
			"--server",
			checkoutHost.baseURL,
			"plugin.list",
			"--param",
			`location[directory]=${workspaceRoot}`,
		], {
			cwd: workspaceRoot,
			env: checkoutEnv,
		});
		const entries = readPluginEntries(pluginResult);
		assertActiveLocalPlugin(
			entries,
			"codemem-source-checkout-v1",
			".opencode/plugins/codemem.js",
		);
		assert(
			entries.filter((entry) => entry.id === "codemem").length === 1,
			"Configured package did not remain the only active OpenCode 2 Codemem plugin",
		);
		assertPackedNotificationCompanion(entries);
		assertActiveLocalPlugin(
			entries,
			"codemem-lint-feedback",
			".opencode/plugins/lint-feedback.js",
		);
		assert(
			!entries.some((entry) => entry.state?.status === "failed"),
			"Pinned host reported a failed plugin during checkout activation",
		);
		const checkoutSessionResult = run(opencode2, [
			"api",
			"--server",
			checkoutHost.baseURL,
			"session.create",
			"--param",
			`location[directory]=${workspaceRoot}`,
			"--data",
			JSON.stringify({
				agent: "build",
				model: { providerID: "contract", id: "contract-model" },
				location: { directory: workspaceRoot },
			}),
		], {
			cwd: workspaceRoot,
			env: checkoutEnv,
		});
		const checkoutSessionResponse = JSON.parse(checkoutSessionResult.stdout);
		const checkoutSessionID = checkoutSessionResponse.id ?? checkoutSessionResponse.data?.id;
		assert(typeof checkoutSessionID === "string", "Pinned host did not create a checkout session");
		const observationsBeforeLint = provider.observations().length;
		await promptHost(
			opencode2,
			checkoutHost,
			checkoutSessionID,
			"lint feedback checkout probe",
			{ cwd: workspaceRoot, env: checkoutEnv },
		);
		assert(
			provider
				.observations()
				.slice(observationsBeforeLint)
				.some((observation) =>
					observation.messages?.some((message) => message.mentionsLintFeedback),
				),
			"Pinned host did not make OpenCode 2 lint feedback visible to the agent",
		);
	} finally {
		if (checkoutLintFixtureCreated) rmSync(checkoutLintFixture);
		if (checkoutHost) {
			await stopHost(checkoutHost.child);
			hostProcess = undefined;
		}
	}
	const repositoryDir = join(installDir, "repository");
	const worktreeDir = join(installDir, "worktree");
	const worktreeActiveDirectory = join(worktreeDir, "nested");
	mkdirSync(repositoryDir, { recursive: true });
	const gitEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	delete gitEnv.GIT_DIR;
	delete gitEnv.GIT_WORK_TREE;
	run("git", ["init", "--initial-branch=main"], { cwd: repositoryDir, env: gitEnv });
	run("git", ["config", "user.email", "contract@example.invalid"], {
		cwd: repositoryDir,
		env: gitEnv,
	});
	run("git", ["config", "user.name", "Codemem Contract"], {
		cwd: repositoryDir,
		env: gitEnv,
	});
	writeFileSync(join(repositoryDir, "package.json"), JSON.stringify({ private: true }), "utf8");
	writeFileSync(
		join(repositoryDir, "opencode.json"),
		JSON.stringify({
			plugins: [
				{
					package: "../node_modules/@codemem/opencode-plugin/v2-contract-fixture",
					options: { contract: true },
				},
			],
		}),
		"utf8",
	);
	run("git", ["add", "package.json", "opencode.json"], { cwd: repositoryDir, env: gitEnv });
	run("git", ["commit", "-m", "contract fixture"], { cwd: repositoryDir, env: gitEnv });
	run("git", ["worktree", "add", "-b", "contract-worktree", worktreeDir], {
		cwd: repositoryDir,
		env: gitEnv,
	});
	mkdirSync(worktreeActiveDirectory, { recursive: true });
	const worktreeResult = await inspectStandalonePlugins(
		opencode2, worktreeActiveDirectory, env, ["codemem-v2-contract"],
	);
	const worktreeRecords = readContractRecords(reportPath, worktreeResult);
	assert(
		worktreeRecords.some(
			(record) =>
				record.phase === "setup" &&
				isExpectedProjectPath(record.directory, worktreeActiveDirectory) &&
				isExpectedProjectPath(record.projectDirectory, worktreeDir) &&
				isExpectedProjectPath(record.projectCanonical, repositoryDir),
		),
		"Pinned host collapsed or swapped the active, worktree, and canonical project paths",
	);
	writeFileSync(reportPath, "", "utf8");
	const configResult = run(opencode2, [
		"api",
		"--standalone",
		"config.get",
		"--param",
		`location[directory]=${projectDir}`,
		"--print-logs",
	], {
		cwd: projectDir,
		env,
	});
	assert(
		configResult.stdout.includes(JSON.stringify(packedPluginTarget)),
		"Pinned host did not report the installed package plugin target",
	);
	assert(
		configResult.stdout.includes(JSON.stringify(packedFixtureTarget)),
		"Pinned host did not report the configured project plugin target",
	);
	const hostResult = await inspectStandalonePlugins(
		opencode2, projectDir, env, ["codemem", "codemem-v2-contract"],
	);
	const hostLogLines = `${hostResult.stdout}\n${hostResult.stderr}`.split(/\r?\n/u);
	const installedPluginPath = "node_modules/@codemem/opencode-plugin";
	assert(
		hostLogLines.some(
			(line) =>
				line.includes("loading plugin") && line.includes(`${installedPluginPath}/index.js`),
		),
		"Pinned host did not attempt to load the installed dual plugin",
	);
	assert(
		!hostLogLines.some(
			(line) =>
				line.includes("failed to load plugin") &&
				line.includes(installedPluginPath) &&
				!line.includes("v2-contract-fixture"),
		),
		"Pinned host rejected the installed dual plugin",
	);
	const sessionResult = run(
		opencode2,
		[
			"api",
			"--standalone",
			"session.create",
			"--param",
			`location[directory]=${projectDir}`,
			"--data",
			JSON.stringify({
				agent: "build",
				model: { providerID: "contract", id: "contract-model" },
				location: { directory: projectDir },
			}),
		],
		{ cwd: projectDir, env },
	);
	const sessionResponse = JSON.parse(sessionResult.stdout);
	const sessionID = sessionResponse.id ?? sessionResponse.data?.id;
	assert(typeof sessionID === "string", "Pinned host did not create a contract session");
	writeFileSync(reportPath, "", "utf8");
	const host = await startHost(opencode2, projectDir, env);
	await promptHost(opencode2, host, sessionID, "contract success probe", {
		cwd: projectDir,
		env,
	});
	await promptHost(opencode2, host, sessionID, "contract failure probe", {
		cwd: projectDir,
		env,
	});
	const heldPrimary = provider.holdNextPrimary();
	try {
		await promptHost(opencode2, host, sessionID, "contract coalesced probe", {
			cwd: projectDir,
			env,
			waitForIdle: false,
		});
		await heldPrimary.waitUntilBlocked();
		await promptHost(opencode2, host, sessionID, "contract steering probe", {
			cwd: projectDir,
			env,
			waitForIdle: false,
		});
	} finally {
		heldPrimary.release();
	}
	await runAsync(
		opencode2,
		["api", "--server", host.baseURL, "POST", `/api/experimental/session/${sessionID}/wait`],
		{ cwd: projectDir, env },
	);
	const liveHostResult = {
		get stdout() {
			return host.output();
		},
		stderr: "",
	};
	await runAuxiliaryWithoutContext({
		reportPath,
		hostResult: liveHostResult,
		phases: ["generate"],
		label: "generation",
		operation: () => generateHost(opencode2, host, sessionID, { cwd: projectDir, env }),
	});
	await runAuxiliaryWithoutContext({
		reportPath,
		hostResult: liveHostResult,
		phases: ["compaction"],
		label: "compaction",
		operation: () => compactHost(opencode2, host, sessionID, { cwd: projectDir, env }),
	});
	const expectedEventTypes = [
		"session.inbox.enqueued",
		"session.step.ended",
		"session.execution.succeeded",
		"session.text.ended",
	];
	const eventDeadline = Date.now() + 10_000;
	let deliveredEventTypes = new Set();
	while (Date.now() < eventDeadline) {
		let currentRecords;
		try {
			currentRecords = readContractRecords(reportPath, {
				stdout: host.output(),
				stderr: "",
			});
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
			continue;
		}
		deliveredEventTypes = new Set(
			currentRecords.filter((record) => record.phase === "event").map((record) => record.type),
		);
		if (expectedEventTypes.every((eventType) => deliveredEventTypes.has(eventType))) break;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
	}
	assert(
		expectedEventTypes.every((eventType) => deliveredEventTypes.has(eventType)),
		`Pinned host did not deliver expected events before shutdown; observed ${JSON.stringify([...deliveredEventTypes])}`,
	);
	run(
		opencode2,
		[
			"api",
			"--server",
			host.baseURL,
			"plugin.list",
			"--param",
			`location[directory]=${projectDir}`,
		],
		{ cwd: projectDir, env },
	);
	const packedPluginResult = run(
		opencode2,
		[
			"api",
			"--server",
			host.baseURL,
			"plugin.list",
			"--param",
			`location[directory]=${projectDir}`,
		],
		{ cwd: projectDir, env },
	);
	assertPackedNotificationCompanion(readPluginEntries(packedPluginResult));
	await stopHost(hostProcess);
	hostProcess = undefined;

	const records = readContractRecords(reportPath, { stdout: host.output(), stderr: "" });
	const observedHooks = records
		.filter((record) => typeof record.phase === "string")
		.map((record) => `${record.phase}:${record.kind ?? "none"}`)
		.join(", ");
	assert(
		records.some(
			(record) =>
				record.phase === "setup" &&
				isExpectedProjectPath(record.directory, projectDir) &&
				isExpectedProjectPath(record.projectDirectory, projectDir) &&
				isExpectedProjectPath(record.projectCanonical, projectDir) &&
				JSON.stringify(record.optionKeys) === JSON.stringify(["contract"]),
		),
		"Persistent host setup omitted the expected location or plugin options",
	);
	assert(
		records.some(
			(record) => record.phase === "storage" && record.valueMatches && record.removed,
		),
		"Persistent host storage did not preserve the exact value or remove the probe",
	);
	assert(
		records.some((record) => record.phase === "event.end" && record.aborted === true),
		"Host event subscription did not end cleanly after abort",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "event" &&
				record.type === "session.inbox.enqueued" &&
				record.hasInboxID &&
				record.hasSessionID &&
				record.hasTextPayload &&
				record.isUserItem,
		),
		"Pinned host inbox event omitted the expected content-free payload shape",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "event" &&
				record.type === "session.step.ended" &&
				record.hasAssistantMessageID &&
				record.hasFinish &&
				record.hasSessionID &&
				record.hasTokens,
		),
		"Pinned host step-ended event omitted the expected content-free payload shape",
	);
	const observedFinishReasons = new Set(
		records
			.filter((record) => record.phase === "event" && record.type === "session.step.ended")
			.map((record) => record.finish),
	);
	assert(
		observedFinishReasons.has("tool-calls") && observedFinishReasons.has("stop"),
		`Pinned host tool continuation omitted terminal finish evidence; observed ${JSON.stringify([...observedFinishReasons])}`,
	);
	const eventRecords = records.filter((record) => record.phase === "event");
	const terminalStepIndex = eventRecords.findIndex(
		(record) => record.type === "session.step.ended" && record.finish === "stop",
	);
	const precedingTextIndex = eventRecords.findLastIndex(
		(record, index) => index < terminalStepIndex && record.type === "session.text.ended",
	);
	assert(
		precedingTextIndex >= 0 && precedingTextIndex < terminalStepIndex,
		"Pinned host did not deliver assistant text before its terminal step",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "event" &&
				record.type === "session.execution.succeeded" &&
				record.hasSessionID,
		),
		"Pinned host execution terminal event omitted session identity",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "tool.transform" &&
				record.declaredName === "contract-probe" &&
				record.effectiveID === null,
		),
		"Host unexpectedly exposed an effective ID while adding the hyphenated tool name",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "context" &&
				record.alreadyMarked === false &&
				record.hasAgent &&
				record.messagesMutable &&
				record.messagePartAccepted &&
				record.hasModel &&
				record.hasSessionID &&
				record.optionsMutable &&
				record.systemMutable &&
				record.systemPartAccepted &&
				record.toolsMutable &&
				record.sessionID === sessionID &&
				typeof record.latestUserMessageID === "string" &&
				typeof record.agent === "string" &&
				record.agent.length > 0 &&
				typeof record.model === "object" &&
				record.model != null,
		),
		"Pinned host context hook did not expose fresh mutable fields and durable message identity",
	);
	assert(
		provider.observations().some((observation) =>
			observation.messages?.some(
				(message) => message.role === "system" && message.mentionsSystemContract,
			),
		),
		"Pinned host did not forward an object-shaped context system part to the model request",
	);
	assert(
		provider.observations().some((observation) =>
			observation.messages?.some(
				(message) => message.role === "user" && message.mentionsMessageContract,
			),
		),
		"Pinned host did not forward a replaced message object with an object-shaped text part",
	);
	for (const phase of ["compaction", "generate", "title"]) {
		const auxiliaryRecords = records.filter((record) => record.phase === phase);
		assert(
			auxiliaryRecords.some(
				(record) =>
					record.messagesMutable &&
					record.optionsMutable &&
					record.systemMutable,
			),
			`Pinned host did not dispatch a mutable ${phase} hook; observed ${observedHooks}`,
		);
	}
	assert(
		records.some(
			(record) =>
				record.phase === "prompt" &&
				record.sessionID === sessionID &&
				typeof record.messageID === "string" &&
				record.messageID.length > 0,
		),
		`Pinned host did not dispatch the prompt hook with session and message identity; observed ${observedHooks}`,
	);
	const promptMessageIDs = records
		.filter((record) => record.phase === "prompt")
		.map((record) => record.messageID);
	assert(promptMessageIDs.length >= 2, "Pinned host did not report both contract prompt IDs");
	assert(
		promptMessageIDs.every(
			(messageID) => typeof messageID === "string" && messageID.trim().length > 0,
		) &&
			new Set(promptMessageIDs).size === promptMessageIDs.length,
		"Pinned host did not report distinct non-empty prompt IDs",
	);
	const activePromptIDs = new Map();
	for (const record of records) {
		if (record.phase === "prompt") activePromptIDs.set(record.sessionID, record.messageID);
		if (record.phase !== "context") continue;
		assert(
			record.latestUserMessageID === activePromptIDs.get(record.sessionID) &&
				Array.isArray(record.userMessageIDs) &&
				record.latestUserMessageID === record.userMessageIDs.at(-1),
			"Pinned host changed or omitted the active turn's latest user identity on context replay",
		);
	}
	for (const messageID of promptMessageIDs.slice(0, 2)) {
		const matchingContexts = records.filter(
			(record) => record.phase === "context" && record.latestUserMessageID === messageID,
		);
		assert(
			matchingContexts.length >= 2,
			`Pinned host omitted replayed context for user message ID ${messageID}`,
		);
		assert(
			matchingContexts.every((record) => record.alreadyMarked === false),
			`Pinned host reused mutable context input for user message ID ${messageID}`,
		);
	}
	const contextRecords = records.filter((record) => record.phase === "context");
	const primaryRequestRecords = records.filter(
		(record) => record.phase === "model.request" && record.kind === "primary",
	);
	assert(
		contextRecords.length === primaryRequestRecords.length,
		`Pinned host dispatched ${contextRecords.length} context hooks for ${primaryRequestRecords.length} primary model requests`,
	);
	for (const field of ["systemAlreadyMarked", "systemReused", "messagesReused", "toolsReused"]) {
		assert(
			contextRecords.every((record) => record[field] === false),
			`Pinned host context freshness evidence missing or reused for ${field}`,
		);
	}
	for (const kind of ["primary", "compaction", "generate", "title"]) {
		assert(
			records.some((record) => record.phase === "model.request" && record.kind === kind),
			`Pinned host did not dispatch the ${kind} model-request hook; observed ${observedHooks}`,
		);
	}
	assert(
		records.some(
			(record) =>
				record.phase === "http.request" &&
				record.kind === "primary" &&
				record.kindHeader === "primary",
		),
		"Pinned host did not preserve the primary kind header on the HTTP request",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "http.response" &&
				record.kind === "primary" &&
				record.kindHeader === "primary",
		),
		"Pinned host did not preserve the primary kind header on the HTTP response",
	);
	assert(
		records.some(
			(record) =>
				record.phase === "retry" &&
				record.retry === true &&
				Number.isInteger(record.attempt) &&
				record.attempt >= 0 &&
				record.hasKind === false &&
				record.hasRequestID === false,
		),
		`Pinned host did not dispatch an accepted retry; observed ${observedHooks}`,
	);
	for (const status of ["completed", "error"]) {
		assert(
			records.some(
				(record) =>
					record.phase === "tool.execute.after" &&
					record.status === status &&
					record.hasAgent &&
					record.hasCallID &&
					record.hasInput &&
					record.hasMessageID &&
					record.hasSessionID &&
					record.hasTool,
			),
			`Pinned host did not dispatch the ${status} tool hook with full identity; provider observed ${JSON.stringify(provider.observations())}; tool records ${JSON.stringify(records.filter((record) => record.phase === "tool.execute.after"))}`,
		);
	}
	assert(
		provider.primaryAttempts() >= 2,
		`Local provider received ${provider.primaryAttempts()} primary requests across ${provider.attempts()} requests`,
	);
	assert(
		provider
			.observations()
			.filter((observation) => observation.kind === "primary")
			.every((observation) => observation.hasContextMarker),
		"Pinned host omitted the context marker from a primary provider request",
	);
	for (const kind of ["compaction", "generate", "title"]) {
		const auxiliaryRequests = provider
			.observations()
			.filter((observation) => observation.kind === kind);
		assert(auxiliaryRequests.length > 0, `Local provider did not receive a ${kind} request`);
		assert(
			auxiliaryRequests.every((observation) => !observation.hasContextMarker),
			`Pinned host applied the context hook to a ${kind} provider request`,
		);
	}
	assert(
		provider.observations().some((observation) =>
			["mem-status", "mem-recent", "mem-stats"].every((name) =>
				observation.toolNames?.includes(name),
			),
		),
		`Pinned host did not expose V2 memory-tool IDs; observed ${JSON.stringify(provider.observations().map((observation) => observation.toolNames))}`,
	);
	assert(records.some((record) => record.phase === "cleanup"), "Host omitted plugin cleanup on unload");
	assert(promptMessageIDs.length === 4, "Pinned host omitted the overlapping contract prompts");
	const coalescedPromptIDs = promptMessageIDs.slice(-2);
	const steeringContexts = contextRecords.filter(
		(record) => record.latestUserMessageID === coalescedPromptIDs.at(-1),
	);
	assert(
		steeringContexts.length >= 2 &&
			steeringContexts.every((record) =>
				coalescedPromptIDs.every((messageID) => record.userMessageIDs.includes(messageID)),
			),
		"Pinned host did not retain both coalesced prompt IDs with stable newest-user identity",
	);
	process.stdout.write(`OpenCode ${version}: packed contract passed (${records.length} records)\n`);
} finally {
	if (hostProcess) {
		try {
			await stopHost(hostProcess);
		} catch {
			process.stderr.write("Warning: unable to stop the pinned OpenCode 2 host\n");
		}
	}
	if (providerServer) {
		try {
			await closeServer(providerServer);
		} catch {
			process.stderr.write("Warning: unable to stop the OpenCode 2 contract provider\n");
		}
	}
	try {
		rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	} catch {
		process.stderr.write("Warning: unable to remove the OpenCode 2 smoke-test directory\n");
	}
}
