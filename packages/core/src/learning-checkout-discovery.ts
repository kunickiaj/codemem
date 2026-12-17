import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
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

export async function gitIdentity(root: string, signal: AbortSignal) {
	const git = join(root, ".git");
	const config = join(git, "config");
	if (!(await regularFile(config)) || !(await regularFile(join(git, "HEAD")))) return null;
	// Let Git parse quoting and section syntax. Includes introduce dependencies
	// outside the registered watch list, even when they happen to be inactive.
	const { stdout } = await promisify(execFile)(
		"git",
		["config", "--no-includes", "--file", config, "--null", "--list"],
		{
			env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
			signal,
			timeout: 2000,
			maxBuffer: MAX_BYTES,
			encoding: "utf8",
		},
	);
	return configuredIdentity(root, stdout);
}

function configuredIdentity(root: string, stdout: string) {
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
	if (!origins.length) return normalizePathLike(join(root, ".git"));
	if (origins.length !== 1) return null;
	return normalizeRemoteIdentity(origins[0] ?? "", root);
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

// Registration comes from the host, never a retrieval request. Only a plain
// Git root with a direct installation is supported. Watch absent overrides too.
export function directVitestCheckout(root: string, directory: string) {
	const git = join(root, ".git");
	const modules = join(root, "node_modules");
	const tool = join(modules, "vitest");
	const projectFile = join(root, "package.json");
	const toolFile = join(tool, "package.json");
	const excluded = [
		join(git, "commondir"),
		join(git, "config.worktree"),
		join(root, "pnpm-workspace.yaml"),
		join(modules, ".git"),
		join(tool, ".git"),
	];
	const paths = [
		root,
		git,
		join(git, "config"),
		join(git, "HEAD"),
		modules,
		tool,
		projectFile,
		toolFile,
	];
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
			const repositoryIdentity = await gitIdentity(root, signal);
			if (!repositoryIdentity || signal.aborted) return null;
			return { repositoryIdentity, version };
		} catch {
			return null;
		}
	}
	return { inputs: { directory, paths: [...paths, ...excluded] }, discover };
}
