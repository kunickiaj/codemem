/**
 * Wait until published packages can be installed from the public npm registry.
 *
 * A successful publish does not mean the version is visible yet. `npm install`
 * reads the version list in a package's install metadata and then downloads the
 * tarball named there, so both must resolve.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = "https://registry.npmjs.org";
const TIMEOUT_MS = 20 * 60_000;
const INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** Returns why `name@version` can't be installed yet, or null when it can. */
export async function installProblem(name, version, { fetch = globalThis.fetch } = {}) {
	try {
		const metadata = await fetch(`${REGISTRY}/${name.replaceAll("/", "%2f")}`, {
			headers: { accept: "application/vnd.npm.install-v1+json" },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!metadata.ok) return `package metadata answered ${metadata.status}`;
		const tarball = (await metadata.json()).versions?.[version]?.dist?.tarball;
		if (!tarball) return "version is not listed";
		const download = await fetch(tarball, {
			method: "HEAD",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!download.ok) return `tarball answered ${download.status}`;
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Throws, naming each package still missing, when the time limit passes. */
export async function waitForRegistry(names, version, options = {}) {
	const {
		timeoutMs = TIMEOUT_MS,
		intervalMs = INTERVAL_MS,
		now = Date.now,
		sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
		log = console.log,
	} = options;
	const deadline = now() + timeoutMs;
	let waiting = names;
	for (;;) {
		const checked = await Promise.all(
			waiting.map(async (name) => ({ name, problem: await installProblem(name, version, options) })),
		);
		for (const { name, problem } of checked) {
			log(`${name}@${version}: ${problem ?? "installable"}`);
		}
		const missing = checked.filter(({ problem }) => problem !== null);
		if (missing.length === 0) return;
		if (now() >= deadline) {
			const list = missing.map(({ name, problem }) => `${name}@${version} (${problem})`);
			throw new Error(`Not installable after ${timeoutMs / 60_000} minutes: ${list.join(", ")}`);
		}
		waiting = missing.map(({ name }) => name);
		await sleep(intervalMs);
	}
}

if (
	process.argv[1] &&
	realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
) {
	const names = process.argv.slice(2);
	const version = process.env.RELEASE_TAG?.replace(/^v/, "");
	if (!version || names.length === 0) {
		process.stderr.write("usage: RELEASE_TAG=vX.Y.Z release-registry-wait.mjs <package>...\n");
		process.exitCode = 2;
	} else {
		try {
			await waitForRegistry(names, version);
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}
