// Runs package test scripts, narrowing each `vitest run` to files affected by the PR.
// Vitest traces static imports; files that spawn processes, read repository files at
// runtime, or import computed paths (directly or via shared test fixtures) are invisible
// to that trace, so they always run. Two things are not hidden: a process that only runs
// `git`, and a file whose change already runs every test (see test-rerun-triggers.mjs).
// Main and `ci:full` runs set no base and execute every command unchanged.
// CI_TEST_SHARD (for example `1/2`) runs one Vitest shard of each `vitest run`, after
// selection, so every shard runner splits the same set of files.
// CI_TEST_MAX_SHARE (for example `0.5`) skips a `vitest run` whose selection is more than
// that share of its files, for a job that reports affected tests and must stay short.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRepoReadTrigger } from "./test-rerun-triggers.mjs";

const VITEST = "pnpm exec vitest run";
const VALUE_FLAGS = new Set([
	"--config",
	"--exclude",
	"--project",
	"--dir",
	"--root",
	"--testTimeout",
]);
const UNTRACED = [
	/(?<![\w.$])import\(\s*(?!["'])/,
	// Vite query imports (`?raw`, `?inline`, `?url`) are dropped from the traced graph.
	/\?(?:raw|inline|url)["']/,
	// Worker threads load outside the traced graph.
	/new Worker\(/,
];
const CHILD_PROCESS = /import\s+([^;]*?)\s+from\s+["'](?:node:)?child_process["']/g;
// Files addressed by URL load outside the traced graph. Group 1 is what precedes
// `import.meta.url`: for a fixed path, one string literal and a comma.
const FILE_URL = /new URL\(([^)]*)import\.meta\.url/g;
// Matches `fs` however it is loaded: `from "node:fs"`, `vi.importActual("node:fs")`,
// `vi.mock("node:fs", ...)`, or `typeof import("node:fs")` in `importOriginal`.
const READS_REPO = /["'](?:node:)?fs(?:\/promises)?["']/;
const REPO_PATH = /import\.meta\.(?:url|dirname)|__dirname/;

/** Splits a package script into commands, expanding `pnpm run <script>` from the same package. */
export function expandScripts(names, scripts) {
	return names.flatMap((name) => {
		const body = scripts[name];
		if (typeof body !== "string") throw new Error(`Unknown script: ${name}`);
		return body.split(/\s*&&\s*/).flatMap((command) => {
			const nested = /^pnpm run ([\w:-]+)$/.exec(command.trim());
			return nested ? expandScripts([nested[1]], scripts) : [command.trim()];
		});
	});
}

/** Splits `pnpm exec vitest run ...` arguments into option flags and file filters. */
export function parseVitest(command) {
	const words = (command.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"(.*)"$/, "$1"));
	const flags = [];
	const filters = [];
	for (let index = 4; index < words.length; index++) {
		const word = words[index];
		if (!word.startsWith("-")) filters.push(word);
		else if (VALUE_FLAGS.has(word)) flags.push(word, words[++index]);
		else flags.push(word);
	}
	return { flags, filters };
}

/** The names a `child_process` import binds, or null when it binds the whole module. */
function childProcessNames(clause) {
	if (/^type\s/u.test(clause)) return [];
	const named = /^\{([^}]*)\}$/u.exec(clause);
	if (!named) return null;
	return named[1]
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name && !/^type\s/u.test(name))
		.map((name) => name.split(/\s+as\s+/u).pop());
}

/** True when the file starts a process that could run repository code. Running `git` can't. */
function spawnsUnknownProcess(source) {
	const imports = [...source.matchAll(CHILD_PROCESS)];
	const rest = source.replace(CHILD_PROCESS, "");
	return imports.some(([, clause]) => {
		const names = childProcessNames(clause.trim());
		if (!names) return true;
		return names.some((name) => {
			const uses = [...rest.matchAll(new RegExp(`(?<![\\w.$])${name}\\b(.{0,12})`, "gsu"))];
			return uses.length === 0 || uses.some(([, after]) => !/^\(\s*"git"\s*[,)]/u.test(after));
		});
	});
}

/** True when the file addresses a file by URL that isn't a fixed path covered by a rerun trigger. */
function readsUntracedUrl(source, file) {
	return [...source.matchAll(FILE_URL)].some(([, before]) => {
		const literal = /^\s*(["'])([^"']+)\1\s*,\s*$/u.exec(before);
		if (!literal) return true;
		const path = resolve(dirname(file), literal[2]);
		return !isRepoReadTrigger(literal[2].endsWith("/") ? `${path}/` : path);
	});
}

/** True when the file loads code or files in a way the import trace can't follow. */
function loadsOutsideTrace(source, file) {
	return (
		UNTRACED.some((pattern) => pattern.test(source)) ||
		spawnsUnknownProcess(source) ||
		readsUntracedUrl(source, file)
	);
}

/** True when Vitest's static import trace cannot see what this test file depends on. */
export function isUntraced(source, file = "/test.ts") {
	if (loadsOutsideTrace(source, file)) return true;
	return READS_REPO.test(source) && REPO_PATH.test(source);
}

/** Relative imports of shared test-support files (fixtures, helpers) from a test file. */
export function supportImports(file, source) {
	return [...source.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g)]
		.map((match) => resolve(dirname(file), match[1]))
		.flatMap((path) => [path, path.replace(/\.js$/, ".ts"), `${path}.ts`, `${path}.js`])
		.filter((path) => /test|fixture|helper/i.test(basename(path)) && !/\.test\./.test(path))
		.filter((path) => existsSync(path) && statSync(path).isFile());
}

// Shared fixtures can also hide spawns, workers, and computed imports. Their repository
// reads (Worker schema and migrations) are covered by forceRerunTriggers instead, which
// avoids always running the ~85 Core tests that share the coordinator store fixture.
export function hasUntracedSupport(file, source) {
	return supportImports(file, source).some((path) =>
		loadsOutsideTrace(readFileSync(path, "utf8"), path),
	);
}

/** Picks the files to run: traced changes plus untraced files, or `null` to run everything. */
export function selectFiles({ all, changed, untraced }) {
	const affected = all.filter((file) => changed.has(file));
	if (affected.length === all.length) return null;
	return all.filter((file) => changed.has(file) || untraced.has(file));
}

/** The CI_TEST_MAX_SHARE value as a number in (0, 1], or null when unset. */
export function parseMaxShare(value) {
	if (value === undefined || value === "") return null;
	const share = Number(value);
	if (!/^(?:0?\.\d+|1(?:\.0+)?)$/.test(value) || !(share > 0 && share <= 1))
		throw new Error(`Invalid CI_TEST_MAX_SHARE: ${value}`);
	return share;
}

/** Why a selection is skipped under a share limit, or null to run it. `null` files means all. */
export function shareSkipReason({ files, total, maxShare }) {
	if (maxShare === null || total === 0) return null;
	const selected = files === null ? total : files.length;
	if (selected / total <= maxShare) return null;
	const percent = Math.round(maxShare * 100);
	return `Skipping ${selected} of ${total} test files: the selection is more than ${percent}% of them.`;
}

function run(command, args, cwd, options = {}) {
	console.log(`$ ${[command, ...args].join(" ")}`);
	return spawnSync(command, args, { cwd, stdio: "inherit", ...options }).status ?? 1;
}

function listFiles(cwd, args) {
	const dir = mkdtempSync(join(tmpdir(), "codemem-ci-select-"));
	const output = join(dir, "files.json");
	try {
		const status = run(
			"pnpm",
			["exec", "vitest", "list", "--filesOnly", `--json=${output}`, ...args],
			cwd,
			{
				stdio: ["ignore", "ignore", "inherit"],
			},
		);
		if (status !== 0) throw new Error("vitest list failed");
		return [...new Set(JSON.parse(readFileSync(output, "utf8")).map((entry) => entry.file))];
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Extra `vitest run` arguments that run one shard of the files the command resolves. */
export function shardArgs(shard, { selected }) {
	if (!shard) return [];
	if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error(`Invalid CI_TEST_SHARD: ${shard}`);
	// Vitest refuses more shards than files unless told to pass with none; a small selection
	// can leave a shard empty, which is a pass. A full run always has files for every shard.
	return selected ? [`--shard=${shard}`, "--passWithNoTests"] : [`--shard=${shard}`];
}

function runSelected(command, cwd, base, shard, maxShare) {
	const { flags, filters } = parseVitest(command);
	const all = listFiles(cwd, [...flags, ...filters]);
	const changed = new Set(listFiles(cwd, [...flags, "--changed", base]));
	const untraced = new Set(
		all.filter((file) => {
			const source = readFileSync(file, "utf8");
			return isUntraced(source, file) || hasUntracedSupport(file, source);
		}),
	);
	const files = selectFiles({ all, changed, untraced });
	const skip = shareSkipReason({ files, total: all.length, maxShare });
	if (skip) {
		console.log(skip);
		return 0;
	}
	if (files === null) {
		const args = shardArgs(shard, { selected: false });
		return run("pnpm", ["exec", "vitest", "run", ...flags, ...filters, ...args], cwd);
	}
	console.log(`Selected ${files.length} of ${all.length} test files (${untraced.size} untraced).`);
	if (files.length === 0) return 0;
	const paths = files.map((file) => relative(cwd, file));
	const args = shardArgs(shard, { selected: true });
	return run("pnpm", ["exec", "vitest", "run", ...flags, ...paths, ...args], cwd);
}

const isVitestRun = (command) => command === VITEST || command.startsWith(`${VITEST} `);

export function main(names, { cwd = process.cwd(), env = process.env } = {}) {
	const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
	const base = env.CI_FORCE_FULL === "1" ? "" : (env.CI_TEST_BASE ?? "");
	const shard = env.CI_TEST_SHARD ?? "";
	const maxShare = parseMaxShare(env.CI_TEST_MAX_SHARE);
	console.log(base ? `Selecting tests changed since ${base}` : "Running full test scripts");
	if (shard) console.log(`Running Vitest shard ${shard}`);
	const commands = expandScripts(names, scripts);
	// Every shard runner runs every command it is given, so anything else would run twice.
	const unsharded = shard ? commands.filter((command) => !isVitestRun(command)) : [];
	if (unsharded.length) throw new Error(`CI_TEST_SHARD cannot split: ${unsharded.join("; ")}`);
	for (const command of commands) {
		const vitest = isVitestRun(command);
		const full = [command, ...(vitest ? shardArgs(shard, { selected: false }) : [])].join(" ");
		const status =
			base && vitest
				? runSelected(command, cwd, base, shard, maxShare)
				: run(full, [], cwd, { shell: true });
		if (status !== 0) return status;
	}
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
