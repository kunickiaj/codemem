import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { TEAM_READMISSION_GATE_MIGRATION } from "../../core/src/coordinator-team-member-removals.js";
import { checkTeamReadmissionGate } from "../../core/src/coordinator-team-readmission-gate-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("replaces only the delete guard in native D1, through the migration runner", async () => {
	const { TEAM_GATE_DB: db, TEST_MIGRATIONS } = env;
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < TEAM_READMISSION_GATE_MIGRATION),
	);
	const gate = TEST_MIGRATIONS.find(({ name }) => name === TEAM_READMISSION_GATE_MIGRATION);
	expect(gate).toBeDefined();
	await checkTeamReadmissionGate({
		store: new D1CoordinatorStore(db),
		query: async (sql) => (await db.prepare(sql).all<Record<string, unknown>>()).results,
		// An unrecorded name runs again, so each refusal leaves the next attempt to the runner.
		migrate: async (failLast) =>
			applyD1Migrations(db, [
				failLast
					? { name: "failing.sql", queries: [...(gate?.queries ?? []), "SELECT json('fail')"] }
					: (gate as NonNullable<typeof gate>),
			]),
	});
	const ledger = await db
		.prepare("SELECT name FROM d1_migrations WHERE name >= ? ORDER BY name")
		.bind(TEAM_READMISSION_GATE_MIGRATION)
		.all();
	expect(ledger.results).toEqual([{ name: TEAM_READMISSION_GATE_MIGRATION }]);
});
