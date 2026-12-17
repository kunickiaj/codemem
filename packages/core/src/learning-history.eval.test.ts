import { expect, test } from "vitest";
import { discoverHistoricalCandidates } from "./learning-history.eval.js";

const cutoff = "2026-03-01T00:00:00Z";
const start = "2026-01-01T00:00:00Z";
const later = "2026-02-01T00:00:00Z";
const observation = {
	id: 1,
	project: "fixture",
	scope_id: "personal",
	kind: "discovery",
	created_at: start,
	updated_at: start,
	title: "Archive export format",
	body_text: "Archive export uses plain text.",
};
const change = {
	...observation,
	id: 2,
	kind: "feature",
	created_at: later,
	updated_at: later,
	body_text: "Archive export uses compressed text.",
};
const options = { cutoff, selected: new Set([1]) };

test("finds a later change outside ordinary recall without asserting a replacement", () => {
	const pairs = discoverHistoricalCandidates([change, observation], options);
	expect(pairs).toEqual([{ earlierId: 1, laterId: 2, score: expect.any(Number) }]);
	expect(
		discoverHistoricalCandidates([change, observation], { cutoff, selected: new Set() }),
	).toEqual([]);
});

test.each([
	{ project: "other" },
	{ scope_id: "shared" },
	{ scope_id: " " },
	{ created_at: start },
	{ updated_at: cutoff },
	{ updated_at: "invalid" },
	{ updated_at: "2026-02-28T23:00:00" },
	{ updated_at: "2026-02-28T23:00:00-01:00" },
	{ created_at: cutoff, updated_at: cutoff },
	{ kind: "session_summary" },
	{ title: "Archive export", body_text: "Unrelated config" },
])("excludes an ineligible or weak candidate %j", (override) => {
	expect(discoverHistoricalCandidates([observation, { ...change, ...override }], options)).toEqual(
		[],
	);
});

test("does not compare an older record edited after the change", () => {
	const edited = { ...observation, updated_at: "2026-02-02T00:00:00Z" };
	expect(discoverHistoricalCandidates([edited, change], options)).toEqual([]);
	expect(() =>
		discoverHistoricalCandidates([observation, change], {
			...options,
			cutoff: "2026-03-01T00:00:00",
		}),
	).toThrow("Invalid historical cutoff");
});

test("orders the strongest matches first with deterministic ties and a five-pair limit per seed", () => {
	const rows = [
		observation,
		...Array.from({ length: 6 }, (_, i) => ({ ...change, id: i + 2 })),
		{ ...change, id: 9, body_text: observation.body_text },
	];
	const pairs = discoverHistoricalCandidates(rows, options);
	expect(pairs.map((p) => p.laterId)).toEqual([9, 2, 3, 4, 5]);
	expect(discoverHistoricalCandidates(rows.toReversed(), options)).toEqual(pairs);
	expect(() => discoverHistoricalCandidates([...rows, change], options)).toThrow(
		"Duplicate historical observation",
	);
});
