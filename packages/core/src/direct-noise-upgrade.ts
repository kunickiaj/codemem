/**
 * The encrypted protocol every connection between devices requires: direct,
 * traversal and relay. The Noise prologue binds it, so devices on different
 * versions never complete a handshake, and nothing is sent on either route.
 */
export const PEER_STREAM_PROTOCOL = "codemem-peer-stream/2";

/**
 * Wire constants for direct sync over Noise. A client sends a signed
 * `GET /v2/noise?session=<32 hex>&opening=<64 hex>` with this Upgrade token.
 * The signature covers the exact target, so it binds the session ID and the
 * client's Noise Message A. The responder answers 101 only after verifying it.
 */
export const DIRECT_NOISE_UPGRADE_PROTOCOL = PEER_STREAM_PROTOCOL;

export const DIRECT_NOISE_PATH = "/v2/noise";

/**
 * Where a device that holds a bootstrap grant asks, signed and in plaintext,
 * to be pinned before Noise can admit it. It has its own path because earlier
 * versions pin a grant on any status they answer, whatever its query says.
 * They have no route here, so they refuse without reading the grant.
 */
export const BOOTSTRAP_PIN_PATH = "/v2/bootstrap-pin";

/** Noise prologue transport label for direct connections. Relay uses 1 and traversal 3. */
export const DIRECT_NOISE_TRANSPORT_LABEL = 2;

/** Origin of the HTTP exchanges inside a direct Noise stream. It is never dialed. */
export const DIRECT_NOISE_LOGICAL_ORIGIN = "https://direct.codemem.invalid";

const TARGET_PATTERN = /^\/v2\/noise\?session=([0-9a-f]{32})&opening=([0-9a-f]{64})$/;

export function directNoiseUpgradeTarget(sessionId: Uint8Array, openingDigest: string): string {
	const target = `${DIRECT_NOISE_PATH}?session=${Buffer.from(sessionId).toString("hex")}&opening=${openingDigest}`;
	if (!TARGET_PATTERN.test(target)) throw new Error("Invalid direct Noise upgrade target");
	return target;
}

/**
 * The session and opening digest from an upgrade target, or null unless the
 * target is exactly the canonical form. Extra, missing, reordered or
 * differently encoded parameters are refused, so one signature has one meaning.
 */
export function parseDirectNoiseUpgradeTarget(
	target: string | undefined,
): { sessionId: Uint8Array; openingDigest: string } | null {
	const match = typeof target === "string" ? TARGET_PATTERN.exec(target) : null;
	if (!match?.[1] || !match[2]) return null;
	return { sessionId: Uint8Array.from(Buffer.from(match[1], "hex")), openingDigest: match[2] };
}

const EARLIER_UPGRADE_PROTOCOL = "codemem-peer-stream/1";
const EARLIER_TARGET_PATTERN = /^\/v1\/noise\?session=[0-9a-f]{32}&opening=[0-9a-f]{64}$/;

/**
 * Whether a request is exactly the upgrade that codemem 0.51 and the first 0.52
 * candidates send. It is never upgraded. Recognizing it only lets the listener
 * tell a device that proves its key to update.
 */
export function isEarlierDirectNoiseUpgrade(
	protocol: string | undefined,
	target: string | undefined,
): boolean {
	return protocol === EARLIER_UPGRADE_PROTOCOL && EARLIER_TARGET_PATTERN.test(target ?? "");
}
