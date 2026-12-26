import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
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
import { instrumentCanonicalRoutes, isGlobalGuard } from "./routing-guard-test-harness.js";

const ORIGIN = "https://coordinator.example.test";
const UNLIMITED: InMemoryRequestRateLimiter = { check: () => ({ allowed: true, retryAfterS: 0 }) };

async function browserOptions(store: BetterSqliteCoordinatorStore) {
	const issuer = "https://accounts.google.com";
	const snapshot = captureCoordinatorBrowserAuthOptions({
		config: {
			enabled: true,
			coordinatorId: "coordinator-a",
			issuer,
			revision: "a".repeat(64),
			redirectUri: PROVIDER.redirectUri,
			clientId: PROVIDER.clientId,
			clientSecret: PROVIDER.clientSecret,
		},
		csrfKey: await importBrowserCsrfKey(randomBytes(32)),
		oidcOptions: { fetch: oidcFixture({ issuer }).fetch },
	});
	const browser = await createCoordinatorBrowserAuth(snapshot, store, UNLIMITED);
	if (!browser.ok) throw new Error(`Browser fixture failed: ${browser.error}`);
	return {
		kind: "ready",
		auth: browser.auth,
		storeFactory: () => store,
		clientKey: () => "routing-test-client",
		clientAddress: () => "192.0.2.1",
	} as const;
}

it.each(["default", "unavailable", "ready"] as const)(
	"runs the coordinator request guard before canonical route handlers with browser auth %s",
	async (browserState) => {
		const store = new BetterSqliteCoordinatorStore(":memory:", { authClock: () => NOW });
		try {
			let browserAuth: CreateCoordinatorAppOptions["browserAuth"];
			if (browserState === "ready") browserAuth = await browserOptions(store);
			if (browserState === "unavailable") browserAuth = { kind: "unavailable" };
			const requestVerifier = vi.fn(async () => false);
			const storeFactory = vi.fn(() => store);
			const app = createCoordinatorApp({
				storeFactory,
				runtime: { adminSecret: () => "routing-fixture", now: () => new Date(NOW).toISOString() },
				requestVerifier,
				requestRateLimit: { limiter: UNLIMITED },
				sourceAttachmentAck: true,
				sourceAttachmentAdmin: true,
				browserAuth,
			});
			const globals = app.routes.flatMap((route, index) => (isGlobalGuard(route) ? [index] : []));
			expect(globals).toEqual([0]);
			expect(app.routes.length).toBeGreaterThan(50);

			expect(await instrumentCanonicalRoutes(app).verify(ORIGIN)).toEqual([]);
			expect(storeFactory).not.toHaveBeenCalled();
			expect(requestVerifier).not.toHaveBeenCalled();
		} finally {
			await store.close();
		}
	},
);
