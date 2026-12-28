import type { Context, Hono } from "hono";
import type { DeviceAuthLinkDeps } from "./coordinator-device-auth-link.js";
import type {
	SpaceCoordinatorIdPlan,
	SpaceCoordinatorIdRefusal,
} from "./coordinator-space-coordinator-id.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

const PATH = "/v1/admin/groups/:group_id/scopes/:scope_id/coordinator-id";

interface SpaceCoordinatorIdRouteDeps
	extends Pick<DeviceAuthLinkDeps, "readRequestBytes" | "parseJsonObject" | "rateLimitedResponse"> {
	storeFactory(): CoordinatorStore;
	authorizeAdmin(secret: string | undefined): { ok: boolean; error: string };
	/** The coordinator's own ID, or null when its configuration doesn't name one. */
	readonly coordinatorId: string | null;
}

const UNAVAILABLE = { error: "coordinator_id_change_unavailable" };
const NOT_FOUND = new Set(["group_not_found", "scope_not_found"]);

function respond(c: Context, result: SpaceCoordinatorIdPlan | SpaceCoordinatorIdRefusal): Response {
	if (result.kind === "plan") {
		const { before, after, currentDevices, digest } = result;
		return c.json({ before, after, current_devices: currentDevices, digest });
	}
	const { reason, ids } = result;
	if (reason === "scope_membership_authority_unavailable") return c.json({ error: reason }, 503);
	return c.json({ error: reason, ids }, NOT_FOUND.has(reason) ? 404 : 409);
}

/** The request's fields, or null when they aren't exactly the ones this route takes. */
function requestFrom(data: Record<string, unknown> | null, preview: boolean) {
	const names = preview ? ["undo"] : ["undo", "digest"];
	if (!data || Object.keys(data).length !== names.length) return null;
	const { undo, digest = "" } = data;
	if (typeof undo !== "boolean" || typeof digest !== "string") return null;
	if (!names.every((name) => name in data)) return null;
	return { undo, digest };
}

/** The admin's request, or the response that refuses it. */
async function adminRequest(c: Context, deps: SpaceCoordinatorIdRouteDeps, preview: boolean) {
	const auth = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!auth.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: auth.error }, 401)
		);
	const limited = deps.rateLimitedResponse(c, "admin", { authenticated: true });
	if (limited) return limited;
	const raw = await deps.readRequestBytes(c, 4096);
	if (raw == null) return c.json({ error: "body_too_large" }, 413);
	return requestFrom(deps.parseJsonObject(raw), preview) ?? c.json({ error: "invalid_input" }, 400);
}

async function serve(c: Context, deps: SpaceCoordinatorIdRouteDeps, preview: boolean) {
	c.header("Cache-Control", "no-store");
	const request = await adminRequest(c, deps, preview);
	if (request instanceof Response) return request;
	const target = {
		groupId: String(c.req.param("group_id") ?? ""),
		scopeId: String(c.req.param("scope_id") ?? ""),
		coordinatorId: deps.coordinatorId,
		undo: request.undo,
	};
	const store = deps.storeFactory();
	try {
		const operations = store.spaceCoordinatorIds;
		if (!operations) return c.json(UNAVAILABLE, 503);
		if (preview) return respond(c, await operations.preview(target));
		return respond(c, await operations.apply({ ...target, digest: request.digest }));
	} catch {
		// After a failed write, only a new preview tells whether the ID is there.
		return c.json(UNAVAILABLE, 503);
	} finally {
		await store.close();
	}
}

/** Previews and writes the coordinator's own ID on a Space that was created without one. */
export function registerCoordinatorSpaceCoordinatorIdRoutes(
	app: Hono,
	deps: SpaceCoordinatorIdRouteDeps,
): void {
	app.post(`${PATH}/preview`, (c) => serve(c, deps, true));
	app.post(PATH, (c) => serve(c, deps, false));
}
