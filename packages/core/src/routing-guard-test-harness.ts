import { Hono } from "hono";

type RegisteredRoute = Hono["routes"][number];

export function isGlobalGuard(route: RegisteredRoute): boolean {
	return route.method === "ALL" && (route.path === "/*" || route.path === "*");
}

function canonicalPath(pattern: string): string {
	const segments = pattern.split("/").map((segment) => {
		if (segment === "*") return "routing-fixture";
		if (segment.startsWith(":")) return "1";
		return segment;
	});
	const path = segments.join("/");
	return path.startsWith("/") ? path : `/${path}`;
}

function coversPath(pattern: string, path: string): boolean {
	const segments = pattern.split("/");
	const actual = path.split("/");
	for (let index = 0; index < segments.length; index++) {
		const segment = segments[index];
		if (segment === "*") return true;
		if (segment?.startsWith(":") && actual[index]) continue;
		if (segment !== actual[index]) return false;
	}
	return segments.length === actual.length;
}

type Send = (request: Request) => Response | Promise<Response>;

/** Replays method-specific routes with real middleware and stubbed handlers. */
export function instrumentCanonicalRoutes(
	source: Hono,
	isGuard: (route: RegisteredRoute) => boolean = isGlobalGuard,
) {
	const app = new Hono();
	const trace: number[] = [];
	source.routes.forEach(({ method, path, handler }, index) => {
		app.on(method, path, async (context, next) => {
			trace.push(index);
			if (method === "ALL") return handler(context, next);
			await next();
			return context.body(null, 204);
		});
	});

	async function verify(origin: string, headers?: RequestInit["headers"], send: Send = app.fetch) {
		const violations: string[] = [];
		for (const [index, route] of source.routes.entries()) {
			// Hono stores middleware and all-method handlers under the same method.
			if (route.method === "ALL") continue;
			const path = canonicalPath(route.path);
			const label = `${route.method} ${route.path}`;
			trace.length = 0;
			const response = await send(
				new Request(`${origin}${path}`, { method: route.method, headers }),
			);
			const reached = trace.indexOf(index);
			if (reached < 0) {
				violations.push(`${label}: handler not reached (${response.status})`);
				continue;
			}
			const beforeHandler = trace.slice(0, reached);
			source.routes.forEach((guard, guardIndex) => {
				if (!isGuard(guard) || !coversPath(guard.path, path)) return;
				if (isGlobalGuard(guard) && guardIndex >= index) return;
				if (!beforeHandler.includes(guardIndex)) {
					violations.push(`${label}: guard ${guard.path} at index ${guardIndex} did not run first`);
				}
			});
		}
		return violations;
	}

	return { app, verify };
}
