/**
 * The global setup of every vitest project that runs in Node. It gives the run one temporary
 * directory, which the workers and the processes they start use as TMPDIR, and removes it when
 * the run ends, also after a failing test. So a test that leaves a folder behind, and a worker
 * that stops without running its exit handlers, don't fill the machine's temporary directory.
 *
 * It imports only Node built-ins.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Set while a run has its directory, so that each further project of the run keeps it. */
export const TEST_TEMP_ROOT = "CODEMEM_TEST_TEMP_ROOT";

const VARIABLES = ["TMPDIR", "TMP", "TEMP", TEST_TEMP_ROOT];

export default function setup(): (() => void) | undefined {
	if (process.env[TEST_TEMP_ROOT]) return;
	const before = VARIABLES.map((name) => [name, process.env[name]] as const);
	// A short name, because the path of a Unix socket in a test's own folder has a length limit.
	const root = mkdtempSync(join(tmpdir(), "cm-"));
	for (const name of VARIABLES) process.env[name] = root;
	return () => {
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	};
}
