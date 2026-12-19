import { isDeepStrictEqual } from "node:util";

const subject = ".github/workflows/ci.yml:jobs.ts-test-shards.pull_request";
const restricted = "TypeScript test shards require ci:full on pull requests.";
const regular = "TypeScript test shards run on ordinary pull requests.";
const labelCondition =
	"github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'ci:full')";

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only describe eligibility when this workflow handles a pull request.
// Neither job completion nor branch protection follows from this fact.
export function shardScheduleFact(workflow: unknown) {
	if (!record(workflow) || !record(workflow.on) || workflow.on.pull_request !== null) return;
	if (!record(workflow.jobs)) return;
	const job = workflow.jobs["ts-test-shards"];
	if (!record(job) || "needs" in job || "uses" in job || !Array.isArray(job.steps)) return;
	if (!record(job.strategy) || !isDeepStrictEqual(job.strategy.matrix, { shard: [1, 2] })) return;
	const steps = job.steps.filter(record).filter((step) => step.name === "Test shard");
	const [step] = steps;
	if (!step || steps.length !== 1 || "if" in step || "uses" in step) return;
	return scheduleFromStep(job, step);
}

function scheduleFromStep(job: Record<string, unknown>, step: Record<string, unknown>) {
	if (
		job.if === labelCondition &&
		step.run === `pnpm run test:ci:parallel --shard=\${{ matrix.shard }}/2`
	)
		return { subject, body: restricted };
	if ("if" in job || step.run !== "node scripts/ci-changed-tests.mjs test:ci:parallel") return;
	if (!record(step.env) || step.env.CI_TEST_SHARD !== `\${{ matrix.shard }}/2`) return;
	if (
		step.env.CI_TEST_BASE !==
		`\${{ !contains(github.event.pull_request.labels.*.name, 'ci:full') && github.event.pull_request.base.sha || '' }}`
	)
		return;
	return { subject, body: regular };
}

type Observation = { body_text: string; narrative?: string | null; facts?: string | null };

function fields(row: Observation): string[] {
	if (!row.narrative && !row.facts) return [row.body_text];
	try {
		const facts: unknown = JSON.parse(row.facts ?? "[]");
		if (!Array.isArray(facts) || !facts.every((fact) => typeof fact === "string")) return [];
		const bullets = facts.map((fact) => `- ${fact}`).join("\n");
		if ([row.narrative, bullets].filter(Boolean).join("\n\n") !== row.body_text) return [];
		return [row.narrative ?? "", ...facts];
	} catch {
		return [];
	}
}

// Match complete assertions, never fragments of quotations, plans or explanations.
// A compound fact can support a check but is not a safe replacement span.
const labelled =
	/^(?:In (?:`\.github\/workflows\/ci\.yml`|\.github\/workflows\/ci\.yml), )?TypeScript test shards run on pull requests only (?:when the pull request has the|with the) (?:`ci:full`|ci:full) label\.$/;
const fullRun =
	/^The (?:TypeScript test )?shard job runs (?:only )?for non-pull-request events or ci:full, (?:uses shards 1 and 2, and )?(?:runs|invokes) pnpm run test:ci:parallel --shard=\$\{\{ matrix\.shard \}\}\/2\.$/;
const everyEvent =
	/^(?:\.github\/workflows\/)?ci\.yml (?:runs|invokes) node scripts\/ci-changed-tests\.mjs test:ci:parallel (?:with CI_TEST_BASE and CI_TEST_SHARD )?for shard jobs on (?:every|each) event\.$/;

function schedule(row: Observation) {
	const claims = [];
	for (const text of fields(row)) {
		if (text === restricted || labelled.test(text) || fullRun.test(text))
			claims.push({ text, body: restricted, compound: fullRun.test(text) });
		if (text === regular || everyEvent.test(text))
			claims.push({ text, body: regular, compound: everyEvent.test(text) });
	}
	return claims.length === 1 ? claims[0] : undefined;
}

export function shardSchedulePair(earlier: Observation, newer: Observation) {
	const before = schedule(earlier);
	const after = schedule(newer);
	if (!before || !after) return;
	return { before: before.body, after: after.body, source: before.compound ? null : before.text };
}
