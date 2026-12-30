import { performance } from "node:perf_hooks";
import { afterEach, beforeAll, expect, it } from "vitest";
import { loadPeerOn } from "./earlier-peer-stream-test-fixtures.js";
import {
	disposableNoiseIdentity,
	orderedNoisePair,
	readNoiseBytes,
	writeNoiseBytes,
} from "./relay-noise-test-fixtures.js";

type Version = Pick<
	typeof import("./relay-noise.js"),
	"prepareRelayNoiseInitiator" | "acceptRelayNoiseResponder" | "RELAY_NOISE_LIMITS"
>;
const versions = {} as Record<1 | 2 | 3, Version>;
const dispose: (() => void)[] = [];

beforeAll(async () => {
	for (const version of [1, 2, 3] as const)
		versions[version] = await loadPeerOn(version, () => import("./relay-noise.js"));
}, 60_000);
afterEach(() => {
	for (const cleanup of dispose.splice(0).reverse()) cleanup();
});

/** Runs both halves of one handshake and reports what each side reached. */
async function handshake(label: 1 | 2 | 3, from: keyof typeof versions, to: keyof typeof versions) {
	const pair = orderedNoisePair();
	dispose.push(() => {
		for (const raw of pair.raw) raw.destroy();
	});
	const [initiator, responder] = [disposableNoiseIdentity(), disposableNoiseIdentity()];
	const context = { transportLabel: label, sessionId: Buffer.alloc(16, 7) };
	const deadlineMs = performance.now() + 10_000;
	const attempt = versions[from].prepareRelayNoiseInitiator({
		transport: pair.raw[0],
		localIdentity: initiator,
		expectedRemotePin: responder.expectedPin,
		context,
		deadlineMs,
	});
	dispose.push(() => attempt.cancel());
	const { digest } = await attempt.opening;
	const inbound = versions[to].acceptRelayNoiseResponder({
		transport: pair.raw[1],
		localIdentity: responder,
		expectedRemotePin: initiator.expectedPin,
		context,
		// The admission digest is right, so only the protocol version differs.
		verifiedMessageADigest: digest,
		acceptedAtMs: performance.now(),
		deadlineMs,
	});
	attempt.release(performance.now());
	const settled = await Promise.allSettled([attempt.authenticated, inbound]);
	for (const side of settled)
		if (side.status === "fulfilled") {
			side.value.duplex.on("error", () => {});
			dispose.push(() => side.value.duplex.destroy());
		}
	return settled;
}

const LABELS = [
	["relay", 1],
	["direct", 2],
	["traversal", 3],
] as const;

it.each(
	LABELS.flatMap(([route, label]) => [
		[route, label, 1, 2] as const,
		[route, label, 2, 1] as const,
		[route, label, 2, 3] as const,
		[route, label, 3, 2] as const,
	]),
)(
	"gives neither side a %s stream (label %i) from version %i to version %i",
	async (_route, label, from, to) => {
		const settled = await handshake(label, from, to);

		expect(settled.map((side) => side.status)).toEqual(["rejected", "rejected"]);
	},
);

it.each(
	LABELS.flatMap(([route, label]) => [
		[route, label, 1] as const,
		[route, label, 2] as const,
		[route, label, 3] as const,
	]),
)(
	"carries data on a %s stream (label %i) between two version %i devices",
	async (_r, label, version) => {
		const [left, right] = await handshake(label, version, version);
		if (left?.status !== "fulfilled" || right?.status !== "fulfilled")
			throw new Error("handshake failed");

		const received = readNoiseBytes(right.value.duplex, 6);
		await writeNoiseBytes(left.value.duplex, "memory");

		expect((await received).toString()).toBe("memory");
	},
);
