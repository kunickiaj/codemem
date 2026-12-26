import type { Context } from "hono";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

/** Room for the largest edit that is allowed, with IDs of ordinary length. */
const MAX_BODY_BYTES = 512 * 1024;

export type Fields = Record<string, unknown>;

export const hasOnly = (fields: Fields, names: readonly string[]) =>
	Object.keys(fields).length === names.length && names.every((name) => name in fields);
export const isText = (value: unknown): value is string => typeof value === "string";
export const isFields = (value: unknown): value is Fields =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export interface AccessCall {
	readonly store: CoordinatorStore;
	readonly groupId: string;
	readonly caller: CoordinatorEnrollment;
	/** Empty for a GET. */
	readonly body: Fields;
}

interface AccessRoute {
	invalid(): Response;
	unavailable(): Response;
	answer(call: AccessCall): Promise<Response>;
}

/** Serves only a request with the admin secret and the signature of a device in the group. */
export async function serveAccessRoute(
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	route: AccessRoute,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const admin = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!admin.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: admin.error }, 401)
		);
	if (new URL(c.req.url).search) return route.invalid();
	const raw = await deps.readRequestBytes(c, MAX_BODY_BYTES);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const body = c.req.method === "GET" ? {} : deps.parseJsonObject(raw);
	if (!body) return route.invalid();
	const groupId = String(c.req.param("group_id") ?? "");
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, groupId, raw);
		if (caller instanceof Response) return caller;
		return await route.answer({ store, groupId, caller, body });
	} catch {
		// A write that failed here may still have been applied. The caller reads the state again.
		return route.unavailable();
	} finally {
		await store.close();
	}
}
