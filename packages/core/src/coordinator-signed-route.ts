/**
 * What the coordinator's device-signed routes share: the services a route needs from the
 * API, and the check that a request is signed by a device enrolled in the group.
 */
import type { Context } from "hono";
import type { DeviceAuthLinkDeps } from "./coordinator-device-auth-link.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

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

export interface CoordinatorSignedRouteDeps
	extends Pick<DeviceAuthLinkDeps, "rateLimitedResponse"> {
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

/** The signed caller's enrollment in the group, or the denial to answer with. */
export async function signedCaller(
	c: Context,
	deps: Pick<
		CoordinatorSignedRouteDeps,
		"authorizeRequest" | "authErrorStatus" | "rateLimitedResponse"
	>,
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
