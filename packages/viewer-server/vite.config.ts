import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { testWorkerExecArgv } from "../core/test-worker-v8-flags.ts";

// Library mode — SSR/Node target.
// Externalizes @codemem/core, hono, and node: built-ins.
export default defineConfig({
	resolve: {
		alias: {
			"@codemem/core/feed-contract": resolve(import.meta.dirname, "../core/src/feed-contract.ts"),
			"@codemem/core/recipient-policy-contract": resolve(
				import.meta.dirname,
				"../core/src/recipient-policy-contract.ts",
			),
			"@codemem/core/internal/relay-runtime": resolve(
				import.meta.dirname,
				"../core/src/internal/relay-runtime.ts",
			),
			"@codemem/core/internal/space-placement": resolve(
				import.meta.dirname,
				"../core/src/internal/space-placement.ts",
			),
			"@codemem/core": resolve(import.meta.dirname, "../core/src/index.ts"),
			"@codemem/memory-tools": resolve(import.meta.dirname, "../memory-tools/src/index.ts"),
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
			external: [/^@codemem\/(?!memory-tools$)/, /^node:/, /^hono/, /^better-sqlite3/],
		},
		outDir: "dist",
		sourcemap: true,
		emptyOutDir: true,
	},
	test: {
		name: "viewer-server",
		// Core from source starts semantic worker threads; see test-worker-v8-flags.ts.
		execArgv: testWorkerExecArgv(),
		globalSetup: ["../core/src/test-temp-root.ts"],
		setupFiles: ["../core/src/test-environment-isolation.ts"],
	},
});
