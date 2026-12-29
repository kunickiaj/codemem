// Files that change how tests run rather than what they test. Vitest's import trace cannot
// see them, so pull request test selection runs every test when one of them changes.
//
// Include named configs such as vitest.node.config.ts as well as the default config files.
export const TEST_CONFIG_TRIGGERS = [
	// Root and package test configs.
	"**/vitest.config.*",
	"**/vitest.*.config.*",
	"**/vite.config.*",
	// Setup files the configs load, and modules they import.
	"**/test-environment-isolation.ts",
	"**/test-temp-root.ts",
	"**/test-schema-template.ts",
	"**/test-coordinator-schema-template.ts",
	"**/test-statement-cache.ts",
	"**/preact-frame-test-setup.ts",
	"**/.opencode/tests/setup.js",
	"**/ui-aliases.ts",
	"**/src/lib/account-dev-proxy.ts",
	"**/test-worker-v8-flags.ts",
	// The selection itself.
	"**/scripts/ci-changed-tests.mjs",
	"**/scripts/test-rerun-triggers.mjs",
	"**/scripts/balanced-sequencer.mjs",
];

// Repository files that shared Core test fixtures read at runtime: the Worker schema and
// migrations. A change to one runs every test, so reading one hides nothing from selection.
export const REPO_READ_TRIGGERS = ["**/schema.sql", "**/migrations/**"];

/** True when REPO_READ_TRIGGERS covers this path. A directory path ends in a slash. */
export function isRepoReadTrigger(path) {
	return /(?:^|\/)schema\.sql$/u.test(path) || /(?:^|\/)migrations\//u.test(path);
}
