import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readLaunchHistory } from "./learning-branch-snapshots.js";
import { directVitestCheckout, matchesCheckoutRange } from "./learning-checkout-discovery.js";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { resolveGitRepositoryIdentity } from "./project.js";

it.each([
	["^0.2.3", "0.2.4", true],
	["^0.2.3", "0.3.0", false],
	["^0.0.3", "0.0.3", true],
	["^0.0.3", "0.0.4", false],
	["^0.0.0", "0.0.1", false],
	["~4.1.2", "4.1.1", false],
	["~4.1.2", "4.1.3", true],
	["~4.1.2", "4.2.0", false],
	["^4.1.0", "4.1.1-beta.1", false],
	["~4.1.0-rc.1", "4.1.0", false],
	["4.1.0-beta.1", "4.1.0-beta.1", false],
] as const)("matches %s against %s: %s", (declaration, installed, expected) => {
	expect(matchesCheckoutRange(declaration, installed)).toBe(expected);
});

let parent: string;
let root: string;
let cwd: string;
let tool: string;
const version = "4.1.11";
beforeEach(() => {
	parent = realpathSync(mkdtempSync(join(tmpdir(), "direct-checkout-")));
	root = join(parent, "repo");
	cwd = join(root, "src", "nested");
	tool = join(root, "node_modules", "vitest");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(tool, { recursive: true });
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ devDependencies: { vitest: "^4.1.0" } }),
	);
	writeFileSync(join(tool, "package.json"), JSON.stringify({ name: "vitest", version }));
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

function register(config = "", marker?: string) {
	const template = join(parent, "template");
	mkdirSync(template);
	writeFileSync(join(template, "config"), config);
	if (marker) writeFileSync(join(template, marker), marker === "commondir" ? ".\n" : "");
	execFileSync("git", ["init", "--quiet", `--template=${template}`, root], {
		env: { PATH: process.env.PATH, HOME: parent, GIT_CONFIG_NOSYSTEM: "1" },
	});
	const registration = directVitestCheckout(root, cwd);
	if (!registration) throw new Error("Missing nested checkout");
	return registration;
}

it.each(["", '[remote "origin"]\nurl = https://example.invalid/team/repo.git\n'])(
	"uses shared configuration and private HEAD in a real linked checkout: %s",
	async (origin) => {
		const main = register(origin + '[branch "topic"]\nmerge = refs/heads/topic\n'.repeat(2400));
		const linked = join(parent, "other");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", root, ...args], {
				env: { PATH: process.env.PATH, HOME: parent, GIT_CONFIG_NOSYSTEM: "1" },
			});
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"--allow-empty",
			"-m",
			"initial",
		);
		git("worktree", "add", "-q", "-b", "linked", linked);
		cpSync(join(root, "package.json"), join(linked, "package.json"));
		cpSync(join(root, "node_modules"), join(linked, "node_modules"), { recursive: true });
		const registration = directVitestCheckout(linked, linked);
		const expected = { repositoryIdentity: resolveGitRepositoryIdentity(cwd)?.identity, version };
		const signal = new AbortController().signal;
		expect(await main.discover(signal)).toEqual(expected);
		expect(await registration?.discover(signal)).toEqual(expected);
		const history = await readLaunchHistory(linked, expected.repositoryIdentity ?? "", signal);
		expect(history?.branch).toBe("linked");
		git("config", "remote.origin.promisor", "true");
		expect(await readLaunchHistory(linked, expected.repositoryIdentity ?? "", signal)).toBeNull();
		git("config", "--unset", "remote.origin.promisor");
		git("config", "extensions.worktreeConfig", "true");
		const checkout = origin ? linked : root;
		git("-C", checkout, "config", "--worktree", "core.worktree", "..");
		expect(await registration?.discover(signal)).toBeNull();
		rmSync(join(root, ".git", ...(origin ? ["worktrees", "other"] : []), "config.worktree"));
		expect(await registration?.discover(signal)).toEqual(expected);
		expect(registration?.inputs.paths).toContain(join(root, ".git", "worktrees", "other", "HEAD"));
		writeFileSync(join(root, ".git", "worktrees", "other", "gitdir"), join(root, ".git"));
		expect(await registration?.discover(signal)).toBeNull();
	},
);

it("declines a root pnpm workspace even with a direct installation", async () => {
	const registration = register();
	writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: ['src/*']\n");
	expect(await registration.discover(new AbortController().signal)).toBeNull();
});

it.each(["commondir", "config.worktree"])("declines Git layout marker %s", async (marker) => {
	const registration = register("", marker);
	expect(await registration.discover(new AbortController().signal)).toBeNull();
});

it("declines a bare Git directory", async () => {
	execFileSync("git", ["init", "--quiet", "--bare", join(root, ".git")], {
		env: { PATH: process.env.PATH, HOME: parent, GIT_CONFIG_NOSYSTEM: "1" },
	});
	const registration = directVitestCheckout(root, cwd);
	if (!registration) throw new Error("Missing nested checkout");
	expect(await registration.discover(new AbortController().signal)).toBeNull();
});

it("declines a redirected Git worktree", async () => {
	const registration = register("[core]\nworktree = ../other\n");
	expect(await registration.discover(new AbortController().signal)).toBeNull();
});

it.each(["", '[remote "origin"]\nurl = https://example.invalid/team/repo.git\n'])(
	"matches the store Git identity and exact installed patch: %s",
	async (config) => {
		const registration = register(config);
		const identity = resolveGitRepositoryIdentity(cwd);
		expect(identity?.source).toBe(config ? "git_remote" : "git_common_dir");
		expect(await registration.discover(new AbortController().signal)).toEqual({
			repositoryIdentity: identity?.identity,
			version,
		});
		expect(await registration.discover(AbortSignal.abort())).toBeNull();
		expect(directVitestCheckout(root, parent)).toBeNull();
	},
);

it("retires an observation on a compatible upgrade and discovers the new exact patch", async () => {
	const { inputs, discover } = register();
	const cache = createCheckoutEvidence();
	const refresh = () => cache.refresh(inputs, () => discover(new AbortController().signal));
	expect(await refresh()).toMatchObject({ version });
	const metadata = join(tool, "package.json");
	renameSync(metadata, join(tool, "previous"));
	writeFileSync(metadata, JSON.stringify({ name: "vitest", version: "4.1.12" }));
	expect(cache.read(cwd)).toBeNull();
	expect(await refresh()).toMatchObject({ version: "4.1.12" });
});

it.each(["package.json", "node_modules", "pnpm-workspace.yaml", ".git"])(
	"invalidates cached facts when a nested %s appears",
	async (name) => {
		const { inputs, discover } = register();
		const cache = createCheckoutEvidence();
		const refresh = () => cache.refresh(inputs, () => discover(new AbortController().signal));
		expect(await refresh()).toMatchObject({ version });
		const path = join(root, "src", name);
		if (name === "node_modules" || name === ".git") mkdirSync(path);
		else writeFileSync(path, "{}");
		expect(cache.read(cwd)).toBeNull();
		expect(await refresh()).toBeNull();
	},
);

it.each([
	"include",
	"duplicate origin",
	"linked",
	"wrong patch",
	"wrong package",
	"invalid JSON",
	"workspace",
	"missing",
	"oversized",
])("declines unsupported metadata: %s", async (reason) => {
	let config = "";
	if (reason === "include") config = '[includeIf "gitdir:elsewhere"]\npath = other\n';
	if (reason === "duplicate origin") config = '[remote "origin"]\nurl = one\nurl = two\n';
	const registration = register(config);
	const project = join(root, "package.json");
	const metadata = join(tool, "package.json");
	if (reason === "linked") {
		const outside = join(parent, "outside");
		renameSync(tool, outside);
		symlinkSync(outside, tool, "junction");
	}
	if (reason === "wrong patch")
		writeFileSync(project, JSON.stringify({ devDependencies: { vitest: "4.1.10" } }));
	if (reason === "wrong package")
		writeFileSync(metadata, JSON.stringify({ name: "other", version }));
	if (reason === "invalid JSON") writeFileSync(metadata, "{");
	if (reason === "workspace")
		writeFileSync(
			project,
			JSON.stringify({ workspaces: ["src"], devDependencies: { vitest: version } }),
		);
	if (reason === "missing") renameSync(metadata, join(tool, "old"));
	if (reason === "oversized")
		writeFileSync(metadata, JSON.stringify({ name: "vitest", version, long: "x".repeat(65536) }));
	expect(await registration.discover(new AbortController().signal)).toBeNull();
});
