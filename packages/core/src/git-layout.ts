import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function resolveProjectRoot(cwd: string): string | null {
	let current = resolve(cwd);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function markerText(path: string) {
	const file = lstatSync(path);
	if (!file.isFile() || file.size > 16384) return null;
	return readFileSync(path, "utf8").trimEnd();
}

function privateDirectory(root: string, marker: string) {
	const file = lstatSync(marker);
	if (file.isDirectory()) return marker;
	if (file.isSymbolicLink() && statSync(marker).isDirectory()) return realpathSync(marker);
	const text = markerText(marker);
	const target = text?.match(/^gitdir:\s*([^\r\n]+)$/)?.[1];
	return target ? resolve(root, target) : null;
}

/** Resolve an exact root. A gitfile alone can also mean a submodule or separate git directory. */
export function gitLayout(root: string) {
	try {
		const marker = join(root, ".git");
		const gitDir = privateDirectory(root, marker);
		if (!gitDir) return null;
		const pointer = join(gitDir, "commondir");
		const linked = !!lstatSync(pointer, { throwIfNoEntry: false });
		const target = linked ? markerText(pointer) : undefined;
		if (linked && !target) return null;
		const commonDir = target ? resolve(gitDir, target) : gitDir;
		const projectRoot = linked && basename(commonDir) === ".git" ? dirname(commonDir) : root;
		return { root, marker, gitDir, commonDir, linked, projectRoot };
	} catch {
		return null;
	}
}

export function findGitAnchor(cwd: string) {
	const root = resolveProjectRoot(cwd);
	return root ? (gitLayout(root)?.projectRoot ?? root) : null;
}
