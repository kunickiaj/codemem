/**
 * What a viewer refuses when it listens beyond this machine.
 *
 * Such a viewer answers any program on the network that can reach its port. It keeps
 * serving reads, capture and memory tools, which is what a container that serves other
 * hosts is for. It does not change who receives memories, and it does not spend the
 * coordinator admin secret for a caller it cannot identify:
 *
 * - every request under /api/coordinator/admin, reads included, because they use the
 *   admin secret and list other people's devices;
 * - every request that changes something under /api/sync or /api/config.
 *
 * The person running the viewer can allow both with CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN.
 * That switch is an environment variable and never a config key, so nothing that writes
 * config, the viewer included, can turn it on.
 */
import type { Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { type ViewerAuthorityOptions, viewerListenerReach } from "./viewer-authority.js";

export const VIEWER_NETWORK_ADMIN_ENV = "CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN";
export const VIEWER_NETWORK_ADMIN_DISABLED = "viewer_network_admin_disabled";

const MESSAGE =
	"This Viewer listens on the network, so sharing, sync settings and config can't be changed here. Change them from a Viewer on the same machine or with the codemem CLI.";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface NetworkAdminGuardOptions {
	/** The listener the viewer is bound to. */
	viewerAuthority: ViewerAuthorityOptions;
	/** GET paths that change state, the same list the origin guard uses. */
	unsafeGetPathPrefixes?: readonly string[];
	/** The process environment. A test passes its own. */
	env?: NodeJS.ProcessEnv;
}

function switchedOn(env: NodeJS.ProcessEnv): boolean {
	const value = (env[VIEWER_NETWORK_ADMIN_ENV] ?? "").trim().toLowerCase();
	return value === "1" || value === "true";
}

/** Registers the refusals. Call before any route under the paths it covers. */
export function registerNetworkAdminGuard(
	app: Hono,
	options: NetworkAdminGuardOptions | undefined,
): void {
	// A caller that embeds the app without a listener checks its own boundary.
	if (!options) return;
	const env = options.env ?? process.env;
	// An unreadable listener counts as the network: only a known loopback listener is local.
	const refused = () =>
		viewerListenerReach(options.viewerAuthority) !== "this_machine" && !switchedOn(env);
	const changesState = (c: Context) =>
		!SAFE_METHODS.has(c.req.method) ||
		(c.req.method !== "OPTIONS" &&
			(options.unsafeGetPathPrefixes ?? []).some((prefix) => c.req.path.startsWith(prefix)));
	const refuse = (c: Context) =>
		c.json({ error: VIEWER_NETWORK_ADMIN_DISABLED, message: MESSAGE }, 403);

	const everyRequest = createMiddleware(async (c, next) => (refused() ? refuse(c) : next()));
	const changes = createMiddleware(async (c, next) =>
		changesState(c) && refused() ? refuse(c) : next(),
	);
	app.use("/api/coordinator/admin", everyRequest);
	app.use("/api/coordinator/admin/*", everyRequest);
	app.use("/api/sync/*", changes);
	app.use("/api/config", changes);
	app.use("/api/config/*", changes);
}
