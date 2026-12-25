import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { ensureAdditiveSchemaCompatibility } from "./db.js";
import { readDeviceSchema } from "./device-store-schema-test-fixture.js";
import { bootstrapSchema } from "./schema-bootstrap.js";

vi.unmock("./schema-bootstrap.js");
vi.mock("./schema-migrations.js", async (original) => ({
	...(await original<typeof import("./schema-migrations.js")>()),
	applySchemaMigrations: vi.fn(() => []),
	hasPendingExclusiveMigration: vi.fn(() => false),
}));

afterEach(() => vi.unstubAllEnvs());

it("pins the device store baseline before numbered migrations run", async () => {
	// The virtual vector table depends on its extension. Its contract is tested separately.
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const db = new Database(":memory:");
	try {
		bootstrapSchema(db);
		ensureAdditiveSchemaCompatibility(db);
		const catalog = [...readDeviceSchema(db)].map(([name, sql]) => `${name} ${sql}`).join("\n");

		await expect(
			catalog,
			"Use a numbered SCHEMA_MIGRATIONS step for new device schema changes.",
		).toMatchFileSnapshot("./fixtures/device-store-baseline.schema.snap");
	} finally {
		db.close();
	}
});
