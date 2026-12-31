#!/usr/bin/env node
/**
 * Compiles every coordinator statement, of any length, on the SQLite that Wrangler's
 * local D1 runs, which matches production D1. Local better-sqlite3 and the native Vitest pool
 * use an older SQLite with looser limits, so they cannot catch these failures.
 *
 * Steps: run the core coordinator tests with capture on, then, for each schema a
 * statement was prepared on, rebuild that schema in a local D1 and EXPLAIN the
 * statement there. The check fails when a statement exceeds a D1 limit on any schema,
 * compiles on none of them, or a schema object cannot be created. Only test oracles
 * listed in classify.mjs are excluded, and they are reported.
 *
 * With no argument it does both steps. CI splits them, because the capture reruns about
 * ten minutes of tests: `capture <directory>` runs the tests, or the D1_CAPTURE_SHARD
 * part of them (for example `2/3`), and `compile <directory>` checks every capture file
 * under a directory, so the parts run on separate runners and are checked together.
 */
import { spawnSync } from "node:child_process";
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
// An alias pinned to the Wrangler whose local D1 matches production. The package's own
// wrangler stays on the version the native Vitest pool supports.
import { getPlatformProxy } from "wrangler-d1-parity";
import { readCapture, verdict } from "./classify.mjs";
import { checkStatements } from "./compile.mjs";

const here = import.meta.dirname;
const packageRoot = resolve(here, "../..");

// The owner-proof suite runs 500-subject cases and must not share a runner with other
// suites, so it is captured alone with one worker, as test:ci:isolated runs it.
const ISOLATED_SUITE = "coordinator-legacy-completion-owner-proof.test.ts";
const CAPTURE_RUNS = [
	{ name: "core coordinator tests", selection: ["--exclude", `**/${ISOLATED_SUITE}`] },
	{ name: "owner-proof suite", selection: [`src/${ISOLATED_SUITE}`, "--maxWorkers=1"] },
];

const secondsSince = (started) => Math.round((performance.now() - started) / 1000);

function runCapture(directory, selection) {
	const result = spawnSync(
		"pnpm",
		["exec", "vitest", "run", "--config", join(here, "capture.vitest.config.ts"), ...selection],
		{
			cwd: packageRoot,
			env: { ...process.env, CODEMEM_D1_STATEMENT_CAPTURE_DIR: directory },
			stdio: ["ignore", "ignore", "inherit"],
		},
	);
	if (result.status !== 0) throw new Error("The core coordinator tests failed during capture.");
}

/**
 * The capture runs for one part, `index/count`, or all of them for an empty part. The core
 * coordinator tests are split with Vitest's own shards. The owner-proof suite is one file,
 * so it goes to the first part whole.
 */
export function captureRuns(part) {
	if (!part) return CAPTURE_RUNS;
	if (!/^[1-9]\d*\/[1-9]\d*$/.test(part)) throw new Error(`Invalid D1_CAPTURE_SHARD: ${part}`);
	const [core, isolated] = CAPTURE_RUNS;
	const shard = { ...core, selection: [...core.selection, `--shard=${part}`] };
	return part.startsWith("1/") ? [shard, isolated] : [shard];
}

/** Runs the capture into a directory and returns how long each run took. */
function capture(directory, part) {
	return captureRuns(part).map(({ name, selection }) => {
		const started = performance.now();
		runCapture(directory, selection);
		return { name, seconds: secondsSince(started) };
	});
}

/** Keep only the current chunk and any unfinished record while reading the captures. */
async function* captureLines(files) {
	for (const file of files) {
		let partial = "";
		for await (const chunk of createReadStream(file, "utf8")) {
			const lines = (partial + chunk).split("\n");
			partial = lines.pop();
			yield* lines;
		}
		if (partial) yield partial;
	}
}

/** Every statement and schema in the capture files under a directory, at any depth. */
export async function readCaptures(directory) {
	const files = readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
		.map((entry) => join(entry.parentPath, entry.name));
	if (files.length === 0) throw new Error(`No capture files under ${directory}.`);
	return readCapture(captureLines(files));
}

const brief = (sql) => sql.replace(/\s+/g, " ").slice(0, 140);

function reportCapture({ capture, runs }) {
	const seconds = runs.reduce((total, run) => total + run.seconds, 0);
	const each = runs.map((run) => `${run.name} ${run.seconds}s`).join(", ");
	// Capture files made by an earlier `capture` step carry no timings.
	const took = runs.length ? ` in ${seconds}s (${each})` : "";
	console.log(
		`Captured ${capture.statements.length} statement and schema pairs and ${capture.schemas.size} schemas${took}.`,
	);
}

function report(result, seconds) {
	console.log(
		`Compiled ${result.total} distinct coordinator statements, ${result.attempts} statement and schema pairs, on the ${result.schemas} schemas they were prepared on, rebuilding ${result.schemasRebuilt} schemas in the local D1, in ${seconds}s.`,
	);
	console.log(
		`${result.checked} checked; ${result.erroredElsewhere} pairs failed on one schema but compiled on another; ${result.excluded.length} excused, each listed below.`,
	);
	// Always name every failure and exclusion, so nobody reads the count as full coverage.
	for (const { sql, limits } of result.overLimit) console.log(`over limit (${limits}): ${brief(sql)}`);
	for (const { sql, errors } of result.unchecked)
		console.log(`unchecked (${errors.join("; ").slice(0, 200)}): ${brief(sql)}`);
	for (const { name, error } of result.schemaFailures)
		console.log(`schema object ${name} not created: ${error}`);
	for (const { sql, reason } of result.excluded) console.log(`excluded (${reason}): ${brief(sql)}`);
	for (const { name, reason } of result.schemaExcluded)
		console.log(`schema object ${name} excluded (${reason})`);
	for (const reason of result.unusedExclusions) console.log(`stale exclusion: ${reason}`);
}

/** Compiles every captured statement under a directory in a local D1. */
async function compile(directory, runs) {
	const proxy = await getPlatformProxy({
		configPath: join(here, "wrangler.jsonc"),
		persist: false,
		remoteBindings: false,
	});
	try {
		const captured = { capture: await readCaptures(directory), runs };
		reportCapture(captured);
		const started = performance.now();
		const result = await checkStatements(proxy.env.COORDINATOR_DB, captured.capture);
		report(result, secondsSince(started));
		const outcome = verdict(result);
		console.log(outcome.message);
		return outcome.ok ? 0 : 1;
	} finally {
		await proxy.dispose();
	}
}

async function main([mode, target]) {
	if (mode === "capture" || mode === "compile") {
		if (!target) throw new Error(`Usage: run.mjs ${mode} <directory>`);
		const directory = resolve(target);
		if (mode === "compile") return compile(directory, []);
		mkdirSync(directory, { recursive: true });
		const part = process.env.D1_CAPTURE_SHARD ?? "";
		const each = capture(directory, part).map((run) => `${run.name} ${run.seconds}s`);
		console.log(`Captured${part ? ` part ${part}` : ""}: ${each.join(", ")}.`);
		return 0;
	}
	if (mode) throw new Error(`Unknown mode: ${mode}`);
	const directory = mkdtempSync(join(tmpdir(), "codemem-d1-statements-"));
	try {
		return await compile(directory, capture(directory, ""));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = await main(process.argv.slice(2));
}
