import type { Database } from "./db.js";
import { REQUEST_TIMEOUT_MS } from "./exchange-limits.js";
import { type ExchangePeer, type ExchangeReply, pinnedPairing } from "./exchange-serve.js";

/*
 * How a pass sends its requests. Whatever carries them, direct or relay, has authenticated the peer
 * under the key pinned here and encrypts them.
 */

export type ExchangeRequestKind = "authorize" | "read" | "write" | "notices";

/**
 * `signal` aborts when the pass stops waiting for the answer. `beforeWrite` is called once the
 * connection is open, right before the request is written, and throws when it may not go any more.
 */
export type ExchangeSend = (
	kind: ExchangeRequestKind,
	body: Uint8Array,
	signal?: AbortSignal,
	beforeWrite?: () => void,
) => Promise<ExchangeReply>;

/** Why a pass ended before it had done everything. */
export type PassEnd =
	/** The peer answers no more requests now. It counts against nothing. */
	| "later"
	| "deadline"
	/** A request got no answer in time. */
	| "timeout"
	/** The pairing or the peer's pinned key changed, or the peer may not be contacted any more. */
	| "unpaired"
	| "unauthorized"
	/** The peer doesn't speak this exchange as this device does. */
	| "protocol"
	/** The peer has the exchange turned off. */
	| "peer_off"
	/** To the peer, the two are a pair without a coordinator. */
	| "other_pair_kind"
	/** A request couldn't be sent. Inside a Space, that Space fails instead. */
	| "send_failed";

export class PassEndedError extends Error {
	constructor(readonly end: PassEnd) {
		super(`exchange_pass_${end}`);
		this.name = "PassEndedError";
	}
}

/** A request that wasn't written, because what it carries may not go any more. */
export class PageWithdrawnError extends Error {
	constructor() {
		super("exchange_page_withdrawn");
		this.name = "PageWithdrawnError";
	}
}

/** The peer answered one request with an error. The pass goes on with the next Space. */
export class ExchangeRequestError extends Error {
	constructor(readonly status: number) {
		super(`exchange_request_failed_${status}`);
		this.name = "ExchangeRequestError";
	}
}

export interface PassLink {
	db: Database;
	peer: ExchangePeer;
	/** This device's pairing with the peer, as the pass began. */
	pairingInstanceId: string;
	send: ExchangeSend;
	/** A clock in milliseconds. */
	now: () => number;
	/** Nothing is sent from this time on. */
	deadline: number;
	/** Whether the caller may still contact the peer. */
	maySend?: () => boolean;
}

export const encodeRequest = (body: Record<string, unknown>): Uint8Array =>
	new TextEncoder().encode(JSON.stringify(body));

/** What `send` threw. The sender of the request knows more about why. */
export class SendFailedError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "SendFailedError";
	}
}

const REFUSED: Record<number, PassEnd> = { 400: "protocol", 401: "unauthorized" };

/** Sends, and waits no longer than one request may take or than the pass has left. */
async function sendInTime(
	{ send, now, deadline }: PassLink,
	kind: ExchangeRequestKind,
	body: Uint8Array,
	beforeWrite: () => void,
): Promise<ExchangeReply> {
	// Looked at here, right before the send, so that a request is never made for a time that passed.
	const left = deadline - now();
	if (left <= 0) throw new PassEndedError("deadline");
	const signal = AbortSignal.timeout(Math.ceil(Math.min(REQUEST_TIMEOUT_MS, left)));
	const stopped = new Promise<never>((_, reject) => {
		const end = left <= REQUEST_TIMEOUT_MS ? "deadline" : "timeout";
		signal.addEventListener("abort", () => reject(new PassEndedError(end)), { once: true });
	});
	// A `send` that throws before it returns a promise is a failed send too.
	const sent = (async () => send(kind, body, signal, beforeWrite))().catch((error: unknown) => {
		throw new SendFailedError(error);
	});
	return Promise.race([sent, stopped]);
}

/**
 * Sends one request and returns the answer's body, while the pairing is still the one.
 * `stillSendable` says whether what the request carries may still go.
 */
export async function ask(
	link: PassLink,
	kind: ExchangeRequestKind,
	body: Uint8Array | Record<string, unknown>,
	stillSendable?: () => boolean,
): Promise<Record<string, unknown>> {
	const { db, peer, pairingInstanceId, maySend = () => true } = link;
	const mayAsk = () => pinnedPairing(db, peer) === pairingInstanceId && maySend();
	if (!mayAsk()) throw new PassEndedError("unpaired");
	const bytes = body instanceof Uint8Array ? body : encodeRequest(body);
	let held: Error | undefined;
	// Asked again once the connection is open, because waiting for it can take long.
	const beforeWrite = () => {
		if (!mayAsk()) held = new PassEndedError("unpaired");
		else if (stillSendable && !stillSendable()) held = new PageWithdrawnError();
		if (held) throw held;
	};
	const reply = await sendInTime(link, kind, bytes, beforeWrite).catch((error: unknown) => {
		throw held ?? error;
	});
	if (!mayAsk()) throw new PassEndedError("unpaired");
	const end = REFUSED[reply.status];
	if (end) throw new PassEndedError(end);
	if (reply.status !== 200) throw new ExchangeRequestError(reply.status);
	if (reply.body.answer === "later") throw new PassEndedError("later");
	if (reply.body.answer === "unsupported") throw new PassEndedError("protocol");
	if (reply.body.answer === "off") throw new PassEndedError("peer_off");
	if (reply.body.answer === "other_pair_kind") throw new PassEndedError("other_pair_kind");
	return reply.body;
}
