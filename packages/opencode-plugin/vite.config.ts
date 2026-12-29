import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		name: "opencode-plugin",
		globalSetup: ["../core/src/test-temp-root.ts"],
		setupFiles: ["../core/src/test-environment-isolation.ts"],
	},
});
