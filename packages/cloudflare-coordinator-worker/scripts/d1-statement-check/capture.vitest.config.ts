import { resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const core = resolve(import.meta.dirname, "../../../core");

/** Runs the core coordinator tests with statement capture switched on. */
export default defineConfig({
	resolve: {
		alias: {
			// The capture job imports the Worker verifier without building Core first.
			"@codemem/core/internal/cloudflare-coordinator": resolve(
				core,
				"src/internal/cloudflare-coordinator.ts",
			),
			// Viewer-server modules that some captured tests import read this subpath too.
			"@codemem/core/internal/relay-runtime": resolve(core, "src/internal/relay-runtime.ts"),
		},
	},
	test: {
		name: "d1-statement-capture",
		root: core,
		include: ["src/coordinator-*.test.ts", "src/linked-legacy-*.test.ts", "src/owner-*.test.ts"],
		exclude: [
			...configDefaults.exclude,
			// Sync without a coordinator runs only a device's own store SQL, never coordinator SQL.
			"src/coordinator-free-lane.test.ts",
			"src/coordinator-free-outbound.test.ts",
			"src/coordinator-free-snapshot.test.ts",
			// The join preview reads the device's own store before it contacts a coordinator.
			"src/coordinator-join-paired-preview.test.ts",
		],
		// The root config's worker cap does not apply to this standalone config. Unlike the
		// root config, capture uses all 4 vCPUs of a standard runner: on a 4-CPU Linux
		// container this run took 341s with 4 workers against 368s and 389s with 3.
		maxWorkers: process.env.CI ? 4 : undefined,
		setupFiles: [
			resolve(core, "src/test-environment-isolation.ts"),
			resolve(import.meta.dirname, "capture-setup.ts"),
		],
		// Capture needs every test to reach its statements; the suite's own run enforces speed.
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
