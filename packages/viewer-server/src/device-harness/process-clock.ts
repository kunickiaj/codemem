/**
 * The clock of one harness process. The driver gives every process the same offset to the real
 * clock, so a test can move past a backoff or an expiry, and the order of two steps doesn't depend
 * on how fast the machine is. Time still runs between two settings, and timers are untouched.
 *
 * Import this before any codemem module, and once: it replaces `Date`, `performance.now` and
 * `Math.random` for the whole process.
 */
const RealDate = globalThis.Date;
let offsetMs = 0;

class ProcessDate extends RealDate {
	constructor(...args: unknown[]) {
		if (args.length === 0) super(ProcessDate.now());
		else super(...(args as [number]));
	}

	static override now(): number {
		return RealDate.now() + offsetMs;
	}
}

/** Makes this process read `at` now. */
export function setProcessClock(at: number): void {
	offsetMs = at - RealDate.now();
}

/** Elapsed time that follows the clock, but never runs back when the clock is set a little earlier. */
function elapsedTime(): () => number {
	const start = ProcessDate.now();
	let latest = 0;
	return () => {
		latest = Math.max(latest, ProcessDate.now() - start);
		return latest;
	};
}

/** A small seeded generator (mulberry32), so a backoff's random share repeats when a run does. */
function seededRandom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

export function installProcessClock({ at, seed }: { at: number; seed: number }): void {
	setProcessClock(at);
	globalThis.Date = ProcessDate as DateConstructor;
	Object.defineProperty(performance, "now", { value: elapsedTime(), configurable: true });
	Math.random = seededRandom(seed);
}
