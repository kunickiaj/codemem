// Rewrites test-durations.json, which balances the CI test shards, from CI job logs.
//
// Save the logs of every "TypeScript Test Shard" job of a few full runs on main, one
// directory per run, then: node scripts/update-test-durations.mjs <run directory>...
//
//   gh api repos/<owner>/<repo>/actions/jobs/<job id>/logs > run-1/shard-1.log
//
// Runners differ in speed by a third or more, so each run is scaled to the median run first,
// and each file gets its median over the runs. Only files of 5 seconds or more are listed.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");
const LISTED_FROM = 5;
const RESULT = /[✓❯]\s+(\S+)\s+(\S+\.test\.\w+) \(\d+ tests?.*?\)\s+(\d+)ms/gu;

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor((sorted.length - 1) / 2)];
};

/** Seconds by repository path for the test files one run's logs report. */
function readRun(directory) {
	const seconds = new Map();
	for (const name of readdirSync(directory)) {
		const log = stripVTControlCharacters(readFileSync(join(directory, name), "utf8"));
		for (const [, project, file, ms] of log.matchAll(RESULT)) {
			const path = [`packages/${project}/${file}`, file].find((p) => existsSync(join(ROOT, p)));
			if (path) seconds.set(path, Number(ms) / 1000);
		}
	}
	if (seconds.size === 0) throw new Error(`No test results in ${directory}`);
	return seconds;
}

const runs = process.argv.slice(2).map(readRun);
if (runs.length === 0) throw new Error("Usage: update-test-durations.mjs <run directory>...");
const totals = runs.map((run) => [...run.values()].reduce((sum, value) => sum + value, 0));
const typical = median(totals);
const entries = [...new Set(runs.flatMap((run) => [...run.keys()]))]
	.sort()
	.map((path) => {
		const scaled = runs.flatMap((run, i) =>
			run.has(path) ? [(run.get(path) * typical) / totals[i]] : [],
		);
		return [path, Math.round(median(scaled))];
	})
	.filter(([, value]) => value >= LISTED_FROM);
const output = `${JSON.stringify(Object.fromEntries(entries), null, "\t")}\n`;
writeFileSync(join(ROOT, "scripts/test-durations.json"), output);
console.log(`Listed ${entries.length} files from ${runs.length} runs.`);
