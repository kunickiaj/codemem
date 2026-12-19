import { expect, it } from "vitest";
import { parse } from "yaml";
import { shardScheduleFact, shardScheduleProof } from "./learning-shard-schedule.js";

// Minimal job definitions from the two sides of commit 1aae68923.
const job = `on:
  pull_request:
jobs:
  ts-test-shards:
    strategy:
      matrix:
        shard: [1, 2]`;
const restricted = `${job}
    if: github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'ci:full')
    steps:
      - name: Test shard
        run: pnpm run test:ci:parallel --shard=\${{ matrix.shard }}/2`;
const regular = `${job}
    steps:
      - name: Test shard
        env:
          CI_TEST_BASE: \${{ !contains(github.event.pull_request.labels.*.name, 'ci:full') && github.event.pull_request.base.sha || '' }}
          CI_TEST_SHARD: \${{ matrix.shard }}/2
        run: node scripts/ci-changed-tests.mjs test:ci:parallel`;

const before = "TypeScript test shards run on pull requests only with the ci:full label.";
const after =
	"ci.yml invokes node scripts/ci-changed-tests.mjs test:ci:parallel for shard jobs on each event.";

function pin(...versions: string[]) {
	const snapshots = versions.map((text, index) => {
		const fact = shardScheduleFact(parse(text));
		return {
			commit: String(index),
			firstParent: index ? String(index - 1) : null,
			facts: fact ? [fact] : [],
		};
	});
	return {
		repository: "fixture",
		branch: "main",
		head: String(versions.length - 1),
		history: { repository: "fixture", branch: "main", snapshots },
	};
}

function observation(...facts: string[]) {
	const narrative = "Keep the release notes.";
	return {
		narrative,
		facts: JSON.stringify(facts),
		body_text: `${narrative}\n\n${facts.map((f) => `- ${f}`).join("\n")}`,
	};
}

it.each([
	before,
	`The shard job runs only for non-pull-request events or ci:full, invokes pnpm run test:ci:parallel --shard=\${{ matrix.shard }}/2.`,
])("checks the scheduling assertion against both workflow versions: %s", (claim) => {
	const earlier = observation(claim, "Keep historical results.");
	const newer = observation(after);
	expect(shardScheduleProof(pin(restricted, regular, regular), earlier, newer)).toMatch(
		/^[a-f0-9]{64}$/,
	);
	expect(shardScheduleProof(pin(restricted, regular, restricted), earlier, newer)).toBeNull();
	expect(shardScheduleProof(pin(regular, regular), earlier, newer)).toBeNull();
});

it.each([
	regular.replace("pull_request:", "pull_request: {branches: [release]}"),
	regular.replace("strategy:", "needs: approval\n    strategy:"),
	regular.replace("strategy:", "if: false\n    strategy:"),
	regular.replace("env:", "if: false\n        env:"),
	regular.replace("[1, 2]", "[1, 3]"),
	regular.replace("matrix.shard", "matrix.other"),
	regular.replace("test:ci:parallel", "test:other"),
	regular.replace("ts-test-shards:", "another-job:"),
])("rejects unsupported job configurations and interrupted history %#", (text) => {
	expect(shardScheduleFact(parse(text))).toBeUndefined();
	expect(
		shardScheduleProof(pin(restricted, text, regular), observation(before), observation(after)),
	).toBeNull();
});

it("does not infer a scheduling claim from a mention, disputed facts or mismatched fields", () => {
	const history = pin(restricted, regular);
	for (const seed of [
		observation(`Previously: ${before}`),
		observation(before, after),
		observation(before, before),
		{ ...observation(before), body_text: "Different" },
		{ body_text: before, facts: "{" },
	]) {
		expect(shardScheduleProof(history, seed, observation(after))).toBeNull();
	}
	expect(
		shardScheduleProof({ ...history, head: "other" }, observation(before), observation(after)),
	).toBeNull();
});
