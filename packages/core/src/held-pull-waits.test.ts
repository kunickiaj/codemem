import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeldPullWaits, type PullStream } from "./held-pull-waits.js";
import {
	PROJECT_SPACE_RECHECK_ERROR,
	PROJECT_SPACE_UNCONFIRMED_ERROR,
} from "./project-space-send.js";

const STREAM: PullStream = {
	peerDeviceId: "peer",
	scopeId: "space",
	pairingInstanceId: "pairing-1",
	position: "2026-01-01T00:00:00Z|op-0",
	boundary: {
		generation: 1,
		snapshot_id: "snapshot-1",
		baseline_cursor: "2025-12-31T00:00:00Z|base",
		retained_floor_cursor: null,
	},
};
const FAILED = { applied: 0, errors: ["op a: broken"] };

let waits: HeldPullWaits;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "performance"] });
	waits = new HeldPullWaits();
});
afterEach(() => vi.useRealTimers());

const waiting = (stream = STREAM) => waits.failingWhileWaiting(stream);

it("waits only once the same failure has repeated", () => {
	expect(waiting()).toBeNull();
	waits.record(STREAM, FAILED);
	expect(waiting()).toBeNull();
	waits.record(STREAM, { applied: 0, errors: ["op a: another message"] });
	// Only the op is kept, because an error's text can quote the peer's content.
	expect(waiting()).toEqual(["op a"]);
});

describe("a stream that waits", () => {
	beforeEach(() => {
		waits.record(STREAM, FAILED);
		waits.record(STREAM, FAILED);
		expect(waiting()).not.toBeNull();
	});

	it.each<[string, Partial<PullStream>]>([
		["the peer was paired again", { pairingInstanceId: "pairing-2" }],
		["the read position moved", { position: "2026-01-01T00:00:00Z|op-1" }],
		["the peer reset the stream", { boundary: { ...STREAM.boundary, generation: 2 } }],
		["the peer has a new snapshot", { boundary: { ...STREAM.boundary, snapshot_id: "new" } }],
		["the peer has a new baseline", { boundary: { ...STREAM.boundary, baseline_cursor: null } }],
		[
			"the peer no longer keeps the ops after the position",
			{ boundary: { ...STREAM.boundary, retained_floor_cursor: "2026-01-02T00:00:00Z|op-9" } },
		],
		["it is another Space", { scopeId: "other" }],
		["it is the default stream", { scopeId: null }],
		["it is another peer", { peerDeviceId: "other" }],
	])("is pulled when %s", (_name, change) => {
		expect(waiting({ ...STREAM, ...change })).toBeNull();
	});

	it.each([
		["other ops failed", { applied: 0, errors: ["op b: broken"] }],
		["the retry applied something", { applied: 1, errors: ["op a: broken"] }],
		["everything applied", { applied: 0, errors: [] }],
	])("starts over when %s", (_name, applied) => {
		waits.record(STREAM, applied);
		expect(waiting()).toBeNull();
	});

	it("starts over after a pull that also waited for Project records", () => {
		const errors = [...FAILED.errors, `op b: ${PROJECT_SPACE_RECHECK_ERROR}`];
		waits.record(STREAM, { applied: 0, errors });
		waits.record(STREAM, FAILED);
		expect(waiting()).toBeNull();
	});

	it("still waits when the peer dropped only ops before the position", () => {
		const retained_floor_cursor = "2025-12-31T12:00:00Z|op-1";
		expect(waiting({ ...STREAM, boundary: { ...STREAM.boundary, retained_floor_cursor } })).toEqual(
			["op a"],
		);
	});

	it("waits as long when the clock is set back", () => {
		vi.advanceTimersByTime(90_000);
		vi.setSystemTime(Date.now() - 60_000);
		expect(waiting()).not.toBeNull();
		vi.advanceTimersByTime(30_000);
		expect(waiting()).toBeNull();
	});

	it("is forgotten when it has not been pulled for an hour", () => {
		vi.advanceTimersByTime(61 * 60_000);
		waits.record({ ...STREAM, peerDeviceId: "other" }, FAILED);
		waits.record(STREAM, FAILED);
		expect(waiting()).toBeNull();
	});
});

it.each([PROJECT_SPACE_RECHECK_ERROR, PROJECT_SPACE_UNCONFIRMED_ERROR])(
	"never waits for an op held with %s",
	(reason) => {
		for (let pull = 0; pull < 4; pull += 1)
			waits.record(STREAM, { applied: 0, errors: ["op a: broken", `op b: ${reason}`] });
		expect(waiting()).toBeNull();
	},
);
