import assert from "node:assert/strict";
import { it } from "node:test";
import { captureRuns } from "./run.mjs";

const OWNER_PROOF = "src/coordinator-legacy-completion-owner-proof.test.ts";
const selections = (part) => captureRuns(part).map((run) => run.selection);

it("runs every capture when no part is named", () => {
	const runs = selections("");

	assert.equal(runs.length, 2);
	assert.ok(runs.every((selection) => !selection.some((flag) => flag.startsWith("--shard"))));
	assert.ok(runs[1].includes(OWNER_PROOF));
});

it("gives the owner-proof suite to the first part only, so the parts cover every test once", () => {
	const parts = ["1/3", "2/3", "3/3"].map(selections);

	assert.deepEqual(
		parts.map((runs) => runs[0].at(-1)),
		["--shard=1/3", "--shard=2/3", "--shard=3/3"],
	);
	assert.deepEqual(
		parts.map((runs) => runs.filter((selection) => selection.includes(OWNER_PROOF)).length),
		[1, 0, 0],
	);
	// The sharded run still leaves the owner-proof suite to its own run.
	assert.ok(parts.every((runs) => runs[0].includes("--exclude")));
});

it("refuses a part it cannot read", () => {
	for (const part of ["0/3", "2", "a/b", "1/0"])
		assert.throws(() => captureRuns(part), /Invalid D1_CAPTURE_SHARD/u, part);
});
