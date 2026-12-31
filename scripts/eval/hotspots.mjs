/**
 * Compares how long codemem's common operations take at two commits, on this machine.
 *
 * pnpm run bench:hotspots --base <commit> [--head <commit>] [--memories 50000] [--rounds 5] [--json]
 *
 * It checks out and builds both commits under .tmp/hotspots, fills a synthetic store with each, and
 * alternates between them, because times from different machines or hours do not compare. It reads
 * no real memories and turns embeddings off.
 */
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { compareRounds, formatReport } from "./hotspots-compare.mjs";

const run = promisify(execFile);
const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNNER = join(REPO, "scripts/eval/hotspots-run.mjs");
const OUTPUT = { maxBuffer: 64 * 1024 * 1024 };

const { values } = parseArgs({
	// pnpm passes the separator on when the command has one.
	args: process.argv.slice(2).filter((arg) => arg !== "--"),
	options: {
		base: { type: "string" },
		head: { type: "string", default: "HEAD" },
		memories: { type: "string", default: "50000" },
		rounds: { type: "string", default: "5" },
		json: { type: "boolean", default: false },
	},
});

function count(name) {
	const value = Number(values[name]);
	if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number`);
	return value;
}

const git = async (...args) => (await run("git", args, { cwd: REPO })).stdout.trim();

/** A built checkout of `commit`. A finished build is kept for the next run. */
async function checkout(commit) {
	const root = join(REPO, ".tmp/hotspots", commit);
	const built = join(root, ".tmp/hotspots-built");
	if (existsSync(built)) return root;
	if (!existsSync(root)) await git("worktree", "add", "--detach", root, commit);
	process.stderr.write(`Building ${commit.slice(0, 9)}\n`);
	await run("pnpm", ["install", "--frozen-lockfile"], { cwd: root, ...OUTPUT });
	// The Viewer refuses to start without the UI's files.
	const packages = ["--filter", "@codemem/server...", "--filter", "@codemem/ui..."];
	packages.push("--fail-if-no-match", "run", "build");
	await run("pnpm", packages, { cwd: root, ...OUTPUT });
	mkdirSync(dirname(built), { recursive: true });
	writeFileSync(built, "");
	return root;
}

/** Only what Node needs, so no codemem setting, credential or real store reaches the benchmark. */
function isolatedEnvironment(home) {
	const { PATH, TMPDIR } = process.env;
	return {
		PATH,
		...(TMPDIR && { TMPDIR }),
		HOME: home,
		CODEMEM_DB: join(home, "mem.sqlite"),
		CODEMEM_KEYS_DIR: join(home, "keys"),
		CODEMEM_CONFIG: join(home, "config.json"),
		CODEMEM_SYNC_KEY_STORE: "file",
		CODEMEM_EMBEDDING_DISABLED: "1",
	};
}

async function measureBoth(sides, { memories, rounds, dir }) {
	const env = isolatedEnvironment(dir);
	const start = (mode, root, db) =>
		run(process.execPath, [RUNNER, mode, root, db, String(memories)], { env, ...OUTPUT });
	for (const side of sides) await start("fill", side.root, side.filled);
	for (let round = 0; round < rounds; round++) {
		process.stderr.write(`Round ${round + 1} of ${rounds}\n`);
		// Each side goes first in every other round.
		for (const side of round % 2 ? sides.toReversed() : sides) {
			const db = join(dir, "round.sqlite");
			copyFileSync(side.filled, db);
			const { stdout } = await start("measure", side.root, db);
			side.rounds.push(JSON.parse(stdout.trim().split("\n").at(-1)));
			for (const suffix of ["", "-wal", "-shm"]) rmSync(db + suffix, { force: true });
		}
	}
}

async function main() {
	if (!values.base) throw new Error("Pass --base <commit> to compare with");
	const [memories, rounds] = [count("memories"), count("rounds")];
	const commit = (ref) => git("rev-parse", "--verify", `${ref}^{commit}`);
	const [base, head] = [await commit(values.base), await commit(values.head)];
	const baseRoot = await checkout(base);
	const headRoot = base === head ? baseRoot : await checkout(head);
	const dir = mkdtempSync(join(tmpdir(), "codemem-hotspots-"));
	try {
		const sides = [
			{ root: baseRoot, filled: join(dir, "base.sqlite"), rounds: [] },
			{ root: headRoot, filled: join(dir, "head.sqlite"), rounds: [] },
		];
		await measureBoth(sides, { memories, rounds, dir });
		const rows = compareRounds(sides[0].rounds, sides[1].rounds);
		const about = { base: base.slice(0, 9), head: head.slice(0, 9), rounds, memories };
		console.log(values.json ? JSON.stringify({ ...about, rows }) : formatReport(rows, about));
		if (rows.some((row) => row.verdict === "failed")) process.exitCode = 1;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

await main();
