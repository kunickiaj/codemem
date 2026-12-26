import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import {
	instrumentCanonicalRoutes,
	isGlobalGuard,
} from "../../core/src/routing-guard-test-harness.js";
import { type AppOptions, createApp } from "./index.js";

const HOST = "127.0.0.1";
const SCOPED_GUARDS = [
	"/api/memories/*",
	"/api/memory",
	"/api/memory/:id/context",
	"/api/pi/sessions/search",
];
let staticDir: string | undefined;

afterEach(() => {
	vi.unstubAllEnvs();
	if (staticDir) rmSync(staticDir, { recursive: true, force: true });
});

function fixture() {
	staticDir = mkdtempSync(join(tmpdir(), "codemem-routing-guards-"));
	writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Viewer fixture</title>");
	vi.stubEnv("CODEMEM_VIEWER_STATIC_DIR", staticDir);
	vi.stubEnv("CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN", "");
	let port = 38888;
	const getListenerAddress = () => ({ host: HOST, port, address: HOST });
	const storeFactory = vi.fn(() => {
		throw new Error("The route-order fixture does not open a store");
	});
	const app = createApp({
		storeFactory,
		viewerAuthority: { getListenerAddress },
		accountLink: {
			getListenerAddress,
			readContext: vi.fn(),
			registry: {} as NonNullable<NonNullable<AppOptions["accountLink"]>["registry"]>,
			ownerRecovery: {} as NonNullable<NonNullable<AppOptions["accountLink"]>["ownerRecovery"]>,
		},
		memoryToolCall: vi.fn(),
		createDeviceRemovalRefreshHooks: vi.fn(),
	});
	return {
		app,
		storeFactory,
		get origin() {
			return `http://${HOST}:${port}`;
		},
		setPort(actualPort: number) {
			port = actualPort;
		},
	};
}

async function viewerHeaders({ app, origin }: ReturnType<typeof fixture>) {
	const response = await app.request(`${origin}/api/account/session`, {
		headers: { Host: new URL(origin).host },
	});
	expect(response.status).toBe(200);
	const { csrfToken } = (await response.json()) as { csrfToken: string };
	expect(csrfToken).toBeTruthy();
	return { Host: new URL(origin).host, Origin: origin, "X-Codemem-Account-Csrf": csrfToken };
}

it("runs the Viewer request guards before handlers on their canonical routes", async () => {
	const viewer = fixture();
	const { routes } = viewer.app;
	const globals = routes.flatMap((route, index) => (isGlobalGuard(route) ? [index] : []));
	expect(globals).toHaveLength(5);
	expect(globals.slice(0, 2)).toEqual([0, 1]);
	const firstNonAccount = routes.findIndex(
		(route) => !isGlobalGuard(route) && !route.path.startsWith("/api/account"),
	);
	expect(Math.max(...globals)).toBeLessThan(firstNonAccount);
	const scoped = routes.filter(
		(route) => route.method === "ALL" && SCOPED_GUARDS.includes(route.path),
	);
	expect(new Set(scoped.map(({ path }) => path))).toEqual(new Set(SCOPED_GUARDS));
	const traced = instrumentCanonicalRoutes(
		viewer.app,
		(route) => isGlobalGuard(route) || scoped.includes(route),
	);

	expect(await traced.verify(viewer.origin, await viewerHeaders(viewer))).toEqual([]);
	expect(viewer.storeFactory).not.toHaveBeenCalled();
});

it.runIf(process.env.CODEMEM_ROUTING_GUARD_EXHAUSTIVE === "1")(
	"keeps the same guard order for canonical routes on the Viewer listener",
	async () => {
		const viewer = fixture();
		const traced = instrumentCanonicalRoutes(
			viewer.app,
			(route) =>
				isGlobalGuard(route) || (route.method === "ALL" && SCOPED_GUARDS.includes(route.path)),
		);
		const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
			const listener = serve(
				{ fetch: traced.app.fetch, hostname: HOST, port: 0 },
				(info: AddressInfo) => {
					viewer.setPort(info.port);
					resolve(listener);
				},
			);
		});
		try {
			expect(await traced.verify(viewer.origin, await viewerHeaders(viewer), fetch)).toEqual([]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	},
);
