import { vi } from "vitest";

/** What codemem 0.51 and the first 0.52 candidates send, spelled out so current constants can't drift into it. */
export const EARLIER_PROTOCOL = "codemem-peer-stream/1";
const EARLIER_TARGET = /^\/v1\/noise\?session=([0-9a-f]{32})&opening=([0-9a-f]{64})$/;

export function earlierUpgradeTarget(sessionId: Uint8Array, openingDigest: string): string {
	return `/v1/noise?session=${Buffer.from(sessionId).toString("hex")}&opening=${openingDigest}`;
}

const earlierWire = {
	PEER_STREAM_PROTOCOL: EARLIER_PROTOCOL,
	DIRECT_NOISE_UPGRADE_PROTOCOL: EARLIER_PROTOCOL,
	DIRECT_NOISE_PATH: "/v1/noise",
	// Its worker marks an ordinary status instead, and its listener has no pin route.
	BOOTSTRAP_PIN_PATH: "/v1/status?transport=noise1",
	directNoiseUpgradeTarget: earlierUpgradeTarget,
	parseDirectNoiseUpgradeTarget: (target: string | undefined) => {
		const match = EARLIER_TARGET.exec(target ?? "");
		if (!match?.[1] || !match[2]) return null;
		return { sessionId: Uint8Array.from(Buffer.from(match[1], "hex")), openingDigest: match[2] };
	},
	isEarlierDirectNoiseUpgrade: () => false,
};

type Wire = typeof import("./direct-noise-upgrade.js");

const previousWire = ({ PREVIOUS_PEER_STREAM: previous }: Wire) => ({
	PEER_STREAM_PROTOCOL: previous.protocol,
	DIRECT_NOISE_UPGRADE_PROTOCOL: previous.protocol,
	DIRECT_NOISE_PATH: previous.noisePath,
	BOOTSTRAP_PIN_PATH: previous.bootstrapPinPath,
	directNoiseUpgradeTarget: previous.upgradeTarget,
	parseDirectNoiseUpgradeTarget: previous.parseUpgradeTarget,
	isEarlierDirectNoiseUpgrade: previous.isEarlierUpgrade,
});

/**
 * Loads modules a second time as a device on another version of the encrypted
 * protocol: the same production code, with that version's wire constants
 * underneath. Version 3 is what this build speaks, so it loads unchanged.
 */
export async function loadPeerOn<T>(version: 1 | 2 | 3, load: () => Promise<T>): Promise<T> {
	vi.resetModules();
	if (version !== 3)
		vi.doMock("./direct-noise-upgrade.js", async (importOriginal) => {
			const original = await importOriginal<Wire>();
			return { ...original, ...(version === 1 ? earlierWire : previousWire(original)) };
		});
	try {
		return await load();
	} finally {
		vi.doUnmock("./direct-noise-upgrade.js");
		vi.resetModules();
	}
}
