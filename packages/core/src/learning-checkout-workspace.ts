import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import {
	absent,
	declaredVersion,
	gitIdentity,
	manifest,
	matchesCheckoutRange,
	regularFile,
} from "./learning-checkout-discovery.js";

type Layout = { root: string; member: string; directory: string };
type Metadata = Record<string, unknown>;

function record(value: unknown): value is Metadata {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// Accept literal segments and whole-segment stars only. An unsupported
// exclusion could reverse membership, so it invalidates the entire list.
function includesMember(patterns: unknown, member: string) {
	if (!Array.isArray(patterns) || !patterns.length) return false;
	const segments = member.split(sep);
	let included = false;
	for (const pattern of patterns) {
		if (typeof pattern !== "string") return false;
		const exclude = pattern.startsWith("!");
		const parts = (exclude ? pattern.slice(1) : pattern).split("/");
		if (!parts.every((part) => part === "*" || /^[\w@-][\w@.-]*$/.test(part))) return false;
		if (parts.length !== segments.length) continue;
		if (!parts.every((part, i) => part === "*" || part === segments[i])) continue;
		if (exclude) return false;
		included = true;
	}
	return included;
}

async function workspace({ root, member }: Layout, signal: AbortSignal): Promise<Metadata | null> {
	const project = await manifest(join(root, "package.json"), signal);
	if (!project) return null;
	const path = join(root, "pnpm-workspace.yaml");
	const name = relative(root, member);
	if (await absent(path)) return includesMember(project.workspaces, name) ? {} : null;
	if ("workspaces" in project || !(await regularFile(path))) return null;
	const document = parseDocument(await readFile(path, { encoding: "utf8", signal }), {
		uniqueKeys: true,
	});
	if (document.errors.length || document.warnings.length) return null;
	const config: unknown = document.toJS({ maxAliasCount: 0 });
	if (!record(config) || !includesMember(config.packages, name)) return null;
	return config;
}

function catalogVersion(config: Metadata, declaration: unknown) {
	if (typeof declaration !== "string" || !declaration.startsWith("catalog:")) return declaration;
	const name = declaration.slice("catalog:".length);
	if (!/^[\w-]*$/.test(name)) return null;
	const catalogs = record(config.catalogs) ? config.catalogs : {};
	if (config.catalog && catalogs.default) return null;
	const catalog =
		name && name !== "default" ? catalogs[name] : (config.catalog ?? catalogs.default);
	return record(catalog) ? catalog.vitest : null;
}

async function installation({ root, member }: Layout) {
	const modules = join(member, "node_modules");
	const link = join(modules, "vitest");
	if ((await realpath(modules)) !== modules) return null;
	const stat = await lstat(link);
	if (stat.isDirectory()) return link;
	if (!stat.isSymbolicLink()) return null;
	const raw = await readlink(link);
	const target = resolve(modules, raw);
	if (raw !== target && raw !== relative(modules, target)) return null;
	if (!target.startsWith(join(root, "node_modules") + sep)) return null;
	if ((await realpath(link)) !== target || (await realpath(target)) !== target) return null;
	return target;
}

function watchList({ root, member, directory }: Layout, target: string) {
	const git = join(root, ".git");
	const modules = join(member, "node_modules");
	const paths = new Set([
		root,
		git,
		join(git, "HEAD"),
		join(git, "config"),
		join(root, "package.json"),
		join(root, "pnpm-workspace.yaml"),
		join(member, "package.json"),
		modules,
		join(modules, "vitest"),
		join(target, "package.json"),
	]);
	const excluded = new Set([
		join(git, "commondir"),
		join(git, "config.worktree"),
		join(modules, ".git"),
	]);
	for (let cwd = directory; cwd !== root; cwd = dirname(cwd)) {
		if (paths.size + excluded.size >= 64) return null;
		paths.add(cwd);
		excluded.add(join(cwd, ".git"));
		excluded.add(join(cwd, "pnpm-workspace.yaml"));
		if (cwd === member) continue;
		excluded.add(join(cwd, "package.json"));
		excluded.add(join(cwd, "node_modules"));
	}
	for (let cwd = target; cwd !== root; cwd = dirname(cwd)) {
		if (paths.size + excluded.size >= 64) return null;
		paths.add(cwd);
		excluded.add(join(cwd, ".git"));
	}
	if (paths.size + excluded.size > 64) return null;
	return { inputs: { directory, paths: [...paths, ...excluded] }, excluded: [...excluded] };
}

async function versionFor(layout: Layout, target: string, signal: AbortSignal) {
	const config = await workspace(layout, signal);
	if (!config) return null;
	const project = await manifest(join(layout.member, "package.json"), signal);
	if (!project || "workspaces" in project) return null;
	const range = catalogVersion(config, declaredVersion(project));
	const installed = await manifest(join(target, "package.json"), signal);
	if (installed?.name !== "vitest" || typeof installed.version !== "string") return null;
	return matchesCheckoutRange(range, installed.version) ? installed.version : null;
}

// The host registers a single member. Pin the target before the evidence cache
// takes its first snapshot. A redirect requires a new registration.
export async function workspaceVitestCheckout(
	{ root, member, directory }: Layout,
	signal: AbortSignal,
) {
	const layout = { root, member, directory };
	if (signal.aborted || !member.startsWith(root + sep)) return null;
	if (directory !== member && !directory.startsWith(member + sep)) return null;
	if (![root, member, directory].every((path) => resolve(path) === path)) return null;
	if (
		!relative(root, member)
			.split(sep)
			.every((part) => part !== "node_modules" && /^[\w@-][\w@.-]*$/.test(part))
	)
		return null;
	if ((await realpath(directory).catch(() => null)) !== directory || signal.aborted) return null;
	const target = await installation(layout).catch(() => null);
	if (!target || signal.aborted) return null;
	const watch = watchList(layout, target);
	if (!watch) return null;
	const { inputs, excluded } = watch;
	const discover = async (attempt: AbortSignal) => {
		try {
			attempt.throwIfAborted();
			if ((await realpath(directory)) !== directory || (await installation(layout)) !== target)
				return null;
			if (!(await Promise.all(excluded.map(absent))).every(Boolean)) return null;
			const version = await versionFor(layout, target, attempt);
			if (!version) return null;
			const repositoryIdentity = await gitIdentity(root, attempt);
			if (!repositoryIdentity || attempt.aborted) return null;
			return { repositoryIdentity, version };
		} catch {
			return null;
		}
	};
	return { inputs, discover };
}
