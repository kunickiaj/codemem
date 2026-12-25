/**
 * How long the daemon waits before it asks a peer again for ops it could not apply.
 *
 * An op that throws keeps the read position before it, so it is never lost. Without a wait the
 * daemon would download and apply the same window on every tick for as long as the op fails. Each
 * stream of a peer waits by itself, so the peer's other Spaces and the pushes to it go on.
 *
 * Only the daemon keeps one of these. A sync that a person starts always tries at once. It lives
 * in memory, so a restart, which is how a fixed version arrives, tries at once too.
 */
import {
	PROJECT_SPACE_RECHECK_ERROR,
	PROJECT_SPACE_UNCONFIRMED_ERROR,
} from "./project-space-send.js";

const FIRST_WAIT_MS = 2 * 60_000;
/** Healthy ops behind the failing one wait as well, so this stays short. */
const MAX_WAIT_MS = 10 * 60_000;
/** A stream not pulled for this long is gone, such as one of a removed peer. */
const FORGET_AFTER_MS = 60 * 60_000;

/** One stream of a peer and where this device stands in it. */
export interface PullStream {
	peerDeviceId: string;
	/** Null for the default stream. */
	scopeId: string | null;
	pairingInstanceId: string | null | undefined;
	position: string | null;
	/** What the peer says it serves now. */
	boundary: {
		generation: number;
		snapshot_id: string;
		baseline_cursor: string | null;
		retained_floor_cursor: string | null;
	};
}

interface HeldPull {
	/** The pairing, position and snapshot boundary the window was read from. */
	from: string;
	/** `op <id>` for each op that failed, without the error's text. */
	failing: string[];
	repeats: number;
	/** On the clock that only moves forward, so setting the system clock changes no wait. */
	heldAt: number;
	waitMs: number;
}

const streamKey = ({ peerDeviceId, scopeId }: PullStream) =>
	JSON.stringify([peerDeviceId, scopeId]);

const readFrom = ({ pairingInstanceId, position, boundary }: PullStream) =>
	JSON.stringify([
		pairingInstanceId ?? null,
		position,
		boundary.generation,
		boundary.snapshot_id,
		boundary.baseline_cursor,
	]);

/** The peer dropped ops after this position, so a pull now gets a reset and not the same window. */
const positionDropped = ({ position, boundary }: PullStream) =>
	position !== null &&
	boundary.retained_floor_cursor !== null &&
	position < boundary.retained_floor_cursor;

/** Ops held for Project records end by themselves once the next pass has read the records. */
const waitsForRecords = (error: string) =>
	error.endsWith(`: ${PROJECT_SPACE_RECHECK_ERROR}`) ||
	error.endsWith(`: ${PROJECT_SPACE_UNCONFIRMED_ERROR}`);

/** Leaves out the error's text, which can quote the peer's content or differ between attempts. */
const failingOp = (error: string) => /^op .*?(?=: )/su.exec(error)?.[0] ?? error;

export class HeldPullWaits {
	readonly #held = new Map<string, HeldPull>();

	/** The ops still held while this stream waits, or null when it should be pulled now. */
	failingWhileWaiting(stream: PullStream): readonly string[] | null {
		const held = this.#held.get(streamKey(stream));
		if (!held || held.from !== readFrom(stream) || positionDropped(stream)) return null;
		return performance.now() - held.heldAt < held.waitMs ? held.failing : null;
	}

	/** Notes what a pull of this stream applied, and which ops failed. */
	record(stream: PullStream, applied: { applied: number; errors: readonly string[] }): void {
		const key = streamKey(stream);
		const now = performance.now();
		for (const [other, { heldAt }] of this.#held)
			if (now - heldAt > FORGET_AFTER_MS) this.#held.delete(other);
		if (applied.errors.length === 0 || applied.errors.some(waitsForRecords)) {
			this.#held.delete(key);
			return;
		}
		const from = readFrom(stream);
		const failing = applied.errors.map(failingOp).sort();
		const before = this.#held.get(key);
		const repeated =
			before?.from === from &&
			applied.applied === 0 &&
			JSON.stringify(before.failing) === JSON.stringify(failing);
		const repeats = repeated ? before.repeats + 1 : 0;
		// The first repeat runs on the next tick, since many failures end by then.
		const waitMs = repeats === 0 ? 0 : Math.min(FIRST_WAIT_MS * 2 ** (repeats - 1), MAX_WAIT_MS);
		this.#held.set(key, { from, failing, repeats, heldAt: now, waitMs });
	}
}
