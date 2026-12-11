import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./schema-migrations.js", async (original) => ({
	...(await original<typeof import("./schema-migrations.js")>()),
	applySchemaMigrations: vi.fn(() => []),
}));

import { ensureAdditiveSchemaCompatibility } from "./db.js";
import { bootstrapSchema } from "./schema-bootstrap.js";
import { applySchemaMigrations } from "./schema-migrations.js";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
	vi.mocked(applySchemaMigrations).mockClear();
});
afterEach(() => db.close());

describe("when the numbered schema steps run", () => {
	it("runs them on a new store once its baseline schema is committed", () => {
		vi.mocked(applySchemaMigrations).mockImplementationOnce((store) => {
			// The baseline is in place and no transaction is open around the steps.
			expect(store.pragma("user_version", { simple: true })).toBeGreaterThan(0);
			expect(store.inTransaction).toBe(false);
			return [];
		});

		bootstrapSchema(db);

		expect(applySchemaMigrations).toHaveBeenCalledExactlyOnceWith(db);
	});

	it("runs them on an existing store after the baseline repair", () => {
		bootstrapSchema(db);
		vi.mocked(applySchemaMigrations).mockClear();

		ensureAdditiveSchemaCompatibility(db);

		expect(applySchemaMigrations).toHaveBeenCalledExactlyOnceWith(db);
	});

	it("fails the open when a step fails", () => {
		bootstrapSchema(db);
		vi.mocked(applySchemaMigrations).mockImplementationOnce(() => {
			throw new Error("step failed");
		});

		expect(() => ensureAdditiveSchemaCompatibility(db)).toThrow("step failed");
	});
});
