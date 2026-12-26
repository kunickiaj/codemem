/**
 * Every Viewer request passes the guard middleware before any route runs.
 *
 * The guards are registered with `app.use("*", ...)` and with path patterns, and the
 * routes with their own patterns, so the property depends on Hono's router and on how
 * the adapter turns the request line into a URL. This file sends every registered route,
 * respelled, through the real route table and checks which entries ran. One route for
 * each method and path prefix gets every spelling, and the others get a few. Run it with CODEMEM_ROUTING_GUARD_EXHAUSTIVE=1 before and after an update of
 * `hono` or `@hono/node-server`.
 *
 * Detection: `instrumentApp` re-registers the real route table with the real middleware
 * wrapped to record each call, and the route handlers replaced by recording stubs. A
 * second pass sends requests the guards must refuse to the unmodified app.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	buildProbeRequests,
	describeRequest,
	EXHAUSTIVE,
	firstHandler,
	guardOrderViolations,
	type InstrumentedApp,
	instrumentApp,
	normalizedRequest,
	PROBE_HEADER,
	type ProbeRequest,
	type ProbeResult,
	rawRequest,
	scopedGuardViolations,
} from "../../core/src/routing-guard-test-harness.js";
import { createApp } from "./index.js";

/** Who is asking. Each one changes only the listener the guards see and the headers. */
type Caller = "own-page" | "other-host" | "other-origin" | "network";
type Transport = "url-as-sent" | "url-normalized" | "node-server";

const LOOPBACK = "127.0.0.1";
/** The port the guards are told about when no socket is involved. */
const IN_PROCESS_PORT = 38888;
/** The status of a request this transport does not carry. */
const NOT_SENT = -1;
/** The exhaustive run sends hundreds of thousands of requests. */
const PASS_TIMEOUT = EXHAUSTIVE ? { timeout: 180_000 } : {};
/** A socket pass is the slowest one, so it gets room on a loaded runner. */
const LISTENER_TIMEOUT = { timeout: EXHAUSTIVE ? 180_000 : 30_000 };
/** Middleware for one path each. Removing one must fail here, so they are named. */
const SCOPED_GUARDS = [
	"/api/memories/*",
	"/api/memory",
	"/api/memory/:id/context",
	"/api/pi/sessions/search",
];

let staticDir = "";
let listener: { host: string; port: number; address: string } | null = null;
let port = 0;
let csrfToken = "";
let real: Hono;
let storeOpened: ReturnType<typeof vi.fn>;
let instrumented: InstrumentedApp;
let servers: Array<{ close: () => void }> = [];
let instrumentedPort = 0;
let realPort = 0;
let requests: ProbeRequest[] = [];
const agent = new Agent({ keepAlive: true, maxSockets: 48 });
let probeCounter = 0;

function buildViewer(): Hono {
	const getListenerAddress = () => listener;
	const unused = {} as never;
	return createApp({
		storeFactory: storeOpened as never,
		viewerAuthority: { getListenerAddress },
		// Every optional route group is mounted, so the route table is the largest one.
		accountLink: {
			getListenerAddress,
			readContext: unused,
			registry: unused,
			ownerRecovery: unused,
		},
		memoryToolCall: (() => ({})) as never,
		checkoutShadow: {
			signal: new AbortController().signal,
			create: vi.fn(),
			sample: vi.fn(),
			onBound: vi.fn(),
		} as never,
		createDeviceRemovalRefreshHooks: (() => ({})) as never,
		getUpdateStatus: async () => {
			throw new Error("The routing test does not check for updates");
		},
	});
}

function listen(app: Hono): Promise<number> {
	return new Promise((resolve) => {
		const server = serve({ fetch: app.fetch, hostname: LOOPBACK, port: 0 }, (info: AddressInfo) =>
			resolve(info.port),
		);
		servers.push(server);
	});
}

function callerHeaders(caller: Caller, probeId: string): Record<string, string> {
	const own = `${LOOPBACK}:${port}`;
	const headers: Record<string, string> = { [PROBE_HEADER]: probeId, Host: own };
	if (caller === "other-host") headers.Host = `attacker.example:${port}`;
	if (caller === "other-origin") {
		headers.Origin = "https://attacker.example";
		headers["Sec-Fetch-Site"] = "cross-site";
		return headers;
	}
	// The Viewer's own page: its origin and the account token, so only routing decides.
	headers.Origin = `http://${headers.Host}`;
	headers["X-Codemem-Account-Csrf"] = csrfToken;
	return headers;
}

function setListener(caller: Caller, listenerPort: number): void {
	port = listenerPort;
	listener =
		caller === "network"
			? { host: "0.0.0.0", port, address: "192.0.2.10" }
			: { host: LOOPBACK, port, address: LOOPBACK };
}

function overHttp(
	serverPort: number,
	method: string,
	path: string,
	headers: Record<string, string>,
): Promise<number> {
	return new Promise((resolve, reject) => {
		// `path` goes onto the request line byte for byte; fetch would rewrite it first.
		const outgoing = httpRequest(
			{ agent, host: LOOPBACK, port: serverPort, method, path, headers },
			(response) => {
				response.resume();
				response.on("end", () => resolve(response.statusCode ?? 0));
			},
		);
		outgoing.on("error", (error: NodeJS.ErrnoException) => {
			// The server may drop a request line it cannot parse. Any other failure, such as
			// running out of local ports, means the pass did not test what it claims.
			if (error.code === "ECONNRESET" || error.code === "EPIPE") resolve(0);
			else reject(new Error(`Could not send ${method} ${path}: ${error.message}`));
		});
		outgoing.end();
	});
}

async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await work(items[next++] as T);
	};
	await Promise.all(Array.from({ length: limit }, worker));
}

const probed = new WeakMap<Hono, Map<string, Promise<ProbeResult[]>>>();

/** Sends every request as `caller` and returns what ran for each. Each pass runs once. */
function probe(
	target: { app: Hono; take?: InstrumentedApp["take"]; port: number },
	transport: Transport,
	caller: Caller,
): Promise<ProbeResult[]> {
	const passes = probed.get(target.app) ?? new Map<string, Promise<ProbeResult[]>>();
	probed.set(target.app, passes);
	const key = `${transport}/${caller}`;
	const pass = passes.get(key) ?? sendAll(target, transport, caller);
	passes.set(key, pass);
	return pass;
}

async function sendOne(
	target: { app: Hono; port: number },
	transport: Transport,
	request: { method: string; path: string; headers: Record<string, string> },
): Promise<number> {
	const { method, path, headers } = request;
	if (transport === "node-server") return overHttp(target.port, method, path, headers);
	const origin = `http://${headers.Host}`;
	const built =
		transport === "url-as-sent"
			? rawRequest(origin, path, { method, headers })
			: normalizedRequest(origin, path, { method, headers });
	// `new Request` refuses a few spellings outright, and then nothing reaches the app.
	return built ? (await target.app.fetch(built)).status : 0;
}

async function sendAll(
	target: { app: Hono; take?: InstrumentedApp["take"]; port: number },
	transport: Transport,
	caller: Caller,
): Promise<ProbeResult[]> {
	setListener(caller, transport === "node-server" ? target.port : IN_PROCESS_PORT);
	const results: ProbeResult[] = new Array(requests.length);
	const send = async (index: number) => {
		const { method, path, extra } = requests[index] as ProbeRequest;
		// @hono/node-server closes the connection after each HEAD, and thousands of them use
		// up the machine's local ports. Over the socket, HEAD goes to one spelling of each
		// path. The passes in process send all of them.
		const spent = method === "HEAD" && !path.endsWith("%2F");
		if ((extra || spent) && transport === "node-server") {
			results[index] = { status: NOT_SENT, ran: [], answered: [], params: {} };
			return;
		}
		const probeId = String(++probeCounter);
		const headers = callerHeaders(caller, probeId);
		const status = await sendOne(target, transport, { method, path, headers });
		const taken = target.take?.(probeId);
		results[index] = { status, ...(taken ?? { ran: [], answered: [], params: {} }) };
	};
	const indexes = requests.map((_, index) => index);
	await inParallel(indexes, transport === "node-server" ? 48 : 1, send);
	return results;
}

/**
 * What a request can reach besides pass-through middleware: route handlers, and middleware
 * that answers the Viewer's own page by itself, which is how `app.all` endpoints look.
 */
function endpointsOf(ownPage: ProbeResult[]): (result: ProbeResult) => number[] {
	const answering = new Set<number>();
	ownPage.forEach((result, index) => {
		if (!(requests[index] as ProbeRequest).plain) return;
		for (const entry of result.answered) answering.add(entry);
	});
	return (result) =>
		result.ran.filter((entry) => !instrumented.routes[entry]?.middleware || answering.has(entry));
}

/** Endpoints a respelled path ran although no plain request reaches them as this caller. */
function refusalViolations(
	app: InstrumentedApp,
	results: ProbeResult[],
	endpoints: (result: ProbeResult) => number[],
): string[] {
	const reachable = new Set<number>();
	results.forEach((result, index) => {
		if (!(requests[index] as ProbeRequest).plain) return;
		for (const entry of endpoints(result)) reachable.add(entry);
	});
	const violations: string[] = [];
	results.forEach((result, index) => {
		const extra = endpoints(result).filter((entry) => !reachable.has(entry));
		if (extra.length === 0) return;
		violations.push(
			`${describeRequest(requests[index] as ProbeRequest)} ran ${extra.map((entry) => `#${entry} ${app.routes[entry]?.method} ${app.routes[entry]?.path}`).join(", ")}`,
		);
	});
	return violations;
}

/** Runs the three checks for each caller on one router and transport. */
async function expectGuardsBeforeRoutes(
	app: InstrumentedApp,
	transport: Transport,
	callers: readonly Caller[] = ["own-page", "other-origin", "network"],
) {
	const target = { ...app, port: instrumentedPort };
	const endpoints = endpointsOf(await probe(target, transport, "own-page"));
	for (const caller of callers) {
		const results = await probe(target, transport, caller);
		const { routes } = app;
		expect(guardOrderViolations(routes, requests, results).slice(0, 20), caller).toEqual([]);
		expect(scopedGuardViolations(routes, requests, results).slice(0, 20), caller).toEqual([]);
		expect(refusalViolations(app, results, endpoints).slice(0, 20), caller).toEqual([]);
		// Fewer endpoints answer a refused caller, or the caller was not refused at all.
		const reached = new Set(results.flatMap(endpoints)).size;
		if (caller === "own-page") expect(reached).toBeGreaterThan(150);
		else expect(reached).toBeLessThan(150);
	}
}

beforeAll(async () => {
	staticDir = mkdtempSync(join(tmpdir(), "codemem-routing-guards-"));
	writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>viewer</title>");
	vi.stubEnv("CODEMEM_VIEWER_STATIC_DIR", staticDir);
	vi.stubEnv("CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN", "");
	storeOpened = vi.fn(() => {
		throw new Error("The routing test has no store");
	});
	real = buildViewer();
	instrumented = instrumentApp(real);
	requests = buildProbeRequests(instrumented.routes, {
		// The network guard refuses this one tool by name, so it gets its own request.
		"/api/memory-tools/:name": ["/api/memory-tools/memory_forget"],
		...Object.fromEntries(SCOPED_GUARDS.map((path) => [path, [path.replace(":id", "1")]])),
	});
	instrumentedPort = await listen(instrumented.app);
	realPort = await listen(real);
	// The account guard hands its token only to this exact request, from the real handler.
	setListener("own-page", IN_PROCESS_PORT);
	const session = await real.request(`http://${LOOPBACK}:${IN_PROCESS_PORT}/api/account/session`, {
		headers: { Host: `${LOOPBACK}:${IN_PROCESS_PORT}` },
	});
	csrfToken = ((await session.json()) as { csrfToken: string }).csrfToken;
});

afterAll(() => {
	for (const server of servers) server.close();
	servers = [];
	agent.destroy();
	vi.unstubAllEnvs();
	if (staticDir) rmSync(staticDir, { recursive: true, force: true });
});

describe("the instrumented copy of the Viewer route table", PASS_TIMEOUT, () => {
	it("registers the same methods and paths in the same order as createApp", () => {
		// Arrange
		const original = real.routes.map((route) => `${route.method} ${route.path}`);

		// Act
		const copy = instrumented.app.routes.map((route) => `${route.method} ${route.path}`);

		// Assert
		expect(copy).toEqual(original);
		expect(original.length).toBeGreaterThan(200);
	});

	it("starts with the account guard and the authority guard, then preflight, origin and network guards", () => {
		// Arrange
		const routes = instrumented.routes;

		// Act
		const guards = routes.filter((route) => route.global).map((route) => route.index);
		const firstRoute = routes.find((route) => !route.global)?.index;
		const firstRouteOutsideAccount = routes.find(
			(route) => !route.global && !route.path.startsWith("/api/account"),
		)?.index;

		// Assert
		expect(guards).toHaveLength(5);
		expect(guards.slice(0, 2)).toEqual([0, 1]);
		expect(firstRoute).toBe(2);
		expect(Math.max(...guards)).toBeLessThan(firstRouteOutsideAccount ?? 0);
		const scoped = routes.filter((route) => route.middleware && SCOPED_GUARDS.includes(route.path));
		expect(new Set(scoped.map((route) => route.path))).toEqual(new Set(SCOPED_GUARDS));
	});

	it("reaches a handler on the plain path of every route when the Viewer's own page asks", async () => {
		// Arrange
		const app = instrumented;

		// Act
		const results = await probe({ ...app, port: instrumentedPort }, "url-as-sent", "own-page");

		// Assert
		const reached = new Set(results.flatMap((result) => result.ran));
		const unreached = app.routes.filter(
			(route) => !route.global && !route.middleware && !reached.has(route.index),
		);
		expect(unreached.map((route) => `${route.method} ${route.path}`)).toEqual([]);
	});

	// The spelling checks compare with what ran on the plain path, so a guard registered
	// after its handler would be missing from both. This check does not use that baseline.
	it("runs each path-scoped guard before the handler on the plain paths it covers", async () => {
		// Arrange
		const app = instrumented;
		const guards = app.routes.filter(
			(route) => route.middleware && SCOPED_GUARDS.includes(route.path),
		);
		const covers = (pattern: string, path: string) =>
			new RegExp(`^${pattern.replace("/*", "/.+").replace(":id", "[^/]+")}$`).test(path);
		const covered = new Set<string>();
		const late: string[] = [];

		// Act
		const results = await probe({ ...app, port: instrumentedPort }, "url-as-sent", "own-page");

		// Assert
		results.forEach((result, index) => {
			const request = requests[index] as ProbeRequest;
			const handler = firstHandler(app.routes, result);
			if (!request.plain || handler === undefined) return;
			const before = result.ran.slice(0, result.ran.indexOf(handler));
			for (const guard of guards.filter((each) => covers(each.path, request.path))) {
				covered.add(guard.path);
				if (!before.includes(guard.index)) late.push(`${describeRequest(request)}: ${guard.path}`);
			}
		});
		expect(late).toEqual([]);
		expect(covered).toEqual(new Set(SCOPED_GUARDS));
	});
});

describe("Viewer routing in process", PASS_TIMEOUT, () => {
	it.for(["url-as-sent", "url-normalized"] as const)(
		"runs every guard before any route for respelled paths (%s)",
		async (transport) => {
			await expectGuardsBeforeRoutes(instrumented, transport);
		},
	);

	it.for(["url-as-sent", "url-normalized"] as const)(
		"runs nothing past the authority guard for another host name (%s)",
		async (transport) => {
			// Arrange
			const authorityGuards = new Set([0, 1]);

			// Act
			const target = { ...instrumented, port: instrumentedPort };
			const results = await probe(target, transport, "other-host");

			// Assert
			const past = results
				.map((result, index) => ({ result, request: requests[index] as ProbeRequest }))
				.filter(({ result }) => result.ran.some((entry) => !authorityGuards.has(entry)));
			expect(past.slice(0, 20).map(({ request }) => describeRequest(request))).toEqual([]);
			expect(results.every((result) => result.status === 403 || result.status === 0)).toBe(true);
		},
	);
});

describe("Viewer routing behind @hono/node-server", LISTENER_TIMEOUT, () => {
	it("runs every guard before any route for respelled paths sent byte for byte", async () => {
		// Two callers keep the pass short; the in-process passes above cover the third.
		await expectGuardsBeforeRoutes(instrumented, "node-server", ["own-page", "network"]);
	});
});

describe("the forget tool, which the network guard refuses by its name", PASS_TIMEOUT, () => {
	it.for(["url-as-sent", "url-normalized", "node-server"] as const)(
		"is never handed to a network caller under any spelling of its name (%s)",
		async (transport) => {
			// Arrange
			const app = instrumented;
			const target = { ...app, port: instrumentedPort };
			const toolRoute = app.routes.find(
				(route) => route.method === "POST" && route.path === "/api/memory-tools/:name",
			)?.index as number;
			const forgetCalls = (results: ProbeResult[]) =>
				results.filter((result) => result.params[toolRoute]?.name === "memory_forget").length;

			// Act
			const ownPage = await probe(target, transport, "own-page");
			const network = await probe(target, transport, "network");

			// Assert
			expect(forgetCalls(ownPage)).toBeGreaterThan(0);
			expect(forgetCalls(network)).toBe(0);
		},
	);
});

describe("the unmodified Viewer app asked under another host name", LISTENER_TIMEOUT, () => {
	it.for(["url-as-sent", "url-normalized", "node-server"] as const)(
		"refuses every path spelling before it opens a store (%s)",
		async (transport) => {
			// Arrange
			storeOpened.mockClear();

			// Act
			const results = await probe({ app: real, port: realPort }, transport, "other-host");

			// Assert
			const answered = results
				.map((result, index) => ({ result, request: requests[index] as ProbeRequest }))
				// 400 is Node's HTTP parser or the adapter refusing the request line itself, and
				// 0 is a URL that `new Request` does not accept.
				.filter(({ result }) => ![403, 400, 0, NOT_SENT].includes(result.status));
			expect(answered.slice(0, 20).map(({ request }) => describeRequest(request))).toEqual([]);
			const sent = results.filter((result) => result.status !== NOT_SENT).length;
			expect(results.filter((result) => result.status === 403).length).toBeGreaterThan(sent * 0.9);
			expect(storeOpened).not.toHaveBeenCalled();
		},
	);
});
