/**
 * The coordinator of the team-invitation scenario: the real app and SQLite store, with browser
 * sign-in, and with the review, approval and joining of invited people turned on. `coordinator
 * serve` offers none of these. Google is made up. It signs real tokens, and the app verifies them.
 *
 * Devices and browsers use HTTPS, through the TLS proxy of e2e/lib/coordinator-https.ts. The
 * second port stands for Google's sign-in page: the fake browser tells it which account to use.
 */
import { createServer } from "node:http";
// Only the CLI has this package. Resolving it from here would need a dependency of the repo root.
import { serve } from "../../packages/cli/node_modules/@hono/node-server/dist/index.mjs";
import { BetterSqliteCoordinatorStore } from "../../packages/core/src/better-sqlite-coordinator-store.ts";
import { personSignInApp } from "../../packages/core/src/coordinator-person-invitation-app-test-harness.ts";

const DB_PATH = "/data/coordinator.sqlite";
const PUBLIC_HOST = "coordinator:7443";

const { app, oidc } = await personSignInApp(() => new BetterSqliteCoordinatorStore(DB_PATH), {
	adminSecret: process.env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET,
	// The admin's device writes this address on the Spaces that it creates.
	coordinatorId: `https://${PUBLIC_HOST}`,
	redirectUri: `https://${PUBLIC_HOST}/auth/callback`,
	reviews: true,
	joins: true,
});

serve({
	hostname: "0.0.0.0",
	port: 7347,
	// The app checks for the platform's own Response, as on Workers, where it signs people in.
	overrideGlobalObjects: false,
	fetch: (request: Request) => {
		const url = new URL(request.url);
		// The proxy ends TLS, so the request no longer says that it came over HTTPS.
		if (url.host === PUBLIC_HOST) url.protocol = "https:";
		return app.fetch(new Request(url, request));
	},
});

createServer((request, response) => {
	const { searchParams } = new URL(request.url ?? "", "http://google");
	const [page = "", sub, email] = ["page", "sub", "email"].map((name) => searchParams.get(name) ?? "");
	// One sign-in at a time: the next token is for the account chosen last.
	Object.assign(oidc.claims, { sub, email, email_verified: true });
	response.end(oidc.authorize(page).href);
}).listen(7349, "0.0.0.0");
