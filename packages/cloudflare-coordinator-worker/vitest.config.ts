import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { unstable_splitSqlQuery } from "wrangler";
import { TEST_CONFIG_TRIGGERS } from "../../scripts/test-rerun-triggers.mjs";

export default defineConfig(async () => {
	const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
	const freshSchemaQueries = unstable_splitSqlQuery(
		readFileSync(path.join(import.meta.dirname, "schema.sql"), "utf8"),
	);
	// A disposable relay service key generated per run. No key material is committed.
	const { privateKey: relayPrivateKey } = generateKeyPairSync("ed25519");
	const relayServiceKey = relayPrivateKey
		.export({ format: "der", type: "pkcs8" })
		.toString("base64");
	// Node derives the client-facing SSH public key independently of the Worker's WebCrypto import.
	const relayPublicWire = Buffer.concat([
		Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
		createPublicKey(relayPrivateKey).export({ format: "der", type: "spki" }).subarray(-32),
	]);

	return {
		resolve: {
			alias: {
				"@codemem/core/internal/cloudflare-coordinator": path.resolve(
					import.meta.dirname,
					"../core/src/internal/cloudflare-coordinator.ts",
				),
				"@codemem/core/internal/relay-host": path.resolve(
					import.meta.dirname,
					"../core/src/internal/relay-host.ts",
				),
				"@codemem/core": path.resolve(import.meta.dirname, "../core/src/index.ts"),
			},
			conditions: ["source"],
		},
		plugins: [
			cloudflareTest({
				wrangler: {
					configPath: path.resolve(import.meta.dirname, "wrangler.jsonc"),
				},
				// Test-only entry adds the quota Durable Object without changing production config.
				main: path.resolve(import.meta.dirname, "test/relay-quota-do-worker.ts"),
				miniflare: {
					d1Databases: {
						MANAGED_SCOPE_FRESH_DB: "test-managed-scope-fresh",
						MANAGED_SCOPE_UPGRADE_DB: "test-managed-scope-upgrade",
						MANAGED_DRAIN_FRESH_DB: "test-managed-drain-fresh",
						MANAGED_DRAIN_UPGRADE_DB: "test-managed-drain-upgrade",
						PROJECT_SPACE_FRESH_DB: "test-project-space-fresh",
						PROJECT_SPACE_UPGRADE_DB: "test-project-space-upgrade",
						PERSON_INVITATION_DB: "test-person-invitation",
						SPACE_AUDIENCE_FRESH_DB: "test-space-audience-fresh",
						SPACE_AUDIENCE_UPGRADE_DB: "test-space-audience-upgrade",
						TEAM_GATE_DB: "test-team-gate",
						TEAM_HISTORY_DB: "test-team-history",
						TEAM_ROSTER_FRESH_DB: "test-team-roster-fresh",
						TEAM_ROSTER_UPGRADE_DB: "test-team-roster-upgrade",
					},
					durableObjects: {
						RELAY_QUOTA_TEST: { className: "RelayQuotaTestObject", useSQLite: true },
						RELAY_REALM_TEST: { className: "RelayRealmTestObject", useSQLite: true },
						RELAY_REALM_PRODUCTION: { className: "RelayRealm", useSQLite: true },
						RELAY_REALM_LOOPBACK_TEST: { className: "RelayRealmLoopbackTestObject", useSQLite: true },
						RELAY_HEALTH_TEST: { className: "RelayHealthTestObject", useSQLite: true },
					},
					bindings: {
						CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET: "test-secret",
						// A disposable invitation token key generated per run, like the relay key.
						CODEMEM_INVITE_TOKEN_KEY: randomBytes(32).toString("hex"),
						TEST_MIGRATIONS: migrations,
						TEST_FRESH_SCHEMA_QUERIES: freshSchemaQueries,
						// Relay settings for the test realm object only. Production sets none of these.
						CODEMEM_RELAY_AUTHORITY_URL: "https://coordinator.example.test",
						CODEMEM_RELAY_GROUPS: JSON.stringify(["relay-test-group", "relay-other-group"]),
						CODEMEM_RELAY_SERVICE_KEY: relayServiceKey,
						RELAY_TEST_SERVICE_PUBLIC_KEY: `ssh-ed25519 ${relayPublicWire.toString("base64")}`,
					},
				},
			}),
		],
		test: {
			// Limit concurrent workerd instances on CI without changing test deadlines.
			maxWorkers: process.env.CI ? 2 : undefined,
			include: ["test/**/*.integration.test.ts"],
			setupFiles: ["./test/apply-migrations.ts"],
			// Migrations and Wrangler config load outside the import graph, so PR test
			// selection (`--changed`) runs everything when they change.
			forceRerunTriggers: [
				...configDefaults.forceRerunTriggers,
				...TEST_CONFIG_TRIGGERS,
				"**/pnpm-lock.yaml",
				"**/pnpm-workspace.yaml",
				"**/tsconfig*.json",
				"**/migrations/**",
				"**/schema.sql",
				"**/wrangler.jsonc",
				"**/test/apply-migrations.ts",
				"**/test/relay-quota-do-worker.ts",
				"**/test/relay-quota-do-object.ts",
				"**/test/relay-realm-do-object.ts",
				"**/test/relay-admission-test-entrypoint.ts",
				"**/test/relay-health-do-object.ts",
			],
		},
	};
});
