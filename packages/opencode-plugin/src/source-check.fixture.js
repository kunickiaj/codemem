import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PiCodememClient } from "../../pi-extension/src/client.ts";
import { defaultPiExtensionConfig } from "../../pi-extension/src/config.ts";
import { createPiInjector } from "../../pi-extension/src/inject.ts";
import { buildViewerIdentityTarget, createViewerRuntime } from "../../pi-extension/src/viewer.ts";
import { createOpenCodeV2Adapter } from "../.opencode/lib/opencode-v2-adapter.js";
import { CodememPlugin } from "../.opencode/plugins/codemem.js";

export const DB_PATH = "/fixture/mem.sqlite";
const SESSION = "talk";

const digest = (text) => createHash("sha256").update(text).digest("hex");

const token = ({ id, revision }) => `${id}.pack.${digest(`${id}:${revision}`)}`;

/** Stands in for codemem: the Viewer behind `fetch`, and the command behind `spawn` or `exec`. */
class FakeCodemem {
	memories = new Map();
	/** The memories that the next packs pick, if they can be read. */
	next = [];
	viewer = true;
	command = true;
	/** The pack command alone. */
	packCommand = true;
	version = "0.53.0";
	knowsTokens = true;
	/** Fields that replace those in the Viewer's profile. */
	profile = {};
	/** How many tokens the packs leave out. */
	missingTokens = 0;
	/** Whether packs say where each memory's text is. Without that, none can be cut out. */
	hasSpans = true;
	/** Replaces the Viewer's answer to a check. */
	answerCheck = null;
	/** Changes what the pack command prints, on both outputs. It then ends with an error. */
	breakPackOutput = null;
	/** Runs after a pack was built, before the plugin has it. */
	afterPack = null;
	/** Runs when the plugin records that it used a pack. */
	onLedger = null;
	commands = [];

	write(id, text = `memory ${id} says so`) {
		const revision = (this.memories.get(id)?.revision ?? 0) + 1;
		this.memories.set(id, { id, text, revision, readable: true });
	}
	/** Changes the memory's row, but not what it says. */
	touch(id) {
		this.write(id, this.memories.get(id).text);
	}
	endAccess(id) {
		this.memories.get(id).readable = false;
	}
	restoreAccess(id) {
		this.memories.get(id).readable = true;
	}
	remove(id) {
		this.memories.delete(id);
	}
	tokens() {
		return [...this.memories.values()].map(token);
	}
	/** How often a command ran. */
	runs(name) {
		return this.commands.filter(({ args }) => args.includes(name)).length;
	}

	#readable() {
		return [...this.memories.values()].filter((memory) => memory.readable);
	}

	#pack(asked) {
		const picked = this.#readable().filter(({ id }) => this.next.includes(id));
		let start = 0;
		const rendered_items = picked.map(({ id, text }) => {
			const span = { start, end: start + text.length };
			start = span.end + 1;
			return { id, fingerprint: digest(text), spans: this.hasSpans ? [span] : [] };
		});
		const pack = {
			pack_text: picked.map(({ text }) => text).join("\n"),
			rendered_items,
			metrics: { total_items: picked.length, pack_tokens: 10 },
		};
		if (asked && this.knowsTokens) {
			pack.source_tokens = picked.map(token).slice(this.missingTokens);
		}
		this.afterPack?.();
		return pack;
	}

	#check({ source_tokens: asked }) {
		const valid = new Set(this.#readable().map(token));
		return { held: asked.filter((value) => valid.has(value)) };
	}

	#note() {
		this.onLedger?.();
		return { ok: true };
	}

	/** Undefined for a path that this version doesn't have. */
	#route(path, init) {
		const routes = {
			"/api/prompt-pack-profile": () => ({
				service: "codemem-viewer",
				protocol_version: 1,
				db_path: DB_PATH,
				identity_target: buildViewerIdentityTarget(process.env, "/fixture"),
				...(this.knowsTokens ? { capabilities: ["pack_source_check"] } : {}),
				...this.profile,
			}),
			"/api/pack": () => this.#pack(init.headers["X-Codemem-Sources"] === "tokens"),
			"/api/pack/check": this.knowsTokens
				? () => (this.answerCheck ?? ((body) => this.#check(body)))(JSON.parse(init.body))
				: undefined,
			"/api/prompt-pack-ledger": () => this.#note(),
		};
		return routes[path]?.();
	}

	fetch = async (url, init = {}) => {
		if (!this.viewer) throw new TypeError("fetch failed");
		const body = this.#route(new URL(url).pathname, init);
		return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
	};

	/** Undefined for a command that fails. */
	#run(args, stdin, env) {
		this.commands.push({ args, env });
		if (args.includes("--version")) return this.version;
		if (!this.command) return undefined;
		const commands = {
			"pi-hook-inject": () => `## codemem memories\n\n${this.#pack(false).pack_text}`,
			"check-sources": this.knowsTokens
				? () => JSON.stringify(this.#check(JSON.parse(stdin)))
				: () => undefined,
			"prompt-pack-ledger": () => JSON.stringify(this.#note()),
			pack: this.packCommand
				? () => JSON.stringify(this.#pack(env.CODEMEM_PACK_SOURCES === "tokens"))
				: () => undefined,
		};
		const name = Object.keys(commands).find((command) => args.includes(command));
		return name ? commands[name]() : "{}";
	}

	exec = async (args, { stdin = "", env = {} } = {}) => {
		const stdout = this.#run(args, stdin, env);
		if (stdout === undefined) throw new Error("command failed");
		return { stdout, stderr: "" };
	};

	spawn = (_command, args, { env }) => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.stdin = new EventEmitter();
		child.kill = () => {};
		child.unref = () => {};
		let stdin = "";
		child.stdin.write = (text) => {
			stdin += text;
		};
		child.stdin.end = () => {
			const stdout = this.#run(args, stdin, env);
			const broken = args.includes("pack") && stdout ? this.breakPackOutput?.(stdout) : undefined;
			queueMicrotask(() => {
				if (stdout !== undefined) child.stdout.emit("data", broken?.stdout ?? stdout);
				if (broken?.stderr) child.stderr.emit("data", broken.stderr);
				child.emit("exit", stdout === undefined || broken !== undefined ? 1 : 0);
			});
		};
		return child;
	};
}

export const createFakeCodemem = () => new FakeCodemem();

const project = { id: "project", name: "fixture", directory: "/fixture", canonical: "/fixture" };

/** What codemem added to a message, without the prompt itself. */
const added = (parts, prompt) =>
	parts
		.map((part) => part.text)
		.filter((text) => text !== prompt)
		.join("\n");

async function openV1({ notify }) {
	const hooks = await CodememPlugin({
		project,
		client: {
			app: { log: async () => {} },
			tui: { showToast: ({ body }) => notify(body.message) },
		},
		directory: "/fixture",
		worktree: "/fixture",
	});
	const transform = async (prompts, sessionID, kept) => {
		const messages = prompts.map((text) => ({
			info: { id: `message-${text}`, role: "user", sessionID },
			parts: [{ type: "text", text }, ...(kept?.get(text) ?? [])],
		}));
		await hooks["experimental.chat.messages.transform"]({ sessionID }, { messages });
		return messages;
	};
	return { hooks, transform };
}

/**
 * Every way in which codemem adds memories to a request. `ask` sends the prompts of a conversation,
 * as the coding tool does for each model request, and answers with what was added to each.
 */
export const WAYS = {
	"OpenCode 1, message": async (options) => {
		const { hooks, transform } = await openV1(options);
		return {
			ask: async (prompts, { sessionID = SESSION, kept } = {}) =>
				(await transform(prompts, sessionID, kept)).map(({ parts }, index) =>
					added(parts, prompts[index]),
				),
			keep: async (prompts) =>
				new Map(
					(await transform(prompts, SESSION)).map(({ parts }, index) => [
						prompts[index],
						parts.slice(1),
					]),
				),
			compact: () => hooks["experimental.session.compacting"]({ sessionID: SESSION }),
			close: hooks.dispose,
		};
	},
	"OpenCode 1, system": async (options) => {
		process.env.CODEMEM_INJECT_SURFACE = "system";
		const { hooks } = await openV1(options);
		return {
			ask: async (prompts, { sessionID = SESSION } = {}) => {
				const output = { system: ["base"] };
				await hooks["experimental.chat.system.transform"]({ sessionID }, output);
				return [...prompts.slice(1).map(() => ""), output.system.slice(1).join("\n")];
			},
			close: hooks.dispose,
		};
	},
	"OpenCode 2, message": (options) => openV2(options, "message"),
	"OpenCode 2, system": (options) => openV2(options, "system"),
	Pi: async ({ fake, notify, viewerEnabled = true }) => {
		const config = defaultPiExtensionConfig({ viewerEnabled, viewerAutoStart: false });
		const client = new PiCodememClient(config, createViewerRuntime(), {
			cwd: "/fixture",
			execImpl: fake.exec,
		});
		const open = (session) => {
			const injector = createPiInjector({
				client,
				config,
				discriminator: ({ timestamp }) => timestamp,
				notifySlow: () => notify("slow"),
			});
			injector.rekey(session);
			return injector;
		};
		const injectors = new Map();
		const injectorOf = (session) => {
			if (!injectors.has(session)) injectors.set(session, open(session));
			return injectors.get(session);
		};
		return {
			ask: async (prompts, { sessionID = SESSION } = {}) => {
				const messages = prompts.map((text) => ({
					role: "user",
					content: [{ type: "text", text }],
					timestamp: text.length,
				}));
				await injectorOf(sessionID).inject(messages);
				return messages.map(({ content }, index) => added(content, prompts[index]));
			},
			compact: () => injectorOf(SESSION).noteCompaction(),
			close: () => {},
		};
	},
};

async function openV2({ notify }, surface) {
	process.env.CODEMEM_INJECT_SURFACE = surface;
	let hook;
	let lookUp = async ({ sessionID }) => ({
		id: sessionID,
		projectID: project.id,
		location: { directory: "/fixture" },
	});
	const registration = { dispose: async () => {} };
	const close = await createOpenCodeV2Adapter()({
		location: { directory: "/fixture", project },
		event: {
			subscribe: async function* ({ signal }) {
				await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
				yield* [];
			},
		},
		rpc: {
			register: async () => ({
				...registration,
				events: { emit: async (name, { message }) => name === "notice" && notify(message) },
			}),
		},
		session: {
			get: (request) => lookUp(request),
			hook: async (name, callback) => {
				if (name === "context") hook = callback;
				return registration;
			},
		},
		tool: { hook: async () => registration, transform: async () => registration },
	});
	const request = async (prompts, sessionID, kept) => {
		const input = {
			sessionID,
			system: [],
			messages: prompts.map((text) => ({
				id: `message-${text}`,
				role: "user",
				content: [{ type: "text", text }, ...(kept?.get(text) ?? [])],
			})),
		};
		await hook(input);
		return input;
	};
	return {
		/** Replaces how OpenCode answers which checkout a session belongs to. */
		lookUp: (answer) => {
			lookUp = answer;
		},
		ask: async (prompts, { sessionID = SESSION, kept } = {}) => {
			const { system, messages } = await request(prompts, sessionID, kept);
			const answers = messages.map(({ content }, index) => added(content, prompts[index]));
			if (surface === "system") answers[answers.length - 1] = added(system);
			return answers;
		},
		keep: async (prompts) =>
			new Map(
				(await request(prompts, SESSION)).messages.map(({ content }, index) => [
					prompts[index],
					content.slice(1),
				]),
			),
		close,
	};
}
