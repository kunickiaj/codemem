import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHostCheckoutShadow } from "./learning-checkout-host.js";
import { createCheckoutManager, createCheckoutProvider } from "./learning-checkout-manager.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { resolveGitRepositoryIdentity } from "./project.js";
import { MemoryStore } from "./store.js";

let store: MemoryStore;
let directory: string;
let manager: ReturnType<typeof createCheckoutManager>;
const facts = { repositoryIdentity: "fixture/engine", version: "4.1.11" };
const session = (sessionID: string, root = directory) => ({ sessionID, directory: root });
function registration(
	discover: (signal: AbortSignal) => Promise<typeof facts | null>,
	root = directory,
) {
	return { inputs: { directory: root, paths: [join(root, "package.json")] }, discover };
}

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_ACTOR_ID", "checkout-test");
	vi.stubEnv("CODEMEM_DEVICE_ID", "local");
	directory = realpathSync(mkdtempSync(join(tmpdir(), "checkout-manager-")));
	store = new MemoryStore(join(directory, "test.sqlite"), { keysDir: join(directory, "keys") });
});
afterEach(() => {
	manager?.stop();
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

it.each(["deletion", "disposal", "capture timeout with queued deletion"])(
	"cancels real manager discovery on V2 adapter %s",
	async (reason) => {
		const url = pathToFileURL(
			join(import.meta.dirname, "../../opencode-plugin/.opencode/lib/opencode-v2-adapter.js"),
		);
		const { createOpenCodeV2Adapter } = await import(url.href);
		const gate = Promise.withResolvers<typeof facts>();
		const started = Promise.withResolvers<AbortSignal>();
		const warm = vi.fn((_input: { directory: string; signal: AbortSignal }) => gate.promise);
		const capture = Promise.withResolvers<void>();
		const stalled = reason === "capture timeout with queued deletion";
		const handleEvent = vi.fn();
		if (stalled) handleEvent.mockReturnValueOnce(capture.promise);
		manager = createCheckoutManager(store, [
			registration(async (signal) => {
				started.resolve(signal);
				return gate.promise;
			}),
		]);
		const chat = session("chat");
		const location = { directory, project: { id: "fixture", directory, canonical: directory } };
		const hook = async () => ({ dispose: () => {} });
		const context = {
			location,
			session: { hook, get: async () => ({ id: chat.sessionID, projectID: "fixture", location }) },
			tool: { hook, transform: hook },
			event: {
				async *subscribe({ signal }: { signal: AbortSignal }) {
					yield captureInbox(chat.sessionID);
					await started.promise;
					if (reason !== "disposal")
						yield { type: "session.deleted", data: { sessionID: chat.sessionID } };
					if (!signal.aborted)
						await new Promise((resolve) =>
							signal.addEventListener("abort", resolve, { once: true }),
						);
				},
			},
		};
		const cleanup = await createOpenCodeV2Adapter({
			createRuntime: async () => ({
				tools: {},
				handleEvent,
				dispose: vi.fn(),
				reportDiagnostic: vi.fn(),
			}),
			createCheckoutShadow: () => ({ manager, warm, observe: vi.fn() }),
			eventTaskTimeoutMs: stalled ? 10 : undefined,
		})(context);
		try {
			const signal = await started.promise;
			if (reason === "disposal") await cleanup();
			await vi.waitFor(() => expect(signal.aborted).toBe(true));
			expect(warm).toHaveBeenCalledExactlyOnceWith({ directory, signal: expect.any(AbortSignal) });
			expect(warm.mock.calls[0][0].signal.aborted).toBe(reason !== "deletion");
			if (stalled) {
				expect(handleEvent).toHaveBeenCalledOnce();
				capture.resolve();
				await vi.waitFor(() =>
					expect(handleEvent.mock.calls.map(([event]) => event.type)).toEqual([
						"message.updated",
						"message.part.updated",
						"session.deleted",
					]),
				);
			}
			gate.resolve(facts);
			await new Promise((resolve) => setImmediate(resolve));
			expect(manager.read(chat)).toBeNull();
			expect(store.db.open).toBe(true);
		} finally {
			capture.resolve();
			gate.resolve(facts);
			await cleanup();
		}
	},
);

function captureInbox(sessionID: string) {
	return {
		id: "prompt",
		type: "session.inbox.enqueued",
		data: { sessionID, inboxID: "prompt", item: { type: "user", payload: { text: "test" } } },
	};
}

it("cancels the registered provider directly on adapter disposal before the first inbox", async () => {
	const url = pathToFileURL(
		join(import.meta.dirname, "../../opencode-plugin/.opencode/lib/opencode-v2-adapter.js"),
	);
	const { createOpenCodeV2Adapter } = await import(url.href);
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi.fn((_signal: AbortSignal) => gate.promise);
	const observe = vi.fn();
	const hook = async () => ({ dispose: () => {} });
	const setup = createOpenCodeV2Adapter({
		createRuntime: async () => ({ tools: {}, dispose: vi.fn(), reportDiagnostic: vi.fn() }),
		createCheckoutShadow: createCheckoutProvider(store, registration(discover), observe),
	});
	const cleanup = await setup({
		location: { directory, project: { id: "fixture", directory, canonical: directory } },
		session: { hook },
		tool: { hook, transform: hook },
		event: { subscribe: () => [] },
	});
	await cleanup();
	gate.resolve(facts);
	await new Promise((resolve) => setImmediate(resolve));
	expect(discover).toHaveBeenCalledOnce();
	expect(discover.mock.calls[0][0].aborted).toBe(true);
	expect(observe).not.toHaveBeenCalled();
	expect(store.db.open).toBe(true);
});

it("stops a pre-aborted checkout before setup or later inbox discovery", async () => {
	const discover = vi.fn(async () => facts);
	const shadow = createCheckoutProvider(store, registration(discover), vi.fn())({ directory });
	if (!shadow) throw new Error("Expected registered checkout");
	manager = shadow.manager;
	await shadow.warm({ directory, signal: AbortSignal.abort() });
	await manager.prepare(session("chat"));
	expect(manager.read(session("chat"))).toBeNull();
	expect(discover).not.toHaveBeenCalled();
});

it.each(["missing", "rejected", "expired"])(
	"retries %s setup only on an owned inbox",
	async (reason) => {
		let clock = 0;
		const discover = vi.fn(async (): Promise<typeof facts | null> => facts);
		if (reason === "missing") discover.mockResolvedValueOnce(null);
		if (reason === "rejected") discover.mockRejectedValueOnce(new Error("unavailable"));
		const shadow = createCheckoutProvider(
			store,
			registration(discover),
			vi.fn(),
			() => clock,
		)({ directory });
		if (!shadow) throw new Error("Expected registered checkout");
		manager = shadow.manager;
		await shadow.warm({ directory, signal: new AbortController().signal });
		if (reason === "expired") clock = 60_000;
		const chat = session("chat");
		expect(manager.read(chat)).toBeNull();
		expect(discover).toHaveBeenCalledOnce();
		await manager.prepare(chat);
		expect(discover).toHaveBeenCalledTimes(2);
		expect(manager.read(chat)).toEqual(facts);
	},
);

it("hands off setup once without extending freshness or sharing a session", async () => {
	let clock = 0;
	const discover = vi.fn(async () => facts);
	const factory = createCheckoutProvider(store, registration(discover), vi.fn(), () => clock);
	const shadow = factory({ directory });
	if (!shadow) throw new Error("Expected registered checkout");
	manager = shadow.manager;
	const controller = new AbortController();
	await shadow.warm({ directory, signal: controller.signal });
	const chat = session("one");
	expect(manager.read(chat)).toBeNull();
	clock = 59999;
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual(facts);
	expect(manager.read(session("two"))).toBeNull();
	expect(discover).toHaveBeenCalledOnce();
	await manager.prepare(session("two"));
	expect(discover).toHaveBeenCalledTimes(2);
	clock++;
	expect(manager.read(chat)).toBeNull();
	expect(manager.read(session("two"))).toEqual(facts);
	controller.abort();
	expect(manager.read(session("two"))).toBeNull();
});

it.each(["abort", "delete", "drift", "stop", "owner"])(
	"rejects pending setup after %s",
	async (reason) => {
		const gate = Promise.withResolvers<typeof facts>();
		const discover = vi.fn((_signal: AbortSignal) => gate.promise);
		const factory = createCheckoutProvider(store, registration(discover), vi.fn());
		const shadow = factory({ directory });
		if (!shadow) throw new Error("Expected registered checkout");
		manager = shadow.manager;
		const controller = new AbortController();
		const warming = shadow.warm({ directory, signal: controller.signal });
		const chat = session("chat");
		expect(manager.prepare(chat)).toBe(warming);
		expect(manager.read(chat)).toBeNull();
		if (reason === "abort") controller.abort();
		if (reason === "delete") manager.invalidate(chat.sessionID);
		if (reason === "stop") manager.stop();
		if (reason === "drift") writeFileSync(join(directory, "package.json"), "{}");
		if (reason === "owner") {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run("other-owner", new Date().toISOString());
		}
		gate.resolve(facts);
		await warming;
		expect(manager.read(chat)).toBeNull();
		expect(discover).toHaveBeenCalledOnce();
		expect(discover.mock.calls[0][0].aborted).toBe(true);
	},
);

function hostCheckout() {
	const root = join(directory, "repo");
	const cwd = join(root, "src");
	const tool = join(root, "node_modules", "vitest");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(tool, { recursive: true });
	execFileSync("git", ["init", "--quiet", root], {
		env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1" },
	});
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ devDependencies: { vitest: facts.version } }),
	);
	writeFileSync(
		join(tool, "package.json"),
		JSON.stringify({ name: "vitest", version: facts.version }),
	);
	const location = { root, canonical: root, directory: cwd };
	const factory = createHostCheckoutShadow(store, vi.fn());
	const shadow = factory(location);
	if (!shadow) throw new Error("Missing host registration");
	manager = shadow.manager;
	return { factory, location, chat: session("host", cwd), warm: shadow.warm };
}

it("registers only the canonical host project and drops inboxes received before binding", async () => {
	const { factory, location, chat, warm } = hostCheckout();
	expect(factory({ ...location, canonical: directory })).toBeUndefined();
	expect(factory({ ...location, directory })).toBeUndefined();
	const pending = warm({ directory: chat.directory, signal: new AbortController().signal });
	expect(manager.prepare(chat)).toBeUndefined();
	await pending;
	expect(manager.read(chat)).toBeNull();
	await manager.prepare(chat);
	expect(manager.read(chat)).toMatchObject({ version: facts.version });
	expect(manager.read(session("other", chat.directory))).toBeNull();
});

it("keeps main and linked host sessions separate under the same canonical project", async () => {
	const { factory, location, chat, warm } = hostCheckout();
	const root = join(directory, "linked");
	const cwd = join(root, "src");
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", location.root, ...args], {
			env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1" },
		});
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=test@example.invalid",
		"commit",
		"--allow-empty",
		"-m",
		"initial",
	);
	git("worktree", "add", "-q", "-b", "other", root);
	mkdirSync(cwd);
	cpSync(join(location.root, "package.json"), join(root, "package.json"));
	cpSync(join(location.root, "node_modules"), join(root, "node_modules"), { recursive: true });
	const linked = { root, directory: cwd, canonical: location.root };
	expect(factory({ ...linked, canonical: root })).toBeUndefined();
	expect(factory({ ...linked, canonical: directory })).toBeUndefined();
	const other = factory(linked);
	if (!other) throw new Error("Missing linked host registration");
	const controller = new AbortController();
	const turn = session("linked", cwd);
	try {
		await Promise.all([
			warm({ directory: chat.directory, signal: controller.signal }),
			other.warm({ directory: cwd, signal: controller.signal }),
		]);
		await Promise.all([manager.prepare(chat), other.manager.prepare(turn)]);
		expect(manager.read(chat)).toMatchObject({ version: facts.version });
		expect(other.manager.read(turn)).toEqual(manager.read(chat));
		expect(other.manager.read(chat)).toBeNull();
		expect(manager.read(turn)).toBeNull();
		writeFileSync(
			join(location.root, ".git", "worktrees", "linked", "gitdir"),
			join(location.root, ".git"),
		);
		expect(other.manager.read(turn)).toBeNull();
		expect(manager.read(chat)).toMatchObject({ version: facts.version });
	} finally {
		controller.abort();
	}
});

it("retires a bound host session when its lifetime ends", async () => {
	const { chat, warm } = hostCheckout();
	const controller = new AbortController();
	await warm({ directory: chat.directory, signal: controller.signal });
	await manager.prepare(chat);
	expect(manager.read(chat)).toMatchObject({ version: facts.version });
	controller.abort();
	expect(manager.read(chat)).toBeNull();
	await manager.prepare(chat);
	expect(manager.read(chat)).toBeNull();
});

it.each(["abort", "dispose", "owner", "replacement", "nested", "nested Git", "wrong directory"])(
	"rejects host registration on %s",
	async (reason) => {
		const { chat, warm } = hostCheckout();
		const controller = new AbortController();
		if (reason === "nested") writeFileSync(join(chat.directory, "package.json"), "{}");
		if (reason === "nested Git") mkdirSync(join(chat.directory, ".git"));
		const pending = warm({
			directory: reason === "wrong directory" ? directory : chat.directory,
			signal: controller.signal,
		});
		if (reason === "abort") controller.abort();
		if (reason === "dispose") manager.stop();
		if (reason === "owner") {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run("other-owner", new Date().toISOString());
		}
		if (reason === "replacement") {
			renameSync(chat.directory, join(directory, "old"));
			mkdirSync(chat.directory);
		}
		await pending;
		await manager.prepare(chat);
		expect(manager.read(chat)).toBeNull();
	},
);

it("rejects an unregistered or replaced directory before setup and discovery", async () => {
	const root = join(directory, "registered");
	mkdirSync(root);
	const discover = vi.fn(async () => facts);
	const factory = createCheckoutProvider(store, registration(discover, root), vi.fn());
	expect(factory({ directory })).toBeUndefined();
	const shadow = factory({ directory: root });
	if (!shadow) throw new Error("Expected registered checkout");
	manager = shadow.manager;
	const { signal } = new AbortController();
	await shadow.warm({ directory, signal });
	await manager.prepare(session("wrong"));
	renameSync(root, join(directory, "old"));
	mkdirSync(root);
	expect(factory({ directory: root })).toBeUndefined();
	await shadow.warm({ directory: root, signal });
	await manager.prepare(session("new", root));
	expect(manager.read(session("new", root))).toBeNull();
	expect(discover).not.toHaveBeenCalled();
});

it("declines a symlink both as a registration and as the host location", () => {
	const root = join(directory, "root");
	const alias = join(directory, "alias");
	mkdirSync(root);
	symlinkSync(root, alias, "junction");
	const discover = vi.fn(async () => facts);
	const canonical = createCheckoutProvider(store, registration(discover, root), vi.fn());
	const linked = createCheckoutProvider(store, registration(discover, alias), vi.fn());
	expect(canonical({ directory: alias })).toBeUndefined();
	expect(linked({ directory: alias })).toBeUndefined();
	expect(discover).not.toHaveBeenCalled();
});

it("binds the host session to the installed Vitest patch in its workspace member", async () => {
	const root = join(directory, "repo");
	const member = join(root, "packages", "engine");
	const cwd = join(member, "src");
	const tool = join(member, "node_modules", "vitest");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(tool, { recursive: true });
	execFileSync("git", ["init", "--quiet", root], {
		env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1" },
	});
	writeFileSync(join(root, "package.json"), "{}");
	writeFileSync(
		join(root, "pnpm-workspace.yaml"),
		"packages: ['packages/*']\ncatalogs:\n  test:\n    vitest: ^4.1.0\n",
	);
	writeFileSync(
		join(member, "package.json"),
		JSON.stringify({ devDependencies: { vitest: "catalog:test" } }),
	);
	writeFileSync(
		join(tool, "package.json"),
		JSON.stringify({ name: "vitest", version: facts.version }),
	);
	const shadow = createHostCheckoutShadow(
		store,
		vi.fn(),
	)({ root, canonical: root, directory: cwd });
	if (!shadow) throw new Error("Missing workspace host registration");
	manager = shadow.manager;
	const chat = session("workspace", cwd);
	await shadow.warm({ directory: cwd, signal: new AbortController().signal });
	expect(manager.read(chat)).toBeNull();
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual({
		version: facts.version,
		repositoryIdentity: resolveGitRepositoryIdentity(cwd)?.identity,
	});
});

it("coalesces one session without sharing evidence or blocking another in the same checkout", async () => {
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi.fn(async () => facts).mockImplementationOnce(() => gate.promise);
	manager = createCheckoutManager(store, [registration(discover)]);
	const a = session("one"),
		b = session("two");
	const pending = manager.prepare(a);
	expect(manager.prepare(a)).toBe(pending);
	await manager.prepare(b);
	expect(manager.read(a)).toBeNull();
	expect(manager.read(b)).toEqual(facts);
	gate.resolve(facts);
	await pending;
	expect(manager.read(a)).toEqual(facts);
	expect(manager.read(a)).not.toBe(manager.read(b));
	await manager.prepare(b);
	expect(discover).toHaveBeenCalledTimes(2);
	manager.invalidate(a.sessionID);
	expect(manager.read(a)).toBeNull();
	expect(manager.read(b)).toEqual(facts);
});

it("retires a moved session and ignores a late result even after moving back", async () => {
	const other = join(directory, "other");
	mkdirSync(other);
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi
		.fn(async (_signal: AbortSignal) => facts)
		.mockImplementationOnce(() => gate.promise);
	const second = { ...facts, repositoryIdentity: "fixture/other" };
	manager = createCheckoutManager(store, [
		registration(discover),
		registration(async () => second, other),
	]);
	const first = session("moving"),
		moved = session("moving", other);
	const old = manager.prepare(first);
	await manager.prepare(moved);
	expect(discover.mock.calls[0][0].aborted).toBe(true);
	expect(manager.read(moved)).toEqual(second);
	expect(manager.read(first)).toBeNull();
	await manager.prepare(first);
	gate.resolve(second);
	await old;
	expect(manager.read(first)).toEqual(facts);
	await manager.prepare(session("moving", join(directory, "unknown")));
	expect(manager.read(first)).toBeNull();
	expect(discover).toHaveBeenCalledTimes(2);
});

it("requires a new host event after expiry, manifest drift or failed discovery", async () => {
	let clock = 0;
	const discover = vi.fn(async () => facts);
	manager = createCheckoutManager(store, [registration(discover)], () => clock);
	const chat = session("chat");
	await manager.prepare(chat);
	clock = 59999;
	expect(manager.read(chat)).toEqual(facts);
	clock++;
	expect(manager.read(chat)).toBeNull();
	expect(discover).toHaveBeenCalledTimes(1);
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual(facts);
	writeFileSync(join(directory, "package.json"), "{}");
	expect(manager.read(chat)).toBeNull();
	discover.mockRejectedValueOnce(new Error("offline"));
	await manager.prepare(chat);
	expect(manager.read(chat)).toBeNull();
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual(facts);
});

it("limits outstanding work including aborted jobs and evicts only idle entries", async () => {
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi.fn(async () => gate.promise);
	manager = createCheckoutManager(store, [registration(discover)]);
	const pending = Array.from({ length: 16 }, (_, i) => manager.prepare(session(String(i))));
	manager.invalidate("0");
	expect(manager.prepare(session("extra"))).toBeUndefined();
	expect(discover).toHaveBeenCalledTimes(16);
	gate.resolve(facts);
	await Promise.all(pending);
	await manager.prepare(session("extra"));
	await manager.prepare(session("another"));
	expect(manager.read(session("1"))).toBeNull();
	expect(manager.read(session("2"))).toEqual(facts);
	expect(manager.read(session("another"))).toEqual(facts);
});

it.each(["shutdown", "owner change"] as const)(
	"cancels pending and cached observations on %s",
	async (reason) => {
		const gate = Promise.withResolvers<typeof facts>();
		const discover = vi
			.fn(async (_signal: AbortSignal) => gate.promise)
			.mockResolvedValueOnce(facts);
		manager = createCheckoutManager(store, [registration(discover)]);
		await manager.prepare(session("ready"));
		const pending = manager.prepare(session("waiting"));
		if (reason === "shutdown") manager.stop();
		else {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run("other-owner", new Date().toISOString());
		}
		expect(manager.read(session("ready"))).toBeNull();
		expect(discover.mock.calls[1][0].aborted).toBe(true);
		gate.resolve(facts);
		await pending;
		expect(manager.read(session("waiting"))).toBeNull();
		expect(manager.prepare(session("later"))).toBeUndefined();
		expect(store.db.open).toBe(true);
	},
);
