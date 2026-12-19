import { expect, it } from "vitest";
import { routingHoldout, scoreRouting } from "./learning-routing.eval.js";

it("scores only independently labelled negatives as safe skips", () => {
	expect(new Set(routingHoldout.map((row) => row.input)).size).toBe(32);
	expect(
		scoreRouting(
			routingHoldout.map((row) => (row.independent ? 0.95 : 0.94)),
			0.95,
		),
	).toEqual({
		skipped: 16,
		escalated: 16,
		missedChanges: 0,
		missedOther: 0,
		unavailable: 0,
	});
});

it("counts missed changes separately from other relationships", () => {
	expect(
		scoreRouting(
			routingHoldout.map(() => 0.5),
			0.5,
		),
	).toEqual({
		skipped: 32,
		escalated: 0,
		missedChanges: 8,
		missedOther: 8,
		unavailable: 0,
	});
});

it("escalates failed decisions and rejects partial runs", () => {
	const scores = routingHoldout.map((_, i) => [null, NaN, -1, 1.1][i % 4] ?? null);
	expect(scoreRouting(scores, 0.95)).toMatchObject({ escalated: 32, unavailable: 32 });
	expect(() => scoreRouting(scores.slice(1), 0.95)).toThrow("Incomplete");
});
