import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";
import {
	type ManagedTransferContext,
	type ManagedTransferDevicePin,
	type ManagedTransferPermissionReply,
	type ManagedTransferPermissionRequest,
	type ManagedTransferPermitCommand,
	managedTransferRequestBody,
	validManagedTransferContext,
	validManagedTransferPermitCommand,
} from "./managed-transfer-permission-contract.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { normalizedCoordinatorId } from "./sync-http-client.js";

const MAX_BODY_BYTES = 16 * 1024;
export const MANAGED_TRANSFER_PERMISSION_PATH = "/v1/managed-transfers/permission";

export interface ManagedTransferRouteOptions {
	enabled: true;
	coordinatorId: string;
}

export function registerManagedTransferPermissionRoute(
	app: Hono,
	deps: Omit<ManagedTransferAuthorityDeps, "coordinatorId" | "readCurrent" | "applyPermit">,
	options: ManagedTransferRouteOptions | undefined,
): void {
	if (options?.enabled !== true) return;
	const { coordinatorId } = options;
	if (
		typeof coordinatorId !== "string" ||
		!coordinatorId.startsWith("https://") ||
		coordinatorId.includes("?") ||
		normalizedCoordinatorId(coordinatorId) !== coordinatorId
	)
		throw new Error("Invalid managed transfer coordinator ID.");
	app.post(MANAGED_TRANSFER_PERMISSION_PATH, (c) =>
		managedTransferPermission(c, { ...deps, ...managedTransferStoreAuthority, coordinatorId }),
	);
}

export interface ManagedTransferAuthoritySnapshot {
	/** Exact window and pins derived from current authority, including the current revisions. */
	context: ManagedTransferContext;
	senderEnrollment: CoordinatorEnrollment;
	receiverEnrollment: CoordinatorEnrollment;
	decision: "allow" | "deny";
}

export interface ManagedTransferAuthorityDeps
	extends Pick<
		CoordinatorSignedRouteDeps,
		| "storeFactory"
		| "authorizeRequest"
		| "authErrorStatus"
		| "rateLimitedResponse"
		| "readRequestBytes"
	> {
	/** Server-owned normalized coordinator ID. Never infer it from a request header. */
	coordinatorId: string;
	/**
	 * Read from one current coordinator snapshot, using the primary when replicas are available.
	 * Check managed authority, active scope/group, revocations, both current enrollments and
	 * ownership bindings, membership epoch, and effective transfer permission together. Return
	 * null for missing, stale, or conflicting evidence. Never default a missing row to allow or
	 * construct evidence by echoing request fields. No production implementation is supplied here.
	 */
	readCurrent(
		store: CoordinatorStore,
		request: ManagedTransferPermissionRequest,
	): Promise<ManagedTransferAuthoritySnapshot | null>;
	/**
	 * The handler authenticates the role first. The adapter must bind the permit ID,
	 * requester, scope, revision and context digest before reporting success.
	 */
	applyPermit?: (
		store: CoordinatorStore,
		request: ManagedTransferPermissionRequest & { readonly permit: ManagedTransferPermitCommand },
	) => Promise<boolean>;
}

/** Use only the store's committed authority and exact permit operations. */
export const managedTransferStoreAuthority: Pick<
	ManagedTransferAuthorityDeps,
	"readCurrent" | "applyPermit"
> = {
	readCurrent: async (store, request) =>
		(await store.readCommittedManagedTransferPermission?.(request)) ?? null,
	applyPermit: async (store, request) =>
		(await store.applyManagedTransferPermit?.(request)) === true,
};

function parseRequest(raw: Uint8Array): ManagedTransferPermissionRequest | null {
	try {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
		const value = JSON.parse(text) as ManagedTransferPermissionRequest | null;
		if (
			value?.version !== 1 ||
			(value.requester !== "sender" && value.requester !== "receiver") ||
			!validManagedTransferContext(value) ||
			(value.permit !== undefined && !validManagedTransferPermitCommand(value.permit)) ||
			// The existing verifier emits exactly this v1 encoding. Reject duplicate fields
			// and alternate encodings instead of signing one interpretation and using another.
			managedTransferRequestBody(value, value.requester, value.permit) !== text
		)
			return null;
		return value;
	} catch {
		return null;
	}
}

async function enrollmentMatches(
	enrollment: CoordinatorEnrollment,
	pin: ManagedTransferDevicePin,
	groupId: string,
): Promise<boolean> {
	return (
		enrollment.enabled === 1 &&
		!enrollment.revoked &&
		enrollment.group_id === groupId &&
		enrollment.device_id === pin.deviceId &&
		enrollment.identity_id === pin.identityId &&
		enrollment.fingerprint === pin.fingerprint &&
		fingerprintPublicKey(enrollment.public_key) === pin.fingerprint &&
		(await ed25519KeyId(enrollment.public_key)) === pin.keyId
	);
}

async function currentDecision(
	snapshot: ManagedTransferAuthoritySnapshot | null,
	body: Uint8Array,
	request: ManagedTransferPermissionRequest,
	caller: CoordinatorEnrollment,
	nonce: string,
): Promise<ManagedTransferPermissionReply | null> {
	if (
		!snapshot ||
		(snapshot.decision !== "allow" && snapshot.decision !== "deny") ||
		managedTransferRequestBody(snapshot.context, request.requester, request.permit) !==
			new TextDecoder().decode(body)
	)
		return null;
	const currentCaller =
		request.requester === "sender" ? snapshot.senderEnrollment : snapshot.receiverEnrollment;
	if (caller.public_key !== currentCaller.public_key) return null;
	const [senderMatches, receiverMatches] = await Promise.all([
		enrollmentMatches(snapshot.senderEnrollment, request.sender, request.groupId),
		enrollmentMatches(snapshot.receiverEnrollment, request.receiver, request.groupId),
	]);
	if (!senderMatches || !receiverMatches) return null;
	return decisionReply(snapshot.context, snapshot.decision, body, nonce);
}

function decisionReply(
	context: ManagedTransferContext,
	decision: ManagedTransferPermissionReply["decision"],
	body: Uint8Array,
	nonce: string,
): ManagedTransferPermissionReply {
	return {
		version: 1,
		requestNonce: nonce,
		requestDigest: createHash("sha256").update(body).digest("hex"),
		authorityRevision: context.authorityRevision,
		membershipEpoch: context.membershipEpoch,
		decision,
	};
}

async function transferReply(
	deps: ManagedTransferAuthorityDeps,
	store: CoordinatorStore,
	request: ManagedTransferPermissionRequest,
	body: Uint8Array,
	caller: CoordinatorEnrollment,
	nonce: string,
): Promise<ManagedTransferPermissionReply | null> {
	const { permit } = request;
	if (permit && !deps.applyPermit) return null;
	if (permit?.action === "complete") {
		// An admitted effect must finish even if the window no longer allows another effect.
		if ((await deps.applyPermit?.(store, { ...request, permit })) !== true) return null;
		return decisionReply(request, "allow", body, nonce);
	}
	const reply = await currentDecision(
		await deps.readCurrent(store, request),
		body,
		request,
		caller,
		nonce,
	);
	if (
		permit &&
		reply?.decision === "allow" &&
		(await deps.applyPermit?.(store, { ...request, permit })) !== true
	)
		return null;
	return reply;
}

function unavailable(c: Context) {
	return c.json({ error: "managed_transfer_permission_unavailable" }, 503);
}

function invalid(c: Context, deps: ManagedTransferAuthorityDeps, status: 400 | 413) {
	return (
		deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
		c.json({ error: "invalid_managed_transfer_request" }, status)
	);
}

/**
 * A permission read without a permit does not admit a transfer effect.
 */
export async function managedTransferPermission(
	c: Context,
	deps: ManagedTransferAuthorityDeps,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	try {
		const url = new URL(c.req.url);
		const nonce = c.req.header("X-Opencode-Nonce");
		const contentType = c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
		if (
			c.req.method !== "POST" ||
			url.protocol !== "https:" ||
			url.href.includes("?") ||
			contentType !== "application/json" ||
			!nonce ||
			!/^[a-f0-9]{32}$/u.test(nonce)
		)
			return invalid(c, deps, 400);
		const body = await deps.readRequestBytes(c, MAX_BODY_BYTES);
		if (!body) return invalid(c, deps, 413);
		const request = parseRequest(body);
		if (!request || request.coordinatorId !== deps.coordinatorId) return invalid(c, deps, 400);
		const store = deps.storeFactory();
		try {
			const caller = await signedCaller(c, deps, store, request.groupId, body);
			if (caller instanceof Response) return caller;
			if (!(await enrollmentMatches(caller, request[request.requester], request.groupId)))
				return unavailable(c);
			const reply = await transferReply(deps, store, request, body, caller, nonce);
			return reply ? c.json(reply, 200) : unavailable(c);
		} finally {
			await store.close();
		}
	} catch {
		return unavailable(c);
	}
}
