import { expect, it } from "vitest";
import {
	BOOTSTRAP_PIN_PATH,
	DIRECT_NOISE_PATH,
	DIRECT_NOISE_UPGRADE_PROTOCOL,
	directNoiseUpgradeTarget,
	isEarlierDirectNoiseUpgrade,
	PEER_STREAM_PROTOCOL,
	PREVIOUS_PEER_STREAM,
	parseDirectNoiseUpgradeTarget,
} from "./direct-noise-upgrade.js";

const SESSION = Buffer.alloc(16, 7);
const OPENING = "ab".repeat(32);
const targetOn = (version: number) =>
	`/v${version}/noise?session=${"07".repeat(16)}&opening=${OPENING}`;
const nameOf = (version: number) => `codemem-peer-stream/${version}`;

it("speaks version 3 on every route", () => {
	expect([PEER_STREAM_PROTOCOL, DIRECT_NOISE_UPGRADE_PROTOCOL]).toEqual([nameOf(3), nameOf(3)]);
	expect([DIRECT_NOISE_PATH, BOOTSTRAP_PIN_PATH]).toEqual(["/v3/noise", "/v3/bootstrap-pin"]);
});

it.each([
	[
		2,
		PREVIOUS_PEER_STREAM.upgradeTarget,
		PREVIOUS_PEER_STREAM.parseUpgradeTarget,
		PREVIOUS_PEER_STREAM.isEarlierUpgrade,
	],
	[3, directNoiseUpgradeTarget, parseDirectNoiseUpgradeTarget, isEarlierDirectNoiseUpgrade],
] as const)(
	"version %i accepts only its own upgrade, and recognizes every earlier one",
	(version, build, parse, isEarlier) => {
		const other = [1, 2, 3, 4].filter((candidate) => candidate !== version);

		expect(build(SESSION, OPENING)).toBe(targetOn(version));
		expect(parse(targetOn(version))).toEqual({
			sessionId: Uint8Array.from(SESSION),
			openingDigest: OPENING,
		});
		for (const candidate of other) expect(parse(targetOn(candidate))).toBeNull();
		for (const changed of [`${targetOn(version)}&x=1`, `x${targetOn(version)}`, undefined])
			expect(parse(changed)).toBeNull();
		expect(() => build(SESSION.subarray(1), OPENING)).toThrow(
			"Invalid direct Noise upgrade target",
		);

		const recognized = [1, 2, 3, 4].flatMap((name) =>
			[1, 2, 3, 4]
				.filter((path) => isEarlier(nameOf(name), targetOn(path)))
				.map((path) => [name, path]),
		);
		// 0.51 speaks version 1, and is told to update as 0.55 is.
		expect(recognized).toEqual(
			Array.from({ length: version - 1 }, (_, index) => [index + 1, index + 1]),
		);
	},
);
