import type { MemoryStore } from "@codemem/core";
import { Hono } from "hono";
import {
	createInMemoryRequestRateLimiter,
	type InMemoryRequestRateLimiter,
} from "./request-rate-limit.js";
import { syncProtocolRoutes } from "./routes/sync.js";
import { getStore } from "./shared-store.js";
import type { SyncServerMode } from "./sync-server-mode.js";

export interface SyncAppOptions {
	storeFactory?: () => MemoryStore;
	/** How requests reach this app. Defaults to the plain HTTP sync listener. */
	mode?: SyncServerMode;
	/** Explicit direct GET /v1/ops selection. No default caller supplies this. */
	legacySourceOpsScopeIds?: ReadonlySet<string>;
	/** Explicit authenticated channel GET ops scopes. No default caller supplies this. */
	legacySourceChannelOpsScopeIds?: ReadonlySet<string>;
	/** Explicit authenticated channel GET snapshot scopes. No default caller supplies this. */
	legacySourceChannelSnapshotScopeIds?: ReadonlySet<string>;
	/** Explicit authenticated channel POST scopes. No default caller supplies this. */
	legacySourceChannelPostScopeIds?: ReadonlySet<string>;
	/** Explicit direct GET /v1/snapshot selection. No default caller supplies this. */
	legacySourceSnapshotScopeIds?: ReadonlySet<string>;
	/** Explicit direct POST /v1/ops selection. No default caller supplies this. */
	legacySourcePostScopeIds?: ReadonlySet<string>;
	/** Enables private assignments only on an explicitly constructed direct Noise channel. */
	privateProjectAssignment?: boolean;
	syncRequestRateLimit?: {
		limiter?: InMemoryRequestRateLimiter;
		readLimit?: number;
		mutationLimit?: number;
		unauthenticatedReadLimit?: number;
		unauthenticatedMutationLimit?: number;
	};
}

/** Keep the network listener limited to signature-authenticated peer protocol routes. */
export function createSyncApp(opts?: SyncAppOptions) {
	const storeFactory = opts?.storeFactory ?? getStore;
	const requestRateLimit = opts?.syncRequestRateLimit ?? {};
	const rateLimiter = requestRateLimit.limiter ?? createInMemoryRequestRateLimiter();
	const readLimit = Math.max(1, Math.trunc(requestRateLimit.readLimit ?? 120));
	const mutationLimit = Math.max(1, Math.trunc(requestRateLimit.mutationLimit ?? 30));
	const app = new Hono();
	app.route(
		"/",
		syncProtocolRoutes(storeFactory, {
			mode: opts?.mode,
			privateProjectAssignment: opts?.privateProjectAssignment,
			legacySourceOpsScopeIds: opts?.legacySourceOpsScopeIds,
			legacySourceChannelOpsScopeIds: opts?.legacySourceChannelOpsScopeIds,
			legacySourceChannelSnapshotScopeIds: opts?.legacySourceChannelSnapshotScopeIds,
			legacySourceChannelPostScopeIds: opts?.legacySourceChannelPostScopeIds,
			legacySourceSnapshotScopeIds: opts?.legacySourceSnapshotScopeIds,
			legacySourcePostScopeIds: opts?.legacySourcePostScopeIds,
			routeRateLimit: {
				limiter: rateLimiter,
				readLimit,
				mutationLimit,
				unauthenticatedReadLimit: Math.max(
					1,
					Math.trunc(requestRateLimit.unauthenticatedReadLimit ?? Math.min(20, readLimit)),
				),
				unauthenticatedMutationLimit: Math.max(
					1,
					Math.trunc(requestRateLimit.unauthenticatedMutationLimit ?? Math.min(10, mutationLimit)),
				),
			},
		}),
	);

	// Return a generic response for paths outside the peer protocol.
	app.all("*", (c) => c.json({ error: "not found" }, 404));
	return app;
}
