import type { Context, Hono } from "hono";
import type { DeviceAuthLinkDeps } from "./coordinator-device-auth-link.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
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
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";
import {
	readSourceAttachmentAck,
	SOURCE_ATTACHMENT_ACK_PATH,
} from "./source-attachment-ack-wire.js";
import {
	readSourceAttachmentAdminRequest,
	SOURCE_ATTACHMENT_ADMIN_PATH,
	TEST_SOURCE_ATTACHMENT_ADMIN_PATH,
} from "./source-attachment-admin-wire.js";
import {
	readSourceAttachmentRecovery,
	SOURCE_ATTACHMENT_RECOVERY_PATH,
} from "./source-attachment-recovery-wire.js";

// Room for MAX_PROJECT_MOVE_EXCLUSIONS device IDs of ordinary length.
const MAX_BODY_BYTES = 96 * 1024;

interface SignedRequest {
	method: string;
	url: string;
	groupId: string;
	body: Uint8Array;
	deviceId: string | null;
	signature: string | null;
	timestamp: string | null;
	nonce: string | null;
}

interface ProjectMoveRouteDeps extends Pick<DeviceAuthLinkDeps, "rateLimitedResponse"> {
	storeFactory(): CoordinatorStore;
	authorizeAdmin(secret: string | undefined): { ok: boolean; error: string };
	authorizeRequest(
		store: CoordinatorStore,
		request: SignedRequest,
	): Promise<{ ok: boolean; error: string; enrollment: CoordinatorEnrollment | null }>;
	authErrorStatus(error: string): 401 | 403 | 409;
	readRequestBytes(c: Context, maxBytes: number): Promise<Uint8Array | null>;
	parseJsonObject(raw: Uint8Array): Record<string, unknown> | null;
	sourceAttachmentAck?: boolean;
	/** Serves the admin's preview, prepare and commit of a Space's Projects. */
	sourceAttachmentAdmin?: boolean;
	testSourceAttachmentRecovery?: boolean;
}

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

async function adminMove(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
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

/** The signed caller's enrollment in the group, or the denial to answer with. */
async function signedCaller(
	c: Context,
	deps: ProjectMoveRouteDeps,
	store: CoordinatorStore,
	groupId: string,
	body: Uint8Array = new Uint8Array(),
): Promise<Response | CoordinatorEnrollment> {
	const auth = await deps.authorizeRequest(store, {
		method: c.req.method,
		url: c.req.url,
		groupId,
		body,
		deviceId: c.req.header("X-Opencode-Device") ?? null,
		signature: c.req.header("X-Opencode-Signature") ?? null,
		timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
		nonce: c.req.header("X-Opencode-Nonce") ?? null,
	});
	if (!auth.ok || !auth.enrollment)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: auth.error }, deps.authErrorStatus(auth.error))
		);
	const limited = deps.rateLimitedResponse(c, String(auth.enrollment.device_id), {
		authenticated: true,
	});
	return limited ?? auth.enrollment;
}

async function listMoves(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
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

async function sourceHistory(
	c: Context,
	store: CoordinatorStore,
	groupId: string,
	sourceScopeId: string,
	caller: CoordinatorEnrollment,
) {
	const nonce = c.req.header("X-Opencode-Nonce");
	if (!nonce || !sourceScopeId || sourceScopeId !== sourceScopeId.trim())
		return c.json({ error: "invalid_source_history_request" }, 400);
	const scope = await store.getScopeAuthorization({ groupId, scopeId: sourceScopeId });
	if (
		scope.kind !== "authorized" ||
		scope.scope.kind === "managed_project" ||
		!scope.members.some(
			({ enrollment }) =>
				enrollment.device_id === caller.device_id && enrollment.public_key === caller.public_key,
		)
	)
		return c.json({ error: "source_history_not_authorized" }, 403);
	const history = await store.readSourceAttachmentHistory?.(groupId, sourceScopeId);
	if (!history) return c.json({ error: "source_history_unavailable" }, 503);
	return c.json({ ...history, request_nonce: nonce });
}

/**
 * The admin route that moves one Project, and the device-signed read of every
 * move in the caller's group, or of the history for one authorized legacy source.
 */
export function registerCoordinatorProjectMoveRoutes(app: Hono, deps: ProjectMoveRouteDeps): void {
	app.post(PROJECT_MOVE_COMMIT_PATH, (c) => adminMove(c, deps));
	app.get(PROJECT_MOVES_PATH, (c) => listMoves(c, deps));
	if (deps.sourceAttachmentAck === true)
		app.post(SOURCE_ATTACHMENT_ACK_PATH, (c) => acknowledgeSource(c, deps));
	if (deps.sourceAttachmentAdmin === true)
		app.post(SOURCE_ATTACHMENT_ADMIN_PATH, (c) => sourceAttachmentAdmin(c, deps));
	// The admin needs recovery to cancel an expired attempt, which ends the Space's pause.
	if (deps.sourceAttachmentAdmin === true || deps.testSourceAttachmentRecovery === true)
		app.post(SOURCE_ATTACHMENT_RECOVERY_PATH, (c) => recoverSource(c, deps));
	if (deps.testSourceAttachmentRecovery === true)
		app.post(TEST_SOURCE_ATTACHMENT_ADMIN_PATH, (c) => sourceAttachmentAdmin(c, deps));
	app.put(PROJECT_INVENTORY_PATH, (c) => putInventory(c, deps));
	app.get(ADMIN_PROJECT_INVENTORY_PATH, (c) => listInventory(c, deps));
}

async function sourceAttachmentAdmin(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const admin = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!admin.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: admin.error }, 401)
		);
	if (new URL(c.req.url).search) return c.json({ error: "invalid_source_approval" }, 400);
	const raw = await deps.readRequestBytes(c, MAX_BODY_BYTES);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const request = readSourceAttachmentAdminRequest(deps.parseJsonObject(raw));
	if (!request) return c.json({ error: "invalid_source_approval" }, 400);
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, request.key.groupId, raw);
		if (caller instanceof Response) return caller;
		const nonce = c.req.header("X-Opencode-Nonce");
		const keyId = await ed25519KeyIdForRevocation(caller.public_key);
		if (!nonce || !keyId) return c.json({ error: "source_approval_unavailable" }, 503);
		const proof = {
			deviceId: caller.device_id,
			keyId,
		};
		const result =
			request.action === "commit"
				? await store.commitSourceAttachment?.(request, proof)
				: await store.previewOrPrepareSourceAttachment?.(request, proof);
		if (!result) return c.json({ error: "source_approval_unavailable" }, 503);
		if (result.kind === "refused") return c.json({ error: result.reason }, 409);
		return c.json({ ...result, request_nonce: nonce });
	} catch {
		return c.json({ error: "source_approval_unavailable" }, 503);
	} finally {
		await store.close();
	}
}

async function recoverSource(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const admin = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!admin.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: admin.error }, 401)
		);
	if (new URL(c.req.url).search) return c.json({ error: "invalid_source_recovery" }, 400);
	const raw = await deps.readRequestBytes(c, 4096);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const request = readSourceAttachmentRecovery(deps.parseJsonObject(raw));
	if (!request) return c.json({ error: "invalid_source_recovery" }, 400);
	const { key, action, sourceGeneration } = request;
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, key.groupId, raw);
		if (caller instanceof Response) return caller;
		const nonce = c.req.header("X-Opencode-Nonce");
		const keyId = await ed25519KeyIdForRevocation(caller.public_key);
		if (!nonce || !keyId || !store.recoverSourceAttachment)
			return c.json({ error: "source_recovery_unavailable" }, 503);
		const result = await store.recoverSourceAttachment(key, action, {
			deviceId: caller.device_id,
			keyId,
			sourceGeneration,
		});
		if (result.kind === "refused") return c.json({ error: result.reason }, 409);
		return c.json({ kind: result.kind, request_nonce: nonce });
	} catch {
		return c.json({ error: "source_recovery_unavailable" }, 503);
	} finally {
		await store.close();
	}
}

async function acknowledgeSource(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
	c.header("Cache-Control", "no-store");
	if (new URL(c.req.url).search) return c.json({ error: "invalid_source_ack" }, 400);
	const raw = await deps.readRequestBytes(c, 4096);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const request = readSourceAttachmentAck(deps.parseJsonObject(raw));
	if (!request) return c.json({ error: "invalid_source_ack" }, 400);
	const { key, sourceGeneration } = request;
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, key.groupId, raw);
		if (caller instanceof Response) return caller;
		const nonce = c.req.header("X-Opencode-Nonce");
		const keyId = await ed25519KeyIdForRevocation(caller.public_key);
		if (!nonce || !keyId || !store.acknowledgeSourceAttachment)
			return c.json({ error: "source_ack_unavailable" }, 503);
		const result = await store.acknowledgeSourceAttachment(key, {
			deviceId: caller.device_id,
			keyId,
			sourceGeneration,
		});
		if (result.kind !== "acknowledged") return c.json({ error: result.reason }, 409);
		return c.json({ kind: result.kind, request_nonce: nonce });
	} catch {
		return c.json({ error: "source_ack_unavailable" }, 503);
	} finally {
		await store.close();
	}
}

async function putInventory(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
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

async function listInventory(c: Context, deps: ProjectMoveRouteDeps): Promise<Response> {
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
