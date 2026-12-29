/**
 * Publish the release to npm, one group at a time.
 *
 * npm can hold a new version for review for over an hour (npm/cli#9889). Until it
 * ends, the version isn't listed and a second publish answers 409. So a package is
 * published only after everything it installs or runs can be downloaded, and a
 * rerun publishes only what npm doesn't have yet.
 */
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isListed, TIMEOUT_MS, waitForRegistry } from "./release-registry-wait.mjs";

/** In publish order. Each group waits until the one before it can be installed. */
export const PUBLISH_GROUPS = [
	// What codemem depends on. Embeddings comes before the package that depends on it.
	[
		["@codemem/embeddings", "packages/embeddings"],
		["@codemem/core", "packages/core"],
		["@codemem/mcp", "packages/mcp-server"],
		["@codemem/server", "packages/viewer-server"],
	],
	[["codemem", "packages/cli"]],
	// The plugins run the codemem CLI.
	[
		["@codemem/opencode-plugin", "packages/opencode-plugin"],
		["@codemem/pi-extension", "packages/pi-extension"],
	],
];

/**
 * Whether pnpm failed only because npm already holds this exact version.
 *
 * pnpm wraps its error over several lines, so the comparison ignores white space
 * and the border it draws.
 */
export function isAlreadyStaged(output, name, version) {
	const text = output.replace(/\u001b\[[0-9;]*m|[\s│]/g, "");
	// One string, so that the reason belongs to this package's error.
	return text.includes(
		`Failedtopublishpackage${name}@${version}(status409Conflict):` +
			`{"success":false,"error":"Cannotpublishoverpreviouslystagedversion\\"${version}\\"."}`,
	);
}

/** Runs pnpm, passing its output through while keeping a copy of it. */
function runPnpm(args) {
	return new Promise((done, fail) => {
		const child = spawn("pnpm", args, { stdio: ["inherit", "pipe", "pipe"] });
		let output = "";
		for (const [from, to] of [
			[child.stdout, process.stdout],
			[child.stderr, process.stderr],
		]) {
			from.setEncoding("utf8");
			from.on("data", (chunk) => {
				output += chunk;
				to.write(chunk);
			});
		}
		child.on("error", fail);
		child.on("close", (status) => done({ status, output }));
	});
}

async function publishIfMissing({ name, version }, { distTag, run, log, ...registry }) {
	if (await isListed(name, version, registry)) {
		log(`skip: ${name}@${version} is already on npm (dist-tag=${distTag})`);
		return;
	}
	log(`publish: ${name}@${version} (dist-tag=${distTag})`);
	const { status, output } = await run([
		"--filter",
		name,
		"publish",
		"--tag",
		distTag,
		"--provenance",
		"--access",
		"public",
		"--no-git-checks",
	]);
	if (status === 0) return;
	if (!isAlreadyStaged(output, name, version))
		throw new Error(`Publishing ${name}@${version} failed (exit ${status}).`);
	log(`npm already has ${name}@${version} and hasn't listed it yet. Waiting for it.`);
}

/**
 * Publishes each group after the earlier ones are installable. All waits share one
 * time limit. The last group is left to the release job's wait.
 */
export async function publishRelease(options) {
	const {
		distTag,
		readVersion,
		run = runPnpm,
		log = console.log,
		now = Date.now,
		groups = PUBLISH_GROUPS,
	} = options;
	const registry = { ...options, now, log, timeoutMs: options.timeoutMs ?? TIMEOUT_MS };
	const startedAt = now();
	for (const [index, group] of groups.entries()) {
		const packages = group.map(([name, directory]) => ({ name, version: readVersion(directory) }));
		for (const entry of packages) await publishIfMissing(entry, { ...registry, distTag, run });
		if (index === groups.length - 1) return;
		for (const { name, version } of packages)
			await waitForRegistry([name], version, { ...registry, startedAt });
	}
}

const readPackageVersion = (directory) =>
	JSON.parse(readFileSync(`${directory}/package.json`, "utf8")).version;

if (
	process.argv[1] &&
	realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
) {
	const distTag = process.env.DIST_TAG;
	if (!distTag) {
		process.stderr.write("usage: DIST_TAG=<tag> release-publish.mjs\n");
		process.exitCode = 2;
	} else {
		try {
			await publishRelease({ distTag, readVersion: readPackageVersion });
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
