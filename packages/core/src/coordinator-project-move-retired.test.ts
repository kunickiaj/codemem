import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";

const BOUNDARY = `managed-project:${"a".repeat(64)}`;
const ADMIN = { "X-Codemem-Coordinator-Admin": "test-admin", "Content-Type": "application/json" };

it("answers the retired move routes with 404 and keeps a move the beta logged", async () => {
	const directory = mkdtempSync(join(tmpdir(), "project-move-retired-"));
	const databasePath = join(directory, "coordinator.sqlite");
	const { store, db } = setupStore("SQLite", { databasePath });
	const app = createBetterSqliteCoordinatorApp({
		dbPath: databasePath,
		runtime: { adminSecret: () => "test-admin", now: () => new Date().toISOString() },
	});
	try {
		await store.createGroup("g");
		db.prepare(`INSERT INTO coordinator_project_moves(boundary_scope_id, group_id, source_scope_id,
			committed_by_device_id, granted_devices_json, excluded_devices_json, created_at)
			VALUES (?, 'g', 'older', 'admin', '[]', '[]', '2026-11-29T12:00:00.000Z')`).run(BOUNDARY);
		const requests: [string, RequestInit][] = [
			[
				"/v1/admin/groups/g/project-moves",
				{
					method: "POST",
					headers: ADMIN,
					body: JSON.stringify({ source_scope_id: "older", boundary_scope_id: BOUNDARY }),
				},
			],
			["/v1/project-moves?group_id=g", {}],
			["/v1/project-inventory", { method: "PUT", body: JSON.stringify({ group_id: "g" }) }],
			["/v1/admin/groups/g/project-inventory", { headers: ADMIN }],
		];
		for (const [path, init] of requests)
			expect((await app.request(path, init)).status, path).toBe(404);
		expect(
			db.prepare("SELECT boundary_scope_id FROM coordinator_project_moves").pluck().all(),
		).toEqual([BOUNDARY]);
	} finally {
		await store.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
