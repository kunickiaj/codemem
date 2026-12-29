import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { testWorkerExecArgv } from "../core/test-worker-v8-flags.ts";

// Bundle the standalone project resolver without loading the core package at runtime.
export default defineConfig({
	resolve: {
		alias: {
			"@codemem/core": resolve(import.meta.dirname, "../core/src/index.ts"),
		},
		conditions: ["source"],
	},
	build: {
		lib: {
			entry: resolve(import.meta.dirname, "src/index.ts"),
			formats: ["es"],
			fileName: "index",
		},
		rollupOptions: {
			external: [/^node:/, /^@codemem\//],
		},
		outDir: "dist",
		sourcemap: true,
		emptyOutDir: true,
	},
	test: {
		name: "memory-tools",
		// Core from source starts semantic worker threads; see test-worker-v8-flags.ts.
		execArgv: testWorkerExecArgv(),
		globalSetup: ["../core/src/test-temp-root.ts"],
		setupFiles: ["../core/src/test-environment-isolation.ts"],
	},
});
