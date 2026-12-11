import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
	assertWithinD1Limits,
	D1_MAX_BOUND_VALUES,
	D1_MAX_STATEMENT_BYTES,
	setupStore,
	sqliteD1,
} from "./coordinator-auth-store-test-fixtures.js";
import { COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_GROUPS } from "./coordinator-legacy-team-completion.js";

const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");
const values = (count: number) => Array.from({ length: count }, (_, index) => index);

describe("the D1 stand-in refuses what D1 refuses", () => {
	const db = new Database(":memory:");
	afterEach(() => db.exec("DROP TABLE IF EXISTS t"));

	it("runs a statement with the most bound values D1 allows", async () => {
		const statement = sqliteD1(db)
			.prepare(
				`SELECT COUNT(*) AS n FROM (SELECT 1 WHERE 1 IN (${placeholders(D1_MAX_BOUND_VALUES)}))`,
			)
			.bind(...values(D1_MAX_BOUND_VALUES));

		await expect(statement.first()).resolves.toEqual({ n: 1 });
	});

	it("refuses one bound value more, which SQLite alone accepts", () => {
		const count = D1_MAX_BOUND_VALUES + 1;
		const query = `SELECT 1 WHERE 1 IN (${placeholders(count)})`;

		expect(db.prepare(query).all(...values(count))).toHaveLength(1);
		expect(() =>
			sqliteD1(db)
				.prepare(query)
				.bind(...values(count)),
		).toThrow("D1 allows 100 bound values per statement; this one binds 101.");
	});

	it("refuses a statement longer than D1 allows, which SQLite alone accepts", () => {
		const query = `SELECT /* ${"x".repeat(D1_MAX_STATEMENT_BYTES)} */ 1 AS n`;

		expect(db.prepare(query).get()).toEqual({ n: 1 });
		expect(() => sqliteD1(db).prepare(query)).toThrow(/^D1 allows statements of 100000 bytes/);
	});

	it("measures a statement in bytes, as D1 does", () => {
		const atLimit = "é".repeat(D1_MAX_STATEMENT_BYTES / 2);

		expect(() => assertWithinD1Limits(atLimit)).not.toThrow();
		expect(() => assertWithinD1Limits(`${atLimit}e`)).toThrow(/this one has 100001\.$/);
	});
});

describe("D1 store statements whose bound values grow with the input", () => {
	it("lists Team completions for as many Teams as one request may name", async () => {
		const { store, db } = setupStore("D1");
		const groupIds = Array.from(
			{ length: COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_GROUPS },
			(_, index) => `group-${index}`,
		);

		try {
			// Two bound values per Team: the largest request uses every value D1 allows.
			expect(groupIds.length * 2).toBe(D1_MAX_BOUND_VALUES);
			await expect(store.listLegacyTeamCompletions(groupIds)).resolves.toEqual([]);
		} finally {
			db.close();
		}
	});
});
