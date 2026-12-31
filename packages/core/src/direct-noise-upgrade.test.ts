import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	BOOTSTRAP_PIN_PATH,
	DIRECT_NOISE_PATH,
	DIRECT_NOISE_UPGRADE_PROTOCOL,
	directNoiseUpgradeTarget,
	isEarlierDirectNoiseUpgrade,
	NEXT_PEER_STREAM,
	PEER_STREAM_PROTOCOL,
	parseDirectNoiseUpgradeTarget,
} from "./direct-noise-upgrade.js";

const SESSION = Buffer.alloc(16, 7);
const OPENING = "ab".repeat(32);
const targetOn = (version: number) =>
	`/v${version}/noise?session=${"07".repeat(16)}&opening=${OPENING}`;
const nameOf = (version: number) => `codemem-peer-stream/${version}`;

it("speaks version 2 on every route", () => {
	expect([PEER_STREAM_PROTOCOL, DIRECT_NOISE_UPGRADE_PROTOCOL]).toEqual([nameOf(2), nameOf(2)]);
	expect([DIRECT_NOISE_PATH, BOOTSTRAP_PIN_PATH]).toEqual(["/v2/noise", "/v2/bootstrap-pin"]);
});

it("names version 3 the same way", () => {
	const { protocol, noisePath, bootstrapPinPath } = NEXT_PEER_STREAM;
	expect([protocol, noisePath, bootstrapPinPath]).toEqual([
		nameOf(3),
		"/v3/noise",
		"/v3/bootstrap-pin",
	]);
});

it.each([
	[2, directNoiseUpgradeTarget, parseDirectNoiseUpgradeTarget, isEarlierDirectNoiseUpgrade],
	[
		3,
		NEXT_PEER_STREAM.upgradeTarget,
		NEXT_PEER_STREAM.parseUpgradeTarget,
		NEXT_PEER_STREAM.isEarlierUpgrade,
	],
] as const)(
	"version %i accepts only its own upgrade, and recognizes only the one before it",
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
		expect(recognized).toEqual([[version - 1, version - 1]]);
	},
);

/** The next version stays unused until every device moves to it at once. */
it("lets only tests use version 3", () => {
	const packages = join(import.meta.dirname, "../..");
	// Only the sources: installed dependencies hold too many files to list within the time limit.
	const users = readdirSync(packages)
		.map((name) => join(name, "src"))
		.filter((src) => existsSync(join(packages, src)))
		.flatMap((src) =>
			readdirSync(join(packages, src), { recursive: true, encoding: "utf8" }).map((file) =>
				join(src, file).replaceAll("\\", "/"),
			),
		)
		.filter((path) => /\.tsx?$/.test(path) && !/\.test\.|test-fixtures/.test(path))
		.filter((path) => /NEXT_PEER_STREAM|peer-stream\/3|\/v3\//.test(readSource(path)));
	// The last two name the exchange's path, which is answered only where a handler is given.
	// Only tests give one.
	expect(users.sort()).toEqual([
		"core/src/direct-noise-upgrade.ts",
		"core/src/exchange-channel.ts",
		"viewer-server/src/sync-channel-dispatch.ts",
	]);

	function readSource(path: string) {
		return readFileSync(join(packages, path), "utf8");
	}
});
