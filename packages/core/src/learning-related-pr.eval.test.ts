import { expect, test } from "vitest";
import { replayRelatedPullRequest } from "./learning-related-pr.eval.js";
import { estimateTokens } from "./pack.js";

const start = "2026-02-01T00:00:00Z";
const later = "2026-02-02T00:00:00Z";
const cutoff = "2026-02-03T00:00:00Z";
const seed = {
	id: 1,
	rev: 2,
	project: "fixture",
	scope_id: "private",
	created_at: start,
	updated_at: start,
	body_text: "Record the build number.\n\n- PR #42 is ready for review.",
};
const update = {
	...seed,
	id: 2,
	created_at: later,
	updated_at: later,
	body_text: "Unrelated note.\n\n- PR #42 merged into main.",
};
const rendered = `[1] (change) Release\n${seed.body_text}`;
const ordinary = `## Timeline\n${rendered}`;
const replay = {
	ordinary,
	tokenBudget: 300,
	cutoff,
	selected: new Map([[1, { rev: 2, rendered }]]),
};
const unchanged = { text: ordinary, added: null };

test("adds only the matching report and preserves every original byte at the budget boundary", () => {
	const text = `${ordinary}\n\nLater report [2]: PR #42 merged into main.`;
	const tokenBudget = estimateTokens(text);
	expect(replayRelatedPullRequest([update, seed], { ...replay, tokenBudget })).toEqual({
		text,
		added: { id: 2, rev: 2, relatedTo: 1 },
	});
	expect(
		replayRelatedPullRequest([seed, update], { ...replay, tokenBudget: tokenBudget - 1 }),
	).toEqual(unchanged);
});

test.each([
	{ project: "foreign" },
	{ scope_id: "shared" },
	{ scope_id: " " },
	{ created_at: start },
	{ updated_at: cutoff },
	{ updated_at: start },
	{ created_at: "invalid" },
	{ body_text: "PR #420 merged into main." },
	{ body_text: "PR #42 merged into mainline." },
	{ body_text: "PR #42 merged into main with PR #43." },
	{ body_text: "PR #42 might merge into main." },
	{ body_text: "PR #42 is still open." },
])("skips unrelated or ineligible reports %j", (override) => {
	expect(replayRelatedPullRequest([seed, { ...update, ...override }], replay)).toEqual(unchanged);
});

test("requires a visible status on the exact selected revision", () => {
	expect(replayRelatedPullRequest([{ ...seed, rev: 1 }, update], replay)).toEqual(unchanged);
	const selected = new Map([[1, { rev: 2, rendered: "[1] (change) Release" }]]);
	expect(replayRelatedPullRequest([seed, update], { ...replay, selected })).toEqual(unchanged);
});

test("does not repeat an already rendered report", () => {
	const text = `${ordinary}\n${update.body_text}`;
	expect(replayRelatedPullRequest([seed, update], { ...replay, ordinary: text })).toEqual({
		text,
		added: null,
	});
});

test("rejects ambiguous snapshots and invalid comparisons", () => {
	expect(() => replayRelatedPullRequest([seed, seed], replay)).toThrow("Duplicate");
	expect(() => replayRelatedPullRequest([seed], { ...replay, cutoff: "invalid" })).toThrow(
		"Invalid",
	);
	expect(() => replayRelatedPullRequest([seed], { ...replay, tokenBudget: 1 })).toThrow("Invalid");
});
