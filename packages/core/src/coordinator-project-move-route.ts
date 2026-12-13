import type { Context, Hono } from "hono";
import { PROJECT_MOVES_PATH } from "./coordinator-project-moves.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import {
	registerSourceAttachmentRoutes,
	sourceHistory,
} from "./coordinator-source-attachment-route.js";

/**
 * The device-signed read of one authorized legacy source's history, which a Space migration uses.
 * Without `source_scope_id` this path listed the group's automatic Project moves. The coordinator
 * no longer serves that list: it answers 404 as for any unknown route, and a released device
 * reads that as no move log.
 */
async function readSourceHistory(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
	const sourceScopeId = c.req.query("source_scope_id");
	if (sourceScopeId === undefined) return c.notFound();
	c.header("Cache-Control", "no-store");
	const groupId = (c.req.query("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, groupId);
		if (caller instanceof Response) return caller;
		return await sourceHistory(c, store, groupId, sourceScopeId, caller);
	} catch {
		return c.json({ error: "source_history_unavailable" }, 503);
	} finally {
		await store.close();
	}
}

/**
 * The Space migration's routes under `/v1/project-moves`. The automatic Project moves' admin
 * request, move list and Project inventory routes are gone, and requests to them get 404.
 */
export function registerCoordinatorProjectMoveRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.get(PROJECT_MOVES_PATH, (c) => readSourceHistory(c, deps));
	registerSourceAttachmentRoutes(app, deps);
}
