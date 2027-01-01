import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
	type AccountReceiptOutcome,
	createAccountLinkReceipt,
} from "./coordinator-account-link-receipt.js";
import { COORDINATOR_AUTH_STYLE } from "./coordinator-auth-browser-style.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import { decodeCoordinatorAuthProof32 } from "./coordinator-auth-proof.js";

export interface CoordinatorAccountLinkReceiver {
	destination: string;
	completion: Promise<string>;
	close(options?: AccountReceiptOutcome): Promise<void>;
}
export interface CoordinatorOwnerEnrollmentCompletion {
	completionSecret: string;
	confirmationHash: string;
}
/** A rebind attempt ends at the loopback either confirmed or refused in the browser. */
export type CoordinatorDeviceRebindDelivery =
	| ({ kind: "confirmed" } & CoordinatorOwnerEnrollmentCompletion)
	| { kind: "refused"; reason: (typeof REBIND_REFUSALS)[number] };
export interface CoordinatorDeviceRebindReceiver {
	destination: string;
	completion: Promise<CoordinatorDeviceRebindDelivery>;
	close(): Promise<void>;
}
/** Browser delivery alone does not authorize lifting a device removal. */
export type CoordinatorDeviceRejoinDelivery =
	| ({ kind: "confirmed" } & CoordinatorOwnerEnrollmentCompletion)
	| { kind: "refused"; reason: (typeof REJOIN_REFUSALS)[number] };
export interface CoordinatorDeviceRejoinReceiver {
	destination: string;
	completion: Promise<CoordinatorDeviceRejoinDelivery>;
	close(): Promise<void>;
}
const REBIND_REFUSALS = [
	"unavailable",
	"current_identity_linked",
	"device_already_bound",
	"account_not_linked",
	"already_this_identity",
	"daily_limit",
	"retry",
] as const;
const REJOIN_REFUSALS = [
	"removal_changed",
	"account_not_linked",
	"wrong_account",
	"no_destination",
	"removal_conflict",
	"blocked",
	"daily_limit",
	"retry",
] as const;
type ReceiverMode =
	| "account_link"
	| "owner_enroll"
	| "device_rebind"
	| "device_rejoin"
	| "person_invitation";
type Delivery =
	| string
	| CoordinatorOwnerEnrollmentCompletion
	| CoordinatorDeviceRebindDelivery
	| CoordinatorDeviceRejoinDelivery;
export interface CoordinatorOwnerEnrollmentReceiver {
	destination: string;
	completion: Promise<CoordinatorOwnerEnrollmentCompletion>;
	close(): Promise<void>;
}
export interface CoordinatorAccountLinkReceiverOptions {
	intent?: "link" | "refresh" | "disconnect";
	attemptId: string;
	host?: "127.0.0.1" | "::1";
	port?: number;
	signal?: AbortSignal;
	coordinatorOrigin?: string;
}

export function normalizeCoordinatorAccountLinkOrigin(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value);
		const local =
			url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
		if (
			(!local && url.protocol !== "https:") ||
			url.username ||
			url.password ||
			url.pathname !== "/" ||
			url.search ||
			url.hash ||
			value.includes("\\") ||
			/[\s\p{Cc}]/u.test(value) ||
			value.includes("?") ||
			value.includes("#") ||
			(value !== url.origin && value !== `${url.origin}/`)
		)
			return null;
		return url.origin;
	} catch {
		return null;
	}
}

const PATH = "/codemem/auth/complete";
const HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Content-Security-Policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(COORDINATOR_AUTH_STYLE).digest("base64")}'; frame-ancestors 'none'; base-uri 'none'`,
};
function reply(response: ServerResponse, status: number, text: string): void {
	response.writeHead(status, HEADERS);
	response.end(text);
}
function replyWithReceipt(
	response: ServerResponse,
	page: string,
	receipt: ReturnType<typeof createAccountLinkReceipt> | null,
): void {
	if (!receipt) {
		reply(response, 200, page);
		return;
	}
	response.once("finish", receipt.delivered);
	response.writeHead(200, { ...HEADERS, ...receipt.headers });
	response.end(page);
}
function readCompletion(
	request: IncomingMessage,
	host: string,
	attemptId: string,
	mode: ReceiverMode,
): Delivery | null {
	if (!isNavigation(request)) return null;
	const raw = request.url ?? "";
	const hosts = request.rawHeaders.filter(
		(value, index) => index % 2 === 0 && value.toLowerCase() === "host",
	);
	if (hosts.length !== 1 || request.headers.host !== host) return null;
	if (Buffer.byteLength(raw) > 1024 || !raw.startsWith(`${PATH}?`) || raw.includes("#"))
		return null;
	if (request.headers["transfer-encoding"] !== undefined) return null;
	if (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")
		return null;
	const params = new URLSearchParams(raw.slice(PATH.length + 1));
	if (mode === "device_rebind") return parseRebindParams(params, attemptId);
	if (mode === "device_rejoin") return parseRejoinParams(params, attemptId);
	return parseCompletionParams(params, attemptId, mode);
}
function parseCompletionParams(
	params: URLSearchParams,
	attemptId: string,
	mode: "account_link" | "owner_enroll" | "person_invitation",
): string | CoordinatorOwnerEnrollmentCompletion | null {
	if (
		[...params].length !== (mode === "owner_enroll" ? 3 : 2) ||
		params.getAll("attempt_id").length !== 1 ||
		params.getAll("completion").length !== 1 ||
		(mode === "owner_enroll" && params.getAll("confirmation").length !== 1)
	)
		return null;
	if (params.get("attempt_id") !== attemptId) return null;
	const completion = params.get("completion");
	if (!completion || !decodeCoordinatorAuthProof32(completion)) return null;
	if (mode !== "owner_enroll") return completion;
	const confirmationHash = params.get("confirmation");
	if (!confirmationHash || !/^[0-9a-f]{64}$/.test(confirmationHash)) return null;
	return { completionSecret: completion, confirmationHash };
}
/** Exactly attempt_id and an allowlisted refused reason, or the confirmed triple. */
function parseRebindParams(
	params: URLSearchParams,
	attemptId: string,
): CoordinatorDeviceRebindDelivery | null {
	if (!params.has("refused")) {
		const confirmed = parseCompletionParams(params, attemptId, "owner_enroll");
		return confirmed && typeof confirmed !== "string" ? { kind: "confirmed", ...confirmed } : null;
	}
	const reason = params.get("refused");
	if (
		[...params].length !== 2 ||
		params.getAll("refused").length !== 1 ||
		params.getAll("attempt_id").length !== 1 ||
		params.get("attempt_id") !== attemptId ||
		!REBIND_REFUSALS.includes(reason as (typeof REBIND_REFUSALS)[number])
	)
		return null;
	return { kind: "refused", reason: reason as (typeof REBIND_REFUSALS)[number] };
}
function parseRejoinParams(
	params: URLSearchParams,
	attemptId: string,
): CoordinatorDeviceRejoinDelivery | null {
	if (!params.has("refused")) {
		const confirmed = parseCompletionParams(params, attemptId, "owner_enroll");
		return confirmed && typeof confirmed !== "string" ? { kind: "confirmed", ...confirmed } : null;
	}
	const reason = params.get("refused");
	if (
		[...params].length !== 2 ||
		params.getAll("refused").length !== 1 ||
		params.getAll("attempt_id").length !== 1 ||
		params.get("attempt_id") !== attemptId ||
		!REJOIN_REFUSALS.includes(reason as (typeof REJOIN_REFUSALS)[number])
	)
		return null;
	return { kind: "refused", reason: reason as (typeof REJOIN_REFUSALS)[number] };
}
function isNavigation(request: IncomingMessage): boolean {
	const headers = request.headers;
	if (
		headers.origin !== undefined ||
		headers.purpose !== undefined ||
		headers["sec-purpose"] !== undefined
	)
		return false;
	if (headers["sec-fetch-mode"] !== undefined && headers["sec-fetch-mode"] !== "navigate")
		return false;
	return headers["sec-fetch-dest"] === undefined || headers["sec-fetch-dest"] === "document";
}
function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(new Error("Account-link receiver could not close."));
			else resolve();
		});
		server.closeIdleConnections();
		// Incomplete clients must not hold cleanup; accepted browser replies are flushed first.
		server.closeAllConnections();
	});
}
function listen(server: Server, host: string, port: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const failed = () => reject(new Error("Could not start the account-link receiver."));
		server.once("error", failed);
		server.listen({ host, port, exclusive: true }, () => {
			server.removeListener("error", failed);
			resolve();
		});
	});
}
function receiverLifecycle<T>(server: Server, signal?: AbortSignal) {
	let settled = false;
	let closing: Promise<void> | undefined;
	let accept: (proof: T) => void = () => {};
	let fail: (error: Error) => void = () => {};
	const completion = new Promise<T>((resolve, reject) => {
		accept = resolve;
		fail = reject;
	});
	// Closing before delivery is normal. Awaiting consumers still receive the rejection.
	void completion.catch(() => {});
	const abort = () => {
		if (!settled) {
			settled = true;
			fail(new Error("Account-link receiver stopped."));
		}
	};
	signal?.addEventListener("abort", abort, { once: true });
	server.on("error", abort);
	const detach = () => signal?.removeEventListener("abort", abort);
	return {
		completion,
		detach,
		accept(proof: T, response: ServerResponse): boolean {
			if (settled || signal?.aborted) return false;
			settled = true;
			response.once("finish", () => accept(proof));
			response.once("close", () => {
				if (!response.writableFinished) fail(new Error("Account-link receiver stopped."));
			});
			return true;
		},
		close(): Promise<void> {
			if (closing) return closing;
			detach();
			abort();
			closing = closeServer(server);
			return closing;
		},
	};
}
function validOptions(options: CoordinatorAccountLinkReceiverOptions): boolean {
	const { attemptId, signal, port = 0, host = "127.0.0.1" } = options;
	return (
		(options.intent === undefined || ["link", "refresh", "disconnect"].includes(options.intent)) &&
		isAuthControllerId(attemptId) &&
		(host === "127.0.0.1" || host === "::1") &&
		Number.isInteger(port) &&
		port >= 0 &&
		port <= 65535 &&
		(options.coordinatorOrigin === undefined ||
			normalizeCoordinatorAccountLinkOrigin(options.coordinatorOrigin) !== null) &&
		!signal?.aborted
	);
}
/** Bind before creating an attempt. Only this held literal-loopback listener owns delivery. */
async function createReceiver(
	options: CoordinatorAccountLinkReceiverOptions,
	mode: ReceiverMode,
	ownerPage = "Your computer received the confirmation. Return to the app to finish adding the device.",
	refusedPage = ownerPage,
): Promise<{
	destination: string;
	completion: Promise<Delivery>;
	close(options?: AccountReceiptOutcome): Promise<void>;
}> {
	if (!validOptions(options)) throw new Error("Invalid account-link receiver options.");
	if (mode !== "account_link" && options.coordinatorOrigin !== undefined)
		throw new Error("Invalid owner-enrollment receiver options.");
	const { signal, port = 0, host = "127.0.0.1" } = options;
	const receipt = mode === "account_link" ? createAccountLinkReceipt(options.intent) : null;
	const page =
		mode === "account_link" ? (receipt?.page ?? "Return to Codemem and check status.") : ownerPage;
	let authority = "";
	let closing: Promise<void> | undefined;
	const server = createServer(
		{ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
		(request, response) => {
			if (receipt?.handle(request, response, authority)) return;
			if (request.method !== "GET") {
				reply(response, 405, "Method not allowed.");
				return;
			}
			const proof = readCompletion(request, authority, options.attemptId, mode);
			if (!proof) {
				reply(response, 400, "Invalid completion request.");
				return;
			}
			if (!lifecycle.accept(proof, response)) {
				reply(response, 410, "Completion is no longer available.");
				return;
			}
			const refused = typeof proof !== "string" && "kind" in proof && proof.kind === "refused";
			replyWithReceipt(response, refused ? refusedPage : page, receipt);
		},
	);
	server.setTimeout(5000, (socket) => socket.destroy());
	const lifecycle = receiverLifecycle<Delivery>(server, signal);
	try {
		await listen(server, host, port);
		const address = server.address();
		if (!address || typeof address === "string" || signal?.aborted)
			throw new Error("Account-link receiver stopped.");
		const literal = host === "::1" ? "[::1]" : host;
		authority = `${literal}:${address.port}`;
		return {
			destination: `http://${authority}${PATH}`,
			completion: lifecycle.completion,
			close(options?: AccountReceiptOutcome) {
				if (!closing)
					closing = (async () => {
						await receipt?.finish(options);
						await lifecycle.close();
					})();
				return closing;
			},
		};
	} catch {
		lifecycle.detach();
		if (server.listening) await lifecycle.close();
		throw new Error("Could not start the account-link receiver.");
	}
}

export async function createCoordinatorAccountLinkReceiver(
	options: CoordinatorAccountLinkReceiverOptions,
): Promise<CoordinatorAccountLinkReceiver> {
	const receiver = await createReceiver(options, "account_link");
	return { ...receiver, completion: receiver.completion as Promise<string> };
}

/** Owner-only delivery adds the browser-approved commitment; account linking stays two-parameter. */
export async function createCoordinatorOwnerEnrollmentReceiver(
	options: Omit<CoordinatorAccountLinkReceiverOptions, "coordinatorOrigin">,
): Promise<CoordinatorOwnerEnrollmentReceiver> {
	const receiver = await createReceiver(options, "owner_enroll");
	return {
		...receiver,
		completion: receiver.completion as Promise<CoordinatorOwnerEnrollmentCompletion>,
	};
}

/**
 * Device rebind (ADR 0005 Section 8) delivers the same three values as owner
 * enrollment: attempt, completion secret, and the browser's confirmation hash.
 */
export async function createCoordinatorDeviceRebindReceiver(
	options: Omit<CoordinatorAccountLinkReceiverOptions, "coordinatorOrigin" | "intent">,
): Promise<CoordinatorDeviceRebindReceiver> {
	const receiver = await createReceiver(
		options,
		"device_rebind",
		"Your computer received the result. Return to Codemem.",
		"This device didn’t switch. Return to Codemem to see the next step.",
	);
	return {
		...receiver,
		completion: receiver.completion as Promise<CoordinatorDeviceRebindDelivery>,
	};
}

/** Internal device-client delivery. The driver must verify and finalize the result. */
export async function createCoordinatorDeviceRejoinReceiver(
	options: Omit<CoordinatorAccountLinkReceiverOptions, "coordinatorOrigin" | "intent">,
): Promise<CoordinatorDeviceRejoinReceiver> {
	const receiver = await createReceiver(
		options,
		"device_rejoin",
		"Your computer received the result. Return to Codemem.",
	);
	return {
		...receiver,
		completion: receiver.completion as Promise<CoordinatorDeviceRejoinDelivery>,
	};
}

export interface PersonInvitationReceiver extends Omit<CoordinatorAccountLinkReceiver, "close"> {
	/** Takes the completion of this attempt only. Until then, it takes none. */
	expect(attemptId: string): void;
	close(): Promise<void>;
}

/**
 * For the second sign-in of an invited person. The coordinator chooses the attempt's ID, and the
 * signed start already names this address, so the receiver is there before the ID is.
 */
export async function createPersonInvitationReceiver({
	signal,
}: Pick<CoordinatorAccountLinkReceiverOptions, "signal">): Promise<PersonInvitationReceiver> {
	const options = { attemptId: `unselected-${randomUUID()}`, signal };
	const { destination, completion, close } = await createReceiver(
		options,
		"person_invitation",
		"Your computer received the confirmation. Return to codemem to see the result.",
	);
	return {
		destination,
		completion: completion as Promise<string>,
		close: () => close(),
		expect: (attemptId) => {
			options.attemptId = attemptId;
		},
	};
}
