/**
 * What a viewer refuses when it listens beyond this machine.
 *
 * Such a viewer answers any program on the network that can reach its port. It keeps
 * serving reads, capture and the memory tools a host uses, which is what a container
 * that serves other hosts is for. It does not change who receives memories, hand out
 * invitation links, or spend its credentials for a caller it cannot identify. It refuses:
 *
 * - every request under /api/coordinator/admin, reads included, because they use the
 *   admin secret and list other people's devices;
 * - the other reads that use the admin secret or return an invitation link: one share
 *   operation, a Project invitation, bootstrap grants, and the Project record preview and remotes;
 * - every request that changes something under /api/sync or /api/config;
 * - changes to a memory's visibility, Project or ownership, which decide who receives it;
 * - forgetting a memory, through its route or the memory tool, because it cannot be undone;
 * - the join requests in the sync status, which are read with the admin secret. The status
 *   itself is still answered, without them;
 *
 * The lists of paths below give those callers a clear answer. They are not what keeps the
 * admin secret from them: every request on such a listener also runs inside
 * `runWithoutCoordinatorAdmin`, so a route that is missing from the lists, or added
 * later, still cannot send the secret.
 * - the observer model check, which calls the model provider with the stored key.
 *
 * Saving a memory stays open: capture already lets a host add content, and a host on
 * another machine saves through this viewer.
 *
 * The person running the viewer can allow all of it with CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN.
 * That switch is an environment variable and never a config key, so nothing that writes
 * config, the viewer included, can turn it on.
 */
import { runWithoutCoordinatorAdmin } from "@codemem/core";
import type { Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { type ViewerAuthorityOptions, viewerListenerReach } from "./viewer-authority.js";

export const VIEWER_NETWORK_ADMIN_ENV = "CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN";
export const VIEWER_NETWORK_ADMIN_DISABLED = "viewer_network_admin_disabled";

const MESSAGE =
	"This Viewer listens on the network, so it does not change sharing or settings, show invitations, or forget memories. Use a Viewer on the same machine or the codemem CLI.";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Refused whatever the method: these use the admin secret or return an invitation link. */
const EVERY_REQUEST = [
	"/api/coordinator/admin",
	"/api/coordinator/admin/*",
	"/api/sync/devices/removals",
	// What an admin check found about other people's devices.
	"/api/sync/devices/refused-access",
	"/api/sync/recipient-policy/v1/device-inventory",
	"/api/sync/share-operations/:operationId",
	"/api/sync/share-operations/:operationId/*",
	"/api/sync/project-invites/*",
	"/api/sync/bootstrap-grants",
	"/api/sync/bootstrap-grants/*",
	"/api/sync/space-access",
	"/api/sync/space-access/*",
	// Its copy of a Team names the same people and devices without asking the coordinator.
	"/api/sync/team-access/*",
	// Email addresses and invitation links.
	"/api/sync/team-invitations/*",
	"/api/sync/space-invitations/*",
	"/api/sync/admin-work/*",
	"/api/sync/new-project",
	"/api/sync/new-project/*",
	// Named one by one: a wildcard here also matches the read-only list at the base path.
	"/api/sync/project-records/v1/remotes",
	"/api/sync/project-records/v1/preview",
	"/api/sync/project-records/v1/apply",
];

/** Refused when the request changes something. Reads under these stay open. */
const CHANGES = [
	"/api/sync/*",
	"/api/config",
	"/api/config/*",
	"/api/memories/visibility",
	"/api/memories/correction",
	"/api/memories/project",
	"/api/memories/ownership/*",
	"/api/memories/forget",
	"/api/observer-model-check",
];

/**
 * Reads that stay open and need to know the viewer is refusing: the sync status leaves
 * out what it would fetch with the admin secret, and the runtime read tells the page.
 */
const MARKED = ["/api/sync/status", "/api/runtime"];
const ADMIN_REFUSED = "viewerNetworkAdminRefused";

/**
 * True when the request reached a viewer on a network listener that has not allowed
 * admin from the network. Only the reads in `MARKED` can ask.
 */
export function networkAdminRefused(c: Context): boolean {
	return c.get(ADMIN_REFUSED as never) === true;
}

/** Memory tools refused when called through /api/memory-tools/:name. */
const REFUSED_TOOLS = new Set(["memory_forget"]);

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
	// The tool route answers errors as { error: { code, message } }, so this one does too.
	const tools = createMiddleware(async (c, next) =>
		REFUSED_TOOLS.has(c.req.param("name") ?? "") && refused()
			? c.json({ error: { code: VIEWER_NETWORK_ADMIN_DISABLED, message: MESSAGE } }, 403)
			: next(),
	);
	const marked = createMiddleware(async (c, next) => {
		if (refused()) c.set(ADMIN_REFUSED as never, true as never);
		await next();
	});
	const withoutAdminSecret = createMiddleware(async (_c, next) =>
		refused() ? runWithoutCoordinatorAdmin(() => next()) : next(),
	);
	app.use("*", withoutAdminSecret);
	for (const path of MARKED) app.use(path, marked);
	for (const path of EVERY_REQUEST) app.use(path, everyRequest);
	for (const path of CHANGES) app.use(path, changes);
	app.use("/api/memory-tools/:name", tools);
}
