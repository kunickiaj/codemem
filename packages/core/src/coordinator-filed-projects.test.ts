import { expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { readFiledProjectsOf } from "./coordinator-filed-projects.js";

const NOW = "2026-12-19T00:00:00Z";

it("reads only the Projects of the Spaces asked for, each list by name", async () => {
	const db = connectCoordinator(":memory:");
	const plans: unknown[] = [];
	const readBatch = async <T>(statements: AuthLinkStatement[]) =>
		statements.map(({ sql, values }) => {
			plans.push(...db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values));
			return db.prepare(sql).all(...values) as T[];
		});
	try {
		const space = db.prepare(
			"INSERT INTO coordinator_scopes (scope_id, label, created_at, updated_at) VALUES (?, 'A', ?, ?)",
		);
		for (const id of ["space-a", "space-b", "space-c"]) space.run(id, NOW, NOW);
		const project = db.prepare(
			`INSERT INTO coordinator_project_spaces
			 (group_id, project_name, scope_id, approved_remotes_json, revision, updated_at)
			 VALUES ('group-a', ?, ?, '[]', ?, ?)`,
		);
		project.run("garden-api", "space-a", 2, NOW);
		project.run("atlas-notes", "space-a", 1, NOW);
		project.run("billing", "space-b", 3, NOW);

		expect(await readFiledProjectsOf({ readBatch }, "group-a", ["space-a", "space-c"])).toEqual([
			{
				scopeId: "space-a",
				projects: [
					{ projectName: "atlas-notes", revision: 1 },
					{ projectName: "garden-api", revision: 2 },
				],
			},
			{ scopeId: "space-c", projects: [] },
		]);
		// Searching by group alone reads every Project of the group, once per Space.
		const searches = (plans as { detail: string }[])
			.map(({ detail }) => detail)
			.filter((detail) => detail.startsWith("SEARCH"));
		expect(searches).toHaveLength(2);
		for (const detail of searches)
			expect(detail).toContain("coordinator_project_spaces_by_scope (group_id=? AND scope_id=?)");
	} finally {
		db.close();
	}
});
