import { configDefaults, defineConfig } from "vitest/config";
import BalancedSequencer from "./scripts/balanced-sequencer.mjs";
import { REPO_READ_TRIGGERS, TEST_CONFIG_TRIGGERS } from "./scripts/test-rerun-triggers.mjs";

export default defineConfig({
	test: {
		// Only `--shard` uses it, which only CI passes.
		sequence: { sequencer: BalancedSequencer },
		// PR test selection (`--changed`) runs everything when one of these changes.
		forceRerunTriggers: [
			...configDefaults.forceRerunTriggers,
			...TEST_CONFIG_TRIGGERS,
			"**/pnpm-lock.yaml",
			"**/pnpm-workspace.yaml",
			"**/tsconfig*.json",
			...REPO_READ_TRIGGERS,
		],
		projects: [
			"packages/*/vite.config.ts",
			{
				extends: true,
				test: {
					name: "e2e-unit",
					globalSetup: ["./packages/core/src/test-temp-root.ts"],
					setupFiles: ["./packages/core/src/test-environment-isolation.ts"],
					environment: "node",
					include: ["e2e/**/*.test.ts"],
				},
			},
		],
	},
});
