import type { Context, Hono } from "hono";
import {
	ADMIN_PROJECT_INVENTORY_PATH,
	PROJECT_INVENTORY_MAX_BYTES,
	PROJECT_INVENTORY_MAX_ITEMS,
	PROJECT_INVENTORY_PATH,
	parseInventoryEntry,
} from "./coordinator-project-inventory.js";
import {
	type CommitProjectMoveInput,
	type CommitProjectMoveResult,
	MAX_PROJECT_MOVE_EXCLUSIONS,
	PROJECT_MOVE_COMMIT_PATH,
	PROJECT_MOVES_PATH,
} from "./coordinator-project-moves.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import {
	registerSourceAttachmentRoutes,
	sourceHistory,
} from "./coordinator-source-attachment-route.js";

// Room for MAX_PROJECT_MOVE_EXCLUSIONS device IDs of ordinary length.
const MAX_BODY_BYTES = 96 * 1024;

const text = (data: Record<string, unknown>, key: string) =>
	typeof data[key] === "string" ? data[key].trim() : "";

/** The move a body asks for, or the error to answer with. */
function parseMoveBody(
	groupId: string,
	data: Record<string, unknown> | null,
): CommitProjectMoveInput | { error: string } {
	if (!data) return { error: "invalid_json" };
	for (const key of ["source_scope_id", "boundary_scope_id", "device_id"])
		if (!text(data, key)) return { error: `${key}_required` };
	if (!groupId) return { error: "group_id_required" };
	const excluded = data.excluded_device_ids;
	if (
		!Array.isArray(excluded) ||
		excluded.length > MAX_PROJECT_MOVE_EXCLUSIONS ||
		!excluded.every((id) => typeof id === "string" && id.trim())
	)
		return { error: "excluded_device_ids_invalid" };
	const seq = data.team_removal_seq;
	if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)
		return { error: "team_removal_seq_required" };
	return {
		groupId,
		sourceScopeId: text(data, "source_scope_id"),
		boundaryScopeId: text(data, "boundary_scope_id"),
		deviceId: text(data, "device_id"),
		excludedDeviceIds: excluded as string[],
		teamRemovalSeq: data.team_removal_seq as number,
	};
}

function moveResponse(c: Context, result: CommitProjectMoveResult): Response {
	if (result.kind === "moved") return c.json({ move: result.move, repeated: result.repeated });
	if (result.kind === "refused")
		return c.json(
			{ error: "project_move_refused", reason: result.reason, device_ids: result.deviceIds },
			409,
		);
	return c.json({ error: "project_moves_unavailable" }, 503);
}

async function adminMove(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
	const auth = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!auth.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: auth.error }, 401)
		);
	const limited = deps.rateLimitedResponse(c, "admin", { authenticated: true });
	if (limited) return limited;
	const raw = await deps.readRequestBytes(c, MAX_BODY_BYTES);
	if (raw == null) return c.json({ error: "body_too_large" }, 413);
	const groupId = String(c.req.param("group_id") ?? "").trim();
	const input = parseMoveBody(groupId, deps.parseJsonObject(raw));
	if ("error" in input) return c.json({ error: input.error }, 400);
	const store = deps.storeFactory();
	try {
		return moveResponse(c, await store.commitProjectMove(input));
	} catch {
		return c.json({ error: "project_moves_unavailable" }, 503);
	} finally {
		await store.close();
	}
}

async function listMoves(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
	const sourceScopeId = c.req.query("source_scope_id");
	if (sourceScopeId !== undefined) c.header("Cache-Control", "no-store");
	const groupId = (c.req.query("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, groupId);
		if (caller instanceof Response) return caller;
		if (sourceScopeId !== undefined)
			return await sourceHistory(c, store, groupId, sourceScopeId, caller);
		const moves = await store.listProjectMoves(groupId);
		if (!moves) return c.json({ error: "project_moves_unavailable" }, 503);
		return c.json({ moves });
	} catch {
		const error =
			sourceScopeId === undefined ? "project_moves_unavailable" : "source_history_unavailable";
		return c.json({ error }, 503);
	} finally {
		await store.close();
	}
}

/**
 * The admin route that moves one Project, and the device-signed read of every
 * move in the caller's group, or of the history for one authorized legacy source.
 */
export function registerCoordinatorProjectMoveRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.post(PROJECT_MOVE_COMMIT_PATH, (c) => adminMove(c, deps));
	app.get(PROJECT_MOVES_PATH, (c) => listMoves(c, deps));
	registerSourceAttachmentRoutes(app, deps);
	app.put(PROJECT_INVENTORY_PATH, (c) => putInventory(c, deps));
	app.get(ADMIN_PROJECT_INVENTORY_PATH, (c) => listInventory(c, deps));
}

async function putInventory(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
	const raw = await deps.readRequestBytes(c, PROJECT_INVENTORY_MAX_BYTES);
	if (raw == null) return c.json({ error: "body_too_large" }, 413);
	const data = deps.parseJsonObject(raw);
	const groupId = data && text(data, "group_id");
	if (
		!groupId ||
		!Array.isArray(data?.projects) ||
		data.projects.length > PROJECT_INVENTORY_MAX_ITEMS
	)
		return c.json({ error: "project_inventory_invalid" }, 400);
	const projects = data.projects.map(parseInventoryEntry);
	if (projects.some((entry) => entry === null))
		return c.json({ error: "project_inventory_invalid" }, 400);
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, groupId, raw);
		if (caller instanceof Response) return caller;
		const result = await store.putProjectInventory({
			groupId,
			deviceId: caller.device_id,
			publicKey: caller.public_key,
			enrollmentCreatedAt: caller.created_at,
			projects: projects.filter((entry) => entry !== null),
		});
		if (result === "stored") return c.json({ ok: true });
		if (result === "refused") return c.json({ error: "project_inventory_refused" }, 403);
		return c.json({ error: "project_inventory_unavailable" }, 503);
	} catch {
		return c.json({ error: "project_inventory_unavailable" }, 503);
	} finally {
		await store.close();
	}
}

async function listInventory(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
	const auth = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	const limited = deps.rateLimitedResponse(c, auth.ok ? "admin" : c.req.path, {
		authenticated: auth.ok,
	});
	if (limited) return limited;
	if (!auth.ok) return c.json({ error: auth.error }, 401);
	const store = deps.storeFactory();
	try {
		const projects = await store.listProjectInventory(c.req.param("group_id") ?? "");
		if (!projects) return c.json({ error: "project_inventory_unavailable" }, 503);
		return c.json({ projects }, 200, { "Cache-Control": "no-store" });
	} catch {
		return c.json({ error: "project_inventory_unavailable" }, 503);
	} finally {
		await store.close();
	}
}
