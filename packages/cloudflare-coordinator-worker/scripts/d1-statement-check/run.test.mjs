import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { captureRuns, readCaptures } from "./run.mjs";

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

it("reads records spanning chunks and deduplicates them across nested capture files", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "d1-capture-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const shard = join(directory, "shard");
	await mkdir(shard);
	const schema = { hash: "s", objects: [] };
	const value = { sql: `SELECT 'x${"€".repeat(30_000)}'`, schema: "s", origin: [] };
	const record = JSON.stringify({ kind: "statement", hash: "p", value });
	await writeFile(join(directory, "first.jsonl"), `${record}\r\n`);
	await writeFile(
		join(shard, "second.jsonl"),
		`${record}\n\n${JSON.stringify({ kind: "schema", value: schema })}`,
	);
	const capture = await readCaptures(directory);
	assert.deepEqual(capture, { statements: [value], schemas: new Map([["s", []]]) });
});
