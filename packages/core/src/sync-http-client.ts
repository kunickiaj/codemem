/**
 * Sync HTTP client: JSON request helper using Node.js built-in fetch.
 *
 * Async counterpart to the synchronous Python http.client implementation.
 * Ported from codemem/sync/http_client.py.
 */

import {
	CoordinatorAdminRefusedError,
	coordinatorAdminRefusedHere,
} from "./coordinator-admin-context.js";
import { assertAdminSecretAddress } from "./coordinator-admin-secret-binding.js";
import { replySecretRemover } from "./coordinator-reply-secret.js";
import { assertCoordinatorUrlAccepted } from "./coordinator-url-policy.js";

export { buildBaseUrl, normalizedCoordinatorId } from "./sync-url.js";

// ---------------------------------------------------------------------------
// JSON request
// ---------------------------------------------------------------------------

/**
 * The peer protocol request a caller is making. The direct transport policy
 * decides on this, never on the URL, because stored peer addresses may carry
 * a path prefix.
 */
export type PeerOperation = "status" | "snapshot" | "ops" | "push" | "exchange";

const PEER_OPERATION_ROUTES: Record<PeerOperation, { method: string; route: RegExp }> = {
	status: { method: "GET", route: /\/v1\/status$/ },
	snapshot: { method: "GET", route: /\/v1\/snapshot$/ },
	ops: { method: "GET", route: /\/v1\/ops$/ },
	push: { method: "POST", route: /\/v1\/ops$/ },
	exchange: { method: "POST", route: /\/v3\/exchange\/[a-z]+$/ },
};

/**
 * Whether a request's method and final path segments are the route its named
 * operation uses. Any base-path prefix before the route is allowed.
 */
export function peerOperationMatches(
	operation: PeerOperation | undefined,
	method: string,
	url: string,
): boolean {
	if (!operation || !Object.hasOwn(PEER_OPERATION_ROUTES, operation)) return false;
	const { method: expectedMethod, route } = PEER_OPERATION_ROUTES[operation];
	return method === expectedMethod && route.test(new URL(url).pathname);
}

export interface RequestJsonOptions {
	/** Required by the direct transport policy executor. Plain requestJson ignores it. */
	operation?: PeerOperation;
	headers?: Record<string, string>;
	body?: Record<string, unknown>;
	bodyBytes?: Uint8Array;
	/**
	 * Builds the body and its headers as late as possible: after the connection
	 * opens, right before the request is written. Its result replaces `headers`
	 * and `bodyBytes`. A sender uses it to decide what it may send at that moment.
	 */
	prepare?: () => { headers: Record<string, string>; bodyBytes?: Uint8Array };
	timeoutS?: number;
	maxResponseBytes?: number;
	redirect?: "error";
	signal?: AbortSignal;
	/** Called once the status is known, so that a caller keeps it when the body then fails. */
	onStatus?: (status: number) => void;
}

export type RequestJsonExecutor = typeof requestJson;

/** The headers and body to send, built now when the caller asked to build them late. */
function requestContent(
	options: RequestJsonOptions,
): Pick<RequestJsonOptions, "headers" | "bodyBytes"> {
	return options.prepare?.() ?? options;
}

function isolateDirectPeerConnection(headers: Record<string, string>): Record<string, string> {
	const isDirectPeer = Object.keys(headers).some(
		(name) => name.toLowerCase() === "x-codemem-recipient",
	);
	if (!isDirectPeer) return headers;

	// Sync preparation can block expiry callbacks past a peer's idle deadline.
	// Close reads too, so a later write cannot reuse their expired connection.
	return {
		...Object.fromEntries(
			Object.entries(headers).filter(([name]) => name.toLowerCase() !== "connection"),
		),
		Connection: "close",
	};
}

/**
 * Requests that carry the coordinator admin secret, and direct peer sync
 * requests, never follow a redirect: following one could carry the secret or
 * signed sync data to another endpoint, such as from https:// to http://.
 */
function requestRedirectPolicy(
	headers: Record<string, string>,
	redirect?: "error",
): "error" | "follow" {
	const neverRedirect = Object.keys(headers).some((name) =>
		["x-codemem-coordinator-admin", "x-codemem-recipient"].includes(name.toLowerCase()),
	);
	if (neverRedirect) return "error";
	return redirect ?? "follow";
}

/** `fetch` puts a value that it rejects into its error message, which callers print. */
function assertSendableAdminSecret(secret: string): void {
	try {
		new Headers({ "X-Codemem-Coordinator-Admin": secret });
	} catch {
		throw new Error(
			"The coordinator admin secret holds a character that can't be sent, such as a line break.",
		);
	}
}

/**
 * The coordinator admin secret is never sent to a URL the device refuses as a
 * coordinator, such as plain http to another host, never to another address than the one
 * it belongs to, and never for work that runs inside `runWithoutCoordinatorAdmin`. Every
 * sender goes through this request helper, so the rules hold whichever code built the request.
 */
function assertAdminSecretDestination(url: string, headers: Record<string, string>): void {
	const secret = Object.entries(headers).find(
		([name]) => name.toLowerCase() === "x-codemem-coordinator-admin",
	)?.[1];
	if (secret === undefined) return;
	if (coordinatorAdminRefusedHere()) throw new CoordinatorAdminRefusedError();
	assertCoordinatorUrlAccepted(url);
	assertSendableAdminSecret(secret);
	assertAdminSecretAddress(url, secret);
}

function buildRequestHeaders(options: {
	headers?: Record<string, string>;
	bodyBytes?: Uint8Array;
}): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (options.bodyBytes != null) {
		headers["Content-Type"] = "application/json";
		headers["Content-Length"] = String(options.bodyBytes.byteLength);
	}
	if (options.headers) Object.assign(headers, options.headers);
	return headers;
}

function requestSignal(timeoutS: number, signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(Math.round(timeoutS * 1000));
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function nonJsonReply(raw: string): { error: string } {
	const snippet = raw.slice(0, 240).trim();
	return { error: snippet ? `non_json_response: ${snippet}` : "non_json_response" };
}

/**
 * Send an HTTP request and parse the JSON response.
 *
 * Returns `[statusCode, parsedBody]`. The body is null when the response
 * has no content. Non-JSON responses are returned as `{ error: "non_json_response: ..." }`.
 */
export async function requestJson(
	method: string,
	url: string,
	options: RequestJsonOptions = {},
): Promise<[status: number, body: Record<string, unknown> | null]> {
	const { body, timeoutS = 3 } = options;
	const { headers, bodyBytes: suppliedBytes } = requestContent(options);
	let bodyBytes = suppliedBytes;

	if (bodyBytes == null && body != null) {
		bodyBytes = new TextEncoder().encode(JSON.stringify(body));
	}

	const requestHeaders = buildRequestHeaders({ headers, bodyBytes });
	const removeSecret = replySecretRemover(requestHeaders);
	assertAdminSecretDestination(url, requestHeaders);
	const requestBody = (bodyBytes ?? null) as RequestInit["body"] | null;

	const response = await fetch(url, {
		method,
		headers: isolateDirectPeerConnection(requestHeaders),
		body: requestBody,
		redirect: requestRedirectPolicy(requestHeaders, options.redirect),
		signal: requestSignal(timeoutS, options.signal),
	});
	options.onStatus?.(response.status);

	let raw: string;
	if (options.maxResponseBytes != null && response.body) {
		const declaredLength = Number(response.headers.get("content-length"));
		if (Number.isFinite(declaredLength) && declaredLength > options.maxResponseBytes) {
			await response.body.cancel();
			return [response.status, { error: "response_too_large" }];
		}
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let totalBytes = 0;
		raw = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				totalBytes += value.byteLength;
				if (totalBytes > options.maxResponseBytes) {
					await reader.cancel();
					return [response.status, { error: "response_too_large" }];
				}
				raw += decoder.decode(value, { stream: true });
			}
			raw += decoder.decode();
		} finally {
			reader.releaseLock();
		}
	} else {
		raw = await response.text();
	}
	if (!raw) return [response.status, null];

	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		// The secret comes out before the text is cut, so that no part of it is left at the cut.
		return [response.status, nonJsonReply(removeSecret(raw))];
	}

	if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
		return [response.status, removeSecret(payload as Record<string, unknown>)];
	}
	return [
		response.status,
		{ error: `unexpected_json_type: ${Array.isArray(payload) ? "array" : typeof payload}` },
	];
}
