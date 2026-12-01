import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function linkLockedPluginDependencies({
	workspaceRoot,
	packageRoot,
	installedPackageRoot,
	tempDir,
	run,
}) {
	const lockRoot = join(tempDir, "locked");
	const importer = join(lockRoot, "packages", "opencode-plugin");
	mkdirSync(importer, { recursive: true });
	for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", ".npmrc"]) {
		copyFileSync(join(workspaceRoot, file), join(lockRoot, file));
	}
	const packedManifest = JSON.parse(readFileSync(join(installedPackageRoot, "package.json"), "utf8"));
	const sourceManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	// pnpm validates the full importer even for a production install. Pack rewrites
	// workspace: dev dependencies, so restore them only in the manifest used by pnpm.
	writeFileSync(
		join(importer, "package.json"),
		JSON.stringify({ ...packedManifest, devDependencies: sourceManifest.devDependencies }),
	);
	run("pnpm", [
		"--filter",
		sourceManifest.name,
		"install",
		"--prod",
		"--frozen-lockfile",
		"--ignore-scripts",
	], lockRoot);
	symlinkSync(join(importer, "node_modules"), join(installedPackageRoot, "node_modules"), "junction");
}
