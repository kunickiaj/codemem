import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildViewerIdentityTarget,
	createLearningConfirmationMaintenance,
	createTurnHost,
	MemoryStore,
	reviewLearning,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "../../../core/src/learning-access.js";
import { beginLearningReview } from "../../../core/src/learning-review-repository.js";
import { ensureLocalIdentitySwitchSchema } from "../../../core/src/local-identity-switch.js";
import { recordForeignMemoryRevision } from "../../../core/src/memory-creation-provenance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../../core/src/project.js";
import { createApp } from "../index.js";

const repository = "fixture/review";
const origin = "http://127.0.0.1:7337";
const host = "127.0.0.1:7337";
const viewerAuthority = {
	getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 7337 }),
};
const now = "2026-01-01T00:00:00.000Z";
let store: MemoryStore;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	store = new MemoryStore(":memory:");
});
afterEach(() => {
	store.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function viewer(
	refreshRecall?: (owner: MemoryStore) => Promise<void>,
	turnHost?: ReturnType<typeof createTurnHost>,
	extraHeaders: Record<string, string> = {},
) {
	const app = createApp({
		turnHost,
		...(refreshRecall && { supervisedRecall: () => undefined, refreshRecall }),
		storeFactory: () => store,
		viewerAuthority,
		accountLink: viewerAuthority,
	});
	const session = await app.request(`${origin}/api/account/session`, { headers: { host } });
	const headers = {
		...extraHeaders,
		host,
		origin,
		"Content-Type": "application/json",
		"X-Codemem-Account-Csrf": (await session.json()).csrfToken,
	};
	return (operation: unknown, repositoryIdentity: string | null = repository) =>
		app.request(`${origin}/api/account/learning`, {
			method: "POST",
			headers,
			body: JSON.stringify(
				repositoryIdentity === null ? { operation } : { repositoryIdentity, operation },
			),
		});
}

async function trainingClient(turnHost: ReturnType<typeof createTurnHost>) {
	const post = await viewer(undefined, turnHost);
	const send = (operation: unknown) => post(operation, null);
	const read = async (operation: unknown) => {
		const response = await send(operation);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		return response.json();
	};
	return { send, read };
}

async function captureEmptyTurn(
	turnHost: ReturnType<typeof createTurnHost>,
	cwd: string,
	message = "msg_one",
) {
	const app = createApp({
		turnHost,
		storeFactory: () => store,
		viewerAuthority,
		accountLink: viewerAuthority,
	});
	const response = await app.request(`${origin}/api/pack`, {
		method: "POST",
		headers: { host, "Content-Type": "application/json", "X-Codemem-Message": message },
		body: JSON.stringify({
			cwd,
			context: "fixture",
			db_path: store.dbPath,
			identity_target: buildViewerIdentityTarget(),
			attempt: {
				attempt_id: crypto.randomUUID(),
				request_id: crypto.randomUUID(),
				source: "opencode",
				source_session_id: "ses_one",
			},
			automatic_context: { source: "opencode", host_session_id: "ses_one" },
		}),
	});
	expect(response.status).toBe(200);
}

async function rateMissing(
	{ read }: Awaited<ReturnType<typeof trainingClient>>,
	messageId = "msg_one",
) {
	const turn = { sessionId: "ses_one", messageId };
	const { targets } = await read({ ...turn, kind: "listTurn" });
	const { target } = targets[0];
	await read({ ...turn, kind: "rateTurn", target, version: 0, action: "missing" });
}

async function checkHistoryPages(
	host: ReturnType<typeof createTurnHost>,
	root: string,
	oldest: string,
	foreign: string,
) {
	const client = await trainingClient(host);
	const { send, read } = client;
	const history = { kind: "trainingHistory" };
	expect((await read(history)).attempts).toEqual([]);
	await rateMissing(client);
	for (let index = 0; index < 20; index++) {
		await captureEmptyTurn(host, root, `msg_extra_${index}`);
		await rateMissing(client, `msg_extra_${index}`);
	}
	const first = await read(history);
	expect(first.attempts).toHaveLength(20);
	const cursor = first.attempts[19];
	expect(first.next).toBe(cursor.anchor);
	const older = { ...history, before: first.next };
	const last = await read(older);
	expect(last.attempts).toEqual([expect.objectContaining({ anchor: oldest })]);
	expect(last.next).toBeNull();
	expect(JSON.stringify([first, last])).not.toContain(foreign);
	await read({
		kind: "eraseTraining",
		binding: first.binding,
		anchor: cursor.anchor,
		token: cursor.token,
	});
	expect((await send(older)).status).toBe(409);
	expect((await send({ ...history, before: foreign })).status).toBe(409);
	expect((await send({ kind: "eraseAllTraining", binding: "0".repeat(64) })).status).toBe(409);
	expect((await read(history)).attempts).toHaveLength(20);
	await read({ kind: "eraseAllTraining", binding: first.binding });
	expect((await read(history)).attempts).toEqual([]);
	// The earlier owner's hidden ratings go too, and new turns can still be rated.
	expect(store.db.prepare("SELECT count(*) FROM local_training_feedback").pluck().get()).toBe(0);
	await captureEmptyTurn(host, root, "msg_later");
	await rateMissing(client, "msg_later");
	expect((await read(history)).attempts).toHaveLength(1);
}

it("keeps the global switch but isolates turns and controls after a persisted owner change", async () => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "viewer-owner-"));
	const root = realpathSync(directory.path);
	execFileSync("git", ["init", "-q", root]);
	const lifetime = new AbortController();
	const host = createTurnHost(store, root, lifetime.signal);
	const { send, read } = await trainingClient(host);
	const initial = await read({ kind: "trainingPreferences" });
	const active = await read({ kind: "setTraining", enabled: true, binding: initial.binding });
	await vi.waitFor(() => expect(host.enabled(store)).toBe(true));
	await captureEmptyTurn(host, root);
	const turn = { kind: "listTurn", sessionId: "ses_one", messageId: "msg_one" };
	const { targets } = await read(turn);
	const change = {
		...turn,
		kind: "rateTurn",
		target: targets[0].target,
		version: 0,
		action: "missing",
	};
	await read(change);
	const history = await read({ kind: "trainingHistory" });
	expect(history.attempts).toHaveLength(1);
	store.onIdentityChanged(() => void host.refresh());
	store.db
		.prepare(`INSERT INTO actors(actor_id,display_name,is_local,status,created_at,updated_at)
	VALUES ('second-owner','Second owner',1,'active',?,?)`)
		.run(now, now);
	vi.stubEnv("CODEMEM_ACTOR_ID", "second-owner");
	expect(store.refreshPersistedLocalIdentity("second-owner")).toBe(true);
	expect(host.enabled(store)).toBe(false);
	await vi.waitFor(() => expect(host.enabled(store)).toBe(true));
	expect(await read({ kind: "trainingPreferences" })).toMatchObject({
		enabled: true,
		binding: expect.not.stringMatching(active.binding),
	});
	expect(
		(await send({ kind: "setTraining", enabled: false, binding: active.binding })).status,
	).toBe(409);
	expect(await read(turn)).toEqual({ targets: [] });
	expect((await read({ kind: "trainingHistory" })).attempts).toEqual([]);
	const { anchor, token } = history.attempts[0];
	expect(
		(await send({ kind: "eraseTraining", anchor, token, binding: history.binding })).status,
	).toBe(409);
	expect((await send({ ...change, version: 1, action: "undo" })).status).toBe(409);
	await captureEmptyTurn(host, root);
	const current = await read(turn);
	expect(current.targets).toHaveLength(1);
	expect(current.targets[0].target).not.toBe(change.target);
	expect(current.targets[0].rating).toBeNull();
	await checkHistoryPages(host, root, current.targets[0].target, anchor);
	lifetime.abort();
});

it("refreshes training without restart and isolates ratings by turn, version and owner", async () => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "viewer-training-"));
	const root = realpathSync(directory.path);
	execFileSync("git", ["init", "-q", root]);
	const lifetime = new AbortController();
	const host = createTurnHost(store, root, lifetime.signal);
	const { send, read } = await trainingClient(host);
	const second = await trainingClient(host);
	const initial = await read({ kind: "trainingPreferences" });
	expect(initial.enabled).toBe(false);
	const enable = { kind: "setTraining", enabled: true, binding: initial.binding };
	const active = await read(enable);
	expect((await send(enable)).status).toBe(409);
	await vi.waitFor(() => expect(host.enabled(store)).toBe(true));
	await captureEmptyTurn(host, root);
	const turn = { kind: "listTurn", sessionId: "ses_one", messageId: "msg_one" };
	const { targets } = await read(turn);
	expect(targets).toHaveLength(1);
	expect(targets[0]).toMatchObject({ version: 0, excerpt: null, rating: null });
	expect(targets[0]).not.toHaveProperty("empty");
	const diagnostics = await viewer(undefined, host, { "X-Codemem-Turn-Empty": "1" });
	expect(await (await diagnostics(turn, null)).json()).toEqual({
		targets: [{ ...targets[0], empty: true }],
	});
	const change = {
		...turn,
		kind: "rateTurn",
		target: targets[0].target,
		version: 0,
		action: "missing",
		correction: "private feedback",
	};
	for (const other of [{ sessionId: "ses_other" }, { messageId: "msg_other" }]) {
		expect(await read({ ...turn, ...other })).toEqual({ targets: [] });
		expect((await send({ ...change, ...other })).status).toBe(409);
	}
	expect(await read(change)).toEqual({ saved: true });
	expect((await second.send(change)).status).toBe(409);
	const listed = await second.read(turn);
	expect(listed.targets[0]).toMatchObject({ rating: "missing", version: 1 });
	expect(JSON.stringify(listed)).not.toContain("private feedback");
	expect((await read({ kind: "preferences" })).adaptive.enabled).toBe(false);
	const off = await read({ kind: "setTraining", enabled: false, binding: active.binding });
	expect((await send({ ...change, version: 1 })).status).toBe(409);
	await read({ ...enable, binding: off.binding });
	await vi.waitFor(() => expect(host.enabled(store)).toBe(true));
	expect(await read(turn)).toEqual({ targets: [] });
	expect((await send({ ...change, version: 1 })).status).toBe(409);
	vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
	expect((await send(turn)).status).toBe(409);
	lifetime.abort();
});

it("undoes across clients and erases retained feedback without reopening controls or deleting the ledger", async () => {
	using directory = mkdtempDisposableSync(join(tmpdir(), "viewer-history-"));
	const root = realpathSync(directory.path);
	execFileSync("git", ["init", "-q", root]);
	const lifetime = new AbortController();
	const host = createTurnHost(store, root, lifetime.signal);
	const { read, send } = await trainingClient(host);
	const native = await trainingClient(host);
	const history = { kind: "trainingHistory" };
	const initial = await read(history);
	const { binding } = await read({ kind: "setTraining", enabled: true, binding: initial.binding });
	await vi.waitFor(() => expect(host.enabled(store)).toBe(true));
	await captureEmptyTurn(host, root);
	const turn = { sessionId: "ses_one", messageId: "msg_one" };
	const list = () => native.read({ ...turn, kind: "listTurn" });
	const target = (await list()).targets[0].target;
	const change = {
		...turn,
		kind: "rateTurn",
		target,
		action: "missing",
		correction: "private feedback",
	};
	await native.read({ ...change, version: 0 });
	const page = await read(history);
	expect(JSON.stringify(page)).not.toMatch(/private feedback|ses_one|msg_one|claim_json/);
	const { anchor, token, ratings } = page.attempts[0];
	expect(ratings).toEqual([{ target, rating: "missing" }]);
	const undo = { kind: "undoTraining", binding, anchor, token, target };
	await read(undo);
	expect((await list()).targets[0]).toMatchObject({ rating: null, version: 2 });
	await native.read({ ...change, version: 2 });
	expect((await send(undo)).status).toBe(409);
	expect((await send({ kind: "eraseTraining", binding, anchor, token })).status).toBe(409);
	await read({ kind: "setTraining", enabled: false, binding });
	const retained = await read(history);
	expect(retained.attempts[0].active).toBe(false);
	const updated = { binding: retained.binding, anchor, token: retained.attempts[0].token };
	expect((await send({ ...undo, ...updated })).status).toBe(409);
	expect((await send({ ...history, owner: "other" })).status).toBe(400);
	store.db.pragma("foreign_keys=OFF");
	store.db.exec("UPDATE retrieval_attempts SET retention_pinned=1");
	await read({ kind: "eraseTraining", ...updated });
	expect((await read(history)).attempts).toEqual([]);
	expect(store.db.prepare("SELECT * FROM local_training_feedback").all()).toEqual([]);
	expect(store.db.prepare("SELECT count(*) FROM retrieval_attempts").pluck().get()).toBe(1);
	lifetime.abort();
});

it("accepts only explicit comparison ratings and hides unavailable proposals", async () => {
	const post = await viewer();
	const rate = {
		kind: "rateComparison",
		id: "a".repeat(64),
		token: "b".repeat(64),
		rating: "unsure",
	};
	expect((await post(rate)).status).toBe(409);
	expect((await post({ ...rate, rating: "approve" })).status).toBe(400);
	expect((await post({ ...rate, owner: "supplied" })).status).toBe(400);
	expect((await post(rate, null)).status).toBe(400);
});

it("binds new comparison consent to the displayed subscription and rejects a stale provider", async () => {
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
	vi.stubEnv("CODEMEM_CLAUDE_COMMAND", "claude");
	vi.stubEnv("CODEMEM_CODEX_COMMAND", "codex");
	const post = await viewer();
	const read = async () => (await (await post({ kind: "preferences" }, null)).json()).adaptive;
	const initial = await read();
	expect(initial.subscription).toMatchObject({ provider: "claude", model: "claude-haiku-5-5" });
	const enable = {
		kind: "setAdaptive",
		enabled: true,
		binding: initial.binding,
		consent: initial.subscription.consent,
	};
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "codex_sidecar");
	expect((await post(enable, null)).status).toBe(409);
	const current = await read();
	expect(current.enabled).toBe(false);
	expect(current.subscription).toMatchObject({ provider: "codex", model: "gpt-6-luna" });
	expect(
		(
			await post(
				{ ...enable, binding: current.binding, consent: current.subscription.consent },
				null,
			)
		).status,
	).toBe(200);
	const active = await read();
	expect(active.subscription.provider).toBe("codex");
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
	expect(await read()).toMatchObject({ enabled: true, comparisonPaused: true });
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "codex_sidecar");
	expect(await read()).toMatchObject({ enabled: true, comparisonPaused: true });
	expect((await read()).subscription).toBeUndefined();
	expect(
		(await post({ kind: "setAdaptive", enabled: false, binding: active.binding }, null)).status,
	).toBe(200);
	expect(store.db.prepare("SELECT * FROM local_learning_discovery").get()).toBeUndefined();
	expect((await post(enable, null)).status).toBe(409);
	const fresh = await read();
	expect(fresh.comparisonPaused).toBeUndefined();
	expect(
		(await post({ ...enable, binding: fresh.binding, consent: fresh.subscription.consent }, null))
			.status,
	).toBe(200);
	expect((await read()).subscription.provider).toBe("codex");
	expect((await read()).comparisonPaused).toBeUndefined();
});

async function correctionViewer(refreshRecall?: (owner: MemoryStore) => Promise<void>) {
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
	vi.stubEnv("CODEMEM_CLAUDE_COMMAND", "claude");
	const post = await viewer(refreshRecall);
	const read = async () => (await (await post({ kind: "preferences" }, null)).json()).adaptive;
	const enable = async () => {
		const { binding, subscription } = await read();
		const response = await post(
			{ kind: "setAdaptive", enabled: true, binding, consent: subscription.consent },
			null,
		);
		expect(response.status).toBe(200);
		return (await response.json()).adaptive;
	};
	const active = await enable();
	expect(active.corrections).toMatchObject({ enabled: false, reviewed: false });
	const allow = { kind: "setCorrections", binding: active.corrections.binding, enabled: true };
	return { post, read, enable, active, allow };
}

it("refreshes the owning Viewer only for committed correction changes", async () => {
	const refresh = vi.fn(async (_owner: MemoryStore) => {});
	const { post, read, allow } = await correctionViewer(refresh);
	refresh.mockClear();
	expect((await post(allow, null)).status).toBe(200);
	const { corrections } = await read();
	expect((await post(allow, null)).status).toBe(409);
	expect(refresh).toHaveBeenCalledExactlyOnceWith(store);
	refresh.mockClear();
	expect(
		(await post({ ...allow, enabled: false, binding: corrections.binding }, null)).status,
	).toBe(200);
	expect(refresh).toHaveBeenCalledExactlyOnceWith(store);
});

it("requires separate correction permission and rejects replay without resetting discovery", async () => {
	const { post, read, enable, active, allow } = await correctionViewer();
	expect((await post(allow)).status).toBe(400);
	expect((await post({ ...allow, binding: active.binding }, null)).status).toBe(409);
	expect((await post(allow, null)).status).toBe(200);
	const saved = await read();
	expect(saved.binding).toBe(active.binding);
	expect(saved.corrections).toMatchObject({ enabled: true, reviewed: true });
	expect((await post(allow, null)).status).toBe(409);
	const off = { ...allow, binding: saved.corrections.binding, enabled: false };
	expect((await post(off, null)).status).toBe(200);
	const disabled = await read();
	expect(disabled.corrections).toMatchObject({ enabled: false, reviewed: true });
	expect((await post(allow, null)).status).toBe(409);
	expect((await post({ ...allow, binding: disabled.corrections.binding }, null)).status).toBe(200);
	expect(
		(await post({ kind: "setAdaptive", enabled: false, binding: saved.binding }, null)).status,
	).toBe(200);
	expect((await read()).corrections).toBeUndefined();
	expect((await enable()).corrections).toMatchObject({ enabled: false, reviewed: false });
	expect((await post(off, null)).status).toBe(409);
});

it.each(["provider", "identity"])(
	"withdraws correction permission across a %s round trip",
	async (mode) => {
		const { post, read, allow } = await correctionViewer();
		expect((await post(allow, null)).status).toBe(200);
		const original = store.actorId;
		const switchActor = (actor: string, generation: number) => {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(`INSERT INTO local_identity_generation(id,actor_id,generation,updated_at)
			VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,generation=excluded.generation`)
				.run(actor, generation, now);
			store.actorId = actor;
			vi.stubEnv("CODEMEM_ACTOR_ID", actor);
		};
		if (mode === "identity") switchActor("different-owner", 1);
		else vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "api_http");
		expect((await read()).corrections).toBeUndefined();
		if (mode === "identity") switchActor(original, 2);
		else vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
		expect((await read()).corrections).toBeUndefined();
		expect((await post(allow, null)).status).toBe(409);
		expect(
			store.db.prepare("SELECT correction_grant FROM local_learning_discovery").pluck().get(),
		).toBeNull();
	},
);

it.each(["{", "", "[]", null])(
	"withdraws comparison permission on invalid config %j",
	async (bad) => {
		const dir = mkdtempSync(join(tmpdir(), "learning-config-"));
		try {
			const file = join(dir, "config.json");
			writeFileSync(file, "{}");
			vi.stubEnv("CODEMEM_CONFIG", file);
			vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "codex_sidecar");
			vi.stubEnv("CODEMEM_CODEX_COMMAND", "codex");
			const post = await viewer();
			const read = async () => (await (await post({ kind: "preferences" }, null)).json()).adaptive;
			const { binding, subscription } = await read();
			const enable = { kind: "setAdaptive", enabled: true, binding, consent: subscription.consent };
			const invalidate = () => {
				if (bad === null) vi.stubEnv("CODEMEM_CONFIG", join(dir, "missing.json"));
				else writeFileSync(file, bad);
			};
			invalidate();
			expect((await read()).subscription).toBeUndefined();
			expect((await post(enable, null)).status).toBe(409);
			vi.stubEnv("CODEMEM_CONFIG", file);
			writeFileSync(file, "{}");
			expect((await post(enable, null)).status).toBe(200);
			expect((await read()).subscription.provider).toBe("codex");
			invalidate();
			expect((await read()).subscription).toBeUndefined();
			vi.stubEnv("CODEMEM_CONFIG", file);
			writeFileSync(file, "{}");
			expect((await read()).subscription).toBeUndefined();
			expect((await read()).comparisonPaused).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("keeps old clients, custom commands and non-subscription runtimes local", async () => {
	const post = await viewer();
	const read = async () => (await (await post({ kind: "preferences" }, null)).json()).adaptive;
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "api_http");
	expect((await read()).subscription).toBeUndefined();
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
	vi.stubEnv("CODEMEM_CLAUDE_COMMAND", "claude --custom");
	expect((await read()).subscription).toBeUndefined();
	vi.stubEnv("CODEMEM_CLAUDE_COMMAND", "claude");
	const current = await read();
	expect(current.subscription.provider).toBe("claude");
	expect(
		(await post({ kind: "setAdaptive", enabled: true, binding: current.binding }, null)).status,
	).toBe(200);
	expect((await read()).subscription).toBeUndefined();
	expect((await read()).comparisonPaused).toBeUndefined();
	expect(
		store.db.prepare("SELECT comparison_grant FROM local_learning_discovery").pluck().get(),
	).toBeNull();
});

it("keeps a saved preference when preparation fails and skips preparation for stale writes", async () => {
	const refresh = vi.fn().mockRejectedValue(new Error("Unavailable checkout"));
	const post = await viewer(refresh);
	const read = async () => (await post({ kind: "preferences" }, null)).json();
	const { adaptive } = await read();
	const enable = { kind: "setAdaptive", enabled: true, binding: adaptive.binding };
	expect((await post(enable, null)).status).toBe(200);
	expect((await read()).adaptive.enabled).toBe(true);
	expect((await post(enable, null)).status).toBe(409);
	expect(refresh).toHaveBeenCalledExactlyOnceWith(store);
});

it("edits the global comparison limit independently of consent and rejects stale updates", async () => {
	const post = await viewer();
	const initial = await (await post({ kind: "preferences" }, null)).json();
	expect(initial.budget).toMatchObject({ limit: 50, attempts: 0 });
	const change = { kind: "setComparisonLimit", binding: initial.budget.binding, limit: 12 };
	for (const limit of [-1, 0.5, 10001, "20"])
		expect((await post({ ...change, limit }, null)).status).toBe(400);
	expect((await post(change)).status).toBe(400);
	const saved = await (await post(change, null)).json();
	expect(saved.budget).toMatchObject({ limit: 12, attempts: 0 });
	expect(saved.adaptive).toEqual(initial.adaptive);
	expect((await post({ ...change, limit: 99 }, null)).status).toBe(409);
	expect((await (await post({ kind: "preferences" }, null)).json()).budget).toEqual(saved.budget);
});

it("sets adaptive learning without a project and rejects stale toggles across off/on cycles", async () => {
	const post = await viewer();
	const read = async () => (await post({ kind: "preferences" }, null)).json();
	const initial = await read();
	const enable = { kind: "setAdaptive", enabled: true, binding: initial.adaptive.binding };
	expect((await post(enable)).status).toBe(400);
	expect((await post(enable, null)).status).toBe(200);
	const current = await read();
	expect(current.adaptive.enabled).toBe(true);
	expect(current.enabledChannels).toEqual([]);
	store.db.exec(`UPDATE local_learning_discovery SET after_id=42 WHERE id=1;
		INSERT INTO local_learning_pending(memory_id,revision,owner_stamp) VALUES(42,2,'fixture')`);
	expect((await post({ ...enable, binding: current.adaptive.binding }, null)).status).toBe(409);
	expect((await read()).adaptive).toEqual(current.adaptive);
	expect(store.db.prepare("SELECT after_id FROM local_learning_discovery").pluck().get()).toBe(42);
	expect(store.db.prepare("SELECT memory_id FROM local_learning_pending").pluck().all()).toEqual([
		42,
	]);
	expect(
		(await post({ ...enable, enabled: false, binding: current.adaptive.binding }, null)).status,
	).toBe(200);
	expect((await post(enable, null)).status).toBe(409);
	expect((await read()).adaptive.enabled).toBe(false);
});

it("keeps delivery preferences muted by default and does not reserve or deliver anything", async () => {
	const post = await viewer();
	const preferences = { kind: "preferences" };
	const initial = await (await post(preferences, null)).json();
	expect(initial).toEqual({
		adaptive: { enabled: false, binding: expect.stringMatching(/^[a-f0-9]{64}$/) },
		budget: {
			attempts: 0,
			limit: 50,
			clockPaused: false,
			binding: expect.stringMatching(/^[a-f0-9]{64}$/),
		},
		ownerBinding: expect.stringMatching(/^[a-f0-9]{64}$/),
		noticeOwner: expect.stringMatching(/^[a-f0-9]{64}$/),
		enabledChannels: [],
	});
	for (const channel of ["question", "notice", "digest"]) {
		const enabled = {
			kind: "setPreference",
			channel,
			enabled: true,
			ownerBinding: initial.ownerBinding,
		};
		expect(await (await post(enabled, null)).json()).toEqual({
			...initial,
			enabledChannels: [channel],
		});
		expect(await (await post(preferences, null)).json()).toEqual({
			...initial,
			enabledChannels: [channel],
		});
		expect(await (await post({ ...enabled, enabled: false }, null)).json()).toEqual(initial);
	}
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_delivery_slots").pluck().get(),
	).toBe(0);
});

it("rejects delayed writes for another owner and across an owner round trip", async () => {
	const post = await viewer();
	const preferences = { kind: "preferences" };
	const before = await (await post(preferences, null)).json();
	const set = {
		kind: "setPreference",
		channel: "notice",
		enabled: true,
		ownerBinding: before.ownerBinding,
	};
	expect((await post(set, null)).status).toBe(200);
	const original = store.actorId;
	ensureLocalIdentitySwitchSchema(store.db);
	const switchOwner = (actor: string, generation: number) => {
		store.db
			.prepare(`INSERT INTO local_identity_generation (id, actor_id, generation, updated_at)
			VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET actor_id = excluded.actor_id, generation = excluded.generation`)
			.run(actor, generation, now);
		store.actorId = actor;
		vi.stubEnv("CODEMEM_ACTOR_ID", actor);
	};
	switchOwner("fixture-next-owner", 1);
	const other = await (await post(preferences, null)).json();
	expect(other.enabledChannels).toEqual([]);
	expect(other.noticeOwner).not.toBe(before.noticeOwner);
	expect((await post(set, null)).status).toBe(409);
	expect(await (await post(preferences, null)).json()).toMatchObject({ enabledChannels: [] });
	switchOwner(original, 2);
	expect(
		(await post({ kind: "setAdaptive", binding: before.adaptive.binding, enabled: true }, null))
			.status,
	).toBe(409);
	expect((await post({ ...set, enabled: false }, null)).status).toBe(409);
	const restored = await (await post(preferences, null)).json();
	expect(restored.ownerBinding).not.toBe(before.ownerBinding);
	expect(restored.noticeOwner).toBe(before.noticeOwner);
	expect((await post({ ...set, ownerBinding: restored.noticeOwner }, null)).status).toBe(409);
	expect(restored.enabledChannels).toEqual(["notice"]);
});

function ordinaryMemory(title: string, text = "Use the project wrapper.") {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'fixture', ?)")
		.run(now, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }));
	const id = store.remember(
		Number(session.lastInsertRowid),
		"decision",
		title,
		`${text} Unrelated private text`,
		0.9,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
	return { id, text };
}

function sourceDraft(suffix = "") {
	const { id } = ordinaryMemory(
		`Original request${suffix}`,
		`Private prefix${suffix}.\r\nUse\r\nthe wrapper.`,
	);
	return {
		kind: "previewSource",
		memoryId: id,
		sourceKind: "explicit_request",
		excerpt: "Use\nthe wrapper.",
		conditions: { taskKey: "test", tool: "runner", toolVersion: "2" },
		validUntil: "2026-01-02T00:00:00.000Z",
	};
}

it("binds a new source act to the unique stored passage and keeps approval separate", async () => {
	const post = await viewer();
	const draft = sourceDraft();
	const result = await (await post(draft)).json();
	expect(result).toMatchObject({
		start: 17,
		end: 34,
		excerpt: "Use\r\nthe wrapper.",
		memoryId: draft.memoryId,
		validFrom: now,
	});
	expect(JSON.stringify(result)).not.toContain("Private");
	const { memoryRev, validFrom, requestKey, previewToken } = result;
	const confirm = {
		...draft,
		kind: "confirmSource",
		memoryRev,
		validFrom,
		requestKey,
		previewToken,
	};
	expect((await post({ ...confirm, rootInteractionId: "made-up" })).status).toBe(400);
	expect((await post({ ...confirm, sourceKind: "correction" })).status).toBe(409);
	expect(
		(await post({ ...confirm, conditions: { ...draft.conditions, toolVersion: "1" } })).status,
	).toBe(409);
	expect((await post(confirm, "fixture/other")).status).toBe(409);
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_confirmations").pluck().get(),
	).toBe(0);
	expect(await (await post(confirm)).json()).toEqual({
		memoryId: draft.memoryId,
		memoryRev,
		confirmed: true,
	});
	expect((await post(confirm)).status).toBe(200);
	expect(
		(await post({ ...confirm, requestKey: "514c25df-a591-4a80-a11d-e4c4b28a729b" })).status,
	).toBe(409);
	expect((await post({ ...confirm, sourceKind: "correction" })).status).toBe(409);
	expect((await post(draft)).status).toBe(409);
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_confirmations").pluck().get(),
	).toBe(1);
	expect(await (await post({ kind: "list" })).json()).toEqual({ items: [], next: null });
});

async function standingFixture() {
	const post = await viewer();
	const draft = sourceDraft();
	const { memoryId } = draft;
	const inspect = { kind: "previewStanding", memoryId };
	const toggle = async (enabled: boolean) => {
		const { adaptive } = await (await post({ kind: "preferences" }, null)).json();
		expect(
			(await post({ kind: "setAdaptive", binding: adaptive.binding, enabled }, null)).status,
		).toBe(200);
	};
	await toggle(true);
	expect((await post(inspect)).status).toBe(409);
	const { memoryRev, validFrom, requestKey, previewToken } = await (await post(draft)).json();
	expect(
		(
			await post({
				...draft,
				kind: "confirmSource",
				memoryRev,
				validFrom,
				requestKey,
				previewToken,
			})
		).status,
	).toBe(200);
	const preview = await (await post(inspect)).json();
	const grant = {
		kind: "confirmStanding",
		memoryId,
		action: "standing_project",
		previewToken: preview.previewToken,
	};
	return { post, inspect, toggle, preview, grant, draft };
}

it("lists only eligible confirmed excerpts under the current adaptive binding without saving", async () => {
	const { post, inspect, preview, toggle } = await standingFixture();
	const { adaptive } = await (await post({ kind: "preferences" }, null)).json();
	const list = { kind: "listStanding", binding: adaptive.binding };
	const { excerpt, action, previewToken } = preview;
	expect(await (await post(list)).json()).toEqual({
		items: [{ memoryId: inspect.memoryId, excerpt, action, previewToken }],
		next: null,
	});
	expect((await post({ ...list, memoryId: inspect.memoryId })).status).toBe(400);
	expect((await post({ ...list, after: ["bad", 0] })).status).toBe(400);
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_standing_intent").pluck().get(),
	).toBe(0);
	await toggle(false);
	expect((await post(list)).status).toBe(409);
	await toggle(true);
	expect((await post(list)).status).toBe(409);
});

it("paginates eligible passages and rejects a continuation after the selected evidence changes", async () => {
	const { post, grant } = await standingFixture();
	const { adaptive } = await (await post({ kind: "preferences" }, null)).json();
	const list = { kind: "listStanding", binding: adaptive.binding };
	const ids = [grant.memoryId];
	for (let i = 1; i < 14; i++) {
		const draft = sourceDraft(` ${i}`);
		expect(ids).not.toContain(draft.memoryId);
		const response = await post(draft);
		expect(response.status).toBe(200);
		const { memoryRev, validFrom, requestKey, previewToken } = await response.json();
		expect(
			(
				await post({
					...draft,
					kind: "confirmSource",
					memoryRev,
					validFrom,
					requestKey,
					previewToken,
				})
			).status,
		).toBe(200);
		ids.push(draft.memoryId);
	}
	const hide = store.db.prepare(
		"UPDATE memory_items SET narrative='Additional context' WHERE id=?",
	);
	hide.run(ids[1]);
	const prepare = vi.spyOn(store.db, "prepare");
	let firstPage: Response;
	try {
		firstPage = await post(list);
		// Re-sorting all receipts for each passage stalls other Viewer requests.
		const scans = prepare.mock.calls.filter(([sql]) => sql.includes("ORDER BY m.updated_at, m.id"));
		expect(scans).toHaveLength(1);
	} finally {
		prepare.mockRestore();
	}
	const { items, next } = await firstPage.json();
	expect(items.map((item: { memoryId: number }) => item.memoryId)).toEqual(
		ids.filter((_, i) => i !== 1).slice(0, 12),
	);
	expect(next).toEqual([items[11].previewToken, items[11].memoryId]);
	const more = { ...list, after: next };
	expect(await (await post(more)).json()).toEqual({
		items: [expect.objectContaining({ memoryId: ids[13] })],
		next: null,
	});
	hide.run(next[1]);
	expect((await post(more)).status).toBe(409);
	expect((await (await post(list)).json()).next).toBeNull();
});

it("rejects invalid standing requests before saving a decision", async () => {
	const { post, inspect, grant } = await standingFixture();
	for (const operation of [
		{ ...inspect, memoryId: 0 },
		{ ...inspect, eventId: "forged" },
		{ ...grant, ownerStamp: "forged" },
		{ ...grant, action: "approve" },
		{ ...grant, previewToken: "invalid" },
		{ ...grant, previewToken: undefined },
	]) {
		const response = await post(operation);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_learning_request" });
	}
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_standing_intent").pluck().get(),
	).toBe(0);
});

it("binds the standing decision to the full local preview and requires a fresh withdrawal", async () => {
	const { post, inspect, grant, preview } = await standingFixture();
	expect(preview).toMatchObject({
		action: "standing_project",
		body: "Private prefix.\r\nUse\r\nthe wrapper. Unrelated private text",
		excerpt: "Use\r\nthe wrapper.",
		start: 17,
		end: 34,
		scope: { projectKey: repository, taskKey: "test" },
	});
	expect(Object.keys(preview).sort()).toEqual([
		"action",
		"body",
		"end",
		"excerpt",
		"field",
		"memoryId",
		"memoryRev",
		"origin",
		"previewToken",
		"scope",
		"start",
	]);
	expect((await post({ ...grant, action: "withdraw" })).status).toBe(409);
	expect((await post(grant, "fixture/other")).status).toBe(409);
	expect((await post({ ...grant, previewToken: "0".repeat(64) })).status).toBe(409);
	expect(await (await post(grant)).json()).toEqual({
		saved: true,
		action: grant.action,
		memoryId: grant.memoryId,
	});
	expect((await post(grant)).status).toBe(409);
	const { action, previewToken } = await (await post(inspect)).json();
	expect(action).toBe("withdraw");
	const withdraw = { ...grant, action, previewToken };
	expect((await post(withdraw)).status).toBe(200);
	expect((await post(grant)).status).toBe(409);
	const fresh = await (await post(inspect)).json();
	expect((await post({ ...grant, previewToken: fresh.previewToken })).status).toBe(200);
	expect((await post(withdraw)).status).toBe(409);
	expect(
		store.db.prepare("SELECT generation FROM project_learning_standing_intent").pluck().get(),
	).toBe(3);
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_review_proposals").pluck().get(),
	).toBe(0);
});

it.each(["owner", "expired", "source", "narrative", "off/on"])(
	"rejects a stale standing decision after %s",
	async (reason) => {
		const { post, inspect, toggle, grant, draft } = await standingFixture();
		if (reason === "owner") {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run(store.actorId, now);
		}
		if (reason === "source")
			store.db.prepare("UPDATE memory_items SET title='Changed' WHERE id=?").run(grant.memoryId);
		if (reason === "narrative") {
			store.db
				.prepare("UPDATE memory_items SET narrative='Additional context' WHERE id=?")
				.run(grant.memoryId);
			expect((await post(inspect)).status).toBe(409);
		}
		if (reason === "expired") vi.setSystemTime(new Date(draft.validUntil));
		if (reason === "off/on") {
			await toggle(false);
			expect((await post(inspect)).status).toBe(409);
			expect((await post(grant)).status).toBe(409);
			await toggle(true);
			expect((await post(inspect)).status).toBe(200);
		}
		expect((await post(grant)).status).toBe(409);
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_standing_intent").pluck().get(),
		).toBe(0);
	},
);

it.each(["owner", "expired", "restored"])("rejects a stale source preview: %s", async (reason) => {
	const post = await viewer();
	const draft = sourceDraft();
	const { memoryRev, validFrom, requestKey, previewToken } = await (await post(draft)).json();
	if (reason === "owner") {
		ensureLocalIdentitySwitchSchema(store.db);
		store.db
			.prepare(
				"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES (1,?,2,?)",
			)
			.run(store.actorId, now);
	}
	if (reason === "expired") vi.setSystemTime(new Date(draft.validUntil));
	if (reason === "restored") {
		const edit = store.db.prepare("UPDATE memory_items SET title=? WHERE id=?");
		edit.run("Different title", draft.memoryId);
		edit.run("Original request", draft.memoryId);
	}
	expect(
		(
			await post({
				...draft,
				kind: "confirmSource",
				memoryRev,
				validFrom,
				requestKey,
				previewToken,
			})
		).status,
	).toBe(409);
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_confirmations").pluck().get(),
	).toBe(0);
});

it("preserves undo when a passage correction is saved between source preview and confirmation", async () => {
	const post = await viewer();
	const draft = sourceDraft();
	const { memoryRev, validFrom, requestKey, previewToken } = await (await post(draft)).json();
	const passage = {
		kind: "previewPassage",
		memoryId: draft.memoryId,
		conditions: draft.conditions,
		change: { action: "suppress", remove: "Private prefix.\nUse\nthe wrapper." },
	};
	const { token } = await (await post(passage)).json();
	expect(
		(await post({ ...passage, kind: "confirmPassage", memoryRev, previewToken: token })).status,
	).toBe(200);
	expect(
		(
			await post({
				...draft,
				kind: "confirmSource",
				memoryRev,
				validFrom,
				requestKey,
				previewToken,
			})
		).status,
	).toBe(409);
	expect((await post(draft)).status).toBe(409);
	const undo = { ...passage, change: { action: "undo" } };
	const restore = await (await post(undo)).json();
	expect(
		(await post({ ...undo, kind: "confirmPassage", memoryRev, previewToken: restore.token }))
			.status,
	).toBe(200);
	expect((await post(draft)).status).toBe(200);
});

it("rejects ambiguous or absent source passages", async () => {
	const post = await viewer();
	const draft = sourceDraft();
	const { id } = ordinaryMemory("Duplicate", "Repeat. Repeat.");
	for (const excerpt of ["Repeat.", "Missing."]) {
		expect((await post({ ...draft, memoryId: id, excerpt })).status).toBe(409);
	}
});

function passage(prefix?: string) {
	const { id, text } = ordinaryMemory("Passage", prefix);
	return {
		kind: "previewPassage",
		memoryId: id,
		conditions: { taskKey: "build", tool: "wrapper", toolVersion: "2" },
		change: { action: "suppress", remove: text },
	};
}

it.each([
	["multibyte", "界".repeat(4096)],
	["mixed line endings", "First\r\nSecond\nThird\rLast"],
])("preserves the exact stored split for %s through confirmation and undo", async (_, prefix) => {
	const post = await viewer();
	const draft = passage(prefix);
	draft.change.remove = prefix.replace(/\r\n?/g, "\n");
	const response = await post(draft);
	expect(response.status).toBe(200);
	const preview = await response.json();
	expect(preview.remove).toBe(prefix);
	expect(preview.retain).toBe("Unrelated private text");
	const save = {
		...draft,
		kind: "confirmPassage",
		memoryRev: preview.memoryRev,
		previewToken: preview.token,
	};
	expect((await post(save)).status).toBe(200);
	const change = { action: "undo" };
	const restore = await (await post({ ...draft, change })).json();
	expect(restore.remove).toBe(prefix);
	expect(restore.retain).toBe(preview.retain);
	expect((await post({ ...save, change, previewToken: restore.token })).status).toBe(200);
});

it("previews and undoes a trailing correction with original line endings", async () => {
	const post = await viewer();
	const draft = passage();
	const retain = "Keep\r\nthis.";
	const remove = "Omit\r\nthat.";
	store.db
		.prepare("UPDATE memory_items SET body_text=? WHERE id=?")
		.run(`${retain} ${remove}`, draft.memoryId);
	const change = { action: "suppress", position: "trailing", remove: "Omit\nthat." };
	const preview = await (await post({ ...draft, change })).json();
	expect(preview).toMatchObject({ position: "trailing", remove, retain });
	const save = {
		...draft,
		kind: "confirmPassage",
		memoryRev: preview.memoryRev,
		previewToken: preview.token,
	};
	expect((await post({ ...save, change })).status).toBe(200);
	const undo = { action: "undo", position: "trailing" };
	expect((await post({ ...draft, change: { action: "undo" } })).ok).toBe(false);
	const restore = await (await post({ ...draft, change: undo })).json();
	expect(restore).toMatchObject({ position: "trailing", remove, retain });
	expect((await post({ ...save, change: undo, previewToken: restore.token })).status).toBe(200);
});

it("requires separate confirmation for a correction and its undo across Viewer restarts", async () => {
	const directory = mkdtempSync(join(tmpdir(), "viewer-passage-"));
	const reopen = async () => {
		store.close();
		store = new MemoryStore(join(directory, "fixture.sqlite"), {
			keysDir: join(directory, "keys"),
		});
		return viewer();
	};
	try {
		const post = await reopen();
		const draft = passage();
		const undo = { ...draft, change: { action: "undo" } };
		const preview = await (await post(draft)).json();
		expect(preview).toMatchObject({
			repositoryIdentity: repository,
			conditions: draft.conditions,
			remove: draft.change.remove,
			retain: "Unrelated private text",
			title: "Passage",
		});
		expect((await post(undo)).status).toBe(409);
		const confirm = {
			...draft,
			kind: "confirmPassage",
			memoryRev: preview.memoryRev,
			previewToken: preview.token,
		};
		expect((await post({ ...confirm, memoryRev: preview.memoryRev + 1 })).status).toBe(409);
		expect(
			(await post({ ...confirm, conditions: { ...draft.conditions, toolVersion: "1" } })).status,
		).toBe(409);
		expect((await post(confirm)).status).toBe(200);
		const next = await reopen();
		const restore = await (await next(undo)).json();
		expect(restore).toMatchObject({
			action: "undo",
			remove: preview.remove,
			retain: preview.retain,
		});
		const withdraw = { ...confirm, change: undo.change };
		expect((await next(withdraw)).status).toBe(409);
		expect((await next({ ...withdraw, previewToken: restore.token })).status).toBe(200);
		const last = await reopen();
		expect((await last(undo)).status).toBe(409);
		expect((await last(confirm)).status).toBe(409);
		expect((await last(draft)).status).toBe(200);
		expect(store.get(draft.memoryId)?.body_text).toBe(`${preview.remove} ${preview.retain}`);
	} finally {
		store.close();
		store = new MemoryStore(":memory:");
		rmSync(directory, { recursive: true, force: true });
	}
});

it("rejects stale or inaccessible passages without returning their contents", async () => {
	const post = await viewer();
	const draft = passage();
	expect((await post(draft, "other")).status).toBe(409);
	expect((await post({ ...draft, conditions: { tool: "wrapper" } })).status).toBe(400);
	const preview = await (await post(draft)).json();
	const save = {
		...draft,
		kind: "confirmPassage",
		memoryRev: preview.memoryRev,
		previewToken: preview.token,
	};
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(
			"INSERT OR REPLACE INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,?,?)",
		)
		.run(store.actorId, 42, now);
	expect((await post(save)).status).toBe(409);
	const fresh = await (await post(draft)).json();
	store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(draft.memoryId);
	expect((await post({ ...save, previewToken: fresh.token })).status).toBe(409);
	store.db.prepare("UPDATE memory_items SET active=0 WHERE id=?").run(draft.memoryId);
	const denied = await post(draft);
	expect(denied.status).toBe(409);
	expect(await denied.json()).toEqual({ error: "learning_review_unavailable" });
});

function seed(validUntil: string | null = null, title = "Other private material") {
	const { id, text } = ordinaryMemory(title);
	const row = store.db
		.prepare<[number], { memoryImportKey: string; memoryRev: number }>(
			"SELECT import_key AS memoryImportKey, rev AS memoryRev FROM memory_items WHERE id = ?",
		)
		.get(id);
	if (!row) throw new Error("Missing test memory");
	const source = {
		span: { ...row, field: "body_text" as const, start: 0, end: text.length },
		sessionKey: null,
		eventId: "fixture-event",
		rootInteractionId: "fixture-root",
		origin: "correction" as const,
	};
	const access = beginLearningAccess(store, repository);
	const binding = access.readSource(source.span, source, text);
	if (!binding) throw new Error("Missing test source");
	const claimRevisionId = access.write({
		claim: { claimKey: "wrapper", claimRev: 1, source },
		sourceProofs: [binding.proof],
		applicability: [
			{
				version: 1,
				projectKey: repository,
				taskKey: "build",
				branch: null,
				tool: null,
				toolVersion: null,
				environment: null,
				validFrom: now,
				validUntil,
			},
		],
	});
	const review = beginLearningReview(store, repository);
	function register(
		lessonKey: string,
		channel: "shadow" | "review" = "review",
		presentationKey = "first",
		applicabilityVersion: number | null = 1,
	) {
		const proposal = review.register({
			lessonKey,
			channel,
			presentationKey,
			dependencies: [{ claimRevisionId, applicabilityVersion, role: "supports" }],
		});
		if (!proposal) throw new Error("Missing proposal");
		return proposal.displayRevision;
	}
	return {
		id,
		text,
		register,
		memoryImportKey: row.memoryImportKey,
		displayRevision: register(title === "Other private material" ? "wrapper" : title),
	};
}

function decide(displayRevision: string, expectedVersion: number, decision: object, key = "a") {
	return {
		kind: "decide",
		displayRevision,
		expectedVersion,
		requestToken: key.repeat(64),
		decision,
	};
}

type Post = Awaited<ReturnType<typeof viewer>>;

async function confirmLesson(
	post: Post,
	excerpt: string,
	options: {
		sourceKind: "correction" | "explicit_request";
		tool?: string;
		validUntil?: string;
	},
) {
	const draft = {
		kind: "previewSource",
		memoryId: ordinaryMemory(excerpt, excerpt).id,
		excerpt,
		sourceKind: options.sourceKind,
		conditions: { taskKey: "test", tool: options.tool ?? "runner", toolVersion: "2" },
		validUntil: options.validUntil ?? null,
	};
	const { memoryRev, validFrom, requestKey, previewToken } = await (await post(draft)).json();
	expect(
		(
			await post({
				...draft,
				kind: "confirmSource",
				memoryRev,
				validFrom,
				requestKey,
				previewToken,
			})
		).status,
	).toBe(200);
}

async function approveLesson(post: Post, displayRevision: string, key: string) {
	const { approvalToken, claims } = await (await post({ kind: "detail", displayRevision })).json();
	expect(claims).toMatchObject([{ generatedFromConfirmation: true }]);
	expect(
		(await post({ ...decide(displayRevision, 0, { action: "approve" }, key), approvalToken }))
			.status,
	).toBe(200);
}

async function replacementFixture(tool = "runner", validUntil?: string) {
	const post = await viewer();
	await confirmLesson(post, "Run all tests.", { sourceKind: "explicit_request", tool, validUntil });
	await confirmLesson(post, "Use targeted tests.", { sourceKind: "correction" });
	if (validUntil) await confirmLesson(post, "Run unit tests.", { sourceKind: "explicit_request" });
	const runner = createLearningConfirmationMaintenance(store, {
		enabled: true,
		repositoryIdentity: repository,
	});
	if (!runner) throw new Error("Missing maintenance runner");
	try {
		await runner.tick();
	} finally {
		await runner.stop();
	}
	const { items } = await (await post({ kind: "list" })).json();
	const revision = (title: string) =>
		items.find((item: { title: string }) => item.title === title).displayRevision;
	const preview = {
		kind: "previewReplacement",
		replacement: revision("Use targeted tests."),
		original: revision("Run all tests."),
	};
	expect((await post(preview)).status).toBe(409);
	await approveLesson(post, preview.replacement, "a");
	expect((await post(preview)).status).toBe(409);
	await approveLesson(post, preview.original, "b");
	return { post, preview, revision };
}

it("hides generated lessons when their confirmation no longer verifies", async () => {
	const { post, preview } = await replacementFixture();
	const detail = { kind: "detail", displayRevision: preview.replacement };
	expect((await post(detail)).status).toBe(200);
	store.db
		.prepare("UPDATE project_learning_confirmations SET binding_digest=?")
		.run("0".repeat(64));
	expect((await post(detail)).status).toBe(409);
	expect((await (await post({ kind: "list" })).json()).items).toEqual([]);
});

it("does not mark an ordinary review as generated from a confirmation", async () => {
	const post = await viewer();
	const { displayRevision } = seed();
	const { claims } = await (await post({ kind: "detail", displayRevision })).json();
	expect(claims).toHaveLength(1);
	expect(claims[0]).not.toHaveProperty("generatedFromConfirmation");
});

async function savePair({ post, preview }: Awaited<ReturnType<typeof replacementFixture>>) {
	const { previewToken } = await (await post(preview)).json();
	expect(
		(await post({ ...preview, kind: "confirmReplacement", action: "replace", previewToken }))
			.status,
	).toBe(200);
}

it.each(["replacement", "original"] as const)(
	"allows withdrawal after undoing approval of the %s",
	async (side) => {
		const fixture = await replacementFixture();
		await savePair(fixture);
		const { post, preview } = fixture;
		const old = await (await post(preview)).json();
		expect((await post(decide(preview[side], 1, { action: "undo" }, "c"))).status).toBe(200);
		const withdraw = { ...preview, kind: "confirmReplacement", action: "withdraw" };
		expect((await post({ ...withdraw, previewToken: old.previewToken })).status).toBe(409);
		const fresh = await (await post(preview)).json();
		expect(fresh.action).toBe("withdraw");
		expect((await post({ ...withdraw, previewToken: fresh.previewToken })).status).toBe(200);
		expect((await post(preview)).status).toBe(409);
	},
);

it("allows another pairing only once the previous original expires", async () => {
	const expiry = "2026-01-02T00:00:00.000Z";
	const fixture = await replacementFixture("runner", expiry);
	await savePair(fixture);
	const { post, preview, revision } = fixture;
	const original = revision("Run unit tests.");
	await approveLesson(post, original, "c");
	const next = { ...preview, original };
	expect((await post(next)).status).toBe(409);
	vi.setSystemTime(new Date(expiry));
	expect((await post(preview)).status).toBe(409);
	expect((await post(next)).status).toBe(200);
	await savePair({ ...fixture, preview: next });
	expect(store.db.prepare("SELECT count(*) FROM project_learning_replacements").pluck().get()).toBe(
		2,
	);
});

it("requires a directed replacement decision and a fresh withdrawal preview", async () => {
	const { post, preview } = await replacementFixture();
	const edgeCount = () =>
		store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get();
	expect(
		(await post({ ...preview, replacement: preview.original, original: preview.replacement }))
			.status,
	).toBe(409);
	expect((await post(preview, "fixture/other")).status).toBe(409);
	expect((await post(preview, null)).status).toBe(400);
	const result = await (await post(preview)).json();
	expect(result).toMatchObject({
		action: "replace",
		replacement: {
			excerpt: "Use targeted tests.",
			scope: { projectKey: repository, toolVersion: "2" },
		},
		original: { excerpt: "Run all tests." },
	});
	expect(JSON.stringify(result)).not.toContain("Unrelated private");
	expect(edgeCount()).toBe(0);
	const confirm = {
		...preview,
		kind: "confirmReplacement",
		action: "replace",
		previewToken: result.previewToken,
	};
	expect((await post({ ...confirm, previewToken: undefined })).status).toBe(400);
	expect((await post({ ...confirm, evidenceId: "untrusted" })).status).toBe(400);
	expect((await post({ ...confirm, action: "withdraw" })).status).toBe(409);
	expect((await post(confirm)).status).toBe(200);
	expect(edgeCount()).toBe(1);
	expect((await post(confirm)).status).toBe(409);
	const undo = await (await post(preview)).json();
	expect(undo.action).toBe("withdraw");
	expect(
		(await post({ ...confirm, action: undo.action, previewToken: undo.previewToken })).status,
	).toBe(200);
	expect((await post(confirm)).status).toBe(409);
	expect(
		store.db.prepare("SELECT generation,active FROM project_learning_replacements").get(),
	).toEqual({ generation: 2, active: 0 });
	expect(edgeCount()).toBe(1);
});

it("rejects unrelated tools before preview", async () => {
	const { post, preview } = await replacementFixture("different");
	expect((await post(preview)).status).toBe(409);
});

it.each(["undo", "erase", "interrupt"])(
	"cannot partially record a replacement after %s",
	async (reason) => {
		const { post, preview } = await replacementFixture();
		const { previewToken } = await (await post(preview)).json();
		if (reason === "erase") store.db.exec("DELETE FROM memory_items");
		if (reason === "undo")
			expect((await post(decide(preview.original, 1, { action: "undo" }, "c"))).status).toBe(200);
		if (reason === "interrupt")
			store.db.exec(
				"CREATE TEMP TRIGGER interrupt_replacement BEFORE INSERT ON project_learning_replacements BEGIN SELECT RAISE(IGNORE); END",
			);
		expect(
			(await post({ ...preview, kind: "confirmReplacement", action: "replace", previewToken }))
				.status,
		).toBe(reason === "interrupt" ? 500 : 409);
		expect(
			store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get(),
		).toBe(0);
	},
);

it("requires a fresh preview with the correction and narrower scope before approval", async () => {
	const post = await viewer();
	const { displayRevision, text } = seed();
	const correction = "Use the wrapper in CI.";
	const edit = decide(displayRevision, 0, { action: "correct", correction });
	for (const request of [edit, edit]) {
		expect(await (await post(request)).json()).toMatchObject({ status: "corrected", version: 1 });
	}
	const scope = { environment: "ci" };
	expect((await post(decide(displayRevision, 1, { action: "narrow", scope }, "b"))).status).toBe(
		200,
	);
	expect((await post(decide(displayRevision, 2, { action: "approve" }, "c"))).status).toBe(409);
	expect((await post({ kind: "preview", displayRevision, expectedVersion: 1 })).status).toBe(409);
	const preview = await post({ kind: "preview", displayRevision, expectedVersion: 2 });
	const amended = await preview.json();
	const fresh = amended.displayRevision;
	expect(fresh).not.toBe(displayRevision);
	expect((await post({ kind: "detail", displayRevision })).status).toBe(409);
	const result = await (await post({ kind: "detail", displayRevision: fresh })).json();
	expect(result).toMatchObject({
		claims: [{ source: { excerpt: text }, scope: { taskKey: "build" } }],
		state: { version: 2, correction, scope, approvalNeedsRefresh: false },
	});
	expect(JSON.stringify(result)).not.toContain("private");
	const bare = decide(fresh, 2, { action: "approve" }, "c");
	expect((await post(bare)).status).toBe(409);
	expect(amended).toEqual(result);
	expect(result.approvalToken).toMatch(/^[a-f0-9]{64}$/);
	expect((await post({ ...bare, approvalToken: "0".repeat(64) })).status).toBe(409);
	const approval = { ...bare, approvalToken: result.approvalToken };
	expect(await (await post(approval)).json()).toMatchObject({ status: "approved", version: 3 });
	expect((await post(decide(fresh, 2, { action: "dismiss" }, "d"))).status).toBe(409);
	expect(await (await post(decide(fresh, 3, { action: "undo" }, "e"))).json()).toMatchObject({
		status: "pending",
		scope: null,
		correction: null,
	});
});

it("withholds a page when an earlier excerpt expires while checking the next item", async () => {
	const post = await viewer();
	const expiry = Date.parse(now) + 1000;
	const { register } = seed(new Date(expiry).toISOString());
	register("second");
	const original = Date.now();
	vi.spyOn(Date, "now").mockReturnValueOnce(original).mockReturnValue(expiry);
	const response = await post({ kind: "list" });
	expect(await response.json()).toEqual({ error: "learning_review_unavailable" });
});

it("lists only projects with visible learning activity and rechecks access", async () => {
	const post = await viewer();
	const { id } = seed();
	const operation = { kind: "projectActivity", repositories: ["other", repository, repository] };
	expect(await (await post(operation, null)).json()).toEqual({ active: [repository] });
	expect(
		(await post({ ...operation, repositories: Array(33).fill(repository) }, null)).status,
	).toBe(400);
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(id);
	expect(await (await post(operation, null)).json()).toEqual({ active: [] });
	vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
	expect((await post(operation, null)).status).toBe(409);
});

it("withholds stale, foreign, shadow and revoked decisions without leaking counts", async () => {
	const post = await viewer();
	const { id, displayRevision, register } = seed();
	const refreshed = register("wrapper", "review", "next");
	const shadow = register("wrapper", "shadow");
	const list = { kind: "list" };
	expect(await (await post(list, "other")).json()).toEqual({ items: [], next: null });
	expect((await post({ kind: "detail", displayRevision: refreshed }, "other")).status).toBe(409);
	for (const handle of [displayRevision, shadow]) {
		expect((await post(decide(handle, 0, { action: "approve" }))).status).toBe(409);
	}
	expect(await (await post(list)).json()).toMatchObject({
		items: [{ channel: "shadow" }, { channel: "review" }],
	});
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(id);
	expect(await (await post(list)).json()).toEqual({ items: [], next: null });
	expect((await post(decide(refreshed, 0, { action: "approve" }))).status).toBe(409);
	vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
	expect(await (await post(list)).json()).toEqual({ error: "learning_review_unavailable" });
});

it("paginates by eligible handles only and rejects stale continuation", async () => {
	const post = await viewer();
	const { register, displayRevision } = seed();
	for (let i = 0; i < 20; i++) register(`lesson-${i}`);
	const first = await (await post({ kind: "list" })).json();
	expect(first.items).toHaveLength(20);
	expect(first.next).toBe(first.items[19].displayRevision);
	const request = { kind: "list", after: first.next };
	expect(await (await post(request)).json()).toMatchObject({
		items: [{ displayRevision }],
		next: null,
	});
	register("lesson-0", "review", "new");
	expect((await post(request)).status).toBe(409);
});

function sparseQueue(hiddenPerKind: number, visibleCount: number) {
	const expiry = "2026-01-01T00:00:00.001Z";
	const visible = seed(null, "Visible fixture");
	const expires = seed(expiry, "Expired fixture");
	const foreign = seed(null, "Foreign fixture");
	const eligible = [visible.displayRevision];
	for (let i = 0; i < hiddenPerKind; i++) {
		expires.register(`expired-${i}`);
		foreign.register(`foreign-${i}`);
		if (i < visibleCount - 1) eligible.push(visible.register(`visible-${i}`));
	}
	// This shadow display did not select an applicability version.
	eligible.push(expires.register("shadow-without-condition", "shadow", "first", null));
	store.db
		.transaction(() => recordForeignMemoryRevision(store.db, foreign.memoryImportKey, "import"))
		.immediate();
	vi.setSystemTime(new Date(expiry));
	return {
		eligible: eligible.reverse(),
		expired: expires.displayRevision,
		foreign: foreign.displayRevision,
	};
}

it("paginates a sparse queue without disclosing hidden heads or accepting their cursors", async () => {
	const post = await viewer();
	const { eligible, expired, foreign } = sparseQueue(50, 24);
	const first = await (await post({ kind: "list" })).json();
	expect(first.items.map((item: { displayRevision: string }) => item.displayRevision)).toEqual(
		eligible.slice(0, 20),
	);
	expect(first.next).toBe(eligible[19]);
	const second = await (await post({ kind: "list", after: first.next })).json();
	expect(second.items.map((item: { displayRevision: string }) => item.displayRevision)).toEqual(
		eligible.slice(20),
	);
	expect(second.next).toBeNull();
	for (const after of [expired, foreign]) {
		const response = await post({ kind: "list", after });
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "learning_review_unavailable" });
	}
});

it("keeps the exact millisecond expiry boundary and orders full-width SQLite rowids", async () => {
	const post = await viewer();
	const first = seed("2026-01-01T00:00:00.001Z", "First clock fixture").displayRevision;
	const second = seed(null, "Second clock fixture").displayRevision;
	const third = seed(null, "Third clock fixture").displayRevision;
	store.db
		.prepare(
			"UPDATE project_learning_review_proposals SET rowid = 9007199254740992 WHERE display_revision = ?",
		)
		.run(third);
	store.db
		.prepare(
			"UPDATE project_learning_review_proposals SET rowid = 9007199254740993 WHERE display_revision = ?",
		)
		.run(first);
	store.db
		.prepare(
			"UPDATE project_learning_review_proposals SET rowid = 9223372036854775807 WHERE display_revision = ?",
		)
		.run(second);
	const page = await (await post({ kind: "list" })).json();
	expect(page.items.map((item: { displayRevision: string }) => item.displayRevision)).toEqual([
		second,
		first,
		third,
	]);
	expect(await (await post({ kind: "list", after: first })).json()).toMatchObject({
		items: [{ displayRevision: third }],
		next: null,
	});
	const after = { kind: "list", after: second };
	expect(await (await post(after)).json()).toMatchObject({
		items: [{ displayRevision: first }, { displayRevision: third }],
		next: null,
	});
	vi.setSystemTime(new Date("2026-01-01T00:00:00.001Z"));
	expect(await (await post(after)).json()).toMatchObject({
		items: [{ displayRevision: third }],
		next: null,
	});
	expect((await post({ kind: "list", after: first })).status).toBe(409);
});

it("skips unbound sources before loading proposal details during automatic refresh", async () => {
	const post = await viewer();
	const operation = { kind: "projectActivity", repositories: [repository] };
	const hidden = seed(null, "Hidden fixture");
	for (let i = 0; i < 50; i++) hidden.register(`hidden-${i}`);
	store.db
		.prepare("DELETE FROM learning_source_refs WHERE memory_id = ? AND revision_id <> ''")
		.run(hidden.id);
	const prepare = vi.spyOn(store.db, "prepare");
	const dependencyReads = () =>
		prepare.mock.calls.filter(([sql]) =>
			sql.includes("SELECT claim_revision_id AS claimRevisionId"),
		).length;
	try {
		expect(await (await post(operation, null)).json()).toEqual({ active: [] });
		expect(dependencyReads()).toBe(0);
		seed(null, "Visible fixture");
		prepare.mockClear();
		expect(await (await post(operation, null)).json()).toEqual({ active: [repository] });
		expect(dependencyReads()).toBeGreaterThan(0);
	} finally {
		prepare.mockRestore();
	}
});

it("continues past a full SQL batch when source checks reject its candidates", async () => {
	const post = await viewer();
	const visible = seed(null, "Eligible fixture").displayRevision;
	const unavailable = seed(null, "Unbound fixture");
	for (let i = 0; i < 24; i++) unavailable.register(`unbound-${i}`);
	// Keep the reference present so only the full source check can reject it.
	store.db
		.prepare(
			"UPDATE learning_source_refs SET source_stamp = ? WHERE memory_id = ? AND revision_id <> ''",
		)
		.run("0".repeat(64), unavailable.id);
	const page = await (await post({ kind: "list" })).json();
	expect(page.items.map((item: { displayRevision: string }) => item.displayRevision)).toEqual([
		visible,
	]);
	expect(page.next).toBeNull();
});

it.runIf(process.env.CODEMEM_MEASURE_LEARNING_QUEUE === "1")(
	"measures the sparse queue transaction on a disposable store",
	() => {
		sparseQueue(120, 12);
		const identity = store.hasCurrentIdentity.bind(store);
		let first = 0;
		let last = 0;
		vi.spyOn(store, "hasCurrentIdentity").mockImplementation(() => {
			if (store.db.inTransaction) {
				last = performance.now();
				first ||= last;
			}
			return identity();
		});
		const samples = Array.from({ length: 5 }, () => {
			first = last = 0;
			const result = reviewLearning(store, {
				repositoryIdentity: repository,
				operation: { kind: "list" },
			});
			expect(result).toMatchObject({
				items: Array.from({ length: 13 }, () => expect.any(Object)),
				next: null,
			});
			return last - first;
		});
		process.stdout.write(
			`Sparse queue lock samples (ms): ${samples.map((ms) => ms.toFixed(1)).join(", ")}\n`,
		);
	},
);
