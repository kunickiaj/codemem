import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import {
	SPACE_AUDIENCE_MIGRATION,
	SPACE_AUDIENCE_OBJECTS,
	SPACE_AUDIENCE_PRESENT_SQL,
	SPACE_AUDIENCE_SCHEMA_SQL,
	SPACE_AUDIENCE_TABLES,
} from "./coordinator-space-audience-schema.js";
import {
	checkSpaceAudienceRules,
	SEED_SPACES,
} from "./coordinator-space-audience-schema-test-harness.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);

it("ships the same additive DDL in 0067 and in the fresh Worker schema", () => {
	const migration = readFileSync(new URL(`migrations/${SPACE_AUDIENCE_MIGRATION}`, worker), "utf8");
	expect(migration).toBe(SPACE_AUDIENCE_SCHEMA_SQL);
	const pristine = readFileSync(new URL("schema.sql", worker), "utf8");
	expect(pristine).toContain(`-- migration ${SPACE_AUDIENCE_MIGRATION}\n${migration}`);
	const statements = migration.trim().split(/;\n\n/u);
	expect(statements).toHaveLength(SPACE_AUDIENCE_OBJECTS.length);
	for (const statement of statements)
		expect(statement).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX|TRIGGER) IF NOT EXISTS /u);
});

it("installs empty audience storage when a SQLite coordinator opens", () => {
	const db = connectCoordinator(":memory:");
	try {
		expect(db.prepare(SPACE_AUDIENCE_PRESENT_SQL).get()).toEqual({ present: 1 });
		for (const table of SPACE_AUDIENCE_TABLES)
			expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
	} finally {
		db.close();
	}
});

it("accepts and refuses the same audience rows as D1", async () => {
	const db = connectCoordinator(":memory:");
	try {
		for (const sql of SEED_SPACES) db.exec(sql);
		await checkSpaceAudienceRules(async (sql) => {
			const statement = db.prepare(sql);
			if (statement.reader) return statement.all();
			statement.run();
			return [];
		});
	} finally {
		db.close();
	}
});
