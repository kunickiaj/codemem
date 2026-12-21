import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { gitLayout } from "./git-layout.js";
import { normalizePathLike, normalizeRemoteIdentity } from "./project.js";

// Tags, partial versions, prereleases and compound ranges provide no evidence.
function parts(value: string) {
	if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(value)) return null;
	const numbers = value.split(".").map(Number);
	return numbers.every(Number.isSafeInteger) ? numbers : null;
}

export function matchesCheckoutRange(declaration: unknown, version: string) {
	if (typeof declaration !== "string") return false;
	const actual = parts(version);
	if (!actual) return false;
	const prefix = declaration[0];
	if (prefix !== "^" && prefix !== "~") return declaration === version;
	const minimum = parts(declaration.slice(1));
	if (!minimum) return false;
	const difference = actual.findIndex((value, i) => value !== minimum[i]);
	if (difference < 0) return true;
	const found = actual[difference];
	const required = minimum[difference];
	if (found === undefined || required === undefined || found < required) return false;
	if (prefix === "~") return difference === 2;
	// A caret fixes every component through the first nonzero component.
	const fixed = minimum.findIndex((value) => value !== 0);
	return fixed >= 0 && difference > fixed;
}

const MAX_BYTES = 64 * 1024;
export async function regularFile(path: string) {
	const file = await lstat(path);
	return file.isFile() && file.size <= MAX_BYTES && (await realpath(path)) === path;
}

export async function manifest(path: string, signal: AbortSignal) {
	signal.throwIfAborted();
	if (!(await regularFile(path))) return null;
	const text = await readFile(path, { encoding: "utf8", signal });
	const value: unknown = JSON.parse(text);
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

export async function absent(path: string) {
	try {
		await lstat(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

type Layout = NonNullable<ReturnType<typeof gitLayout>>;

export function gitInputs(layout: Layout) {
	const { marker, gitDir, commonDir, linked } = layout;
	const paths = [
		marker,
		join(gitDir, "HEAD"),
		join(commonDir, "config"),
		join(gitDir, "commondir"),
		join(gitDir, "config.worktree"),
	];
	if (linked)
		paths.push(
			gitDir,
			commonDir,
			join(gitDir, "gitdir"),
			join(commonDir, "config.worktree"),
			join(commonDir, "commondir"),
		);
	return paths;
}

async function verifiedLayout({ marker, gitDir, commonDir, linked }: Layout) {
	if ((await realpath(marker)) !== marker || !(await absent(join(gitDir, "config.worktree"))))
		return false;
	if (!linked) return gitDir === marker && (await absent(join(gitDir, "commondir")));
	if (dirname(gitDir) !== join(commonDir, "worktrees") || !(await regularFile(marker)))
		return false;
	if ((await realpath(commonDir)) !== commonDir || (await realpath(gitDir)) !== gitDir)
		return false;
	if (
		!(await absent(join(commonDir, "commondir"))) ||
		!(await absent(join(commonDir, "config.worktree")))
	)
		return false;
	const backlink = join(gitDir, "gitdir");
	if (!(await regularFile(backlink)) || !(await regularFile(join(gitDir, "commondir"))))
		return false;
	return resolve(gitDir, (await readFile(backlink, "utf8")).trimEnd()) === marker;
}

export async function gitIdentity(root: string, signal: AbortSignal, layout = gitLayout(root)) {
	if (!layout || !isDeepStrictEqual(layout, gitLayout(root)) || !(await verifiedLayout(layout)))
		return null;
	const config = join(layout.commonDir, "config");
	const file = await lstat(config);
	if (!file.isFile() || file.size > 8 * 1024 * 1024 || (await realpath(config)) !== config)
		return null;
	if (!(await regularFile(join(layout.gitDir, "HEAD")))) return null;
	// Let Git parse quoting and section syntax. Includes introduce dependencies
	// outside the registered watch list, even when they happen to be inactive.
	const { stdout } = await promisify(execFile)(
		"git",
		[
			"config",
			"--no-includes",
			"--file",
			config,
			"--null",
			"--get-regexp",
			"^(include(if)?\\.|core\\.(bare|worktree)$|remote\\.origin\\.url$)",
		],
		{
			env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
			signal,
			timeout: 2000,
			maxBuffer: MAX_BYTES,
			encoding: "utf8",
		},
	).catch((error) => {
		// Git returns 1 for a valid configuration with no matching keys.
		if (error.code === 1 && !error.stderr && !error.stdout) return { stdout: "" };
		throw error;
	});
	if (!isDeepStrictEqual(layout, gitLayout(root)) || !(await verifiedLayout(layout))) return null;
	return configuredIdentity(layout, stdout);
}

function configuredIdentity(layout: Layout, stdout: string) {
	const origins: string[] = [];
	for (const entry of stdout.split("\0")) {
		const [key = "", value, extra] = entry.split("\n", 3);
		if (/^include(?:if)?\./i.test(key)) return null;
		if (key === "core.worktree" || (key === "core.bare" && entry !== "core.bare\nfalse"))
			return null;
		if (key !== "remote.origin.url") continue;
		if (!value || extra !== undefined) return null;
		origins.push(value);
	}
	if (!origins.length) return normalizePathLike(layout.commonDir);
	if (origins.length !== 1) return null;
	return normalizeRemoteIdentity(origins[0] ?? "", layout.projectRoot);
}

export function declaredVersion(project: Record<string, unknown>) {
	const declarations: unknown[] = [];
	for (const key of [
		"devDependencies",
		"dependencies",
		"optionalDependencies",
		"peerDependencies",
	]) {
		const deps = project[key];
		if (deps === undefined) continue;
		if (!deps || typeof deps !== "object" || Array.isArray(deps)) return null;
		if ("vitest" in deps) declarations.push(deps.vitest);
	}
	return declarations.length === 1 ? declarations[0] : null;
}

async function installedVersion(projectFile: string, toolFile: string, signal: AbortSignal) {
	const project = await manifest(projectFile, signal);
	if (!project || "workspaces" in project) return null;
	const installed = await manifest(toolFile, signal);
	if (installed?.name !== "vitest" || typeof installed.version !== "string") return null;
	const version = installed.version;
	return matchesCheckoutRange(declaredVersion(project), version) ? version : null;
}

// Registration comes from the host, never a retrieval request. Watch absent overrides too.
export function directVitestCheckout(root: string, directory: string) {
	const layout = gitLayout(root);
	if (!layout) return null;
	const modules = join(root, "node_modules");
	const tool = join(modules, "vitest");
	const projectFile = join(root, "package.json");
	const toolFile = join(tool, "package.json");
	const excluded = [join(root, "pnpm-workspace.yaml"), join(modules, ".git"), join(tool, ".git")];
	const paths = [root, ...gitInputs(layout), modules, tool, projectFile, toolFile];
	for (let cwd = directory; cwd !== root; cwd = dirname(cwd)) {
		if (dirname(cwd) === cwd || paths.length + excluded.length + 5 > 64) return null;
		paths.push(cwd);
		for (const name of [".git", "package.json", "node_modules", "pnpm-workspace.yaml"])
			excluded.push(join(cwd, name));
	}
	async function discover(signal: AbortSignal) {
		try {
			signal.throwIfAborted();
			if ((await realpath(directory)) !== directory || (await realpath(root)) !== root) return null;
			if (!(await Promise.all(excluded.map(absent))).every(Boolean)) return null;
			const version = await installedVersion(projectFile, toolFile, signal);
			if (!version) return null;
			const repositoryIdentity = await gitIdentity(root, signal, layout);
			if (!repositoryIdentity || signal.aborted) return null;
			return { repositoryIdentity, version };
		} catch {
			return null;
		}
	}
	return { inputs: { directory, paths: [...paths, ...excluded] }, discover };
}
