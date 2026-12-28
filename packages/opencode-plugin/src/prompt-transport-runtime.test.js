import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ appendFile: vi.fn(), mkdir: vi.fn(), spawn: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal()),
	appendFile: io.appendFile,
	mkdir: io.mkdir,
}));
vi.mock("node:child_process", () => ({
	spawn: io.spawn,
	execSync: vi.fn(() => {
		throw new Error("No real commands in transport tests");
	}),
}));

import { transformV2Context } from "../.opencode/lib/opencode-v2-adapter.js";
import { __testUtils, createCodememRuntime } from "../.opencode/lib/runtime.js";

const dbPath = "/fixture/db-sentinel.sqlite";
const actorID = "actor-sentinel";
const query = "query-sentinel";
const pack = { pack_text: "", metrics: { total_items: 0 } };
let cliPack;
const runners = [];
let clock;
let signals;

function response(body, status = 200) {
	return { ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(body) };
}

function compatibleProfile() {
	return {
		service: "codemem-viewer",
		protocol_version: 1,
		db_path: dbPath,
		identity_target: __testUtils.buildViewerIdentityTarget(process.env, "/fixture"),
	};
}

function entries() {
	return io.appendFile.mock.calls
		.map(([, line]) => {
			const marker = line.indexOf("inject.transport ");
			return marker < 0 ? null : JSON.parse(line.slice(marker + "inject.transport ".length));
		})
		.filter(Boolean);
}

async function drain() {
	// Runtime ledger writes are deliberately fire-and-forget; drain mocked I/O only.
	for (let index = 0; index < 30; index++) await Promise.resolve();
}

async function fixture({ viewer = "1", runner = "node" } = {}) {
	vi.stubEnv("CODEMEM_VIEWER", viewer);
	vi.stubEnv("CODEMEM_RUNNER", runner);
	const runtime = await createCodememRuntime({
		location: { directory: "/fixture", worktree: "/fixture", project: { name: "fixture" } },
		host: { log: vi.fn(), notify: null },
	});
	runners.push(runtime);
	return runtime;
}

async function transform(runtime, sessionID = "session-sentinel") {
	const output = {};
	await runtime.transformSystem({ sessionID }, output);
	await drain();
	return output;
}

async function transformMessage(runtime) {
	const output = {
		messages: [
			{
				info: { id: "message-sentinel", role: "user", sessionID: "session-sentinel" },
				parts: [{ type: "text", text: query }],
			},
		],
	};
	await runtime.transformMessages({ sessionID: "session-sentinel" }, output);
	await drain();
	return output;
}

function commands(name) {
	return io.spawn.mock.calls.filter(([, args]) => args.includes(name));
}

it("builds canonical pack arguments without changing the query", () => {
	// Arrange
	const options = { query, filesModified: [], injectLimit: 5, injectTokenBudget: 800 };
	// Act
	const args = __testUtils.buildPackArgs(options);
	// Assert
	expect(args.slice(0, 4)).toEqual(["memory", "pack", query, "--json"]);
});

it("redacts the canonical pack query in diagnostics without changing execution arguments", () => {
	// Arrange
	const args = ["memory", "pack", query, "--json"];
	// Act
	const command = __testUtils.redactPackCommand("node", ["/fixture/cli.js"], args);
	// Assert
	expect(command).toContain("memory pack [query-redacted] --json");
	expect(command).not.toContain(query);
	expect(args).toEqual(["memory", "pack", query, "--json"]);
});

beforeEach(() => {
	cliPack = pack;
	clock = 0;
	signals = [];
	vi.spyOn(Date, "now").mockImplementation(() => clock);
	vi.spyOn(performance, "now").mockImplementation(() => clock + 100);
	vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const controller = new AbortController();
		signals.push(controller);
		return controller.signal;
	});
	for (const [key, value] of Object.entries({
		HOME: "/fixture",
		CODEMEM_DB: dbPath,
		CODEMEM_ACTOR_ID: actorID,
		CODEMEM_PLUGIN_IGNORE: "0",
		CODEMEM_PLUGIN_DEBUG: "0",
		CODEMEM_PLUGIN_LOG: "0",
		CODEMEM_VIEWER_AUTO: "0",
		CODEMEM_RAW_EVENTS: "0",
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		CODEMEM_INJECT_CONTEXT: "1",
		CODEMEM_INJECT_SURFACE: "system",
		CODEMEM_INJECT_TOKEN_BUDGET: "800",
		CODEMEM_RUNNER_FROM: "/fixture/cli.js",
		CODEMEM_PROJECT: "",
		CODEMEM_PLUGIN_CMD_TIMEOUT: "0",
	}))
		vi.stubEnv(key, value);
	io.appendFile.mockReset().mockResolvedValue();
	io.mkdir.mockReset().mockResolvedValue();
	io.spawn.mockReset().mockImplementation(() => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.stdin = new EventEmitter();
		child.stdin.write = vi.fn();
		child.stdin.end = () =>
			queueMicrotask(() => {
				child.stdout.emit("data", JSON.stringify(cliPack));
				child.emit("exit", 0);
			});
		child.kill = vi.fn();
		return child;
	});
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unconfigured mocked fetch")));
});

afterEach(async () => {
	for (const runtime of runners.splice(0)) await runtime.dispose();
	await drain();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

it.each(["message", "system"])(
	"reports only the fresh Viewer attempt on the %s surface",
	async (surface) => {
		vi.stubEnv("CODEMEM_INJECT_SURFACE", surface);
		const runtime = await fixture();
		const attempts = [];
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET") return response(compatibleProfile());
			const body = JSON.parse(init.body);
			if (body.action) return response({});
			attempts.push(body.attempt.attempt_id);
			expect(init.headers["X-Codemem-Pack"]).toBe("prepare");
			return {
				...response({ pack_text: "retrieved context", metrics: { total_items: 1 } }),
				headers: new Headers({ "X-Codemem-Pack": "check" }),
			};
		});
		const onViewerAttempt = vi.fn().mockRejectedValue(new Error("Host unavailable"));
		const turn = async () => {
			const input = {
				sessionID: "session-sentinel",
				system: [],
				messages: [
					{ id: "message-sentinel", role: "user", content: [{ type: "text", text: query }] },
				],
			};
			await transformV2Context(runtime, input, { onViewerAttempt });
			expect(JSON.stringify(input)).toContain("retrieved context");
			expect(JSON.stringify(input)).not.toContain(attempts[0]);
		};
		await turn();
		expect(attempts).toEqual([expect.any(String)]);
		expect(onViewerAttempt).toHaveBeenCalledExactlyOnceWith(attempts[0]);
		await turn();
		expect(attempts).toHaveLength(1);
		expect(onViewerAttempt).toHaveBeenCalledOnce();
	},
);

it.each([
	["enabled", "message", "handed_off"],
	["enabled", "system", "handed_off"],
	["enabled", "message", "failed"],
	["disabled", "message", "handed_off"],
	["remote", "message", "handed_off"],
])(
	"limits turn headers to an opted-in local Viewer: %s %s retry %s",
	async (mode, surface, retryStatus) => {
		vi.stubEnv("CODEMEM_INJECT_SURFACE", surface);
		vi.stubEnv("CODEMEM_VIEWER_HOST", mode === "remote" ? "192.0.2.1" : "127.0.0.1");
		const runtime = await fixture();
		const posts = [];
		const delayed = Promise.withResolvers();
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET")
				return {
					...response(compatibleProfile()),
					headers: new Headers(mode === "disabled" ? {} : { "X-Codemem-Training": "turn" }),
				};
			const body = JSON.parse(init.body);
			posts.push({ body, headers: init.headers });
			if (body.action === "cache_reuse") await delayed.promise;
			return response(
				body.action
					? { ok: true }
					: { pack_text: "retrieved context", metrics: { total_items: 1 } },
			);
		});
		const messageId = "msg_test";
		const turn = async (digest, status = "handed_off") => {
			const input = {
				sessionID: "session-sentinel",
				system: [],
				messages: [{ id: messageId, role: "user", content: [{ type: "text", text: query }] }],
			};
			await transformV2Context(runtime, input, {
				isActive: () => status !== "failed",
				suppliedTurn: { messageId, digest: Promise.resolve(digest) },
			});
			expect(JSON.stringify(input)).not.toContain(digest);
			await drain();
		};
		await turn("a".repeat(64));
		await turn("b".repeat(64), retryStatus);
		delayed.resolve();
		await drain();
		const attempts = posts.filter((p) => !p.body.action || p.body.action === "cache_reuse");
		expect(attempts.map((p) => p.headers["X-Codemem-Message"])).toEqual(
			mode === "enabled" ? [messageId, messageId] : [undefined, undefined],
		);
		const deliveries = posts.filter((p) => p.body.action === "delivery");
		expect(deliveries.map((p) => p.body.delivery_status)).toEqual(["handed_off", retryStatus]);
		const retryDigest = retryStatus === "failed" ? "none" : "b".repeat(64);
		expect(deliveries.map((p) => p.headers["X-Codemem-Supplied"])).toEqual(
			mode === "enabled" ? ["a".repeat(64), retryDigest] : [undefined, undefined],
		);
		expect(deliveries.map((p) => p.body.attempt_id)).toEqual(
			attempts.map((p) => p.body.attempt?.attempt_id ?? p.body.attempt_id),
		);
	},
);

it("names repeated memories to the Viewer without changing what the model receives", async () => {
	vi.stubEnv("CODEMEM_INJECT_SURFACE", "message");
	vi.stubEnv("CODEMEM_VIEWER_HOST", "127.0.0.1");
	const pack = (ids) => {
		let pack_text = "## Timeline\n";
		const rendered_items = ids.map((id) => {
			const start = pack_text.length;
			pack_text += `[${id}] (decision) Memory ${id}\n`;
			return { id, fingerprint: String(id).repeat(64), spans: [{ start, end: pack_text.length }] };
		});
		pack_text += "\n## Observations\n";
		return { pack_text, rendered_items, metrics: { total_items: ids.length } };
	};
	const session = async (training) => {
		const runtime = await fixture();
		const deliveries = [];
		const packs = [pack([1, 2]), pack([1, 3])];
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET")
				return {
					...response(compatibleProfile()),
					headers: new Headers(training ? { "X-Codemem-Training": "turn" } : {}),
				};
			const { action } = JSON.parse(init.body);
			if (action === "delivery") deliveries.push(init.headers["X-Codemem-Omitted"]);
			return response(action ? { ok: true } : packs.shift());
		});
		const prompt = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
		const turn = async (...messages) => {
			const input = { sessionID: "session-sentinel", system: [], messages };
			const suppliedTurn = {
				messageId: messages.at(-1).id,
				digest: Promise.resolve("a".repeat(64)),
			};
			await transformV2Context(runtime, input, { suppliedTurn });
			await drain();
			return input.messages.map((message) => JSON.stringify(message));
		};
		const first = await turn(prompt("msg_1", query));
		const second = await turn(prompt("msg_1", query), prompt("msg_2", "And the other one?"));
		await runners.splice(0)[0].dispose();
		return { deliveries, first, second };
	};
	const on = await session(true);
	expect(on.deliveries).toEqual([undefined, "1"]);
	// A provider can reuse its cache only while everything already sent stays the same.
	expect(on.second[0]).toBe(on.first[0]);
	expect(on.second[1]).toContain("Memory 3");
	expect(on.second[1]).not.toContain("Memory 1");
	const off = await session(false);
	expect(off.deliveries).toEqual([undefined, undefined]);
	expect([off.first, off.second]).toEqual([on.first, on.second]);
});

it.each(["ready", "moved", "revoked", "late-pending", "late-ready", "late-deleted"])(
	"keeps the original training route if registration becomes %s during retrieval",
	async (change) => {
		vi.stubEnv("CODEMEM_VIEWER_HOST", "127.0.0.1");
		const runtime = await fixture();
		const controller = new AbortController();
		const sessions = runtime.registration.start({ current: () => true }, controller.signal);
		const sessionID = "owned";
		const messageId = "first";
		const ownership = Promise.withResolvers();
		const prepare = () => sessions.prepare(sessionID, () => ownership.promise);
		let pending = change.startsWith("late-") ? undefined : prepare();
		const lease = crypto.randomUUID();
		const read = vi
			.spyOn(sessions, "read")
			.mockReturnValue(change === "revoked" ? lease : undefined);
		const posts = [];
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET")
				return {
					...response(compatibleProfile()),
					headers: new Headers({ "X-Codemem-Training": "turn" }),
				};
			posts.push(init.headers);
			if (JSON.parse(init.body).action) return response({ ok: true });
			pending ??= prepare();
			if (change === "moved" || change === "late-deleted") sessions.invalidate(sessionID);
			read.mockReturnValue(["ready", "late-ready"].includes(change) ? lease : undefined);
			return response({ pack_text: "ordinary", metrics: { total_items: 1 } });
		});
		const digest = "a".repeat(64);
		await transformV2Context(
			runtime,
			{
				sessionID,
				system: [],
				messages: [{ id: messageId, role: "user", content: [{ type: "text", text: query }] }],
			},
			{ suppliedTurn: { messageId, digest: Promise.resolve(digest) } },
		);
		await drain();
		expect(posts).toHaveLength(2);
		expect(posts[0]["X-Codemem-Message"]).toBe(messageId);
		expect(posts[0]["X-Codemem-Checkout-Lease"]).toBe(change === "revoked" ? lease : undefined);
		expect(posts[1]["X-Codemem-Checkout-Lease"]).toBeUndefined();
		const retained = ["ready", "late-pending", "late-ready"].includes(change);
		expect(posts[1]["X-Codemem-Supplied"]).toBe(retained ? digest : undefined);
		controller.abort();
		ownership.resolve(false);
		await pending;
	},
);

it.each(["registered", "failed", "moved", "slow", "off", "unsupported"])(
	"gives a first turn time to register its checkout when registration is %s",
	async (outcome) => {
		vi.stubEnv("CODEMEM_VIEWER_HOST", "127.0.0.1");
		const runtime = await fixture();
		const controller = new AbortController();
		const sessions = runtime.registration.start({ current: () => true }, controller.signal);
		const sessionID = "owned";
		const lease = crypto.randomUUID();
		const read = vi.spyOn(sessions, "read").mockReturnValue(undefined);
		const settled = Promise.withResolvers();
		const wait = vi.spyOn(sessions, "settled").mockReturnValue(settled.promise);
		const profile = new Headers();
		if (outcome !== "off") profile.set("X-Codemem-Training", "turn");
		if (outcome !== "unsupported") profile.set("X-Codemem-Registration", "/private/r.sock");
		const posts = [];
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET") return { ...response(compatibleProfile()), headers: profile };
			posts.push(init.headers);
			if (JSON.parse(init.body).action) return response({ ok: true });
			return response({ pack_text: "ordinary", metrics: { total_items: 1 } });
		});
		const turn = (messageId) =>
			transformV2Context(
				runtime,
				{
					sessionID,
					system: [],
					messages: [{ id: messageId, role: "user", content: [{ type: "text", text: query }] }],
				},
				{ suppliedTurn: { messageId, digest: Promise.resolve("a".repeat(64)) } },
			);
		const first = turn("first");
		if (["off", "unsupported"].includes(outcome)) {
			await first;
			expect(wait).not.toHaveBeenCalled();
		} else {
			await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
			expect(wait).toHaveBeenCalledWith(sessionID, "first");
			expect(posts).toHaveLength(0);
			if (outcome === "registered") read.mockReturnValue(lease);
			if (outcome === "moved") sessions.invalidate(sessionID);
			if (outcome !== "slow") settled.resolve();
			await first;
		}
		await drain();
		const registered = outcome === "registered" ? lease : undefined;
		expect(posts.map((headers) => headers["X-Codemem-Checkout-Lease"])).toEqual([
			registered,
			registered,
		]);
		const attributed = !["moved", "off"].includes(outcome);
		expect(posts[0]["X-Codemem-Message"]).toBe(attributed ? "first" : undefined);
		controller.abort();
	},
);

it("never sends a lease that was revoked after the final check", async () => {
	vi.stubEnv("CODEMEM_VIEWER_HOST", "127.0.0.1");
	const runtime = await fixture();
	const controller = new AbortController();
	const sessions = runtime.registration.start({ current: () => true }, controller.signal);
	const lease = crypto.randomUUID();
	vi.spyOn(sessions, "read").mockReturnValue(lease);
	let revoked = false;
	const { capture } = runtime.registration;
	vi.spyOn(runtime.registration, "capture").mockImplementation(async (...args) => {
		const route = await capture(...args);
		return () => {
			const headers = route();
			// Any await between this check and fetch lets the move run first.
			queueMicrotask(() => {
				revoked = true;
				sessions.invalidate("owned");
			});
			return headers;
		};
	});
	const packs = [];
	fetch.mockImplementation(async (_url, init) => {
		if (init.method === "GET")
			return {
				...response(compatibleProfile()),
				headers: new Headers({ "X-Codemem-Training": "turn" }),
			};
		if (JSON.parse(init.body).action) return response({ ok: true });
		packs.push({ lease: init.headers["X-Codemem-Checkout-Lease"], revoked });
		return response({ pack_text: "ordinary", metrics: { total_items: 1 } });
	});
	await transformV2Context(
		runtime,
		{
			sessionID: "owned",
			system: [],
			messages: [{ id: "first", role: "user", content: [{ type: "text", text: query }] }],
		},
		{ suppliedTurn: { messageId: "first", digest: Promise.resolve("a".repeat(64)) } },
	);
	await drain();
	expect(packs).toEqual([{ lease, revoked: false }]);
	controller.abort();
});

it("waits for registration once per message and wakes on completion or removal", async () => {
	const runtime = await fixture();
	const controller = new AbortController();
	const sessions = runtime.registration.start({ current: () => true }, controller.signal);
	const woken = async (id, wake) => {
		const done = vi.fn();
		const waiting = Promise.resolve(sessions.settled(id)).then(done);
		await Promise.resolve();
		expect(done).not.toHaveBeenCalled();
		await wake();
		await waiting;
	};
	await woken("removed", () => sessions.invalidate("removed"));
	// The fixture has no Viewer socket, so registration finishes without a lease.
	fetch.mockRejectedValue(new Error("offline"));
	await woken("failed", () => sessions.prepare("failed", async () => true));
	expect(sessions.settled("failed")).toBeUndefined();
	controller.abort();
	expect(sessions.settled("stopped")).toBeUndefined();
});

it("routes leases to the exact session across pack, cache reuse, delivery and release", async () => {
	vi.stubEnv("CODEMEM_VIEWER_HOST", "127.0.0.1");
	const runtime = await fixture();
	const controller = new AbortController();
	const sessions = runtime.registration.start({ current: () => true }, controller.signal);
	const lease = crypto.randomUUID();
	vi.spyOn(sessions, "read").mockImplementation((id) => (id === "owned" ? lease : undefined));
	const posts = [];
	fetch.mockImplementation(async (_url, init) => {
		if (init.method === "GET") return response(compatibleProfile());
		const body = JSON.parse(init.body);
		posts.push({ body, headers: init.headers });
		if (body.release) return response({ pack_text: "released" });
		if (body.action) return response({ ok: true });
		return response({ pack_text: "ordinary", metrics: { total_items: 1 } });
	});
	const turn = async (sessionID) => {
		const messageId = "same";
		await transformV2Context(
			runtime,
			{
				sessionID,
				system: [],
				messages: [{ id: messageId, role: "user", content: [{ type: "text", text: query }] }],
			},
			{ suppliedTurn: { messageId, digest: Promise.resolve("none") } },
		);
		await drain();
	};
	for (const id of ["owned", "other"]) {
		posts.length = 0;
		await turn(id);
		await turn(id);
		await runtime.releaseViewerContext(
			{ session_id: id, attempt_id: "attempt" },
			controller.signal,
		);
		expect(posts.map(({ body }) => body.action ?? body.release?.session_id ?? "pack")).toEqual([
			"pack",
			"delivery",
			"cache_reuse",
			"delivery",
			id,
		]);
		for (const { body, headers } of posts) {
			expect(headers["X-Codemem-Checkout-Lease"]).toBe(id === "owned" ? lease : undefined);
			expect(JSON.stringify(body)).not.toContain(lease);
		}
	}
	controller.abort();
});

it("keeps ordinary Viewer context without scheduling a check on an older or opted-out Viewer", async () => {
	const runtime = await fixture();
	fetch.mockImplementation(async (_url, init) => {
		if (init.method === "GET") return response(compatibleProfile());
		if (JSON.parse(init.body).action) return response({});
		return response({ pack_text: "ordinary pack", metrics: { total_items: 1 } });
	});
	const input = {
		sessionID: "session-sentinel",
		system: [],
		messages: [{ id: "message-sentinel", role: "user", content: [{ type: "text", text: query }] }],
	};
	const onViewerAttempt = vi.fn();
	await transformV2Context(runtime, input, { onViewerAttempt });
	expect(JSON.stringify(input)).toContain("ordinary pack");
	expect(onViewerAttempt).not.toHaveBeenCalled();
});

it.each(["disabled", "unavailable", "conflicting"])(
	"keeps fallback ordinary with a %s Viewer",
	async (mode) => {
		cliPack = { pack_text: "CLI context", metrics: { total_items: 1 } };
		const runtime = await fixture({ viewer: mode === "disabled" ? "0" : "1" });
		const attempts = [];
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET") return response(compatibleProfile());
			const body = JSON.parse(init.body);
			if (body.action) return response({});
			attempts.push(body.attempt.attempt_id);
			if (mode === "unavailable") return response({}, 503);
			return response({
				pack_text: attempts.length === 1 ? "original context" : "repair context",
				metrics: { total_items: 1 },
				ledger_outcome: {
					ok: false,
					errorCode: "retrieval_ledger_write_failed",
					reason: "idempotency_conflict",
				},
			});
		});
		const input = {
			sessionID: "session-sentinel",
			system: [],
			messages: [{ id: "msg", role: "user", content: [{ type: "text", text: query }] }],
		};
		const onViewerAttempt = vi.fn();
		await transformV2Context(runtime, input, { onViewerAttempt });
		expect(onViewerAttempt).not.toHaveBeenCalled();
		if (mode === "conflicting") {
			expect(attempts).toHaveLength(2);
			expect(new Set(attempts).size).toBe(2);
			expect(commands("pack")).toHaveLength(0);
			expect(JSON.stringify(input)).toContain("original context");
			expect(JSON.stringify(input)).not.toContain("repair context");
			return;
		}
		expect(attempts).toHaveLength(mode === "disabled" ? 0 : 1);
		expect(commands("pack")).toHaveLength(1);
		expect(JSON.stringify(input)).toContain("CLI context");
	},
);

it("writes a usage record through the CLI when the database is busy, and keeps using the Viewer", async () => {
	// Arrange
	const runtime = await fixture();
	const posts = [];
	fetch.mockImplementation(async (_url, init) => {
		if (init.method === "GET") return response(compatibleProfile());
		const body = JSON.parse(init.body);
		posts.push(body.action ?? "pack");
		if (!body.action)
			return response({ pack_text: "retrieved context", metrics: { total_items: 1 } });
		return response(
			{
				ok: false,
				errorCode: "retrieval_ledger_delivery_write_failed",
				reason: "storage_unavailable",
			},
			503,
		);
	});
	const turn = async (id) => {
		const content = [{ type: "text", text: query }];
		await transformV2Context(runtime, {
			sessionID: "session-sentinel",
			system: [],
			messages: [{ id, role: "user", content }],
		});
		await drain();
	};
	// Act
	await turn("first");
	await turn("second");
	// Assert: both prompts asked the Viewer, and the CLI wrote what it couldn't.
	expect(posts.filter((post) => post === "pack")).toHaveLength(2);
	expect(commands("pack")).toHaveLength(0);
	expect(commands("prompt-pack-ledger").length).toBeGreaterThan(0);
});

it("counts successful viewer packs silently and does not invoke CLI fallback", async () => {
	// Arrange
	const runtime = await fixture();
	fetch.mockResolvedValueOnce(response(compatibleProfile())).mockResolvedValueOnce(response(pack));
	// Act
	await transform(runtime);
	const successLogs = entries();
	fetch.mockRejectedValueOnce(new Error("connection failure"));
	clock = 30_000;
	await transform(runtime);
	// Assert
	expect(successLogs).toEqual([]);
	expect(entries()[0]).toMatchObject({
		reason: "connection_failure",
		counters: { pack: { success: 1, connection_failure: 1 } },
	});
	expect(commands("pack")).toHaveLength(1);
	expect(fetch.mock.calls[1][1]).toMatchObject({ method: "POST", redirect: "manual" });
});

it("records disabled transport without network I/O and preserves the custom fallback command", async () => {
	// Arrange
	const runtime = await fixture({ viewer: "0", runner: "/fixture/custom-runner" });
	// Act
	await transform(runtime);
	// Assert
	expect(fetch).not.toHaveBeenCalled();
	expect(entries()[0]).toMatchObject({
		operation: "pack",
		reason: "disabled",
		stage: "skipped",
		runner: "custom",
		disposition: "fallback",
		status_class: "none",
		elapsed_ms: 0,
	});
	expect(commands("pack")[0].slice(0, 2)).toEqual([
		"/fixture/custom-runner",
		[
			"/fixture/cli.js",
			"memory",
			"pack",
			"fixture",
			"--json",
			"--internal-ledger",
			"--token-budget",
			"795",
		],
	]);
	expect(commands("pack")).toHaveLength(1);
});

it("records backoff separately, skips network during backoff, and retries after expiry", async () => {
	// Arrange
	const runtime = await fixture();
	fetch.mockResolvedValue(response({}, 503));
	// Act
	await transform(runtime);
	const initialFetches = fetch.mock.calls.length;
	await transform(runtime);
	const backoffFetches = fetch.mock.calls.length;
	clock = 1_000_000;
	await transform(runtime);
	// Assert
	expect(initialFetches).toBe(1);
	expect(backoffFetches).toBe(1);
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(commands("pack")).toHaveLength(3);
	expect(entries()[1]).toMatchObject({
		counters: { pack: { backoff: 1, server_failure: 2 } },
		suppressed: 1,
	});
});

it.each([
	["malformed service", { service: "other" }, "profile_malformed", "fallback"],
	["malformed protocol", { protocol_version: "1" }, "profile_malformed", "fallback"],
	["protocol mismatch", { protocol_version: 2 }, "protocol_mismatch", "fallback"],
	[
		"database mismatch",
		{ db_path: "/fixture/other.sqlite" },
		"database_mismatch",
		"local_fallback",
	],
	[
		"identity mismatch",
		{ identity_target: { actor_id: "different-actor" } },
		"identity_mismatch",
		"local_fallback",
	],
])(
	"records %s before POST without changing local fallback",
	async (_label, override, reason, disposition) => {
		// Arrange
		const runtime = await fixture();
		fetch.mockResolvedValueOnce(response({ ...compatibleProfile(), ...override }));
		// Act
		await transform(runtime);
		// Assert
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0][1].method).toBe("GET");
		expect(entries()[0]).toMatchObject({
			reason,
			disposition,
			stage: "profile",
			status_class: "2xx",
			runner: "node",
		});
		expect(commands("pack")).toHaveLength(1);
	},
);

it.each([
	[200, { ok: true }, null, false],
	[200, { ok: false }, "malformed_response", true],
	[503, {}, "server_failure", true],
	[
		401,
		{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-ledger-reason" },
		"request_rejected",
		false,
	],
	[
		403,
		{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-ledger-reason" },
		"request_rejected",
		false,
	],
	[
		409,
		{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-ledger-reason" },
		"request_rejected",
		false,
	],
])(
	"records ledger status %s without changing delivery or CLI fallback",
	async (status, body, reason, fallback) => {
		// Arrange
		const runtime = await fixture();
		fetch.mockImplementation(async (_url, init) => {
			if (init.method === "GET") return response(compatibleProfile());
			if (JSON.parse(init.body).action) return response(body, status);
			return response({ pack_text: "retrieved context", metrics: { total_items: 1 } });
		});
		// Act
		const output = await transform(runtime);
		// Assert
		expect(output.system).toEqual(["[codemem context]\nretrieved context"]);
		expect(commands("pack")).toHaveLength(0);
		expect(commands("prompt-pack-ledger")).toHaveLength(fallback ? 1 : 0);
		if (reason)
			expect(entries()[0]).toMatchObject({
				operation: "prompt-pack-ledger",
				reason,
				stage: "request",
				runner: fallback ? "node" : "none",
				counters: { pack: { success: 1 } },
			});
		else expect(entries()).toEqual([]);
		expect(JSON.stringify(entries())).not.toContain("private-ledger-reason");
	},
);

it("treats a ledger-shaped 409 profile response as unexpected and keeps CLI fallback retryable", async () => {
	// Arrange
	const runtime = await fixture();
	let profileRequests = 0;
	const source_tokens = [`1.pack.${"a".repeat(64)}`];
	const isCheck = (url) => String(url).endsWith("/api/pack/check");
	fetch.mockImplementation(async (url, init) => {
		if (isCheck(url)) return response({ held: source_tokens });
		if (init.method === "GET") {
			profileRequests++;
			if (profileRequests === 1) return response(compatibleProfile());
			return response(
				{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-profile-reason" },
				409,
			);
		}
		return response({ pack_text: "retrieved context", metrics: { total_items: 1 }, source_tokens });
	});
	// Act
	const output = await transform(runtime);
	// Assert
	expect(output.system).toEqual(["[codemem context]\nretrieved context"]);
	expect(entries()[0]).toMatchObject({
		operation: "prompt-pack-ledger",
		reason: "unexpected_status",
		stage: "profile",
		disposition: "fallback",
		runner: "node",
		status_class: "4xx",
	});
	expect(commands("prompt-pack-ledger")).toHaveLength(1);
	expect(commands("pack")).toHaveLength(0);
	expect(
		fetch.mock.calls.filter(([url, init]) => init.method === "POST" && !isCheck(url)),
	).toHaveLength(1);
	expect(JSON.stringify(entries())).not.toContain("private-profile-reason");
});

it("keeps the contract-repair ledger request viewer-only and records none instead of spawning a runner", async () => {
	// Arrange
	vi.stubEnv("CODEMEM_INJECT_SURFACE", "message");
	const runtime = await fixture();
	const repairLogged = Promise.withResolvers();
	io.appendFile.mockImplementation(async (_path, line) => {
		if (line.includes('"reason":"connection_failure"')) repairLogged.resolve();
	});
	let ledgerPosts = 0;
	fetch.mockImplementation(async (_url, init) => {
		if (init.method === "GET") return response(compatibleProfile());
		const body = JSON.parse(init.body);
		if (!body.action)
			return response({ pack_text: "retrieved context", metrics: { total_items: 1 } });
		ledgerPosts++;
		if (ledgerPosts === 1) return response({ error: { code: "viewer_contract_unsupported" } }, 409);
		await drain();
		clock = 30_000;
		throw new Error("cause-sentinel");
	});
	// Act
	const output = await transformMessage(runtime);
	await repairLogged.promise;
	// Assert
	expect(output.messages[0].parts.at(-1).text).toContain("retrieved context");
	expect(ledgerPosts).toBe(2);
	expect(io.spawn).not.toHaveBeenCalled();
	const packRequest = JSON.parse(
		fetch.mock.calls.find(([, init]) => init.method === "POST")[1].body,
	);
	expect(packRequest).toMatchObject({
		context: expect.stringContaining(query),
		db_path: dbPath,
		identity_target: { actor_id: actorID },
	});
	expect(entries()).toEqual([
		expect.objectContaining({
			operation: "prompt-pack-ledger",
			reason: "contract_unsupported",
			runner: "none",
			disposition: "terminal",
		}),
		expect.objectContaining({
			operation: "prompt-pack-ledger",
			reason: "connection_failure",
			runner: "none",
			disposition: "fallback",
		}),
	]);
	for (const sentinel of [
		query,
		dbPath,
		actorID,
		"cause-sentinel",
		"session-sentinel",
		"message-sentinel",
	])
		expect(JSON.stringify(entries())).not.toContain(sentinel);
});

it.each(["profile", "request"])(
	"reports an owned deadline at the %s stage, not from error text",
	async (stage) => {
		// Arrange
		const runtime = await fixture();
		if (stage === "request") fetch.mockResolvedValueOnce(response(compatibleProfile()));
		fetch.mockImplementationOnce(async () => {
			signals.at(-1).abort(new DOMException("private deadline detail", "TimeoutError"));
			throw new Error("unrelated error message");
		});
		// Act
		await transform(runtime);
		// Assert
		expect(entries()[0]).toMatchObject({
			reason: "timeout",
			stage,
			status_class: "none",
			runner: "node",
		});
		expect(commands("pack")).toHaveLength(1);
		expect(signals).toHaveLength(stage === "profile" ? 1 : 2);
	},
);

it.each([
	["", { profile: 2000, pack: 20_000, ledger: 2000 }],
	["5", { profile: 5000, pack: 5000, ledger: 5000 }],
])("waits longer for a pack only by default (configured %j)", async (configured, expected) => {
	vi.stubEnv("CODEMEM_INJECT_HTTP_MAX_TIME_S", configured);
	vi.stubEnv("CODEMEM_INJECT_SURFACE", "message");
	const runtime = await fixture();
	const waits = {};
	fetch.mockImplementation(async (_url, init) => {
		const ledger = init.method === "POST" && JSON.parse(init.body).action;
		const request = ledger ? "ledger" : "pack";
		waits[init.method === "GET" ? "profile" : request] = AbortSignal.timeout.mock.lastCall[0];
		if (init.method === "GET") return response(compatibleProfile());
		return response(ledger ? { ok: true } : pack);
	});
	await transformMessage(runtime);
	expect(waits).toEqual(expected);
	expect(commands("pack")).toEqual([]);
});

it("does not infer an owned timeout from arbitrary exception names, codes, or causes", async () => {
	// Arrange
	const runtime = await fixture();
	const error = Object.assign(
		new Error(`TimeoutError ${query} https://example.invalid/url-sentinel Bearer token-sentinel`),
		{ code: "ETIMEDOUT", cause: { code: "cause-sentinel", db_path: dbPath, actor_id: actorID } },
	);
	fetch.mockRejectedValueOnce(error);
	// Act
	await transform(runtime);
	// Assert
	expect(entries()[0]).toMatchObject({ reason: "connection_failure", stage: "profile" });
	for (const sentinel of [
		query,
		"url-sentinel",
		"token-sentinel",
		"cause-sentinel",
		dbPath,
		actorID,
	])
		expect(JSON.stringify(entries())).not.toContain(sentinel);
	expect(commands("pack")).toHaveLength(1);
});

it.each([
	[401, {}, "authorization_failure", "terminal"],
	[403, {}, "authorization_failure", "terminal"],
	[
		401,
		{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-ledger-reason" },
		"authorization_failure",
		"terminal",
	],
	[
		403,
		{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-ledger-reason" },
		"authorization_failure",
		"terminal",
	],
	[
		409,
		{ ok: false, errorCode: "retrieval_ledger_write_failed", reason: "private-ledger-reason" },
		"unexpected_status",
		"fallback",
	],
	[409, { error: { code: "policy_denied" } }, "policy_failure", "terminal"],
	[400, { error: { code: "invalid_request" } }, "request_rejected", "terminal"],
	[409, { error: { code: "viewer_contract_unsupported" } }, "contract_unsupported", "terminal"],
	[409, { error: { code: "viewer_db_mismatch" } }, "database_mismatch", "local_fallback"],
	[409, { error: { code: "viewer_identity_mismatch" } }, "identity_mismatch", "local_fallback"],
	[404, {}, "endpoint_unavailable", "fallback"],
	[405, {}, "endpoint_unavailable", "fallback"],
	[503, {}, "server_failure", "fallback"],
	[302, {}, "unexpected_status", "fallback"],
])(
	"records POST status %s as %s/%s and preserves fallback eligibility",
	async (status, body, reason, disposition) => {
		// Arrange
		const runtime = await fixture();
		fetch
			.mockResolvedValueOnce(response(compatibleProfile()))
			.mockResolvedValue(response(body, status));
		// Act
		await transform(runtime);
		// Assert
		expect(entries()[0]).toMatchObject({
			reason,
			disposition,
			stage: "request",
			status_class: `${Math.floor(status / 100)}xx`,
			runner: disposition === "terminal" ? "none" : "node",
		});
		expect(commands("pack")).toHaveLength(disposition === "terminal" ? 0 : 1);
		expect(fetch.mock.calls[1][1].redirect).toBe("manual");
		expect(JSON.stringify(entries())).not.toContain("private-ledger-reason");
	},
);

it("measures profile plus POST time but excludes the subsequent CLI fallback", async () => {
	// Arrange
	let monotonic = 100;
	performance.now.mockImplementation(() => monotonic);
	const runtime = await fixture();
	fetch.mockImplementation(async (_url, init) => {
		if (init.method === "GET") {
			monotonic += 25;
			return response(compatibleProfile());
		}
		monotonic += 75;
		return response({}, 503);
	});
	const spawn = io.spawn.getMockImplementation();
	io.spawn.mockImplementation((...args) => {
		if (args[1]?.includes("pack")) monotonic += 1_000;
		return spawn(...args);
	});
	// Act
	await transform(runtime);
	// Assert
	expect(entries()[0]).toMatchObject({
		reason: "server_failure",
		stage: "request",
		elapsed_ms: 100,
		runner: "node",
	});
	expect(monotonic).toBe(1_200);
	expect(commands("pack")).toHaveLength(1);
});

it.each([null, { pack_text: "private-response", metrics: { total_items: -1 } }, "invalid-json"])(
	"records malformed POST success without logging its payload: %s",
	async (body) => {
		// Arrange
		const runtime = await fixture();
		const invalid = response(body);
		if (body === "invalid-json") invalid.json.mockRejectedValue(new Error("private-response"));
		fetch.mockResolvedValueOnce(response(compatibleProfile())).mockResolvedValueOnce(invalid);
		// Act
		await transform(runtime);
		// Assert
		expect(entries()[0]).toMatchObject({
			reason: "malformed_response",
			stage: "request",
			status_class: "2xx",
			runner: "node",
		});
		expect(JSON.stringify(entries())).not.toContain("private-response");
		expect(commands("pack")).toHaveLength(1);
	},
);
