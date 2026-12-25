import { afterAll, beforeAll, expect, it } from "vitest";
import { installProcessClock, setProcessClock } from "./process-clock.js";

const START = Date.parse("2026-01-05T09:00:00Z");
const HALF_HOUR = 30 * 60_000;
const real = { Date: globalThis.Date, random: Math.random };
const realNow = Object.getOwnPropertyDescriptor(performance, "now");

beforeAll(() => installProcessClock({ at: START, seed: 1 }));
afterAll(() => {
	globalThis.Date = real.Date;
	Math.random = real.random;
	if (realNow) Object.defineProperty(performance, "now", realNow);
	else Reflect.deleteProperty(performance, "now");
});

it("moves elapsed time with the date, so waits measured either way end", () => {
	const before = performance.now();
	setProcessClock(START + HALF_HOUR);

	expect(Date.now()).toBeGreaterThanOrEqual(START + HALF_HOUR);
	expect(performance.now() - before).toBeGreaterThanOrEqual(HALF_HOUR - 1_000);
});

it("never moves elapsed time back", () => {
	const before = performance.now();
	setProcessClock(START);

	expect(performance.now()).toBeGreaterThanOrEqual(before);
});
