import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@codemem/core";
import { buildViewerIdentityTarget, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CheckoutSnapshot, checkoutAttempts } from "./checkout-attempts.js";
import { packTransportRoutes } from "./pack.js";

const sessionID = "chat";
const location = { root: "/checkout", directory: "/checkout/sub" };
const facts = { version: "fixture-only" };
let store: MemoryStore;

beforeEach(() => {
	store = new MemoryStore(":memory:");
});
afterEach(() => {
	store.close();
});

function payload(id = randomUUID(), session = sessionID) {
	return {
		context: "recall candidate",
		cwd: location.root,
		db_path: store.dbPath,
		identity_target: buildViewerIdentityTarget(),
		attempt: { attempt_id: id, source: "opencode", source_session_id: session },
		automatic_context: { source: "opencode", host_session_id: session },
	};
}

function post(checkout?: CheckoutSnapshot, body: unknown = payload()) {
	return packTransportRoutes(() => store, { checkout }).request("/api/pack", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function pack(checkout?: CheckoutSnapshot, body?: unknown) {
	const response = await post(checkout, body);
	expect(response.status).toBe(200);
	return response.json();
}

function fixture() {
	const read = vi.fn((_session: string) => facts);
	const bound = vi.fn();
	const turns = checkoutAttempts(store, location, read, bound);
	function prepare(session = sessionID) {
		turns.prepare(session);
		turns.sample(session, facts);
	}
	return { ...turns, prepare, read, bound };
}

function trainingViewer(root: string) {
	const lifetime = new AbortController();
	const turnHost = core.createTurnHost(store, root, lifetime.signal);
	const authority = {
		getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 38888 }),
	};
	const app = packTransportRoutes(() => store, { authority, turnHost });
	const digests = new Map<string, string>();
	const results = new Map<string, Partial<core.PackResponse>>();
	const post = async (path: string, body: object, headers: Record<string, string>) => {
		const response = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
		const text = await response.text();
		expect(response.status, text).toBe(200);
		expect(text).not.toContain("msg_training");
		return JSON.parse(text) as Partial<core.PackResponse>;
	};
	const target = { db_path: store.dbPath, identity_target: buildViewerIdentityTarget() };
	const message = { "X-Codemem-Message": "msg_training" };
	async function fresh(extra: Record<string, string> = {}, cwd = root, budget?: number) {
		const request = payload();
		const result = await post(
			"/api/pack",
			{
				...request,
				cwd,
				project: "fixture",
				token_budget: budget,
				attempt: { ...request.attempt, request_id: randomUUID() },
			},
			{ ...message, ...extra },
		);
		const id = request.attempt.attempt_id;
		results.set(id, result);
		if (result.pack_text)
			digests.set(
				id,
				createHash("sha256").update(`[codemem context]\n${result.pack_text}`).digest("hex"),
			);
		return id;
	}
	async function clone(original: string) {
		const attempt = payload().attempt;
		await post(
			"/api/prompt-pack-ledger",
			{
				...target,
				...attempt,
				request_id: randomUUID(),
				action: "cache_reuse",
				original_attempt_id: original,
			},
			message,
		);
		return attempt.attempt_id;
	}
	function finish(id: string, extra: Record<string, string> = {}, selected = 1) {
		expect(
			store.db
				.prepare(
					"SELECT project,retrieval_status,selected_count FROM retrieval_attempts WHERE attempt_id=?",
				)
				.get(id),
		).toMatchObject({ retrieval_status: "succeeded", selected_count: selected });
		return post(
			"/api/prompt-pack-ledger",
			{
				...target,
				attempt_id: id,
				action: "delivery",
				delivery_status: digests.has(id) ? "handed_off" : "unknown",
			},
			{ "X-Codemem-Supplied": digests.get(id) ?? "none", ...extra },
		);
	}
	const captured = () =>
		store.db
			.prepare("SELECT attempt_id FROM local_training_feedback WHERE claim_json IS NULL")
			.pluck()
			.all();
	return { lifetime, turnHost, fresh, clone, finish, captured, digests, results };
}

it("confirms only the launch checkout for native feedback without returning its path", async () => {
	const lifetime = new AbortController();
	const turnHost = core.createTurnHost(store, location.root, lifetime.signal);
	const app = packTransportRoutes(() => store, { turnHost });
	try {
		for (const directory of [location.root, location.directory, "/other"]) {
			const response = await app.request("/api/prompt-pack-profile", {
				headers: { "X-Codemem-Checkout": createHash("sha256").update(directory).digest("hex") },
			});
			expect(response.headers.get("X-Codemem-Checkout")).toBe(
				directory === location.root ? "matched" : null,
			);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(await response.text()).not.toContain(location.root);
		}
	} finally {
		lifetime.abort();
	}
});

it("binds missing context to the fresh and reused user turn only on the local listener", async () => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "training-viewer-"));
	const root = realpathSync(directory.path);
	execFileSync("git", ["init", "-q", root]);
	const { lifetime, turnHost, fresh, clone, finish, captured } = trainingViewer(root);
	try {
		await turnHost.refresh();
		await fresh();
		expect(captured()).toEqual([]);
		store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
		await turnHost.refresh();
		await fresh({ Origin: "http://localhost" });
		await fresh({}, "/other");
		await fresh({ "X-Codemem-Message": "" });
		const empty = await fresh();
		expect(captured()).toEqual([empty]);
		const session = store.startSession({ cwd: root, project: "fixture" });
		store.remember(session, "decision", "Recall candidate", "Recall candidate details");
		await finish(await fresh(), { "Sec-Fetch-Site": "same-origin" });
		const first = await fresh();
		expect(captured()).toEqual([empty]);
		await finish(first);
		const retry = await clone(first);
		await finish(retry);
		expect(new Set(captured())).toEqual(new Set([empty, first, retry]));
		expect(
			store.db
				.prepare("SELECT attempt_id FROM local_training_feedback WHERE claim_json IS NOT NULL")
				.pluck()
				.all(),
		).toEqual([first]);
		const pending = await fresh();
		lifetime.abort();
		await finish(pending);
		expect(captured()).toHaveLength(3);
	} finally {
		lifetime.abort();
	}
});

it("saves rateable memories when the pack ends with an empty section", async () => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "training-viewer-"));
	const root = realpathSync(directory.path);
	execFileSync("git", ["init", "-q", root]);
	const { lifetime, turnHost, fresh, finish, results } = trainingViewer(root);
	try {
		store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
		await turnHost.refresh();
		const session = store.startSession({ cwd: root, project: "fixture" });
		store.remember(session, "decision", "Recall candidate", "Recall candidate details. ".repeat(8));
		// The budget fits the memory under Timeline, but not again under Observations.
		const id = await fresh({}, root, 100);
		expect(results.get(id)?.pack_text).toMatch(/## Observations\n$/);
		await finish(id);
		expect(
			store.db
				.prepare("SELECT attempt_id FROM local_training_feedback WHERE claim_json IS NOT NULL")
				.pluck()
				.all(),
		).toEqual([id]);
	} finally {
		lifetime.abort();
	}
});

it.each([
	["names the memory it left out", (id: number) => String(id), 1],
	["names no memory", () => "", 0],
	["names a memory that wasn't left out", (_: number, other: number) => String(other), 0],
])("rates only what a repeat turn still showed when the plugin %s", async (_, omit, rateable) => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "training-viewer-"));
	const root = realpathSync(directory.path);
	execFileSync("git", ["init", "-q", root]);
	const { lifetime, turnHost, fresh, clone, finish, digests, results } = trainingViewer(root);
	try {
		store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
		await turnHost.refresh();
		const session = store.startSession({ cwd: root, project: "fixture" });
		const seen = store.remember(session, "decision", "Recall candidate one", "Oak planting depth");
		const kept = store.remember(session, "decision", "Recall candidate two", "Ferry timetable");
		const id = await fresh();
		const { pack_text = "", rendered_items = [] } = results.get(id) ?? {};
		const spans = rendered_items.filter((item) => item.id === seen).flatMap((item) => item.spans);
		expect(spans.length).toBeGreaterThan(0);
		let text = pack_text;
		for (const { start, end } of spans.toSorted((a, b) => b.start - a.start))
			text = text.slice(0, start) + text.slice(end);
		const digest = createHash("sha256").update(`[codemem context]\n${text}`).digest("hex");
		digests.set(id, digest);
		await finish(id, { "X-Codemem-Omitted": omit(seen, kept) }, 2);
		const replay = await clone(id);
		digests.set(replay, digest);
		await finish(replay, {}, 2);
		const claimed = store.db
			.prepare(`SELECT attempt_id, json_extract(claim_json,'$.selected.id') AS memory
			FROM local_training_feedback WHERE claim_json IS NOT NULL ORDER BY attempt_id`)
			.all();
		expect(claimed).toEqual(
			rateable ? [id, replay].toSorted().map((attempt_id) => ({ attempt_id, memory: kept })) : [],
		);
	} finally {
		lifetime.abort();
	}
});

describe("finalizing a pack on the existing Viewer listener", () => {
	it("offers a check only on a fresh bound attempt requested by a capable client", async () => {
		const authority = {
			getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 38888 }),
		};
		const bind = vi.fn(() => vi.fn());
		const release = vi.fn();
		const app = packTransportRoutes(() => store, { authority, release, checkout: () => bind });
		const send = async (body: object, headers: Record<string, string> = {}) => {
			const result = await app.request("/api/pack", {
				method: "POST",
				headers,
				body: JSON.stringify(body),
			});
			expect(result.status).toBe(200);
			return result.headers.get("X-Codemem-Pack");
		};
		const prepare = { "X-Codemem-Pack": "prepare" };
		const request = payload();
		expect(await send(request, prepare)).toBe("check");
		expect(await send(request, prepare)).toBeNull();
		expect(await send(payload())).toBeNull();
		expect(await send(payload(), { ...prepare, Origin: "http://localhost" })).toBeNull();
		expect(await send({ ...payload(), automatic_context: undefined }, prepare)).toBeNull();
		expect(release).not.toHaveBeenCalled();
	});
	const digest = "a".repeat(64);
	const release = { session_id: sessionID, attempt_id: "attempt", ordinary_digest: digest };
	const headers = { "Content-Type": "application/json", "X-Codemem-Pack": "release" };
	function setup(address: string | undefined = "127.0.0.1") {
		const finish = vi.fn(() => "current setting");
		const authority = {
			getListenerAddress: () => ({ host: "127.0.0.1", port: 38888, address: address || undefined }),
		};
		const checkout = vi.fn(() => undefined);
		const app = packTransportRoutes(() => store, { authority, release: finish, checkout });
		const send = (fields: object = {}, extra: Record<string, string> = {}) =>
			app.request("/api/pack", {
				method: "POST",
				headers: { ...headers, ...extra },
				body: JSON.stringify({
					db_path: store.dbPath,
					identity_target: buildViewerIdentityTarget(),
					release,
					...fields,
				}),
			});
		return { finish, send, checkout };
	}
	it("passes the exact attempt to its owner without building another pack", async () => {
		const build = vi.spyOn(store, "buildMemoryPackWithTraceAsync");
		const { finish, send, checkout } = setup();
		const response = await send();
		expect(checkout).not.toHaveBeenCalled();
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toEqual({ pack_text: "current setting" });
		expect(finish).toHaveBeenCalledExactlyOnceWith(store, sessionID, "attempt", digest);
		finish.mockImplementationOnce(() => {
			throw new Error("withdrawn");
		});
		expect((await send()).status).toBe(204);
		expect(build).not.toHaveBeenCalled();
	});
	it("rejects missing binds, external listeners and browser calls", async () => {
		for (const address of ["", "0.0.0.0"]) {
			const { send, finish } = setup(address);
			expect((await send()).status).toBe(403);
			expect(finish).not.toHaveBeenCalled();
		}
		const { send, finish } = setup();
		expect((await send({}, { Origin: "http://localhost" })).status).toBe(403);
		expect((await send({}, { "Sec-Fetch-Site": "same-origin" })).status).toBe(403);
		expect((await send({}, { "Content-Type": "text/plain" })).status).toBe(403);
		expect(finish).not.toHaveBeenCalled();
	});
	it("requires current targets and a strict release body", async () => {
		const { send, finish } = setup();
		for (const fields of [
			{ identity_target: null },
			{ db_path: undefined },
			{ context: "another query" },
			{ release: { ...release, ordinary_digest: "bad" } },
		]) {
			expect((await send(fields)).status).toBe(400);
		}
		expect((await send({ db_path: "other.sqlite" })).status).toBe(409);
		vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
		expect((await send()).status).toBe(409);
		expect(finish).not.toHaveBeenCalled();
	});
});

describe("checkout evidence for traced packs", () => {
	it("freezes eligibility before parsing without consuming a late sample", async () => {
		const turns = fixture();
		const pending = pack(turns.snapshot);
		turns.prepare();
		await pending;
		expect(turns.read).not.toHaveBeenCalled();
		const id = randomUUID();
		await pack(turns.snapshot, payload(id));
		expect(turns.sample(sessionID, facts)).toBe(id);
		expect(turns.sample(sessionID, facts)).toBeUndefined();
	});

	it("requires the prepared session, store and checkout directory", async () => {
		const turns = fixture();
		turns.prepare();
		const foreign = new MemoryStore(":memory:");
		try {
			const bind = turns.snapshot();
			expect(
				bind?.(foreign, {
					sessionID,
					attemptId: randomUUID(),
					cwd: location.root,
					context: { source: "opencode", hostSessionId: sessionID },
				}),
			).toBeUndefined();
		} finally {
			foreign.close();
		}
		await pack(turns.snapshot, payload(randomUUID(), "another"));
		await pack(turns.snapshot, { ...payload(), cwd: "/checkout/other" });
		expect(turns.read).not.toHaveBeenCalled();
		const attemptId = randomUUID();
		await pack(turns.snapshot, { ...payload(attemptId), cwd: location.directory });
		expect(turns.bound).toHaveBeenCalledExactlyOnceWith({ sessionID, attemptId });
	});

	it("requires explicit matched targets and matching OpenCode metadata", async () => {
		const bind = vi.fn();
		const snapshot = () => bind;
		const body = payload();
		for (const overrides of [
			{ db_path: undefined },
			{ identity_target: null },
			{ automatic_context: undefined },
			{ automatic_context: { ...body.automatic_context, host_session_id: "another" } },
			{ automatic_context: { ...body.automatic_context, source: "other" } },
			{ attempt: { ...body.attempt, source: "other" } },
			{ attempt: null },
		]) {
			await pack(snapshot, { ...payload(), ...overrides });
		}
		expect((await post(snapshot, { ...body, db_path: "/foreign.sqlite" })).status).toBe(409);
		expect((await post(snapshot, { ...body, identity_target: {} })).status).toBe(409);
		expect(bind).not.toHaveBeenCalled();
	});

	it.each(["changed", "invalidated", "replaced", "cleared"] as const)(
		"rejects a turn %s after binding starts",
		async (scenario) => {
			const turns = fixture();
			turns.prepare();
			const snapshot: CheckoutSnapshot = () => {
				const bind = turns.snapshot();
				return (owner, request) => {
					const finish = bind?.(owner, request);
					const change = {
						changed: () => turns.read.mockReturnValue({ ...facts }),
						invalidated: () => turns.invalidate(sessionID),
						replaced: turns.prepare,
						cleared: turns.clear,
					};
					change[scenario]();
					return finish;
				};
			};
			await pack(snapshot);
			expect(turns.read).toHaveBeenCalledWith(sessionID);
			expect(turns.bound).not.toHaveBeenCalled();
			expect(turns.sample(sessionID, facts)).toBeUndefined();
		},
	);
});

describe("checkout binding after ledger insertion", () => {
	it("reports a comparison to the observer without returning the candidate", async () => {
		const ordinary = await pack();
		const attemptId = randomUUID();
		const evidence = { repositoryIdentity: "fixture/engine", version: "4.1.11" };
		const result = {
			sessionID,
			attemptId,
			baseline: { pack_text: ordinary.pack_text, item_ids: ordinary.item_ids },
			candidate: { pack_text: "Evaluation only", item_ids: [42] },
		};
		const compare = vi.fn(() => result);
		const begin = vi.spyOn(core, "beginCheckoutComparison").mockReturnValue(compare);
		try {
			const observer = vi.fn();
			const turns = checkoutAttempts(store, location, () => evidence, undefined, observer);
			turns.prepare(sessionID);
			turns.sample(sessionID, evidence);
			expect(await pack(turns.snapshot, payload(attemptId))).toEqual(ordinary);
			expect(begin).toHaveBeenCalledExactlyOnceWith(
				store,
				{ source: "opencode", hostSessionId: sessionID },
				attemptId,
				"shadow",
			);
			expect(compare).toHaveBeenCalledExactlyOnceWith(
				expect.any(Object),
				evidence,
				expect.any(Function),
			);
			expect(observer).toHaveBeenCalledExactlyOnceWith(result);
		} finally {
			begin.mockRestore();
		}
	});

	it.each(["attemptId", "sessionID"])("checks the inserted %s independently", async (key) => {
		const turns = fixture();
		turns.prepare();
		turns.prepare("other");
		const snapshot: CheckoutSnapshot = () => {
			const bind = turns.snapshot();
			return (owner, request) => bind?.(owner, { ...request, [key]: "other" });
		};
		await pack(snapshot);
		expect(turns.read).toHaveBeenCalledOnce();
		expect(turns.bound).not.toHaveBeenCalled();
	});

	it("keeps different sessions separate when their finishes run in reverse", async () => {
		const turns = fixture();
		turns.prepare();
		turns.prepare("second");
		const first = randomUUID();
		const second = randomUUID();
		const finishes: Array<() => void> = [];
		const snapshot: CheckoutSnapshot = () => {
			const bind = turns.snapshot();
			return (owner, request) => {
				const finish = bind?.(owner, request);
				return (result, artifacts) => {
					finishes.push(() => finish?.(result, artifacts));
				};
			};
		};
		await pack(snapshot, payload(first));
		await pack(snapshot, payload(second, "second"));
		for (const finish of finishes.reverse()) finish();
		expect(turns.sample(sessionID, facts)).toBe(first);
		expect(turns.sample("second", facts)).toBe(second);
	});

	it("claims only one attempt and rejects a ledger replay even on a new turn", async () => {
		const turns = fixture();
		const attemptId = randomUUID();
		const body = payload(attemptId);
		turns.prepare();
		await pack(turns.snapshot, body);
		await pack(turns.snapshot);
		expect(turns.sample(sessionID, facts)).toBe(attemptId);
		turns.prepare();
		const replay = await pack(turns.snapshot, body);
		expect(replay).not.toHaveProperty("ledger_outcome");
		expect(turns.sample(sessionID, facts)).toBeUndefined();
		turns.prepare();
		const conflict = await pack(turns.snapshot, { ...body, context: "different query" });
		expect(conflict.ledger_outcome).toMatchObject({ ok: false, reason: "idempotency_conflict" });
		expect(turns.bound).toHaveBeenCalledExactlyOnceWith({ sessionID, attemptId });
	});

	it.each(["snapshot", "bind", "finish", "async finish", "observer", "async observer"])(
		"delivers the ordinary response when the %s fails",
		async (stage) => {
			const ordinary = await pack();
			expect(ordinary.ledger_artifact_fingerprint).toEqual(expect.any(String));
			const turns = fixture();
			turns.prepare();
			const fail = vi.fn((): never => {
				throw new Error("optional callback failed");
			});
			const reject = async () => fail();
			if (stage === "observer") turns.bound.mockImplementation(fail);
			if (stage === "async observer") turns.bound.mockImplementation(reject);
			const snapshot: CheckoutSnapshot = () => {
				if (stage === "snapshot") return fail();
				if (stage === "bind") return fail;
				if (stage === "finish") return () => fail;
				if (stage === "async finish") return () => reject;
				return turns.snapshot();
			};
			expect(await pack(snapshot)).toEqual(ordinary);
			expect(fail).toHaveBeenCalledOnce();
		},
	);
});
