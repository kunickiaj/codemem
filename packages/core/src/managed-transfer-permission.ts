import { randomBytes } from "node:crypto";
import { abortable, boundedJson, discard } from "./coordinator-account-link-status-client.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { coordinatorUrlRefusal } from "./coordinator-url-policy.js";
import {
	isManagedRevision,
	type ManagedTransferContext,
	type ManagedTransferDevicePin,
	type ManagedTransferPermission,
	type ManagedTransferPermissionRequest,
	type ManagedTransferPermitCommand,
	type ManagedTransferScope,
	managedTransferRequestBody,
	matchManagedTransferReply,
	validManagedTransferContext,
	validManagedTransferPermitCommand,
} from "./managed-transfer-permission-contract.js";
import { buildAuthHeaders, verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { StoredDeviceIdentity } from "./sync-identity.js";
import { normalizedCoordinatorId } from "./sync-url.js";

export interface CheckManagedTransferPermissionOptions {
	/** Caller-owned local config and enrollment. Neither comes from the transfer peer. */
	config: Pick<
		CoordinatorSyncConfig,
		"syncCoordinatorUrl" | "syncCoordinatorGroups" | "syncCoordinatorTimeoutS"
	>;
	device: StoredDeviceIdentity;
	keysDir?: string;
	requester: ManagedTransferPermissionRequest["requester"];
	context: ManagedTransferContext;
	/** Return this scope's trusted floor, or null if the local authority is unknown or changed. */
	readRevisionFloor(scope: ManagedTransferScope): number | null;
	/** Caller-owned route. Production does not enable the default-off permit endpoint. */
	endpointPath: string;
	/** Trusted HTTP executor. It must verify TLS and must not follow redirects. */
	fetch: typeof globalThis.fetch;
	sign?: typeof buildAuthHeaders;
	signal?: AbortSignal;
}

function endpoint(options: CheckManagedTransferPermissionOptions): URL | null {
	const configuredUrl = options.config.syncCoordinatorUrl.trim();
	if (
		coordinatorUrlRefusal(configuredUrl, { allowInsecureHttp: false }) ||
		/[?#\\\s\p{Cc}]/u.test(configuredUrl) ||
		!options.config.syncCoordinatorGroups.includes(options.context.groupId) ||
		!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/u.test(options.endpointPath)
	)
		return null;
	const base = normalizedCoordinatorId(configuredUrl);
	if (!base?.startsWith("https://") || base !== options.context.coordinatorId) return null;
	return new URL(`${base}${options.endpointPath}`);
}

async function matchesLocalDevice(
	device: StoredDeviceIdentity,
	pin: ManagedTransferDevicePin,
): Promise<boolean> {
	return (
		device.deviceId === pin.deviceId &&
		device.fingerprint === pin.fingerprint &&
		fingerprintPublicKey(device.publicKey) === pin.fingerprint &&
		(await ed25519KeyId(device.publicKey)) === pin.keyId
	);
}

function meetsRevisionFloor(
	options: CheckManagedTransferPermissionOptions,
	scope: ManagedTransferScope,
	revision: number,
): boolean {
	const floor = options.readRevisionFloor(scope);
	return isManagedRevision(floor) && revision >= floor;
}

function signedRequest(
	options: CheckManagedTransferPermissionOptions,
	device: StoredDeviceIdentity,
	url: URL,
	body: string,
	nonce: string,
) {
	const method = "POST";
	const signed = (options.sign ?? buildAuthHeaders)(
		{
			method,
			url: url.href,
			bodyBytes: Buffer.from(body, "utf8"),
			deviceId: device.deviceId,
			keysDir: options.keysDir,
			nonce,
		},
		device,
	);
	if (
		signed["X-Opencode-Device"] !== device.deviceId ||
		signed["X-Opencode-Nonce"] !== nonce ||
		!verifySignature({
			method,
			pathWithQuery: url.pathname,
			bodyBytes: Buffer.from(body, "utf8"),
			deviceId: device.deviceId,
			publicKey: device.publicKey,
			timestamp: signed["X-Opencode-Timestamp"],
			nonce,
			signature: signed["X-Opencode-Signature"],
		})
	)
		throw new Error("Managed transfer request signer does not match the endpoint.");
	return {
		"X-Opencode-Device": signed["X-Opencode-Device"],
		"X-Opencode-Nonce": nonce,
		"X-Opencode-Timestamp": signed["X-Opencode-Timestamp"],
		"X-Opencode-Signature": signed["X-Opencode-Signature"],
		"Content-Type": "application/json",
	};
}

async function readReply(
	execute: typeof globalThis.fetch,
	url: URL,
	headers: Record<string, string>,
	body: string,
	signal: AbortSignal,
): Promise<unknown> {
	signal.throwIfAborted();
	const response = await abortable(
		execute(url.href, {
			method: "POST",
			headers,
			body,
			signal,
			redirect: "error",
			cache: "no-store",
		}),
		signal,
	);
	if (
		response.status !== 200 ||
		response.redirected ||
		(response.url && response.url !== url.href) ||
		response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
	) {
		discard(response);
		return null;
	}
	return await boundedJson(response, signal);
}

/**
 * Call separately on the sender and receiver using their local enrollment, before release and
 * before apply respectively. Proceed only on an explicit "allow" for this attempt. There is
 * no cached or forwarded-proof input. TLS authenticates the response. The signature authenticates
 * the request. The revision checks reject changes already observed by this device. They do
 * not order a concurrent coordinator change against release or apply. Callers still need to
 * fence old revisions and drain or reject previously admitted transfers before cutover.
 */
export async function checkManagedTransferPermission(
	options: CheckManagedTransferPermissionOptions,
): Promise<ManagedTransferPermission> {
	return requestManagedTransferPermission(options);
}

/** `true` confirms only the requested command, never permission for another effect. */
export async function sendManagedTransferPermitCommand(
	options: CheckManagedTransferPermissionOptions,
	command: ManagedTransferPermitCommand,
): Promise<boolean> {
	if (!validManagedTransferPermitCommand(command)) return false;
	return (await requestManagedTransferPermission(options, { ...command })) === "allow";
}

async function requestManagedTransferPermission(
	options: CheckManagedTransferPermissionOptions,
	command?: ManagedTransferPermitCommand,
): Promise<ManagedTransferPermission> {
	try {
		const { context, requester, config } = options;
		if (
			!validManagedTransferContext(context) ||
			(requester !== "sender" && requester !== "receiver")
		)
			return "unavailable";
		const url = endpoint(options);
		const timeoutMs = Math.round(config.syncCoordinatorTimeoutS * 1000);
		if (!url || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return "unavailable";
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
		const { coordinatorId, groupId, scopeId, authorityRevision, membershipEpoch } = context;
		const scope = Object.freeze({ coordinatorId, groupId, scopeId });
		// An exact completion can settle an older effect; only new effects require current authority.
		const current = () =>
			command?.action === "complete" || meetsRevisionFloor(options, scope, authorityRevision);
		if (signal.aborted || !current()) return "unavailable";
		const device = { ...options.device };
		const body = managedTransferRequestBody(context, requester, command);
		if (!(await matchesLocalDevice(device, context[requester]))) return "unavailable";
		signal.throwIfAborted();
		const nonce = randomBytes(16).toString("hex");
		const headers = signedRequest(options, device, url, body, nonce);
		const reply = await readReply(options.fetch, url, headers, body, signal);
		if (signal.aborted || !current()) return "unavailable";
		return matchManagedTransferReply(reply, {
			nonce,
			requestBody: body,
			authorityRevision,
			membershipEpoch,
		});
	} catch {
		return "unavailable";
	}
}
