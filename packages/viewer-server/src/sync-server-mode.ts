import {
	CHANNEL_MAX_ENTRY_BYTES,
	type ReplyRevision,
	TRANSFER_PAUSED_ERROR,
	TRANSFER_PAUSED_STATUS,
} from "@codemem/core";
import { DIRECT_NOISE_ACTIVE } from "@codemem/core/internal/relay-runtime";

/**
 * How a sync request reached this device. Each mode states its own rules, and
 * the route code asks the mode instead of inferring them from other options.
 *
 * - plain-direct: the HTTP sync listener. With direct Noise on it answers only signed
 *   requests to BOOTSTRAP_PIN_PATH, with the pin, and allows a bootstrap grant there.
 * - relay: a coordinator relay channel. Only scoped status, snapshot and ops,
 *   every request bound to the Noise peer's key, no bootstrap grants.
 * - noise-direct: a direct Noise channel. The plain-direct surface without
 *   bootstrap grants, every request bound to both the admitted device and its key.
 */
export type SyncServerMode =
	| {
			readonly kind: "plain-direct";
	  }
	| {
			readonly kind: "relay";
			readonly peerPin: (request: Request) => string | null;
			/**
			 * Set this in every transport you write. Run the function right before the first byte of
			 * the answer, and send what it returns, if anything: a refusal in place of the answer, or
			 * the prepared body with those fields replaced. Without it, access that ends while an
			 * answer waits is not noticed.
			 */
			readonly recheckBeforeSending?: KeepReadRecheck;
			readonly maxEntryBytes?: number;
	  }
	| {
			readonly kind: "noise-direct";
			readonly peer: (request: Request) => NoiseChannelPeer | null;
			/**
			 * Set this in every transport you write. Run the function right before the first byte of
			 * the answer, and send what it returns, if anything: a refusal in place of the answer, or
			 * the prepared body with those fields replaced. Without it, access that ends while an
			 * answer waits is not noticed.
			 */
			readonly recheckBeforeSending?: KeepReadRecheck;
			readonly maxEntryBytes?: number;
	  };

/** What a channel answers instead of a prepared response the peer may no longer have. */
export interface ReadRefusal {
	readonly status: 401 | 403 | 503;
	readonly error: string;
}

/** Fields to replace in the prepared body, whose other fields stay as they are. */
export interface ReadChange {
	readonly fields: Readonly<Record<string, unknown>>;
}

/**
 * Repeats the checks behind a prepared response. Null while they still pass. A response goes out
 * changed when the peer may have only a part of it.
 */
export type ReadRecheck = () => ReadRefusal | ReadChange | null;

/** What the channel does with a prepared reply after a second decision about its memories. */
export function readChange(
	revision: ReplyRevision,
	held: ReadRefusal = { status: TRANSFER_PAUSED_STATUS, error: TRANSFER_PAUSED_ERROR },
): ReturnType<ReadRecheck> {
	return revision === "hold" ? held : revision && { fields: { ...revision } };
}

/** Keeps a request's recheck for the channel to run just before it writes the response. */
export type KeepReadRecheck = (request: Request, recheck: ReadRecheck) => void;

/**
 * The mode of a channel this package serves, which must repeat the access checks before it
 * sends a response. The hook is optional on SyncServerMode only because callers of the exported
 * app factory build modes without it.
 */
export type RecheckedChannelMode = Exclude<SyncServerMode, { readonly kind: "plain-direct" }> & {
	readonly recheckBeforeSending: KeepReadRecheck;
};

/** The device a direct Noise channel admitted, and the key its handshake proved. */
export interface NoiseChannelPeer {
	readonly deviceId: string;
	readonly pin: string;
}

export const PLAIN_DIRECT_MODE: SyncServerMode = Object.freeze({ kind: "plain-direct" });

/**
 * Checks that a signed request came from the peer its channel authenticated.
 * Undefined for plain-direct, where the signature is the only proof.
 */
export type ChannelBinding = ((
	request: Request | undefined,
	deviceId: string,
	publicKey: string,
) => boolean) & {
	/**
	 * Verify a v3 signature without recording that the peer adopted v3. A
	 * direct Noise upgrade uses this, so a handshake that fails afterwards
	 * leaves only its nonce. The authenticated inner requests record adoption.
	 */
	readonly deferSignatureAdoption?: boolean;
};

function canonicalPin(publicKey: string): string | null {
	const [algorithm, blob] = publicKey.split(/\s+/);
	return algorithm === "ssh-ed25519" && blob ? `${algorithm} ${blob}` : null;
}

function bindsKey(pin: string | null | undefined, publicKey: string): boolean {
	const expected = canonicalPin(publicKey);
	return !!pin && !!expected && pin === expected;
}

export function channelBinding(mode: SyncServerMode): ChannelBinding | undefined {
	if (mode.kind === "plain-direct") return undefined;
	return (request, deviceId, publicKey) => {
		if (!request || request.signal.aborted) return false;
		try {
			if (mode.kind === "relay") return bindsKey(mode.peerPin(request), publicKey);
			const peer = mode.peer(request);
			return !!peer && peer.deviceId === deviceId && bindsKey(peer.pin, publicKey);
		} catch {
			return false;
		}
	};
}

/** Relay requests must name a scope. The default stream is never served there. */
export function requiresScope(mode: SyncServerMode): boolean {
	return mode.kind === "relay";
}

/**
 * Largest single pull entry a channel response can carry. Undefined for the
 * plain listener, which has no response ceiling and keeps sending any size.
 */
export function entryByteLimit(mode: SyncServerMode): number | undefined {
	if (mode.kind === "plain-direct") return undefined;
	return mode.maxEntryBytes ?? CHANNEL_MAX_ENTRY_BYTES;
}

const CHANNEL_ROUTES = new Set([
	"GET /v1/status",
	"GET /v1/snapshot",
	"GET /v1/ops",
	"POST /v1/ops",
]);

/** Sync without a coordinator also sends its own snapshot pages, on the channel only. */
const LANE_ONLY_CHANNEL_ROUTES = new Set(["POST /v1/snapshot"]);

/** Channels serve the peer protocol only. The plain listener keeps its own 404 for the rest. */
export function channelRouteAllowed(
	mode: SyncServerMode,
	method: string,
	path: string,
	options: { lane?: boolean } = {},
): boolean {
	const route = `${method} ${path}`;
	// Sync without a coordinator is direct only, whatever else a relay channel may reach.
	if (options.lane === true && mode.kind === "relay") return false;
	if (mode.kind === "plain-direct" || CHANNEL_ROUTES.has(route)) return true;
	return options.lane === true && LANE_ONLY_CHANNEL_ROUTES.has(route);
}

/**
 * Whether this is the plain listener with direct Noise on, a constant of the
 * build. It then serves no sync data, and a bootstrap grant authorizes only a
 * request to be pinned. Channels never accept grants at all.
 */
export function noiseActive(mode: SyncServerMode): boolean {
	return mode.kind === "plain-direct" && DIRECT_NOISE_ACTIVE;
}
