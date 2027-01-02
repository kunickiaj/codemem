import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { Script } from "node:vm";

import { assignShards } from "./balanced-sequencer.mjs";

const ciWorkflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const fullE2eWorkflow = readFileSync(
	new URL("../.github/workflows/e2e-full.yml", import.meta.url),
	"utf8",
);
const uiVisualWorkflow = readFileSync(
	new URL("../.github/workflows/ui-visual.yml", import.meta.url),
	"utf8",
);
const workerPackage = JSON.parse(
	readFileSync(
		new URL("../packages/cloudflare-coordinator-worker/package.json", import.meta.url),
		"utf8",
	),
);
const githubExpressionOpen = ["$", "{", "{"].join("");
const pluginPackage = JSON.parse(
	readFileSync(new URL("../packages/opencode-plugin/package.json", import.meta.url), "utf8"),
);
const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const heavyTest = "packages/core/src/coordinator-legacy-completion-owner-proof.test.ts";
const parallelArgs = [
	"exec",
	"vitest",
	"run",
	"--maxWorkers=4",
	"--testTimeout",
	"10000",
	"--exclude",
	"**/coordinator-legacy-completion-owner-proof.test.ts",
	"--project",
	"!cloudflare-coordinator-worker",
];
const heavyArgs = ["exec", "vitest", "run", heavyTest, "--maxWorkers=1"];

function pnpmLauncher(platform, nodePath, stubPath) {
	if (platform === "win32") {
		return `@echo off\r\n"${nodePath}" "${stubPath}" %*\r\nexit /b %errorlevel%\r\n`;
	}
	const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
	return `#!/bin/sh\nexec ${quote(nodePath)} ${quote(stubPath)} "$@"\n`;
}

function writePnpmStub(directory) {
	const stub = join(directory, "node.cjs");
	writeFileSync(
		stub,
		`const fs = require("node:fs");
const log = process.env.CI_CONTRACT_LOG;
fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");
const phase = fs.readFileSync(log, "utf8").trim().split("\\n").length;
process.exit(phase === Number(process.env.CI_CONTRACT_FAIL_PHASE) ? 23 : 0);
`,
	);
	const executable = join(directory, process.platform === "win32" ? "pnpm.cmd" : "pnpm");
	writeFileSync(executable, pnpmLauncher(process.platform, process.execPath, stub));
	if (process.platform !== "win32") chmodSync(executable, 0o755);
}

function runCiScript(failPhase) {
	const directory = mkdtempSync(join(tmpdir(), "codemem-ci-contract-"));
	const log = join(directory, "calls.jsonl");
	try {
		writePnpmStub(directory);
		const env = { ...process.env };
		for (const key of Object.keys(env)) {
			if (key.toLowerCase() === "path") delete env[key];
		}
		const result = spawnSync(process.execPath, ["scripts/ci-changed-tests.mjs", "test:ci"], {
			cwd: new URL("../", import.meta.url),
			encoding: "utf8",
			env: {
				...env,
				PATH: `${directory}${delimiter}${process.env.PATH}`,
				CI_FORCE_FULL: "1",
				CI_TEST_BASE: "",
				CI_CONTRACT_LOG: log,
				CI_CONTRACT_FAIL_PHASE: String(failPhase),
			},
		});
		return {
			status: result.status,
			calls: readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function readBetaWorkflow() {
	return readFileSync(
		new URL("../.github/workflows/opencode-beta-compat.yml", import.meta.url),
		"utf8",
	);
}

function resolveBetaVersions(cliVersion, pluginVersion) {
	const workflow = readBetaWorkflow();
	const resolver = workflow.match(/node --input-type=module <<'NODE'\n([\s\S]*?)^ {10}NODE$/m);
	assert.ok(resolver, "expected an executable beta version resolver");
	const queries = [];
	const outputs = [];
	new Script(resolver[1].replace(/^\s*import .+;\n/gm, "")).runInNewContext({
		execFileSync(command, args, options) {
			queries.push([command, args, options]);
			return JSON.stringify(args[1] === "@opencode/cli@beta" ? cliVersion : pluginVersion);
		},
		appendFileSync(path, value) {
			assert.equal(path, "workflow-output");
			outputs.push(value);
		},
		process: { env: { GITHUB_OUTPUT: "workflow-output" } },
	});
	return { queries: JSON.parse(JSON.stringify(queries)), outputs };
}

function getTopLevelBlock(workflow, key) {
	const match = workflow.match(
		new RegExp(`^${key}:\\n([\\s\\S]*?)(?=^[a-z][a-z-]*:\\n|(?![\\s\\S]))`, "m"),
	);
	assert.ok(match, `expected top-level ${key} block`);
	return match[0].trimEnd();
}

function getJob(workflow, jobId) {
	const match = workflow.match(
		new RegExp(`^  ${jobId}:\\n([\\s\\S]*?)(?=^  [a-z0-9-]+:\\n|(?![\\s\\S]))`, "m"),
	);
	assert.ok(match, `expected ${jobId} job`);
	return match[0];
}

function runTestGate(env) {
	const job = getJob(ciWorkflow, "ts-test");
	const gate = job.match(/node --input-type=module <<'NODE'\n([\s\S]*?)^ {10}NODE$/m);
	assert.ok(gate, "expected an executable required-test gate");
	const process = { env, exitCode: 0 };
	const errors = [];
	new Script(gate[1]).runInNewContext({
		process,
		console: { error: (message) => errors.push(message) },
	});
	return { status: process.exitCode, errors };
}

function getMatrixScenarios(job) {
	return [...job.matchAll(/^ {10}- name: (.+)\n {12}script: (.+)$/gm)].map(([, name, script]) => ({
		name,
		script,
	}));
}

function getExpectedConcurrency(prefix) {
	const group = [
		"  group: ",
		githubExpressionOpen,
		" github.event_name == 'pull_request' && format('",
		`${prefix}-pr-{0}`,
		"', github.event.pull_request.number) || format('",
		`${prefix}-{0}-{1}`,
		"', github.event_name, github.run_id) }}",
	].join("");
	const cancellation = [
		"  cancel-in-progress: ",
		githubExpressionOpen,
		" github.event_name == 'pull_request' }}",
	].join("");
	return ["concurrency:", group, cancellation].join("\n");
}

const specializedScenarios = [
	{ name: "Coordinator-Free Sync", script: "e2e:coordinator-free" },
	{ name: "Legacy Team Migration", script: "e2e:legacy-team-migration" },
	{ name: "Pre-Sync Share", script: "e2e:pre-sync-share" },
	{ name: "Project Moves", script: "e2e:project-moves" },
	{ name: "Project Sharing", script: "e2e:project-sharing" },
	{ name: "Project Withdrawal", script: "e2e:project-withdrawal" },
	{ name: "Sharing Domains", script: "e2e:sharing-domains" },
	{ name: "Team Invitation", script: "e2e:team-invitation" },
	{ name: "Team Invitation on the Worker", script: "e2e:team-invitation-worker" },
	{ name: "Team Invitation Repeats", script: "e2e:team-invitation-repeats" },
	{ name: "Team Invitation Repeats on the Worker", script: "e2e:team-invitation-repeats-worker" },
	{ name: "Viewer Onboarding", script: "e2e:viewer-onboarding" },
];

it("runs synthetic account acceptance separately with pinned package Chromium and built assets", () => {
	const job = getJob(ciWorkflow, "account-browser");
	const ui = JSON.parse(
		readFileSync(new URL("../packages/ui/package.json", import.meta.url), "utf8"),
	);
	assert.equal(
		ui.scripts["test:account-browser"],
		"pnpm run typecheck:account-browser && playwright test --config playwright.account.config.ts",
	);
	assert.equal(ui.scripts["typecheck:account-browser"], "tsc -p tsconfig.account.json --noEmit");
	const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.match(root.scripts.tsc, /pnpm --filter @codemem\/ui typecheck:account-browser/u);
	assert.match(job, /pnpm install --frozen-lockfile/u);
	assert.match(job, /pnpm --filter @codemem\/ui exec playwright install --with-deps chromium/u);
	assert.ok(
		job.indexOf("run: pnpm run build") <
			job.indexOf("run: pnpm --filter @codemem/ui test:account-browser"),
	);
	assert.match(job, /run: pnpm --filter @codemem\/ui test:account-browser/u);
	assert.doesNotMatch(job, /^\s*(?:if|continue-on-error|permissions|secrets):/m);
});

it("keeps the CI test selector and its tests unchanged under the existing Biome policy", () => {
	// Arrange: use an already-included path without extending the repository's ignore policy.
	const root = new URL("../", import.meta.url);
	const scripts = new URL("scripts/", root);
	const names = readdirSync(scripts).filter((name) => /^ci-changed-tests.*\.mjs$/u.test(name));
	assert.ok(names.length > 0, "expected the CI test selector and its tests");
	for (const name of names) {
		const source = readFileSync(new URL(name, scripts), "utf8");
		for (const input of [source, `${source} `]) {
			// Act: --write returns safe fixes on stdout, never writes the source file.
			const result = spawnSync(
				process.env.npm_execpath ?? "pnpm",
				[
					"exec",
					"biome",
					"check",
					"--write",
					"--error-on-warnings",
					"--stdin-file-path=scripts/ci-workflow.test.mjs",
				],
				{ cwd: root, input, encoding: "utf8" },
			);
			// Assert: reject both diagnostics and safe fixes that would change the source bytes.
			const diagnostic = `${name}: ${result.error?.message ?? ""}\n${result.stderr}`;
			assert.equal(result.status, 0, diagnostic);
			if (input === source) {
				assert.equal(result.stdout, input, diagnostic);
			} else {
				// Negative control: a formatting violation must not pass byte equality.
				assert.notEqual(result.stdout, input, diagnostic);
			}
		}
	}
});

it("opts into D1 profiling only for the Worker integration test step", () => {
	// Arrange
	const job = getJob(ciWorkflow, "worker-test");
	// Act
	const step = job
		.split(/^ {6}- /m)
		.find((entry) => entry.startsWith("name: Worker integration test\n"));
	// Assert: the step opts in, without enabling profiling for other steps or jobs.
	assert.ok(step, "expected the Worker integration test step");
	assert.match(step, /^ {8}env:\n(?:^ {10}.*\n)*^ {10}CODEMEM_WORKER_D1_PROFILE: '1'$/m);
	assert.match(step, /^ {8}run: node \.\.\/\.\.\/scripts\/ci-changed-tests\.mjs test:worker$/m);
	assert.doesNotMatch(ciWorkflow.replace(step, ""), /CODEMEM_WORKER_D1_PROFILE/u);
});

describe("normal CI workflow source contract", () => {
	it("does not rebuild workspace dependencies from the Worker build", () => {
		assert.match(workerPackage.scripts.build, /pnpm run check:bundle:prepared/u);
		assert.doesNotMatch(workerPackage.scripts.build, /pnpm run check:bundle(?:\s|$)/u);
		assert.match(workerPackage.scripts["check:bundle"], /pnpm --filter @codemem\/core build/u);
	});

	it("runs every Worker source test in the Worker job, which TypeScript Test excludes", () => {
		// test:ci excludes the Worker project, so a source test missing from test:node
		// would silently never run in CI.
		const sourceTests = readdirSync(
			new URL("../packages/cloudflare-coordinator-worker/src", import.meta.url),
		)
			.filter((name) => name.endsWith(".test.ts"))
			.map((name) => `src/${name}`)
			.sort();
		const nodeTests = workerPackage.scripts["test:node"]
			.split(/\s+/u)
			.filter((word) => word.endsWith(".test.ts"))
			.sort();
		assert.deepEqual(nodeTests, sourceTests);
		assert.match(workerPackage.scripts["test:worker"], /pnpm run test:node/u);
		assert.match(ciWorkflow, /ci-changed-tests\.mjs test:worker/u);
	});

	it("contains only main push, default pull request, and workflow call triggers", () => {
		assert.equal(
			getTopLevelBlock(ciWorkflow, "on"),
			["on:", "  push:", "    branches: [main]", "  pull_request:", "", "  workflow_call:"].join(
				"\n",
			),
		);
	});

	it("groups and cancels pull request runs without canceling non-PR runs", () => {
		assert.equal(getTopLevelBlock(ciWorkflow, "concurrency"), getExpectedConcurrency("ci"));
	});

	for (const [id, command] of [
		[
			"ts-test-common",
			"node scripts/ci-changed-tests.mjs test:release test:adapter-normalizers test:ci-workflow test:semantic-installed test:ci:isolated",
		],
		["ts-test-shards", "node scripts/ci-changed-tests.mjs test:ci:parallel"],
		["worker-test", "node ../../scripts/ci-changed-tests.mjs test:worker"],
	]) {
		it(`runs ${id} once through the PR test selector with full history`, () => {
			// Arrange
			const job = getJob(ciWorkflow, id);
			// Act
			const commands = [...job.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1]);
			// Assert: ci:full and non-PR events pass no base, so every command runs unchanged.
			assert.equal(commands.filter((entry) => entry === command).length, 1);
			assert.match(job, /fetch-depth: 0/u);
			assert.match(
				job,
				/CI_TEST_BASE: \$\{\{ !contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci:full'\) && github\.event\.pull_request\.base\.sha \|\| '' \}\}/u,
			);
			assert.doesNotMatch(job, /continue-on-error|ci:package-probe/u);
			// No cache may decide which tests run or stand in for their results. The one cache
			// allowed holds Vitest's transformed modules, which only saves compiling them again.
			const caches = [...job.matchAll(/uses: actions\/cache(\S*)\n {8}with:\n {10}path: (\S+)/gu)];
			assert.equal(caches.length, job.match(/actions\/cache/gu)?.length ?? 0);
			for (const [, , path] of caches) assert.equal(path, "node_modules/.vitest-cache");
		});
	}
});

describe("CI test scheduling contract", () => {
	it("keeps normal test filtering unchanged and uses every runner CPU under CI", () => {
		// Arrange: parallel CI scheduling must not change development commands.
		const config = readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
		const nodePath = "C:\\Program Files\\nodejs\\node.exe";
		const stubPath = "C:\\Temp Files\\node.cjs";
		// Act
		const scripts = rootPackage.scripts;
		const windowsLauncher = pnpmLauncher("win32", nodePath, stubPath);
		const posixLauncher = pnpmLauncher("darwin", "/node's path/node", "/temp files/node.cjs");
		// Assert
		assert.equal(
			windowsLauncher,
			`@echo off\r\n"${nodePath}" "${stubPath}" %*\r\nexit /b %errorlevel%\r\n`,
		);
		assert.equal(
			posixLauncher,
			"#!/bin/sh\nexec '/node'\\''s path/node' '/temp files/node.cjs' \"$@\"\n",
		);
		assert.equal(scripts.test, "pnpm exec vitest run");
		assert.equal(scripts["test:watch"], "pnpm exec vitest");
		assert.doesNotMatch(config, /\bmaxWorkers\b/u);
		assert.doesNotMatch(
			scripts["test:ci"],
			/testTimeout|passWithNoTests|--testNamePattern|--no-file-parallelism/u,
		);
		assert.match(getJob(ciWorkflow, "ts-test"), /^ {4}name: TypeScript Test$/m);
		assert.doesNotMatch(
			getJob(ciWorkflow, "ts-test-common"),
			/^ {4}(?:if|needs|continue-on-error):/m,
		);
	});

	for (const { name, failPhase, status, calls } of [
		{
			name: "runs both complete phases after parallel success",
			failPhase: 0,
			status: 0,
			calls: [parallelArgs, heavyArgs],
		},
		{
			name: "stops and fails when the parallel phase fails",
			failPhase: 1,
			status: 23,
			calls: [parallelArgs],
		},
		{
			name: "fails when the isolated file fails",
			failPhase: 2,
			status: 23,
			calls: [parallelArgs, heavyArgs],
		},
	]) {
		it(name, () => {
			// Arrange: replace pnpm, never start a real suite or external service.
			const failure = failPhase;
			// Act
			const result = runCiScript(failure);
			// Assert: exact arguments also reject an extra forwarding separator or skipped cases.
			assert.deepEqual(result, { status, calls });
		});
	}
});

const fullCondition =
	"github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'ci:full')";
const affectedCondition =
	"github.event_name == 'pull_request' && !contains(github.event.pull_request.labels.*.name, 'ci:full')";

it("preserves complete parallel and isolated suite coverage through reusable aliases", () => {
	// Arrange
	const scripts = rootPackage.scripts;
	// Act
	const parallel = scripts["test:ci:parallel"];
	const isolated = scripts["test:ci:isolated"];
	// The CLI limit reaches every project. Only the parallel phase uses a longer deadline.
	assert.equal(scripts["test:ci"], "pnpm run test:ci:parallel && pnpm run test:ci:isolated");
	assert.equal(
		parallel,
		'pnpm exec vitest run --maxWorkers=4 --testTimeout 10000 --exclude "**/coordinator-legacy-completion-owner-proof.test.ts" --project "!cloudflare-coordinator-worker"',
	);
	assert.equal(isolated, `pnpm exec vitest run ${heavyTest} --maxWorkers=1`);
});

describe("CI sharding contract", () => {
	it("runs auxiliary checks and the owner proof once in the common job, and no parallel tests", () => {
		// Arrange
		const common = getJob(ciWorkflow, "ts-test-common");
		const affectedCommand =
			"node scripts/ci-changed-tests.mjs test:release test:adapter-normalizers test:ci-workflow test:semantic-installed test:ci:isolated";
		const fullCommand =
			"pnpm run test:release && pnpm run test:adapter-normalizers && pnpm run test:ci-workflow && pnpm run test:semantic-installed && pnpm run test:ci:isolated";
		// Act
		const steps = common.split(/^ {6}- /m);
		const affected = steps.find((step) => step.includes(`run: ${affectedCommand}\n`));
		const full = steps.find((step) => step.includes(`run: ${fullCommand}\n`));
		const commands = [...common.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1]);
		// Assert: complementary conditions prevent duplicate auxiliary or owner-proof execution,
		// and the parallel suite (test:ci or test:ci:parallel) is left to the shards.
		assert.ok(affected);
		assert.ok(full);
		assert.ok(affected.includes(`        if: ${affectedCondition}\n`));
		assert.ok(full.includes(`        if: ${fullCondition}\n`));
		assert.deepEqual(
			commands.filter((command) => command.includes("test:")),
			[affectedCommand, fullCommand],
		);
		assert.doesNotMatch(common, /matrix:|--shard|CI_TEST_SHARD|test:ci(?::parallel)?(?=\s|$)/mu);
		assert.doesNotMatch(full, /CI_TEST_BASE|ci-changed-tests/u);
	});

	it("runs the selected parallel suite on three shards for every event", () => {
		// Arrange
		const shards = getJob(ciWorkflow, "ts-test-shards");
		// Act
		const commands = [...shards.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1]);
		const testCommands = commands.filter((command) => command.includes("test:"));
		const step = shards.split(/^ {6}- /m).find((entry) => entry.startsWith("name: Test shard\n"));
		// Assert: every shard applies the same PR selection, then splits it; non-PR and ci:full
		// events pass no base and split the whole parallel suite.
		assert.doesNotMatch(shards, /^ {4}if:/m);
		assert.match(shards, /^ {6}fail-fast: false$/m);
		assert.match(shards, /^ {8}shard: \[1, 2, 3\]$/m);
		assert.deepEqual(testCommands, ["node scripts/ci-changed-tests.mjs test:ci:parallel"]);
		assert.ok(step, "expected the Test shard step");
		assert.match(step, /^ {10}CI_TEST_SHARD: \$\{\{ matrix\.shard \}\}\/3$/m);
		assert.match(
			step,
			/^ {10}CI_TEST_BASE: \$\{\{ !contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci:full'\) && github\.event\.pull_request\.base\.sha \|\| '' \}\}$/m,
		);
		assert.match(shards, /fetch-depth: 0/u);
		assert.match(shards, /pnpm install --frozen-lockfile/u);
		assert.ok(commands.includes("pnpm run build"));
		assert.ok(commands.indexOf("pnpm run build") < commands.indexOf(testCommands[0]));
		assert.doesNotMatch(shards, /^ {4}needs:|continue-on-error|--maxWorkers|test:ci:isolated/mu);
	});
});

describe("balanced test shards", () => {
	it("puts each file in exactly one shard, whatever order the files arrive in", () => {
		const paths = Array.from({ length: 100 }, (_, i) => `packages/core/src/file-${i}.test.ts`);
		const durations = { [paths[3]]: 90, [paths[40]]: 45, "packages/core/src/deleted.test.ts": 60 };

		const shards = assignShards(paths, 3, durations);
		const reversed = assignShards([...paths].reverse(), 3, durations);

		// Each runner works the split out alone, so a difference would leave a file in no shard.
		assert.deepEqual([...shards.keys()].sort(), [...paths].sort());
		assert.ok([...shards.values()].every((shard) => [0, 1, 2].includes(shard)));
		for (const path of paths) assert.equal(reversed.get(path), shards.get(path));
	});

	it("evens out the time per shard rather than the number of files", () => {
		const paths = ["a", "b", "c", "d", "e", "f"];
		const shards = assignShards(paths, 2, { a: 200, b: 40, c: 30, d: 30 });

		// One long file against five shorter ones.
		assert.deepEqual(
			paths.filter((path) => shards.get(path) === shards.get("a")),
			["a"],
		);
	});

	it("is the sequencer the root test config uses", () => {
		const config = readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
		assert.match(config, /sequence: \{ sequencer: BalancedSequencer \}/u);
	});
});

describe("required TypeScript Test gate", () => {
	it("always evaluates the stable required check against both job results", () => {
		// Arrange
		const gate = getJob(ciWorkflow, "ts-test");
		// Act
		const resultVariables = [...gate.matchAll(/^ {10}(\w+): (.+)$/gm)].map((match) =>
			match.slice(1),
		);
		// Assert: the check cannot succeed merely because a dependency was skipped or cancelled.
		assert.match(gate, /^ {4}name: TypeScript Test$/m);
		assert.match(gate, /^ {4}needs: \[ts-test-common, ts-test-shards\]$/m);
		assert.match(gate, /^ {4}if: always\(\)$/m);
		assert.deepEqual(resultVariables, [
			["COMMON_RESULT", `${githubExpressionOpen} needs.ts-test-common.result }}`],
			["SHARDS_RESULT", `${githubExpressionOpen} needs.ts-test-shards.result }}`],
		]);
		assert.doesNotMatch(gate, /continue-on-error/u);
	});

	it("accepts successful common tests and shards", () => {
		// Act
		const result = runTestGate({ COMMON_RESULT: "success", SHARDS_RESULT: "success" });
		// Assert
		assert.deepEqual(result, { status: 0, errors: [] });
	});

	for (const variable of ["COMMON_RESULT", "SHARDS_RESULT"]) {
		for (const value of ["failure", "cancelled", "skipped", "", undefined]) {
			it(`rejects ${variable}=${String(value)}`, () => {
				// Arrange: undefined represents a missing environment entry. Shards run on pull
				// requests too, so a skipped shard job fails the check on every event.
				const env = { COMMON_RESULT: "success", SHARDS_RESULT: "success" };
				if (value === undefined) delete env[variable];
				else env[variable] = value;
				// Act
				const result = runTestGate(env);
				// Assert
				assert.equal(result.status, 1);
				assert.equal(result.errors.length, 1);
				assert.match(result.errors[0], /TypeScript Test failed/u);
			});
		}
	}
});

describe("required lint workflow contract", () => {
	it("enforces the Biome delta against immutable stacked PR revisions in required lint", () => {
		const lintJob = getJob(ciWorkflow, "ts-lint");

		assert.match(lintJob, /^ {4}name: TypeScript Lint$/m);
		assert.match(lintJob, /^ {10}fetch-depth: 0$/m);
		assert.match(lintJob, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/u);
		assert.match(lintJob, /MERGE_SHA: \$\{\{ github\.sha \}\}/u);
		assert.match(
			lintJob,
			/pnpm --silent lint:delta -- --base "\$BASE_SHA" --head "\$MERGE_SHA" --json --github-annotations > \.tmp\/biome-delta\/report\.json/u,
		);
		assert.match(lintJob, /uses: actions\/upload-artifact@v6/u);
		assert.match(lintJob, /if-no-files-found: error/u);
		assert.ok(
			lintJob.indexOf("- name: Biome delta ratchet") < lintJob.indexOf("- name: Biome check"),
			"expected the delta report before fail-fast ordinary lint",
		);
		assert.doesNotMatch(lintJob, /continue-on-error/u);
		assert.doesNotMatch(lintJob, /github\.event\.pull_request\.head\.sha/u);
		assert.doesNotMatch(lintJob, /--base (?:main|origin\/main)/u);
	});
});

it("keeps standalone packed smoke self-building and prepared smoke on the same acceptance script", () => {
	const acceptanceScript = "node ./scripts/packed-artifact-smoke.mjs";
	const standalone = pluginPackage.scripts["test:packed-artifact"];
	const prepared = pluginPackage.scripts["test:packed-artifact:prepared"];

	assert.equal(standalone, `pnpm --filter codemem build && ${acceptanceScript}`);
	assert.equal(prepared, acceptanceScript);
});

it("restores npm's cache of the minimum OpenCode 1 plugin runtime before installing it", () => {
	const pluginJob = getJob(ciWorkflow, "plugin-smoke");

	assert.match(pluginJob, /key: opencode-plugin-runtime-\$\{\{ runner\.os \}\}-1\.18\.29$/mu);
	assert.ok(
		pluginJob.indexOf("uses: actions/cache@v6") < pluginJob.indexOf("npm install --prefix"),
	);
});

describe("required OpenCode host workflow contract", () => {
	it("tests the minimum OpenCode 1 plugin runtime through both package suites", () => {
		const pluginJob = getJob(ciWorkflow, "plugin-smoke");

		assert.match(
			pluginJob,
			/npm install --prefix packages\/cli\/\.opencode --no-save @opencode-ai\/plugin@1\.18\.29/u,
		);
		assert.match(
			pluginJob,
			/npm install --prefix packages\/opencode-plugin\/\.opencode --no-save @opencode-ai\/plugin@1\.18\.29/u,
		);
		assert.match(pluginJob, /pnpm --filter @codemem\/opencode-plugin test &&/u);
		assert.equal(pluginPackage.engines.opencode, ">=1.18.29");
		assert.doesNotMatch(pluginJob, /^ {4}(?:if|continue-on-error):/m);
	});

	it("requires packed OpenCode 1 and exactly matched OpenCode 2.6.4 hosts on every normal run", () => {
		const buildCommand = "run: pnpm run build";
		const preparedCommand = "pnpm --filter @codemem/opencode-plugin test:packed-artifact:prepared";

		const packedJob = getJob(ciWorkflow, "packaged-plugin-smoke");
		const buildIndex = packedJob.indexOf(buildCommand);
		const preparedIndex = packedJob.indexOf(preparedCommand);

		// Assert: all host acceptance stays required after a successful same-checkout build.
		assert.equal(pluginPackage.devDependencies["@opencode/cli"], "2.6.4");
		assert.equal(pluginPackage.dependencies["@opencode/plugin"], "2.6.4");
		assert.equal(
			pluginPackage.scripts["test:opencode-v2-contract"],
			"node ./scripts/packed-v2-host-smoke.mjs",
		);
		assert.match(
			pluginPackage.scripts["test:packed-artifact"],
			/node \.\/scripts\/packed-artifact-smoke\.mjs$/u,
		);
		assert.match(
			packedJob,
			/^ {8}run: pnpm --filter @codemem\/opencode-plugin test:packed-artifact:prepared$/m,
		);
		assert.doesNotMatch(
			packedJob,
			/^ {8}run: pnpm --filter @codemem\/opencode-plugin test:packed-artifact$/m,
		);
		assert.match(packedJob, /^ {8}run: pnpm run build$/m);
		assert.ok(buildIndex >= 0 && preparedIndex > buildIndex);
		assert.equal([...packedJob.matchAll(/uses: actions\/checkout@/gu)].length, 1);
		assert.ok(packedJob.indexOf("uses: actions/checkout@") < buildIndex);
		assert.match(
			packedJob,
			/^ {8}run: pnpm --filter @codemem\/opencode-plugin test:opencode-v2-contract$/m,
		);
		assert.match(packedJob, /pnpm install --frozen-lockfile/u);
		assert.match(packedJob, /^ {8}run: pnpm --filter codemem test:packed-artifact$/m);
		assert.doesNotMatch(packedJob, /^\s*(?:if|continue-on-error):/m);
		assert.doesNotMatch(ciWorkflow, /CODEMEM_OPENCODE_V2_VERSION|@opencode\/(?:cli|plugin)@beta/u);
	});
});

describe("Vitest transform cache", () => {
	const restore =
		/uses: actions\/cache\/restore@v6\n {8}with:\n {10}path: node_modules\/\.vitest-cache/u;

	it("restores the cache before tests are selected in the common and shard jobs", () => {
		for (const id of ["ts-test-common", "ts-test-shards"]) {
			const job = getJob(ciWorkflow, id);
			const restored = job.search(restore);
			assert.ok(restored > job.indexOf("pnpm install --frozen-lockfile"), id);
			assert.ok(restored < job.indexOf("node scripts/ci-changed-tests.mjs"), id);
		}
	});

	it("saves a cache that starts empty, on main only, from the common job", () => {
		const common = getJob(ciWorkflow, "ts-test-common");
		const steps = common.split(/^ {6}- /m);
		const onMain = /^ {8}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'$/m;
		const step = (name) => steps.find((entry) => entry.startsWith(`name: ${name}\n`));
		// The common job restores only on pull requests, so main never saves old entries again.
		assert.match(
			step("Restore the Vitest transform cache"),
			/^ {8}if: github\.event_name == 'pull_request'$/m,
		);
		assert.match(step("Fill the Vitest transform cache"), onMain);
		assert.match(step("Save the Vitest transform cache"), onMain);
		assert.match(step("Save the Vitest transform cache"), /uses: actions\/cache\/save@v6/u);
		assert.doesNotMatch(getJob(ciWorkflow, "ts-test-shards"), /actions\/cache\/save/u);
	});
});

describe("D1 statement check", () => {
	it("captures on three runners and compiles every part in one job", () => {
		// Arrange
		const capture = getJob(ciWorkflow, "d1-statement-capture");
		const check = getJob(ciWorkflow, "d1-statement-check");
		const scoped = /^ {4}if: needs\.d1-scope\.outputs\.run == 'true'$/m;
		// Assert: each part uploads its own artifact, and a missing capture fails the upload.
		assert.match(capture, /^ {8}part: \[1, 2, 3\]$/m);
		assert.match(capture, /^ {10}D1_CAPTURE_SHARD: \$\{\{ matrix\.part \}\}\/3$/m);
		assert.match(capture, /^ {10}name: d1-statements-\$\{\{ matrix\.part \}\}$/m);
		assert.match(capture, /^ {10}if-no-files-found: error$/m);
		assert.match(capture, scoped);
		// The check waits for every part.
		assert.match(check, /^ {4}needs: \[d1-scope, d1-statement-capture\]$/m);
		assert.match(check, /^ {10}pattern: d1-statements-\*$/m);
		assert.doesNotMatch(check, /merge-multiple|continue-on-error/u);
		assert.match(check, /check:d1-statements:compile "\$RUNNER_TEMP\/d1-statements"$/m);
	});

	it("fails, rather than being skipped, when a part or the scope job did not succeed", () => {
		// Arrange
		const check = getJob(ciWorkflow, "d1-statement-check");
		const first = check.split(/^ {6}- /m)[1];
		const script = first.match(/^ {8}run: \|\n((?: {10}.*\n)+)/m);
		assert.ok(script, "expected the first step to check the results");
		const status = (SCOPE_RESULT, CAPTURE_RESULT) =>
			spawnSync("bash", ["-e", "-c", script[1]], { env: { SCOPE_RESULT, CAPTURE_RESULT } }).status;
		// Assert: a skipped required check counts as passed, so the job must run and fail.
		assert.match(
			check,
			/^ {4}if: always\(\) && \(needs\.d1-scope\.result != 'success' \|\| needs\.d1-scope\.outputs\.run == 'true'\)$/m,
		);
		assert.match(first, /^ {10}SCOPE_RESULT: \$\{\{ needs\.d1-scope\.result \}\}$/m);
		assert.match(first, /^ {10}CAPTURE_RESULT: \$\{\{ needs\.d1-statement-capture\.result \}\}$/m);
		assert.equal(status("success", "success"), 0);
		for (const bad of ["failure", "cancelled", "skipped", ""]) {
			assert.equal(status("success", bad), 1, `capture ${bad}`);
			assert.equal(status(bad, "success"), 1, `scope ${bad}`);
		}
	});
});

describe("Node 26 compatibility job", () => {
	it("builds and smokes the packed CLI on Node 26, and runs no unit tests", () => {
		// Arrange
		const job = getJob(ciWorkflow, "node-26-compat");
		// Act
		const commands = [...job.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1]);
		const build = commands.indexOf("pnpm run build");
		const smoke = commands.indexOf("pnpm --filter codemem test:packed-artifact");
		// Assert: its name says it is not required. Required jobs stay on Node 24.
		assert.match(job, /^ {4}name: Node 26 Compatibility \(not required\)$/m);
		assert.match(job, /^ {4}if: github\.event_name == 'pull_request'$/m);
		assert.match(job, /^ {10}node-version: 26$/m);
		assert.ok(build >= 0 && smoke > build);
		// Its test step never failed without a Node 24 shard failing too.
		assert.doesNotMatch(job, /ci-changed-tests|vitest|test:ci|continue-on-error/u);
		assert.match(job, /^ {4}timeout-minutes: 10$/m);
		for (const id of ["tsc", "ts-test-common", "ts-test-shards", "ts-lint"])
			assert.match(getJob(ciWorkflow, id), /^ {10}node-version: 24$/m);
	});
});

describe("normal CI E2E workflow contract", () => {
	it("defines the regular E2E Smoke check without an event condition", () => {
		const smokeJob = getJob(ciWorkflow, "e2e-smoke");

		assert.match(smokeJob, /^ {4}name: E2E Smoke$/m);
		assert.match(smokeJob, /^ {8}run: pnpm run e2e:smoke -- --json$/m);
		assert.doesNotMatch(smokeJob, /^ {4}if:/m);
	});

	it("keeps specialized scenarios off pull request runs", () => {
		const specializedJob = getJob(ciWorkflow, "e2e-specialized");

		assert.match(specializedJob, /^ {4}name: E2E \$\{\{ matrix\.name \}\}$/m);
		assert.match(specializedJob, /^ {4}if: github\.event_name != 'pull_request'$/m);
		assert.deepEqual(getMatrixScenarios(specializedJob), specializedScenarios);
	});
});

function assertVisualWorkflowScope() {
	assert.equal(
		getTopLevelBlock(uiVisualWorkflow, "on"),
		["on:", "  push:", "    branches: [main]", "  pull_request:"].join("\n"),
	);
	assert.equal(
		getTopLevelBlock(uiVisualWorkflow, "concurrency"),
		getExpectedConcurrency("ui-visual"),
	);
	assert.equal(getTopLevelBlock(uiVisualWorkflow, "permissions"), "permissions:\n  contents: read");
	assert.deepEqual(
		[...getTopLevelBlock(uiVisualWorkflow, "jobs").matchAll(/^ {2}([a-z0-9-]+):$/gm)].map(
			(match) => match[1],
		),
		["ui-visual"],
	);
	const job = getJob(uiVisualWorkflow, "ui-visual");
	assert.match(job, /^ {4}runs-on: ubuntu-24\.04$/m);
	assert.match(
		job,
		/^ {6}image: mcr\.microsoft\.com\/playwright:v1\.63\.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27$/m,
	);
	assert.match(job, /uses: pnpm\/action-setup@v5/u);
	assert.match(job, /run: pnpm install --frozen-lockfile/u);
	assert.match(
		job,
		/run: pnpm --filter @codemem\/ui visual:test-harness && pnpm --filter @codemem\/ui visual:typecheck/u,
	);
	assert.doesNotMatch(job, /continue-on-error|strategy:|matrix:|secrets:|id-token: write/u);
}

function assertVisualWorkflowComparison() {
	const job = getJob(uiVisualWorkflow, "ui-visual");
	assert.match(job, /CI: "true"/u);
	assert.match(job, /CODEMEM_VISUAL_OUTPUT: \.\.\/\.\.\/\.tmp\/visual-ci\/results/u);
	assert.match(
		job,
		/run: pnpm --filter @codemem\/ui exec playwright test --config playwright\.config\.ts/u,
	);
	assert.match(
		job,
		/run: pnpm --filter @codemem\/ui exec playwright test --config playwright\.control\.config\.ts/u,
	);
	assert.match(job, /if: failure\(\)[\s\S]*?uses: actions\/upload-artifact@v6/u);
	assert.match(job, /^ {10}path: \.tmp\/visual-ci\/\*\*$/m);
	assert.match(job, /^ {10}include-hidden-files: true$/m);
	assert.doesNotMatch(
		job,
		/CODEMEM_VISUAL_UPDATE|--update-snapshots|--ignore-snapshots|(?:^|\s)-u(?:\s|$)|visual:update|docker (?:run|build)/u,
	);
}

describe("UI visual regression workflow contract", () => {
	it(
		"runs a single blocking comparison on pull requests and main pushes with read-only access",
		assertVisualWorkflowScope,
	);
	it(
		"compares without updating baselines and uploads only generated failure results",
		assertVisualWorkflowComparison,
	);
});

describe("advisory OpenCode beta workflow contract", () => {
	it("runs only manually and on a schedule with a non-blocking compatibility job", () => {
		const workflow = readBetaWorkflow();
		assert.equal(
			getTopLevelBlock(workflow, "on"),
			["on:", "  workflow_dispatch:", "  schedule:", '    - cron: "43 4 * * *"'].join("\n"),
		);
		const job = getJob(workflow, "opencode-beta-compat");
		assert.match(job, /^ {4}continue-on-error: true$/m);
		assert.match(job, /^ {4}timeout-minutes: 20$/m);
		assert.doesNotMatch(
			fullE2eWorkflow,
			/CODEMEM_OPENCODE_V2_VERSION|@opencode\/(?:cli|plugin)@beta/u,
		);
	});

	it("resolves both beta tags to one exact version before publishing an override", () => {
		const version = "2.0.3-beta.7";
		const result = resolveBetaVersions(version, version);
		assert.deepEqual(result.queries, [
			["npm", ["view", "@opencode/cli@beta", "version", "--json"], { encoding: "utf8" }],
			["npm", ["view", "@opencode/plugin@beta", "version", "--json"], { encoding: "utf8" }],
		]);
		assert.deepEqual(result.outputs, [`version=${version}\n`]);
		assert.throws(
			() => resolveBetaVersions(version, "2.0.3-beta.8"),
			/OpenCode beta version mismatch/u,
		);
		for (const invalid of [
			"beta",
			"^2.0.2",
			"2.0.2\n",
			"2.0.2 --ignore-scripts",
			"2.0.3-beta.01",
		]) {
			assert.throws(() => resolveBetaVersions(invalid, invalid), /exact semver/u);
		}
	});
});

describe("advisory OpenCode beta execution contract", () => {
	it("installs the matched pair outside the workspace without changing lockfiles and runs the packed contract", () => {
		const job = getJob(readBetaWorkflow(), "opencode-beta-compat");
		assert.match(job, /pnpm install --frozen-lockfile/u);
		assert.match(
			job,
			/npm install --prefix "\$RUNNER_TEMP\/opencode-beta" --no-save --package-lock=false "@opencode\/cli@\$CODEMEM_OPENCODE_V2_VERSION" "@opencode\/plugin@\$CODEMEM_OPENCODE_V2_VERSION"/u,
		);
		for (const name of ["cli", "plugin"]) {
			assert.ok(
				job.includes(
					`ln -sfn "$RUNNER_TEMP/opencode-beta/node_modules/@opencode/${name}" "packages/opencode-plugin/node_modules/@opencode/${name}"`,
				),
			);
		}
		assert.match(
			job,
			/^ {8}run: pnpm --filter @codemem\/opencode-plugin test:opencode-v2-contract$/m,
		);
		assert.match(
			job,
			/CODEMEM_OPENCODE_V2_VERSION: \$\{\{ steps\.beta-version\.outputs\.version \}\}/u,
		);
		assert.doesNotMatch(job, /pnpm (?:add|update)|--no-frozen-lockfile|--lockfile-only/u);
		assert.ok(job.indexOf("id: beta-version") < job.indexOf("npm install --prefix"));
	});
});

describe("full E2E workflow source contract", () => {
	it("contains only pull request reevaluation, manual, and nightly triggers", () => {
		assert.equal(
			getTopLevelBlock(fullE2eWorkflow, "on"),
			[
				"on:",
				"  pull_request:",
				"    types: [opened, reopened, synchronize, labeled, unlabeled]",
				"  workflow_dispatch:",
				"  schedule:",
				'    - cron: "17 3 * * *"',
			].join("\n"),
		);
	});

	it("groups and cancels pull request runs without canceling non-PR runs", () => {
		assert.equal(
			getTopLevelBlock(fullE2eWorkflow, "concurrency"),
			getExpectedConcurrency("e2e-full"),
		);
	});

	it("defines the Full E2E Smoke check for non-PR runs", () => {
		const smokeJob = getJob(fullE2eWorkflow, "e2e-smoke");

		assert.match(smokeJob, /^ {4}name: Full E2E Smoke$/m);
		assert.match(smokeJob, /^ {4}if: github\.event_name != 'pull_request'$/m);
		assert.match(smokeJob, /^ {8}run: pnpm run e2e:smoke -- --json$/m);
	});

	it("defines advisory specialized checks for non-PR or ci:full pull request runs", () => {
		const specializedJob = getJob(fullE2eWorkflow, "e2e-specialized");

		assert.match(specializedJob, /^ {4}name: Full E2E \$\{\{ matrix\.name \}\}$/m);
		assert.match(
			specializedJob,
			/^ {4}if: github\.event_name != 'pull_request' \|\| contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci:full'\)$/m,
		);
		assert.deepEqual(getMatrixScenarios(specializedJob), specializedScenarios);
	});
});

describe("device model workflow contract", () => {
	it("runs the device model's fixed sequences on sync pull requests and generated ones otherwise", () => {
		const steps = getJob(fullE2eWorkflow, "device-model").split(/^ {6}- /m);
		const step = (text) => steps.find((candidate) => candidate.includes(text)) ?? "";

		assert.match(steps[0], /^ {4}name: Device Model Test \(not required\)$/m);
		assert.match(step("test:model:sequences"), /if: steps\.scope\.outputs\.run == 'true'/);
		const generated = step("test:model:generated");
		assert.match(generated, /if: github\.event_name != 'pull_request' && !cancelled\(\)/);
		assert.match(generated, /--seed "\$GITHUB_RUN_ID"/);
		assert.match(step("upload-artifact"), /if: always\(\)/);
		// bash sets pipefail, without which tee would hide a failure.
		const piped = steps.filter((candidate) => candidate.includes("| tee"));
		assert.equal(piped.length, 2);
		for (const candidate of piped) assert.match(candidate, /shell: bash/);
		// A failed run is the only report. The job can't open issues or comment.
		assert.equal(
			getTopLevelBlock(fullE2eWorkflow, "permissions"),
			"permissions:\n  contents: read",
		);
	});

	it("gives the fixed and the generated sequences time to finish on a slow runner", () => {
		const job = getJob(fullE2eWorkflow, "device-model");
		assert.match(job, /^ {4}timeout-minutes: 45$/m);
	});

	it("scopes the device model to sync code and the harness on pull requests", () => {
		const pattern = getJob(fullE2eWorkflow, "device-model").match(/grep -qE '([^']+)'/)?.[1];
		assert.ok(pattern, "expected the scope pattern");
		const scope = new RegExp(pattern);

		for (const path of [
			"packages/core/src/sync-pass.ts",
			"packages/core/src/exchange-apply.ts",
			"packages/core/src/exchange-pass.ts",
			"packages/core/src/snapshot-recorded-deletion.ts",
			"packages/core/src/project-move-arrival.ts",
			"packages/core/src/memory-tombstones.ts",
			"packages/core/src/delivery-decision.ts",
			"packages/core/src/recipient-policy-deny-overlay.ts",
			"packages/core/src/coordinator-peer-discovery.ts",
			"packages/viewer-server/src/sync-app.ts",
			"packages/viewer-server/src/sync-listener-guard.ts",
			"packages/viewer-server/src/snapshot-source.ts",
			"packages/viewer-server/src/relay-reachability.ts",
			"packages/core/src/relay-peer-client.ts",
			"packages/viewer-server/src/routes/sync.ts",
			"packages/viewer-server/src/device-harness/ledger.ts",
			".github/workflows/e2e-full.yml",
		])
			assert.match(path, scope);
		for (const path of [
			"packages/core/src/learning-replacement.ts",
			"packages/core/src/coordinator-browser-link.ts",
			"packages/viewer-server/src/routes/stats.ts",
			"packages/ui/src/app.ts",
		])
			assert.doesNotMatch(path, scope);
	});
});
