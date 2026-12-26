/**
 * Every coordinator request passes the app's middleware before a route runs, and no
 * respelled path gets past the signature and admin checks inside the handlers.
 *
 * The coordinator has one global middleware and checks each request inside its handler,
 * so two things are checked for every registered route, respelled. One route for each
 * method and path prefix gets every spelling, and the others get a few.
 *
 * 1. On an instrumented copy of the real route table (real middleware wrapped to record
 *    calls, handlers replaced by recording stubs), the middleware registered before a
 *    route ran before it.
 * 2. On the unmodified app, a request with no signature and no admin secret is answered
 *    with success only where the same route answers its plain path that way, and the
 *    database is the same afterwards.
 *
 * Run it with CODEMEM_ROUTING_GUARD_EXHAUSTIVE=1 before and after an update of `hono`.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { type CreateCoordinatorAppOptions, createCoordinatorApp } from "./coordinator-api.js";
import { NOW } from "./coordinator-auth-link-test-fixtures.js";
import {
	captureCoordinatorBrowserAuthOptions,
	createCoordinatorBrowserAuth,
} from "./coordinator-browser-auth-app.js";
import { importBrowserCsrfKey } from "./coordinator-browser-csrf.js";
import { oidcFixture, PROVIDER } from "./coordinator-oidc-test-fixtures.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";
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
} from "./routing-guard-test-harness.js";

type RouteSet = "default" | "browser sign-in unavailable" | "browser sign-in ready";
type Transport = "url-as-sent" | "url-normalized";

const ORIGIN = "https://coordinator.example.test";
const ROUTE_SETS = ["default", "browser sign-in unavailable", "browser sign-in ready"] as const;
const TRANSPORTS = ["url-as-sent", "url-normalized"] as const;

/** Refusals must come from the checks under test, so the rate limit never answers first. */
const UNLIMITED: InMemoryRequestRateLimiter = { check: () => ({ allowed: true, retryAfterS: 0 }) };

interface Fixture {
	real: Hono;
	requests: ProbeRequest[];
	instrumented: InstrumentedApp;
}

let directory = "";
let store: BetterSqliteCoordinatorStore;
let verifier: ReturnType<typeof vi.fn>;
const fixtures = {} as Record<RouteSet, Fixture>;
let probeCounter = 0;

/** One open store for every request: the handlers close theirs, and this one must stay open. */
function sharedStore(): BetterSqliteCoordinatorStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "close") return async () => {};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function databaseContents(): string {
	const tables = store.db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
		.pluck()
		.all() as string[];
	return JSON.stringify(
		tables.map((table) => [table, store.db.prepare(`SELECT * FROM "${table}"`).all()]),
	);
}

async function buildOptions(): Promise<Record<RouteSet, CreateCoordinatorAppOptions>> {
	const base: CreateCoordinatorAppOptions = {
		storeFactory: sharedStore,
		// An admin secret is configured, and no request in this file carries it.
		runtime: { adminSecret: () => "routing-test-secret", now: () => new Date(NOW).toISOString() },
		requestVerifier: verifier as never,
		requestRateLimit: { limiter: UNLIMITED },
		sourceAttachmentAck: true,
		sourceAttachmentAdmin: true,
	};
	const oidc = oidcFixture({ issuer: "https://accounts.google.com" });
	const snapshot = captureCoordinatorBrowserAuthOptions({
		config: {
			enabled: true,
			coordinatorId: "coordinator-a",
			issuer: "https://accounts.google.com",
			revision: "a".repeat(64),
			redirectUri: PROVIDER.redirectUri,
			clientId: PROVIDER.clientId,
			clientSecret: PROVIDER.clientSecret,
		},
		csrfKey: await importBrowserCsrfKey(randomBytes(32)),
		oidcOptions: { fetch: oidc.fetch },
	});
	const browser = await createCoordinatorBrowserAuth(snapshot, store, UNLIMITED);
	if (!browser.ok) throw new Error(`Browser sign-in fixture failed: ${browser.error}`);
	return {
		default: base,
		"browser sign-in unavailable": { ...base, browserAuth: { kind: "unavailable" } },
		"browser sign-in ready": {
			...base,
			browserAuth: {
				kind: "ready",
				auth: browser.auth,
				storeFactory: sharedStore,
				clientKey: () => "routing-test-client",
				clientAddress: () => "192.0.2.1",
			},
		},
	};
}

function buildFixture(options: CreateCoordinatorAppOptions): Fixture {
	const real = createCoordinatorApp(options);
	const instrumented = instrumentApp(real);
	return { real, instrumented, requests: buildProbeRequests(instrumented.routes) };
}

/** Sends every request with no signature and no admin secret, and returns what ran for each. */
async function probe(
	target: { app: Hono; take?: InstrumentedApp["take"] },
	requests: readonly ProbeRequest[],
	transport: Transport,
): Promise<ProbeResult[]> {
	const results: ProbeResult[] = [];
	for (const { method, path } of requests) {
		const probeId = String(++probeCounter);
		const init = { method, headers: { [PROBE_HEADER]: probeId } };
		const request =
			transport === "url-as-sent"
				? rawRequest(ORIGIN, path, init)
				: normalizedRequest(ORIGIN, path, init);
		const status = request ? (await target.app.fetch(request)).status : 0;
		results.push({ status, ...(target.take?.(probeId) ?? { ran: [], answered: [], params: {} }) });
	}
	return results;
}

beforeAll(async () => {
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("The routing test has no network"));
	directory = mkdtempSync(join(tmpdir(), "codemem-coordinator-routing-"));
	store = new BetterSqliteCoordinatorStore(join(directory, "coordinator.sqlite"), {
		authClock: () => NOW,
	});
	await store.createGroup("group-a");
	verifier = vi.fn(async () => false);
	const options = await buildOptions();
	for (const routeSet of ROUTE_SETS) fixtures[routeSet] = buildFixture(options[routeSet]);
});

afterAll(() => {
	expect(globalThis.fetch).not.toHaveBeenCalled();
	vi.restoreAllMocks();
	store?.db.close();
	if (directory) rmSync(directory, { recursive: true, force: true });
});

const TIMEOUT = EXHAUSTIVE ? { timeout: 180_000 } : {};

describe.each(ROUTE_SETS)("coordinator routing, %s", TIMEOUT, (routeSet) => {
	it("copies the real route table, which starts with the app's one global middleware", () => {
		// Arrange
		const { real, instrumented } = fixtures[routeSet];
		const original = real.routes.map((route) => `${route.method} ${route.path}`);

		// Act
		const copy = instrumented.app.routes.map((route) => `${route.method} ${route.path}`);
		const guards = instrumented.routes.filter((route) => route.global);

		// Assert
		expect(copy).toEqual(original);
		expect(guards.map((route) => route.index)).toEqual([0]);
		expect(original.length).toBeGreaterThan(50);
	});

	it.for(TRANSPORTS)(
		"runs the middleware registered before a route ahead of it for respelled paths (%s)",
		async (transport) => {
			// Arrange
			const { instrumented, requests } = fixtures[routeSet];

			// Act
			const results = await probe(instrumented, requests, transport);

			// Assert
			const { routes } = instrumented;
			expect(guardOrderViolations(routes, requests, results).slice(0, 20)).toEqual([]);
			expect(scopedGuardViolations(routes, requests, results).slice(0, 20)).toEqual([]);
			const ran = new Set(results.flatMap((result) => result.ran));
			const unreached = routes.filter((route) => !route.middleware && !ran.has(route.index));
			expect(unreached.map((route) => `${route.method} ${route.path}`)).toEqual([]);
		},
	);

	it.for(TRANSPORTS)(
		"answers an unsigned respelled path with success only where the plain path does, and writes nothing (%s)",
		async (transport) => {
			// Arrange
			const { real, instrumented, requests } = fixtures[routeSet];
			const routes = instrumented.routes;
			const before = databaseContents();
			verifier.mockClear();
			const routed = await probe(instrumented, requests, transport);

			// Act
			const answers = await probe({ app: real }, requests, transport);

			// Assert
			const succeeded = (result: ProbeResult | undefined) =>
				result !== undefined && result.status > 0 && result.status < 400;
			const handlerOf = (index: number) => firstHandler(routes, routed[index] as ProbeResult);
			// Routes that answer anyone, such as health and the relay info.
			const open = new Set<number | undefined>();
			requests.forEach((request, index) => {
				if (request.plain && succeeded(answers[index])) open.add(handlerOf(index));
			});
			// OPTIONS and HEAD without a handler are answered by no route at all.
			const leaked = requests.filter(
				(_, index) =>
					succeeded(answers[index]) &&
					handlerOf(index) !== undefined &&
					!open.has(handlerOf(index)),
			);
			expect(leaked.slice(0, 20).map(describeRequest)).toEqual([]);
			const served = requests.filter(
				(_, index) => succeeded(answers[index]) && handlerOf(index) === undefined,
			);
			expect(served.slice(0, 20).map(describeRequest)).toEqual([]);
			// No route answers an unsigned request with success today. A route that is public by
			// design belongs in this list, so that opening one is a decision and not an accident.
			expect([...open].map((index) => routes[index ?? -1]?.path)).toEqual([]);
			expect(databaseContents()).toBe(before);
			// The handlers did run and refuse: far more than one 401 per route.
			expect(answers.filter((answer) => answer.status === 401).length).toBeGreaterThan(
				routes.length,
			);
		},
	);
});
