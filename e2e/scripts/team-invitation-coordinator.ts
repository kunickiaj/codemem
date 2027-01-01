/**
 * The coordinator of the team-invitation scenario: the real app and SQLite store, with browser
 * sign-in, and with the review, approval and joining of invited people turned on. `coordinator
 * serve` offers none of these. Google is made up. It signs real tokens, and the app verifies them.
 *
 * Devices and browsers use HTTPS, through the TLS proxy of e2e/lib/coordinator-https.ts.
 */
import { DatabaseSync } from "node:sqlite";
// Only the CLI has this package. Resolving it from here would need a dependency of the repo root.
import { serve } from "../../packages/cli/node_modules/@hono/node-server/dist/index.mjs";
import { BetterSqliteCoordinatorStore } from "../../packages/core/src/better-sqlite-coordinator-store.ts";
import { personSignInApp } from "../../packages/core/src/coordinator-person-invitation-app-test-harness.ts";
import { answerOrLose, PUBLIC_HOST, publicUrl, REQUEST_LIMITS, serveTestPort } from "./made-up-google.ts";

const DB_PATH = "/data/coordinator.sqlite";

const { app, oidc } = await personSignInApp(() => new BetterSqliteCoordinatorStore(DB_PATH), {
	adminSecret: process.env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET,
	// The admin's device writes this address on the Spaces that it creates.
	coordinatorId: `https://${PUBLIC_HOST}`,
	redirectUri: `https://${PUBLIC_HOST}/auth/callback`,
	reviews: true,
	joins: true,
	readLimit: REQUEST_LIMITS.read,
	mutationLimit: REQUEST_LIMITS.mutation,
});

serve({
	hostname: "0.0.0.0",
	port: 7347,
	// The app checks for the platform's own Response, as on Workers, where it signs people in.
	overrideGlobalObjects: false,
	fetch: (request: Request, connection) =>
		answerOrLose(request, connection, () => app.fetch(new Request(publicUrl(request), request))),
});
serveTestPort(oidc, async (sql, deviceId) => {
	const file = new DatabaseSync(DB_PATH, { readOnly: true });
	const row = file.prepare(sql).get(deviceId);
	file.close();
	return Number(row?.n);
});
