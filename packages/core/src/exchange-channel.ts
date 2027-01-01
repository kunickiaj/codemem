import type { ExchangeSend } from "./exchange-pass-link.js";
import { createPeerHttpExecutor, type PeerHttpConnectionFactory } from "./peer-http-client.js";
import type { RequestJsonOptions } from "./sync-http-client.js";

/** Where the single exchange is answered. It exists only inside the encrypted channel. */
export const EXCHANGE_PATH_PREFIX = "/v3/exchange/";

/**
 * A request's body. With `beforeWrite`, it is handed over only once the connection is open and
 * `beforeWrite` has let it go.
 */
export function exchangeRequestOptions(
	body: Uint8Array,
	beforeWrite?: () => void,
): RequestJsonOptions {
	if (!beforeWrite) return { bodyBytes: body };
	const prepare = () => {
		beforeWrite();
		return { headers: {}, bodyBytes: body };
	};
	return { bodyBytes: body, prepare };
}

/**
 * Sends a pass's requests to one peer, each on a new connection. `factory` opens a direct or relay
 * connection that authenticates the peer under its pinned key, and `origin` is that channel's.
 * Nothing outside tests calls this yet.
 */
export function exchangeSendOver(factory: PeerHttpConnectionFactory, origin: string): ExchangeSend {
	return async (kind, body, signal, beforeWrite) => {
		const execute = createPeerHttpExecutor({ factory, signal });
		const url = `${origin}${EXCHANGE_PATH_PREFIX}${kind}`;
		const options = exchangeRequestOptions(body, beforeWrite);
		const [status, payload] = await execute("POST", url, options);
		return { status, body: payload ?? {} };
	};
}
