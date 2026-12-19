import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import {
	PROJECT_SPACE_MIGRATION,
	PROJECT_SPACE_PRESENT_SQL,
	PROJECT_SPACE_SCHEMA_SQL,
} from "./coordinator-project-space-schema.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);

it("ships the same additive DDL in 0066 and in the fresh Worker schema", () => {
	const migration = readFileSync(new URL(`migrations/${PROJECT_SPACE_MIGRATION}`, worker), "utf8");
	expect(migration).toBe(PROJECT_SPACE_SCHEMA_SQL);
	const pristine = readFileSync(new URL("schema.sql", worker), "utf8");
	expect(pristine).toContain(`-- migration ${PROJECT_SPACE_MIGRATION}\n${migration}`);
	const statements = migration.trim().split(";").filter(Boolean);
	expect(statements).toHaveLength(5);
	for (const stmt of statements)
		expect(stmt.trim()).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS /u);
});

it("installs Project-to-Space storage when a SQLite coordinator opens", () => {
	const db = connectCoordinator(":memory:");
	try {
		expect(db.prepare(PROJECT_SPACE_PRESENT_SQL).get()).toEqual({ present: 1 });
	} finally {
		db.close();
	}
});

it("rejects records that a coordinator must never store", () => {
	const db = connectCoordinator(":memory:");
	try {
		const now = "2026-12-19T00:00:00Z";
		db.prepare(
			"INSERT INTO coordinator_scopes (scope_id, label, created_at, updated_at) VALUES ('space-a', 'A', ?, ?)",
		).run(now, now);
		const insert = db.prepare(
			`INSERT INTO coordinator_project_spaces
			 (group_id, project_name, scope_id, approved_remotes_json, revision, updated_at)
			 VALUES (?, ?, 'space-a', ?, ?, ?)`,
		);
		insert.run("group-a", "atlas-notes", '["example.test/team/atlas-notes"]', 1, now);
		expect(() => insert.run("group-a", "", "[]", 2, now)).toThrow(/CHECK/u);
		expect(() => insert.run("group-a", "garden-api", "{}", 2, now)).toThrow(/CHECK/u);
		expect(() => insert.run("group-a", "garden-api", "[]", 0, now)).toThrow(/CHECK/u);
		const change = db.prepare(
			`INSERT INTO coordinator_project_space_changes
			 (group_id, revision, effect_id, project_name, from_scope_id, to_scope_id,
			  approved_remotes_json, actor_type, created_at)
			 VALUES ('group-a', ?, ?, 'atlas-notes', ?, ?, '[]', ?, ?)`,
		);
		change.run(1, "effect-1", null, "space-a", "admin", now);
		expect(() => change.run(2, "effect-1", null, "space-a", "admin", now)).toThrow(/UNIQUE/u);
		expect(() => change.run(2, "effect-2", null, null, "admin", now)).toThrow(/CHECK/u);
		expect(() => change.run(2, "effect-2", null, "space-a", "device", now)).toThrow(/CHECK/u);
	} finally {
		db.close();
	}
});
