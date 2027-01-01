/** What names one version of the encrypted protocol between devices on the wire. */
export interface PeerStreamWire {
	readonly protocol: string;
	readonly noisePath: string;
	readonly bootstrapPinPath: string;
	upgradeTarget(sessionId: Uint8Array, openingDigest: string): string;
	parseUpgradeTarget(
		target: string | undefined,
	): { sessionId: Uint8Array; openingDigest: string } | null;
	isEarlierUpgrade(protocol: string | undefined, target: string | undefined): boolean;
}

const protocolName = (version: number) => `codemem-peer-stream/${version}`;
const noisePathOf = (version: number) => `/v${version}/noise`;
const targetPattern = (version: number) =>
	new RegExp(`^${noisePathOf(version)}\\?session=([0-9a-f]{32})&opening=([0-9a-f]{64})$`);
const olderThan = (version: number) =>
	Array.from({ length: version - 1 }, (_, index) => ({
		protocol: protocolName(index + 1),
		target: targetPattern(index + 1),
	}));

function peerStreamWire(version: number): PeerStreamWire {
	const noisePath = noisePathOf(version);
	const canonical = targetPattern(version);
	const earlier = olderThan(version);
	return Object.freeze({
		protocol: protocolName(version),
		noisePath,
		bootstrapPinPath: `/v${version}/bootstrap-pin`,
		upgradeTarget(sessionId: Uint8Array, openingDigest: string) {
			const target = `${noisePath}?session=${Buffer.from(sessionId).toString("hex")}&opening=${openingDigest}`;
			if (!canonical.test(target)) throw new Error("Invalid direct Noise upgrade target");
			return target;
		},
		parseUpgradeTarget(target: string | undefined) {
			const match = typeof target === "string" ? canonical.exec(target) : null;
			if (!match?.[1] || !match[2]) return null;
			return {
				sessionId: Uint8Array.from(Buffer.from(match[1], "hex")),
				openingDigest: match[2],
			};
		},
		isEarlierUpgrade: (protocol: string | undefined, target: string | undefined) =>
			earlier.some((older) => older.protocol === protocol && older.target.test(target ?? "")),
	});
}

/** What codemem 0.52.1 to 0.55 speak. Only tests run it, against this build. */
export const PREVIOUS_PEER_STREAM = peerStreamWire(2);

/** The version every device offers and accepts. There is no fallback to another one. */
const CURRENT_PEER_STREAM = peerStreamWire(3);

/**
 * The encrypted protocol every connection between devices requires: direct,
 * traversal and relay. The Noise prologue binds it, so devices on different
 * versions never complete a handshake, and nothing is sent on either route.
 */
export const PEER_STREAM_PROTOCOL = CURRENT_PEER_STREAM.protocol;

/**
 * Wire constants for direct sync over Noise. A client sends a signed
 * `GET /v3/noise?session=<32 hex>&opening=<64 hex>` with this Upgrade token.
 * The signature covers the exact target, so it binds the session ID and the
 * client's Noise Message A. The responder answers 101 only after verifying it.
 */
export const DIRECT_NOISE_UPGRADE_PROTOCOL = PEER_STREAM_PROTOCOL;

export const DIRECT_NOISE_PATH = CURRENT_PEER_STREAM.noisePath;

/**
 * Where a device that holds a bootstrap grant asks, signed and in plaintext,
 * to be pinned before Noise can admit it. It has its own path because earlier
 * versions pin a grant on any status they answer, whatever its query says.
 * They have no route here, so they refuse without reading the grant.
 */
export const BOOTSTRAP_PIN_PATH = CURRENT_PEER_STREAM.bootstrapPinPath;

/** Noise prologue transport label for direct connections. Relay uses 1 and traversal 3. */
export const DIRECT_NOISE_TRANSPORT_LABEL = 2;

/** Origin of the HTTP exchanges inside a direct Noise stream. It is never dialed. */
export const DIRECT_NOISE_LOGICAL_ORIGIN = "https://direct.codemem.invalid";

export const directNoiseUpgradeTarget = CURRENT_PEER_STREAM.upgradeTarget;

/**
 * The session and opening digest from an upgrade target, or null unless the
 * target is exactly the canonical form. Extra, missing, reordered or
 * differently encoded parameters are refused, so one signature has one meaning.
 */
export const parseDirectNoiseUpgradeTarget = CURRENT_PEER_STREAM.parseUpgradeTarget;

/**
 * Whether a request is exactly the upgrade that a device one version behind
 * sends. It is never upgraded. Recognizing it only lets the listener tell a
 * device that proves its key to update.
 */
export const isEarlierDirectNoiseUpgrade = CURRENT_PEER_STREAM.isEarlierUpgrade;
