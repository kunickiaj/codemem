import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { testWorkerExecArgv } from "./test-worker-v8-flags.ts";

export default defineConfig({
	build: {
		target: "node24",
		lib: {
			entry: {
				index: resolve(import.meta.dirname, "src/index.ts"),
				"feed-contract": resolve(import.meta.dirname, "src/feed-contract.ts"),
				"semantic-worker-entry": resolve(
					import.meta.dirname,
					"src/semantic/semantic-worker-entry.ts",
				),
				"vector-readahead-entry": resolve(
					import.meta.dirname,
					"src/semantic/vector-readahead-entry.ts",
				),
				"pack-worker-entry": resolve(import.meta.dirname, "src/pack-worker/pack-worker-entry.ts"),
				"project-inventory-worker-entry": resolve(
					import.meta.dirname,
					"src/project-inventory-worker-entry.ts",
				),
				"recipient-policy-contract": resolve(
					import.meta.dirname,
					"src/recipient-policy-contract.ts",
				),
				"internal/cloudflare-coordinator": resolve(
					import.meta.dirname,
					"src/internal/cloudflare-coordinator.ts",
				),
				"internal/relay-runtime": resolve(import.meta.dirname, "src/internal/relay-runtime.ts"),
				"internal/relay-host": resolve(import.meta.dirname, "src/internal/relay-host.ts"),
				"internal/space-placement": resolve(import.meta.dirname, "src/internal/space-placement.ts"),
			},
			formats: ["es"],
			fileName: (_format, entryName) => `${entryName}.js`,
		},
		rollupOptions: {
			// The executor resolves its worker beside its emitted module, including shared chunks.
			output: { chunkFileNames: "[name]-[hash].js" },
			external: [
				"@codemem/embeddings",
				"better-sqlite3",
				"ws",
				"sqlite-vec",
				"drizzle-orm",
				/^drizzle-orm\//,
				/^node:/,
			],
		},
		outDir: "dist",
		sourcemap: true,
		emptyOutDir: true,
	},
	test: {
		name: "core",
		// Core from source starts semantic worker threads; see test-worker-v8-flags.ts.
		execArgv: testWorkerExecArgv(),
		setupFiles: ["./src/test-environment-isolation.ts"],
	},
});
