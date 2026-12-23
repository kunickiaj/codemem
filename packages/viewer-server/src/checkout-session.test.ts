import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempDisposableSync, realpathSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildViewerIdentityTarget, createTurnHost, MemoryStore } from "@codemem/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { privateViewerSocket } from "../../cli/src/recall-socket.js";
import { viewerFeedback } from "../../opencode-plugin/.opencode/lib/v2-feedback.js";
import { viewerRegistration } from "../../opencode-plugin/.opencode/lib/viewer-registration.js";
import { createApp, createViewerRegistrations } from "./index.js";

const host = "127.0.0.1:7337";
const origin = `http://${host}`;
const authority = {
	getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 7337 }),
};
const header = "X-Codemem-Checkout-Lease";
const sessionID = "ses_one";
const turn = { kind: "listTurn", sessionId: sessionID, messageId: "msg_one" };

function exchange(path: string, body: unknown) {
	return new Promise<string | null>((resolve, reject) => {
		const client = connect(path);
		let reply = "";
		client.on("error", reject);
		client.on("data", (chunk) => {
			reply += chunk;
		});
		client.once("end", () => resolve(JSON.parse(reply || "null")));
		client.end(JSON.stringify(body));
	});
}

async function fixture(base: string, lifetime: AbortController) {
	const root = join(base, "main");
	const other = join(base, "other");
	for (const repo of [root, other]) execFileSync("git", ["init", "-q", repo]);
	const directory = join(root, "nested");
	mkdirSync(directory);
	const store = new MemoryStore(join(base, "fixture.sqlite"));
	lifetime.signal.addEventListener("abort", () => store.close(), { once: true });
	const launch = createTurnHost(store, other, lifetime.signal);
	const pref = launch.review(store, { kind: "trainingPreferences" });
	if (!pref || !("binding" in pref)) throw new Error("Missing training preference");
	launch.review(store, { kind: "setTraining", enabled: true, binding: pref.binding });
	await launch.refresh();
	const socket = privateViewerSocket(lifetime.signal, (path) => registrations.publish(path), 16384);
	const registrations = createViewerRegistrations(store, socket.suppression);
	await socket.ready(registrations.receive, lifetime.signal);
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority: authority,
		accountLink: authority,
		turnHost: launch,
		registrations,
	});
	const request = (url: string, headers: Record<string, string>, body?: unknown) =>
		app.request(origin + url, {
			headers: { host, ...headers },
			...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
		});
	const profile = await request("/api/prompt-pack-profile", {});
	const path = profile.headers.get("X-Codemem-Registration");
	if (!path) throw new Error("Missing private socket");
	const csrf = (await (await request("/api/account/session", {})).json()).csrfToken;
	const target = { db_path: store.dbPath, identity_target: buildViewerIdentityTarget() };
	const register = (extra: object = {}) =>
		exchange(path, { ...target, sessionID, root, canonical: root, directory, ...extra });
	return {
		store,
		root,
		other,
		directory,
		path,
		request,
		register,
		registrations,
		csrf,
		target,
		launch,
	};
}

let lifetime: AbortController;
let temp: ReturnType<typeof mkdtempDisposableSync>;
let viewer: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	if (!process.geteuid) return;
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	temp = mkdtempDisposableSync(join(tmpdir(), "host-session-"));
	lifetime = new AbortController();
	viewer = await fixture(realpathSync(temp.path), lifetime);
});
afterEach(() => {
	lifetime?.abort();
	temp?.[Symbol.dispose]();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const test = it.skipIf(!process.geteuid);
test("registers the OpenCode client over loopback and reviews only its nested session", async () => {
	const { store, root, directory, registrations, target, launch } = viewer;
	const address = { host: "127.0.0.1", address: "127.0.0.1", port: 0 };
	const listener = { getListenerAddress: () => address };
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority: listener,
		accountLink: listener,
		turnHost: launch,
		registrations,
	});
	const server = serve({ fetch: app.fetch, hostname: address.host, port: 0 });
	try {
		await once(server, "listening");
		const bound = server.address();
		if (!bound || typeof bound === "string") throw new Error("Missing loopback address");
		address.port = bound.port;
		const api = `http://${address.host}:${bound.port}/api`;
		const matches = (profile: typeof target) =>
			profile.db_path === target.db_path &&
			isDeepStrictEqual(profile.identity_target, target.identity_target);
		const client = viewerRegistration({
			profileUrl: `${api}/prompt-pack-profile`,
			dbPath: target.db_path,
			identityTarget: target.identity_target,
			matches,
		});
		const { signal } = lifetime;
		const sessions = client.start(
			{ root, canonical: root, directory, current: () => true },
			signal,
		);
		const owned = async () => true;
		await sessions.prepare(sessionID, owned);
		const lease = sessions.read(sessionID);
		expect(lease).toBeTruthy();
		const feedback = viewerFeedback(`${api}/pack`, matches);
		const options = { directory, signal, owned, lease };
		expect(await feedback(turn, options)).toEqual({ targets: [] });
		expect(await feedback({ ...turn, sessionId: "ses_other" }, options)).toBeUndefined();
	} finally {
		server.close();
	}
});

test("accepts registration only on the private channel with paired targets and a verified root", async () => {
	const { path, register, root, directory, request } = viewer;
	expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(await register({ identity_target: {} })).toBeNull();
	expect(await register({ db_path: root })).toBeNull();
	expect(await register({ root: directory, canonical: directory })).toBeNull();
	expect(await register({ canonical: directory })).toBeNull();
	const id = await register();
	expect(id).toBeTruthy();
	const profile = await request("/api/prompt-pack-profile", {
		[header]: String(id),
		"X-Codemem-Checkout": createHash("sha256").update(directory).digest("hex"),
	});
	expect(profile.headers.get("X-Codemem-Checkout")).toBe("matched");
	chmodSync(path, 0o640);
	expect(await register()).toBeNull();
});

function capture(lease: string, cwd: string, session: string) {
	return viewer.request(
		"/api/pack",
		{ [header]: lease, "Content-Type": "application/json", "X-Codemem-Message": turn.messageId },
		{
			...viewer.target,
			cwd,
			context: "fixture",
			attempt: {
				attempt_id: crypto.randomUUID(),
				request_id: crypto.randomUUID(),
				source: "opencode",
				source_session_id: session,
			},
			automatic_context: { source: "opencode", host_session_id: session },
		},
	);
}
function review(lease: string, operation: object = turn) {
	return viewer.request(
		"/api/account/learning",
		{
			[header]: lease,
			origin,
			"Content-Type": "application/json",
			"X-Codemem-Account-Csrf": viewer.csrf,
		},
		{ operation },
	);
}

test("keeps capture and review on the owning session and never falls back to the launch host for stale leases", async () => {
	const { root, other, register, path } = viewer;
	const first = await register();
	const second = await register({
		root: other,
		directory: other,
		canonical: other,
		sessionID: "ses_two",
	});
	if (!first || !second) throw new Error("Missing registrations");
	expect((await capture(first, other, sessionID)).status).toBe(200);
	expect((await capture(second, other, sessionID)).status).toBe(200);
	expect((await review(first)).status).toBe(200);
	expect(await (await review(first)).json()).toEqual({ targets: [] });
	expect((await capture(first, root, sessionID)).status).toBe(200);
	expect((await capture(second, other, "ses_two")).status).toBe(200);
	expect((await (await review(first)).json()).targets).toHaveLength(1);
	expect((await review(second)).status).toBe(409);
	const otherTurn = { ...turn, sessionId: "ses_two" };
	expect((await (await review(second, otherTurn)).json()).targets).toHaveLength(1);
	await exchange(path, { revoke: second });
	expect((await review(second, otherTurn)).status).toBe(409);
	expect((await review(first)).status).toBe(200);
});

test("offers Intensive feedback once and keeps manual review after checkout renewal", async () => {
	const { store, root, directory, path, target, request } = viewer;
	const session = store.startSession({ cwd: root, project: "fixture" });
	store.remember(session, "decision", "Recall candidate", "Recall candidate details");
	const profileUrl = `${origin}/api/prompt-pack-profile`;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
		expect(url).toBe(profileUrl);
		return request("/api/prompt-pack-profile", {});
	});
	const client = viewerRegistration({
		profileUrl,
		dbPath: target.db_path,
		identityTarget: target.identity_target,
		matches: (profile: typeof target) => profile.db_path === target.db_path,
	});
	const clock = vi.spyOn(performance, "now").mockReturnValue(0);
	const sessions = client.start(
		{ root, canonical: root, directory, current: () => true },
		lifetime.signal,
	);
	const prepare = () => sessions.prepare(sessionID, async () => true);
	await prepare();
	const original = sessions.read(sessionID);
	const pref = await (await review(original, { kind: "trainingPreferences" })).json();
	const intensive = await (
		await review(original, {
			kind: "setTraining",
			enabled: true,
			mode: "intensive",
			binding: pref.binding,
		})
	).json();

	clock.mockReturnValue(65_000);
	const renewal = prepare();
	const route = await client.capture(sessionID, root, { waitForLease: true, path });
	await renewal;
	const lease = sessions.read(sessionID);
	expect(lease).not.toBe(original);
	const attempt = crypto.randomUUID();
	const pack = await request(
		"/api/pack",
		{
			...route(),
			"Content-Type": "application/json",
			"X-Codemem-Message": turn.messageId,
		},
		{
			...target,
			cwd: root,
			project: "fixture",
			context: "recall candidate",
			attempt: {
				attempt_id: attempt,
				request_id: crypto.randomUUID(),
				source: "opencode",
				source_session_id: sessionID,
			},
			automatic_context: { source: "opencode", host_session_id: sessionID },
		},
	);
	const { pack_text } = await pack.json();
	expect(pack_text).toContain("Recall candidate");
	const digest = createHash("sha256").update(`[codemem context]\n${pack_text}`).digest("hex");
	const delivery = await request(
		"/api/prompt-pack-ledger",
		{
			...route(),
			"Content-Type": "application/json",
			"X-Codemem-Supplied": digest,
		},
		{ ...target, attempt_id: attempt, action: "delivery", delivery_status: "handed_off" },
	);
	expect(delivery.status).toBe(200);
	const sample = { ...turn, sampleBinding: intensive.binding };
	const result = await (await review(lease, sample)).json();
	expect(result.suggested).toEqual(expect.any(String));
	expect((await (await review(lease, sample)).json()).suggested).toBeUndefined();
	const manual = await (await review(lease)).json();
	expect(manual.targets).toContainEqual(
		expect.objectContaining({
			target: result.suggested,
			excerpt: expect.any(String),
			attemptId: attempt,
		}),
	);
});

test("drops pending discovery when the private channel closes before the reply", async () => {
	const { registrations, root, directory, target } = viewer;
	const request = new AbortController();
	const body = Buffer.from(
		JSON.stringify({ ...target, sessionID, root, canonical: root, directory }),
	);
	const pending = registrations.receive(body, request.signal);
	request.abort();
	expect(await pending).toBeUndefined();
});

test("retires the previous registration on a move, withdrawal, or expiry", async () => {
	const { store, registrations, register, other } = viewer;
	const original = await register();
	const next = await register({ root: other, canonical: other, directory: other });
	if (!original || !next) throw new Error("Missing leases");
	expect(registrations.read(store, original)).toBeUndefined();
	expect(registrations.read(store, next)).toBeDefined();
	store.db.exec("UPDATE local_training_preference SET enabled=0,version=version+1");
	expect(registrations.read(store, next)).toBeUndefined();
	const disabled = await register();
	if (!disabled) throw new Error("Missing preference access");
	expect(registrations.read(store, disabled)?.turnHost.enabled(store)).toBe(false);
	vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60_001);
	expect(registrations.read(store, disabled)).toBeUndefined();
});
