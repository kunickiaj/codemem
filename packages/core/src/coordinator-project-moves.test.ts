import { readdirSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
	PROJECT_MOVES_MIGRATION_NAME,
	PROJECT_MOVES_SCHEMA_SQL,
	PROJECT_MOVES_STORAGE_PRESENT_SQL,
	unassignedProjectIdentity,
} from "./coordinator-project-moves.js";
import { managedProjectScopeId } from "./managed-project-scope.js";

const normalize = (sql: string) => sql.replace(/\s+/gu, " ").trim();

it("keeps migration 0058 and the Worker schema aligned with the shared move SQL", () => {
	const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
	const migration = readdirSync(new URL("migrations/", worker)).find((name) =>
		name.startsWith("0058_"),
	);
	expect(migration).toBe(PROJECT_MOVES_MIGRATION_NAME);
	for (const name of ["schema.sql", `migrations/${migration}`])
		expect(normalize(readFileSync(new URL(name, worker), "utf8"))).toContain(
			normalize(PROJECT_MOVES_SCHEMA_SQL),
		);
});

describe("project move log storage", () => {
	const storage = () => {
		const db = new Database(":memory:");
		db.exec(PROJECT_MOVES_SCHEMA_SQL);
		db.prepare(`INSERT INTO coordinator_project_moves VALUES
			('managed-project:a', 'g1', 'source', 'admin', '[]', '[]', 't')`).run();
		return db;
	};

	it("reports itself present only with the table and both triggers", () => {
		const db = storage();
		expect(db.prepare(PROJECT_MOVES_STORAGE_PRESENT_SQL).pluck().get()).toBe(1);
		db.exec("DROP TRIGGER coordinator_project_move_no_update");
		expect(db.prepare(PROJECT_MOVES_STORAGE_PRESENT_SQL).pluck().get()).toBe(0);
	});

	it("never changes or deletes a logged move", () => {
		const db = storage();
		expect(() => db.prepare("UPDATE coordinator_project_moves SET group_id = 'g2'").run()).toThrow(
			"project_move_immutable",
		);
		expect(() => db.prepare("DELETE FROM coordinator_project_moves").run()).toThrow(
			"project_move_immutable",
		);
	});
});

it("gives each scope's Unassigned memories their own boundary", () => {
	const a = managedProjectScopeId("g1", unassignedProjectIdentity("team:g1:a"));
	expect(a).toMatch(/^managed-project:[0-9a-f]{64}$/u);
	expect(a).not.toBe(managedProjectScopeId("g1", unassignedProjectIdentity("team:g1:b")));
	expect(a).not.toBe(managedProjectScopeId("g2", unassignedProjectIdentity("team:g1:a")));
});
