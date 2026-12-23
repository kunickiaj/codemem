import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { requestRegistration } from "../.opencode/lib/recall-socket.js";
import { registerFeedback, viewerFeedback } from "../.opencode/lib/v2-feedback.js";
import { viewerRegistration } from "../.opencode/lib/viewer-registration.js";

const origin = "http://127.0.0.1:38888";
const target = {
	profileUrl: `${origin}/api/prompt-pack-profile`,
	dbPath: "/fixture/db.sqlite",
	identityTarget: { actor: "user" },
	matches: (body) => body.paired,
};
const location = {
	directory: "/repo/nested",
	root: "/repo",
	canonical: "/main",
	current: () => true,
};
const owned = async () => true;
const header = "X-Codemem-Checkout-Lease";
const resources = [];

async function fixture(reply = () => randomUUID()) {
	const directory = await mkdtemp(join(await realpath("/tmp"), "cm-recall-"));
	const path = join(directory, "r.sock");
	const requests = [];
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		let text = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			text += chunk;
		});
		socket.on("end", async () => {
			const request = JSON.parse(text);
			requests.push(request);
			socket.end(JSON.stringify(request.revoke ? null : await reply(request)));
		});
	});
	server.listen(path);
	await once(server, "listening");
	await chmod(path, 0o600);
	const abortController = new AbortController();
	resources.push(async () => {
		abortController.abort();
		await new Promise((resolve) => server.close(resolve));
		await rmdir(directory);
	});
	const profile = (paired = true) =>
		Response.json({ paired }, { headers: { "X-Codemem-Registration": path } });
	const fetch = vi.fn(async () => profile());
	vi.stubGlobal("fetch", fetch);
	const registration = viewerRegistration(target);
	const sessions = registration.start(location, abortController.signal);
	return { sessions, registration, abortController, requests, profile, fetch, path };
}

afterEach(async () => {
	for (const close of resources.splice(0)) await close();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("coalesces registration and refreshes only on demand before expiration", async () => {
	const { sessions, registration, requests, fetch } = await fixture();
	const clock = vi.spyOn(performance, "now").mockReturnValue(0);
	const prepare = () => sessions.prepare("one", owned);
	await Promise.all([prepare(), prepare()]);
	expect(fetch).toHaveBeenCalledExactlyOnceWith(
		target.profileUrl,
		expect.objectContaining({
			method: "GET",
			redirect: "error",
			cache: "no-store",
		}),
	);
	expect(requests).toEqual([
		{
			db_path: target.dbPath,
			identity_target: target.identityTarget,
			sessionID: "one",
			root: location.root,
			canonical: location.canonical,
			directory: location.directory,
		},
	]);
	const first = sessions.read("one");
	expect(first).toEqual(expect.any(String));
	expect(registration.headers("one", location.root)).toEqual({ [header]: first });
	expect(registration.headers("one", location.directory)).toEqual({ [header]: first });
	expect(registration.headers("one", "/main")).toEqual({});
	expect(registration.headers("two")).toEqual({});
	clock.mockReturnValue(49000);
	await prepare();
	expect(requests).toHaveLength(1);
	clock.mockReturnValue(51000);
	await prepare();
	const next = sessions.read("one");
	expect(next).toBeTruthy();
	expect(next).not.toBe(first);
	clock.mockReturnValue(106000);
	expect(registration.headers("one")).toEqual({});
	clock.mockRestore();
	await expect.poll(() => requests).toContainEqual({ revoke: first });
});

it.each(["inbox first", "lookup first"])(
	"keeps the new turn reviewable across repeated lease renewals (%s)",
	async (order) => {
		const { sessions, registration, path } = await fixture();
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const prepare = () => sessions.prepare("one", owned);
		const capture = (messageId) =>
			registration.capture("one", location.root, { waitForLease: true, path, messageId });
		await prepare();
		let previous = sessions.read("one");
		expect(previous).toBeTruthy();
		for (const time of [51_000, 120_000, 190_000]) {
			clock.mockReturnValue(time);
			const renewal = order === "inbox first" ? prepare() : undefined;
			const lookup = capture(`message-${time}`);
			await (renewal ?? prepare());
			const next = sessions.read("one");
			expect(next).toBeTruthy();
			expect(next).not.toBe(previous);
			const headers = await lookup;
			expect(headers()).toEqual({ [header]: next });
			previous = next;
		}
	},
);

it.each(["inbox first", "lookup first"])(
	"allows the next message to wait after a long turn and a failed renewal (%s)",
	async (order) => {
		const { sessions, registration, path, fetch } = await fixture();
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const prepare = () => sessions.prepare("one", owned);
		const capture = (messageId) =>
			registration.capture("one", location.root, { waitForLease: true, path, messageId });
		await prepare();
		const initial = sessions.read("one");
		clock.mockReturnValue(51_000);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const lateStep = capture("first");
			await vi.advanceTimersByTimeAsync(250);
			expect((await lateStep)()).toEqual({ [header]: initial });
			expect(sessions.settled("one", "first")).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
		const next = async (messageId) => {
			const renewal = order === "inbox first" ? prepare() : undefined;
			const lookup = capture(messageId);
			await (renewal ?? prepare());
			return (await lookup)();
		};
		clock.mockReturnValue(200_000);
		expect(await next("second")).toEqual({ [header]: expect.any(String) });
		clock.mockReturnValue(270_000);
		fetch.mockRejectedValueOnce(new Error("offline"));
		expect(await next("third")).toEqual({});
		expect(await next("fourth")).toEqual({ [header]: expect.any(String) });
		clock.mockReturnValue(350_000);
		const waiting = capture("fifth");
		sessions.invalidate("one");
		expect((await waiting)()).toBeUndefined();
	},
);

it.each(["abort", "invalidate", "foreign", "location"])(
	"revokes a late reply without exposing it after %s",
	async (mode) => {
		const pending = Promise.withResolvers();
		const { sessions, abortController, requests } = await fixture(() => pending.promise);
		const lease = randomUUID();
		let local = true;
		const current = vi.spyOn(location, "current");
		const task = sessions.prepare("one", async () => local);
		await expect.poll(() => requests.length).toBe(1);
		if (mode === "abort") abortController.abort();
		if (mode === "invalidate") sessions.invalidate("one");
		if (mode === "foreign") local = false;
		if (mode === "location") current.mockReturnValue(false);
		pending.resolve(lease);
		await task;
		expect(sessions.read("one")).toBeUndefined();
		await expect.poll(() => requests).toContainEqual({ revoke: lease });
	},
);

it("revokes during the final host check without retiring a replacement for the same ID", async () => {
	const first = randomUUID();
	const second = randomUUID();
	const { sessions, requests } = await fixture(
		vi.fn().mockReturnValueOnce(first).mockReturnValue(second),
	);
	const pending = Promise.withResolvers();
	const verify = vi
		.fn()
		.mockResolvedValueOnce(true)
		.mockResolvedValueOnce(true)
		.mockReturnValue(pending.promise);
	const earlier = sessions.prepare("one", verify);
	await expect.poll(() => verify.mock.calls.length).toBe(3);
	expect(sessions.read("one")).toBeUndefined();
	sessions.invalidate("one");
	await expect.poll(() => requests).toContainEqual({ revoke: first });
	await sessions.prepare("one", owned);
	pending.resolve(false);
	await earlier;
	expect(sessions.read("one")).toBe(second);
});

it("registers with a restarted Viewer before the next lookup", async () => {
	const restarted = await fixture();
	const { sessions, registration, fetch, path } = await fixture();
	const check = vi.fn(owned);
	await sessions.prepare("one", check);
	const first = sessions.read("one");
	const capture = (address) =>
		registration.capture("one", location.root, { waitForLease: true, path: address });
	expect((await capture(path))()).toEqual({ [header]: first });
	expect(fetch).toHaveBeenCalledOnce();

	fetch.mockImplementation(async () => restarted.profile());
	check.mockClear();
	const headers = (await capture(restarted.path))();

	expect(headers[header]).toEqual(expect.any(String));
	expect(headers[header]).not.toBe(first);
	expect(restarted.requests).toEqual([expect.objectContaining({ sessionID: "one" })]);
	expect(check).toHaveBeenCalled();
});

it("does not register a session with a restarted Viewer after it changes owner", async () => {
	const restarted = await fixture();
	const { sessions, registration, fetch } = await fixture();
	let local = true;
	await sessions.prepare("one", async () => local);
	fetch.mockImplementation(async () => restarted.profile());
	local = false;
	const headers = await registration.capture("one", location.root, {
		waitForLease: true,
		path: restarted.path,
	});
	expect(headers()).toBeUndefined();
	expect(sessions.read("one")).toBeUndefined();
	expect(restarted.requests).toEqual([]);
});

it("rejects nonlocal discovery, unpaired profiles, missing channels and lost ownership", async () => {
	const { sessions, requests, profile, fetch } = await fixture();
	expect(
		viewerRegistration({ ...target, profileUrl: "http://localhost:38888/api/prompt-pack-profile" }),
	).toBeUndefined();
	await sessions.prepare("one", async () => false);
	expect(fetch).not.toHaveBeenCalled();
	fetch
		.mockResolvedValueOnce(profile(false))
		.mockResolvedValueOnce(Response.json({ paired: true }));
	await sessions.prepare("one", owned);
	await sessions.prepare("one", owned);
	const check = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
	await sessions.prepare("one", check);
	expect(requests).toEqual([]);
	expect(sessions.read("one")).toBeUndefined();
});

it("rejects oversized payloads, unsafe permissions and non-UUID replies", async () => {
	const { path, requests } = await fixture(() => "bad lease");
	expect(await requestRegistration(path, { directory: "界".repeat(6000) })).toBeUndefined();
	expect(await requestRegistration(path, {})).toBeUndefined();
	await chmod(path, 0o666);
	expect(await requestRegistration(path, {})).toBeUndefined();
	expect(requests).toEqual([{}]);
});

async function feedbackFixture() {
	const { sessions, abortController, fetch, profile, requests } = await fixture();
	const context = {
		location: { directory: location.directory, project: { id: "project" } },
		session: { get: async ({ sessionID }) => ({ id: sessionID, projectID: "project", location }) },
		rpc: { register: async (_, handlers) => handlers },
	};
	const runtime = { reviewTurn: viewerFeedback(`${origin}/api/pack`, target.matches) };
	const handlers = await registerFeedback(
		context,
		{ sessions, abortController, runtime },
		location,
	);
	const calls = [];
	let stale = false;
	fetch.mockImplementation(async (url, init) => {
		if (url.endsWith("/session")) return Response.json({ csrfToken: "fixture" });
		if (!init.headers) return profile();
		calls.push(init);
		if (init.method === "POST") return Response.json({ saved: true });
		return Response.json(
			{ paired: true },
			{ headers: stale ? {} : { "X-Codemem-Checkout": "matched" } },
		);
	});
	const invoke = (kind) =>
		handlers[kind]({ sessionId: "one", enabled: true }, { signal: abortController.signal });
	return {
		sessions,
		requests,
		calls,
		invoke,
		expire: () => {
			stale = true;
		},
	};
}

it("registers preferences with training off, posts once and discards invalidated leases", async () => {
	const { sessions, requests, calls, invoke, expire } = await feedbackFixture();
	expect(await invoke("trainingPreferences")).toEqual({ saved: true });
	const lease = sessions.read("one");
	expect(lease).toBeTruthy();
	expect(JSON.parse(calls[1].body)).toEqual({ operation: { kind: "trainingPreferences" } });
	await invoke("setTraining");
	expect(sessions.read("one")).toBeUndefined();
	expect(calls).toHaveLength(4);
	for (const call of calls) {
		expect(call.headers[header]).toBe(lease);
		expect(call.headers["X-Codemem-Checkout"]).toBe(
			createHash("sha256").update(location.directory).digest("hex"),
		);
	}
	expire();
	expect(await invoke("setTraining")).toEqual({ unavailable: true });
	expect(sessions.read("one")).toBeUndefined();
	expect(calls).toHaveLength(5);
	expect(await invoke("trainingPreferences")).toEqual({ unavailable: true });
	expect(calls).toHaveLength(6);
	expect(requests.filter((r) => r.sessionID)).toHaveLength(3);
	expect(calls[4].headers[header]).not.toBe(calls[5].headers[header]);
});
