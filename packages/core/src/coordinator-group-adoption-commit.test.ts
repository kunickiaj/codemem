import { describe, expect, it } from "vitest";
import { snapshot } from "./coordinator-audience-derivation-test-harness.js";
import { commitGroupAdoption } from "./coordinator-group-adoption-commit.js";
import {
	adopterRun,
	registerGroupAdoptionCommitTests,
} from "./coordinator-group-adoption-commit-test-harness.js";
import {
	exportedTeam,
	exportFor,
	seedMembers,
	seedTeam,
} from "./coordinator-group-adoption-read-test-harness.js";
import {
	EVIDENCE_TABLES,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";

const run = adopterRun((use) => withAudienceDatabase((fixture) => use(fixture)), 140_000);

describe("SQLite group adoption", () => {
	registerGroupAdoptionCommitTests(run);

	it.each([
		["coordinator_managed_scopes", "INSERT"],
		["coordinator_teams", "INSERT"],
		["coordinator_team_members", "INSERT"],
		["coordinator_team_device_choices", "INSERT"],
		["coordinator_team_recovery_denials", "INSERT"],
		["coordinator_scope_membership_effect_receipts", "INSERT"],
		["coordinator_scope_membership_audit_log", "INSERT"],
		["coordinator_scope_memberships", "UPDATE"],
	])("writes nothing when a trigger on %s skips an %s", (table, verb) =>
		run(async (adopter) => {
			const { db, backend, review } = adopter;
			const members = await seedMembers(adopter);
			const { teamId } = await seedTeam(adopter, members);
			const { kept, excluded } = members;
			const refusals = [{ deviceId: excluded.deviceId, reason: "excluded", teamId }] as const;
			const team = exportedTeam(teamId, {
				memberIdentityIds: [kept.identityId],
				choices: [{ deviceId: kept.deviceId, decision: "included" }],
				permanentRefusals: [
					{ deviceId: "old", keyFingerprint: "a".repeat(64), reason: "left_out_by_recovery" },
				],
			});
			const request = await review([exportFor(adopter, refusals, [team])]);
			await db.query(
				`CREATE TRIGGER skips BEFORE ${verb} ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
			);
			const before = await snapshot(db);
			const attempt = await commitGroupAdoption(backend, request).catch((error: unknown) => error);
			expect(attempt).not.toMatchObject({ kind: "committed" });
			expect(await snapshot(db)).toEqual(before);
			await db.query("DROP TRIGGER skips");
			expect(await commitGroupAdoption(backend, request)).toMatchObject({ kind: "committed" });
		}),
	);

	it("writes to the stored tables when temporary ones have the same names", () =>
		withAudienceDatabase((fixture, sqlite) =>
			adopterRun(
				(use) => use(fixture),
				150_000,
			)(async (adopter) => {
				const { scope, backend, review, device } = adopter;
				const a = await device("a", { membership: true });
				const request = await review([exportFor(adopter)]);
				for (const table of EVIDENCE_TABLES)
					sqlite.exec(`CREATE TEMP TABLE ${table} AS SELECT * FROM main.${table} WHERE 0`);
				expect(await commitGroupAdoption(backend, request)).toMatchObject({ kind: "committed" });
				const entries = sqlite
					.prepare("SELECT scope_id, subject_id FROM main.coordinator_space_audience_entries")
					.all();
				expect(entries).toEqual([{ scope_id: scope.scopeId, subject_id: a.deviceId }]);
			}),
		));
});
