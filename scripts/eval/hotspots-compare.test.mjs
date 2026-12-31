import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRounds, formatReport } from "./hotspots-compare.mjs";

const rounds = (...times) => times.map((ms) => ({ search: { ms, mainThread: ms, calls: 1 } }));
const verdictOf = (base, head) => compareRounds(rounds(...base), rounds(...head))[0].verdict;

test("calls an operation slower or faster only when no round overlaps", () => {
	assert.equal(verdictOf([10, 11, 12], [20, 21, 22]), "slower");
	assert.equal(verdictOf([20, 21, 22], [10, 11, 12]), "faster");
	assert.equal(verdictOf([10, 11, 21], [20, 22, 23]), "same");
});

test("ignores changes too small to matter", () => {
	assert.equal(verdictOf([100, 101, 102], [110, 111, 112]), "same");
	assert.equal(verdictOf([0.1, 0.1, 0.1], [0.5, 0.5, 0.5]), "same");
});

test("reports an operation that failed or is missing on one side instead of comparing it", () => {
	const [row] = compareRounds(rounds(10), [{ search: { error: "no such table" } }]);
	assert.equal(row.verdict, "failed");
	const options = { base: "a", head: "b", rounds: 1, memories: 1 };
	assert.match(formatReport([row], options), /search failed: no such table/);
	assert.equal(compareRounds(rounds(10), [{}])[0].verdict, "failed");
});
