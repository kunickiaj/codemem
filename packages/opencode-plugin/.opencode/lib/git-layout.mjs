import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
// packages/core/src/git-layout.ts
function resolveProjectRoot(cwd) {
	let current = resolve(cwd);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}
function markerText(path) {
	const file = lstatSync(path);
	if (!file.isFile() || file.size > 16384) return null;
	return readFileSync(path, "utf8").trimEnd();
}
function privateDirectory(root, marker) {
	const file = lstatSync(marker);
	if (file.isDirectory()) return marker;
	if (file.isSymbolicLink() && statSync(marker).isDirectory()) return realpathSync(marker);
	const target = markerText(marker)?.match(/^gitdir:\s*([^\r\n]+)$/)?.[1];
	return target ? resolve(root, target) : null;
}
/** Resolve an exact root. A gitfile alone can also mean a submodule or separate git directory. */
function gitLayout(root) {
	try {
		const marker = join(root, ".git");
		const gitDir = privateDirectory(root, marker);
		if (!gitDir) return null;
		const pointer = join(gitDir, "commondir");
		const linked = !!lstatSync(pointer, { throwIfNoEntry: false });
		const target = linked ? markerText(pointer) : void 0;
		if (linked && !target) return null;
		const commonDir = target ? resolve(gitDir, target) : gitDir;
		return {
			root,
			marker,
			gitDir,
			commonDir,
			linked,
			projectRoot: linked && basename(commonDir) === ".git" ? dirname(commonDir) : root
		};
	} catch {
		return null;
	}
}
function findGitAnchor(cwd) {
	const root = resolveProjectRoot(cwd);
	return root ? gitLayout(root)?.projectRoot ?? root : null;
}
export { findGitAnchor, gitLayout, resolveProjectRoot };
