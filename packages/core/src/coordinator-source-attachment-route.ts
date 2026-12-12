/**
 * The coordinator routes of a Space migration: the signed history of one Space, the
 * admin's preview, prepare and commit of a Project's move, each device's acknowledgment,
 * and recovery of an attempt that expired.
 */
import type { Context, Hono } from "hono";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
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

// The limit the Project move routes use, which an approval with its exclusion list fits in.
const MAX_BODY_BYTES = 96 * 1024;

/** Registers the routes the API has turned on. The history read shares the Project moves path. */
export function registerSourceAttachmentRoutes(app: Hono, deps: CoordinatorSignedRouteDeps): void {
	if (deps.sourceAttachmentAck === true)
		app.post(SOURCE_ATTACHMENT_ACK_PATH, (c) => acknowledgeSource(c, deps));
	if (deps.sourceAttachmentAdmin === true)
		app.post(SOURCE_ATTACHMENT_ADMIN_PATH, (c) => sourceAttachmentAdmin(c, deps));
	// The admin needs recovery to cancel an expired attempt, which ends the Space's pause.
	if (deps.sourceAttachmentAdmin === true || deps.testSourceAttachmentRecovery === true)
		app.post(SOURCE_ATTACHMENT_RECOVERY_PATH, (c) => recoverSource(c, deps));
	if (deps.testSourceAttachmentRecovery === true)
		app.post(TEST_SOURCE_ATTACHMENT_ADMIN_PATH, (c) => sourceAttachmentAdmin(c, deps));
}

/** The signed history of one Space, for a caller that is a member of it. */
export async function sourceHistory(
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

async function sourceAttachmentAdmin(
	c: Context,
	deps: CoordinatorSignedRouteDeps,
): Promise<Response> {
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

async function recoverSource(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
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

async function acknowledgeSource(c: Context, deps: CoordinatorSignedRouteDeps): Promise<Response> {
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
