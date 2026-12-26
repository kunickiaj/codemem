/**
 * Test harness for "every request passes its guard middleware before a route handler".
 *
 * `instrumentApp` copies an app's real route table, in registration order, onto a fresh
 * Hono app, the same way `app.route()` copies a sub-app. Middleware (everything
 * registered with `use`) is the real function, wrapped so each call is recorded. Route
 * handlers are replaced by a stub that records the call and answers 200, so a test can
 * tell "a handler ran" from "a guard refused" without a store behind the handlers.
 *
 * `pathVariants` builds the spellings of one request path that a router, an adapter or a
 * proxy might treat as the same path or as a different one.
 */
import { type Context, Hono } from "hono";
import type { H } from "hono/types";

export const PROBE_HEADER = "x-routing-probe";
export const HANDLER_BODY = "routing-probe-handler-ran";

export interface ProbedRoute {
	index: number;
	method: string;
	path: string;
	/** Registered with `use` (or `all`): runs for every method. */
	middleware: boolean;
	/** Middleware registered for every path. */
	global: boolean;
}

export interface ProbeTrace {
	/** Route indexes that ran, in order. */
	ran: number[];
	/** Middleware that ran and answered by itself, without calling `next`. */
	answered: number[];
	/** The path parameters each route handler that ran would have read, by route index. */
	params: Record<number, Record<string, string>>;
}

export interface InstrumentedApp {
	app: Hono;
	routes: ProbedRoute[];
	/** What ran for the request sent with this probe id. Reading it forgets it. */
	take(probeId: string): ProbeTrace;
}

export function describeRoutes(source: Hono): ProbedRoute[] {
	return source.routes.map((route, index) => {
		const middleware = route.method === "ALL";
		return {
			index,
			method: route.method,
			path: route.path,
			middleware,
			global: middleware && (route.path === "/*" || route.path === "*"),
		};
	});
}

export function instrumentApp(source: Hono): InstrumentedApp {
	const routes = describeRoutes(source);
	const traces = new Map<string, ProbeTrace>();
	const traceOf = (c: Context): ProbeTrace | undefined => {
		const probeId = c.req.header(PROBE_HEADER);
		if (!probeId) return undefined;
		const trace = traces.get(probeId) ?? { ran: [], answered: [], params: {} };
		traces.set(probeId, trace);
		return trace;
	};
	const app = new Hono();
	source.routes.forEach((route, index) => {
		const original = route.handler;
		const probed = routes[index] as ProbedRoute;
		const wrapped: H = probed.middleware
			? async (c, next) => {
					const trace = traceOf(c);
					trace?.ran.push(index);
					let passed = false;
					try {
						return await original(c, () => {
							passed = true;
							return next();
						});
					} finally {
						if (!passed) trace?.answered.push(index);
					}
				}
			: async (c, next) => {
					const trace = traceOf(c);
					trace?.ran.push(index);
					if (trace) trace.params[index] = c.req.param();
					// A route can register a gate and a handler for one path. Going on records
					// everything that could run for this request, whatever the gate decides.
					await next();
					return c.text(HANDLER_BODY, 200);
				};
		app.on(route.method, route.path, wrapped);
	});
	return {
		app,
		routes,
		take(probeId) {
			const trace = traces.get(probeId) ?? { ran: [], answered: [], params: {} };
			traces.delete(probeId);
			return trace;
		},
	};
}

/** A request path that the route pattern matches, with every parameter filled in. */
export function concretePath(pattern: string): string {
	const segments = pattern.split("/").map((segment) => {
		if (segment === "*") return "wild";
		if (segment.startsWith(":")) return segment.includes("{") ? "1" : "p1";
		return segment;
	});
	return segments.join("/") || "/";
}

const SEGMENT_SUFFIXES = [
	"%2F",
	"%2f",
	"%5C",
	"%2e",
	"%2E%2E",
	"%3F",
	"%3Fx=1",
	"%23",
	"%00",
	"%20",
	// Line breaks: a router's wildcard and its parameters can disagree about them.
	"%0A",
	"%0D",
	";param",
	";param=1",
];

function encodeChar(char: string): string {
	return `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
}

function mixedCase(segment: string): string {
	return [...segment]
		.map((char, index) => (index % 2 === 0 ? char.toUpperCase() : char.toLowerCase()))
		.join("");
}

function segmentSpellings(segment: string): string[] {
	const first = segment.slice(0, 1);
	const last = segment.slice(-1);
	return [
		`${encodeChar(first)}${segment.slice(1)}`,
		`${encodeChar(first).toLowerCase()}${segment.slice(1)}`,
		`${segment.slice(0, -1)}${encodeChar(last)}`,
		[...segment].map(encodeChar).join(""),
		mixedCase(segment),
		segment.toUpperCase(),
		...SEGMENT_SUFFIXES.map((suffix) => `${segment}${suffix}`),
		`%2e%2F${segment}`,
		`${first}%0A${segment.slice(1)}`,
	];
}

/** How the slash in front of a segment can be written or padded. */
const SEPARATORS = [
	"//",
	"/./",
	"/%2e/",
	"/%2E/",
	"/x/../",
	"/x/%2e%2e/",
	"/x/%2E%2E/",
	"/x/.%2e/",
	"/../",
	"/%2e%2e/",
	"\\",
	"%2F",
	"%2f",
	"%5C",
	"%5c",
	"/;/",
];

const WHOLE_PATH_SUFFIXES = [
	"/",
	"//",
	"/.",
	"/..",
	"/%2e",
	"/%2E%2E",
	"\\",
	"%2F",
	"%5C",
	";param",
	"/;param",
	"%3F",
	"%3Fx=1",
	"%23",
	"%23frag",
	"?x=1",
	"?",
	"#frag",
	"%20",
	"%09",
	"%0A",
	"%00",
	".json",
];

const WHOLE_PATH_PREFIXES = ["/", "/.", "/..", "/%2e", "/%2e%2e", "\\", "/x/..", "/;"];

/** Spellings of a whole path that are also worth sending with other methods. */
export const METHOD_PROBE_SUFFIXES = ["/", "//", "%2F", ";param", "/..", "%3Fx=1"];

/** Every spelling of `path` this harness tries, the plain path first, without duplicates. */
export function pathVariants(path: string): string[] {
	const segments = path.split("/").slice(1);
	const join = (parts: string[], separators?: string[]) =>
		parts.map((part, index) => `${separators?.[index] ?? "/"}${part}`).join("");
	const variants = new Set<string>([path]);
	segments.forEach((segment, position) => {
		if (!segment) return;
		for (const spelling of segmentSpellings(segment)) {
			variants.add(join(segments.map((each, index) => (index === position ? spelling : each))));
		}
		for (const separator of SEPARATORS) {
			// A path has to start with a slash to be a request path at all.
			if (position === 0 && !separator.startsWith("/")) continue;
			variants.add(
				join(
					segments,
					segments.map((_, index) => (index === position ? separator : "/")),
				),
			);
		}
	});
	for (const suffix of WHOLE_PATH_SUFFIXES) variants.add(`${path}${suffix}`);
	for (const prefix of WHOLE_PATH_PREFIXES) variants.add(`${prefix}${path}`);
	variants.add(path.toUpperCase());
	return [...variants];
}

/** Paths no route names, one under each static prefix of the registered patterns. */
export function unknownPaths(patterns: readonly string[]): string[] {
	const paths = new Set<string>(["/zz-unknown"]);
	for (const pattern of patterns) {
		const segments = concretePath(pattern).split("/").slice(1);
		for (let length = 1; length <= segments.length; length++) {
			const prefix = `/${segments.slice(0, length).join("/")}`;
			paths.add(`${prefix}/zz-unknown`);
			paths.add(`${prefix}/zz-unknown/deeper`);
			paths.add(`${prefix}zz`);
		}
	}
	return [...paths];
}

/**
 * A Request whose `url` is exactly `origin + path`. `new Request` rewrites dot segments,
 * backslashes and some escapes, so this stands for an adapter that passes the bytes on.
 */
export function rawRequest(
	origin: string,
	path: string,
	init: { method: string; headers: Record<string, string> },
): Request {
	const request = new Request(`${origin}/`, init);
	Object.defineProperty(request, "url", { value: `${origin}${path}` });
	return request;
}

/** The same request the way `app.request` and `fetch` build it, or null when the URL is invalid. */
export function normalizedRequest(
	origin: string,
	path: string,
	init: { method: string; headers: Record<string, string> },
): Request | null {
	try {
		return new Request(`${origin}${path}`, init);
	} catch {
		return null;
	}
}

export interface ProbeRequest {
	method: string;
	path: string;
	/** A registered route's own path, as opposed to a respelling or an unknown path. */
	plain: boolean;
	/** Sent only when CODEMEM_ROUTING_GUARD_EXHAUSTIVE is set. */
	extra: boolean;
}

export interface ProbeResult extends ProbeTrace {
	status: number;
}

export const ALTERNATE_METHODS = ["HEAD", "OPTIONS", "PROPFIND"];

/**
 * By default every route is sent its plain path and a few spellings, and one route for
 * each method and path prefix is sent every spelling. CODEMEM_ROUTING_GUARD_EXHAUSTIVE=1
 * sends every spelling to every route, with every alternate method. That takes minutes,
 * so it is for checking a dependency update by hand. The extra alternate-method requests
 * are marked, because a transport can be unable to carry that many.
 */
export const EXHAUSTIVE = process.env.CODEMEM_ROUTING_GUARD_EXHAUSTIVE === "1";

/**
 * Every request the harness sends for a route table: each route's plain path, spellings
 * of it, those with other methods, and unknown paths under each prefix. `extraPaths` adds
 * concrete paths that always get every spelling, such as one whose guard depends on a
 * parameter value.
 */
export function buildProbeRequests(
	routes: readonly ProbedRoute[],
	extraPaths: Readonly<Record<string, readonly string[]>> = {},
): ProbeRequest[] {
	const seen = new Set<string>();
	const built: ProbeRequest[] = [];
	const add = (method: string, path: string, kind: { plain?: true; extra?: true } = {}) => {
		const key = `${method} ${path}`;
		if (seen.has(key)) return;
		seen.add(key);
		built.push({ method, path, plain: kind.plain ?? false, extra: kind.extra ?? false });
	};
	const addEach = (methods: readonly string[], paths: readonly string[], extra?: true) => {
		for (const path of paths) for (const method of methods) add(method, path, { extra });
	};
	const endpoints = routes.filter((route) => !route.global);
	const plain = endpoints.flatMap((route) => {
		// Entries registered for every method are tried with a read and a write.
		const methods = route.middleware ? ["GET", "POST"] : [route.method];
		const paths = [concretePath(route.path), ...(extraPaths[route.path] ?? [])];
		return paths.flatMap((path) => methods.map((method) => ({ method, path })));
	});
	// Plain requests first, so a spelling that happens to equal one stays marked plain.
	for (const each of plain) add(each.method, each.path, { plain: true });
	const sampled = new Set<string>();
	const always = new Set(Object.values(extraPaths).flat());
	for (const each of plain) {
		const prefix = `${each.method} ${each.path.split("/").slice(0, 3).join("/")}`;
		const every = EXHAUSTIVE || always.has(each.path) || !sampled.has(prefix);
		sampled.add(prefix);
		// The method does not change which path matches, so other methods get fewer spellings.
		const few = ["", ...METHOD_PROBE_SUFFIXES].map((suffix) => `${each.path}${suffix}`);
		const variants = every ? pathVariants(each.path).slice(1) : few.slice(1);
		addEach([each.method], variants);
		addEach(ALTERNATE_METHODS, few);
		if (EXHAUSTIVE) addEach(ALTERNATE_METHODS, variants, true);
	}
	const unknown = unknownPaths(endpoints.map((route) => route.path));
	addEach(["GET", "POST", "DELETE", ...ALTERNATE_METHODS], unknown);
	return built;
}

export function describeRequest(request: ProbeRequest): string {
	return `${request.method} ${JSON.stringify(request.path)}`;
}

function describeEntry(routes: readonly ProbedRoute[], index: number): string {
	return `#${index} ${routes[index]?.method} ${routes[index]?.path}`;
}

/** Requests that ran an entry before every global middleware registered ahead of it had run. */
export function guardOrderViolations(
	routes: readonly ProbedRoute[],
	requests: readonly ProbeRequest[],
	results: readonly ProbeResult[],
): string[] {
	const guards = routes.filter((route) => route.global).map((route) => route.index);
	const violations: string[] = [];
	results.forEach((result, index) => {
		const ran = new Set<number>();
		for (const entry of result.ran) {
			const skipped = routes[entry]?.global
				? []
				: guards.filter((guard) => guard < entry && !ran.has(guard));
			if (skipped.length > 0)
				violations.push(
					`${describeRequest(requests[index] as ProbeRequest)} ran ${describeEntry(routes, entry)} without guard(s) #${skipped.join(", #")}`,
				);
			ran.add(entry);
		}
	});
	return violations;
}

/** The first route handler that ran, as opposed to middleware. */
export function firstHandler(
	routes: readonly ProbedRoute[],
	result: ProbeTrace,
): number | undefined {
	return result.ran.find((entry) => !routes[entry]?.middleware);
}

/**
 * Requests that ran a handler without a path-scoped middleware that runs before the same
 * handler on its plain path.
 */
export function scopedGuardViolations(
	routes: readonly ProbedRoute[],
	requests: readonly ProbeRequest[],
	results: readonly ProbeResult[],
): string[] {
	const before = (result: ProbeResult, handler: number) =>
		result.ran.slice(0, result.ran.indexOf(handler));
	const expected = new Map<number, number[]>();
	results.forEach((result, index) => {
		const handler = firstHandler(routes, result);
		if (handler === undefined || !requests[index]?.plain) return;
		const ranBefore = before(result, handler);
		const known = expected.get(handler);
		// Two plain paths can reach one handler; only what both ran is required.
		expected.set(handler, known ? known.filter((entry) => ranBefore.includes(entry)) : ranBefore);
	});
	const violations: string[] = [];
	results.forEach((result, index) => {
		const handler = firstHandler(routes, result);
		if (handler === undefined) return;
		const ranBefore = before(result, handler);
		const skipped = (expected.get(handler) ?? []).filter((entry) => !ranBefore.includes(entry));
		if (skipped.length > 0)
			violations.push(
				`${describeRequest(requests[index] as ProbeRequest)} ran ${describeEntry(routes, handler)} without ${skipped.map((entry) => describeEntry(routes, entry)).join(", ")}`,
			);
	});
	return violations;
}
