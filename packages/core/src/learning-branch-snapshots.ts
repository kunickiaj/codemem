import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseDocument } from "yaml";
import { gitLayout } from "./git-layout.js";
import { absent, gitIdentity } from "./learning-checkout-discovery.js";
import type { BranchHistory } from "./learning-comparison-verification.js";
import { nodePin, nodePinFiles } from "./learning-node-pin.js";
import { shardScheduleFact } from "./learning-shard-schedule.js";
import { resolveProjectRoot } from "./project.js";

const workflow = ".github/workflows/ci.yml";
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maxSnapshots = 16;
type Snapshot = BranchHistory["snapshots"][number];
type Pin = {
	root: string;
	repository: string;
	branch: string;
	head: string;
	signal: AbortSignal;
};

// Describe literal workflow settings only. A blocking job does not prove a
// branch protection rule, or even that the job ran on a particular pull request.
function workflowFacts(text: string): Snapshot["facts"] {
	const doc = parseDocument(text, { strict: true, uniqueKeys: true });
	if (doc.errors.length || doc.warnings.length) return [];
	let definition: unknown;
	try {
		definition = doc.toJS({ maxAliasCount: 0 });
	} catch {
		// Keep an explicit gap in history without expanding aliases or losing later facts.
		return [];
	}
	if (!definition || typeof definition !== "object" || !("jobs" in definition)) return [];
	return jobFacts(definition);
}

function jobFacts(definition: { jobs: unknown }): Snapshot["facts"] {
	const { jobs } = definition;
	if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) return [];
	const facts = [];
	const schedule = shardScheduleFact(definition);
	if (schedule) facts.push(schedule);
	for (const [name, job] of Object.entries(jobs)) {
		if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) || !job || typeof job !== "object") continue;
		if (!Object.hasOwn(job, "continue-on-error")) continue;
		const setting = job["continue-on-error"];
		if (typeof setting !== "boolean") continue;
		facts.push({
			subject: `${workflow}:jobs.${name}.continue-on-error`,
			body: `CI job ${name} sets continue-on-error to ${setting} in ${workflow}.`,
		});
	}
	return facts;
}

function localGit(root: string, signal: AbortSignal) {
	return async (...args: string[]) => {
		const { stdout } = await promisify(execFile)("git", ["--no-replace-objects", ...args], {
			cwd: root,
			signal,
			timeout: 2000,
			maxBuffer: 256 * 1024,
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ALLOW_PROTOCOL: "",
				GIT_NO_LAZY_FETCH: "1",
				GIT_TERMINAL_PROMPT: "0",
			},
			encoding: "buffer",
		});
		return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
	};
}
type Git = ReturnType<typeof localGit>;

async function pinned(pin: Pin, git: Git) {
	const { root, repository, branch, head, signal } = pin;
	if (!branch || !repository || !oid.test(head) || (await realpath(root)) !== root) return false;
	const layout = gitLayout(root);
	if (!layout || (await gitIdentity(root, signal, layout)) !== repository) return false;
	for (const file of ["objects/info/alternates", "shallow"]) {
		if (!(await absent(join(layout.commonDir, file)))) return false;
	}
	// Older Git lacks --no-lazy-fetch. Exclude promisor repositories before
	// reading objects and deny every transport even if the config changes.
	const keys = await git(
		"config",
		"--local",
		"--no-includes",
		"--null",
		"--name-only",
		"--get-regexp",
		"^(extensions\\.partialclone|remote\\..+\\.(promisor|partialclonefilter))$",
	).catch((error) => {
		if (error.code === 1 && !error.stdout?.length && !error.stderr?.length) return "";
		throw error;
	});
	if (keys) return false;
	if ((await git("symbolic-ref", "--quiet", "HEAD")) !== `refs/heads/${branch}\n`) return false;
	return (await git("rev-parse", "--verify", "HEAD")) === `${head}\n`;
}

async function snapshotFacts(git: Git, commit: string) {
	const entries = await git("ls-tree", "-z", commit, "--", workflow, ...nodePinFiles);
	const facts: Snapshot["facts"][number][] = [];
	for (const entry of entries.split("\0")) {
		const match = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
		const blob = match?.[1];
		const file = match?.[2];
		if (!blob || !oid.test(blob) || !file) continue;
		// An unreadable blob interrupts proof for this file, not the other settings.
		const text = await git("cat-file", "blob", blob).catch(() => undefined);
		if (text === undefined) continue;
		if (file === workflow) {
			facts.push(...workflowFacts(text));
		} else {
			const pin = nodePin(file, text);
			if (pin) facts.push(pin);
		}
	}
	return facts;
}

async function snapshot(git: Git, commit: string): Promise<Snapshot> {
	// Only follow object IDs from the commit header. Never resolve a revision,
	// path or Git option from the observation or a model response.
	const header = (await git("cat-file", "commit", commit)).split("\n\n", 1)[0];
	if (!header?.startsWith("tree ")) throw new Error("invalid_commit");
	const parent =
		header
			.split("\n")
			.find((line) => line.startsWith("parent "))
			?.slice(7) ?? null;
	if (parent !== null && !oid.test(parent)) throw new Error("invalid_parent");
	const facts = await snapshotFacts(git, commit);
	return { commit, firstParent: parent, facts };
}

/** Only the host supplies the checkout. History verification rechecks this pin. */
export async function pinLaunchCheckout(root: string, signal: AbortSignal): Promise<Pin | null> {
	try {
		if (
			signal.aborted ||
			(await realpath(root)) !== root ||
			(await realpath(join(root, ".git"))) !== join(root, ".git")
		)
			return null;
		const repository = await gitIdentity(root, signal);
		if (!repository) return null;
		const git = localGit(root, signal);
		const branch = /^refs\/heads\/([^\n]+)\n$/.exec(
			await git("symbolic-ref", "--quiet", "HEAD"),
		)?.[1];
		if (!branch) return null;
		const head = (await git("rev-parse", "--verify", "HEAD")).trim();
		if (!signal.aborted && oid.test(head)) return { root, repository, branch, head, signal };
	} catch {
		// Detached, missing or inaccessible checkouts cannot provide a pin.
	}
	return null;
}

/** Only the host supplies a directory. The comparison can restrict, never select, the checkout. */
export async function readLaunchHistory(
	directory: string,
	repository: string,
	signal: AbortSignal,
) {
	try {
		const root = resolveProjectRoot(await realpath(directory));
		if (!root) return null;
		const pin = await pinLaunchCheckout(root, signal);
		if (!pin || pin.repository !== repository) return null;
		const history = await readLearningBranchHistory(pin);
		if (history && !signal.aborted)
			return { history, repository, branch: pin.branch, head: pin.head };
	} catch {
		// Missing, detached or inaccessible launch checkouts leave the proposal unverified.
	}
	return null;
}

/** Missing facts interrupt the proof chain. */
export async function readLearningBranchHistory(request: Pin): Promise<BranchHistory | null> {
	const pin = {
		...request,
		signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
	};
	const git = localGit(pin.root, pin.signal);
	try {
		if (!(await pinned(pin, git))) return null;
		const snapshots: Snapshot[] = [];
		let commit: string | null = pin.head;
		while (commit && snapshots.length < maxSnapshots) {
			const current = await snapshot(git, commit);
			snapshots.push(current);
			commit = current.firstParent;
		}
		if (!(await pinned(pin, git)) || pin.signal.aborted) return null;
		return { repository: pin.repository, branch: pin.branch, snapshots: snapshots.reverse() };
	} catch {
		// Diagnostics from Git and YAML can include private repository contents.
		return null;
	}
}
