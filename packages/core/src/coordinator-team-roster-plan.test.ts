import { describe, expect, it } from "vitest";
import { identity } from "./coordinator-audience-derivation-test-harness.js";
import { audienceBackend, denySpace } from "./coordinator-space-audience-plan-test-harness.js";
import {
	EVIDENCE_TABLES,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";
import { planTeamRoster, readTeamRoster } from "./coordinator-team-roster-plan.js";
import {
	managedSpace,
	otherSpaces,
	registerTeamRosterPlanTests,
	roster,
	rosterRun,
} from "./coordinator-team-roster-plan-test-harness.js";

describe("SQLite Team roster plan", () => {
	registerTeamRosterPlanTests((use) => withAudienceDatabase((fixture) => use(fixture)));

	it("reads the stored tables when temporary ones have the same names", () =>
		withAudienceDatabase((fixture, sqlite) =>
			rosterRun(
				(use) => use(fixture),
				110_000,
			)(async (context) => {
				const { db, scope, a, b, teamId } = context;
				const { second } = await otherSpaces(context);
				await denySpace(second, a);
				await managedSpace(context, "not-named", identity(b.identityId));
				const target = { groupId: scope.groupId, teamId };
				const preview = async () => {
					const edit = { ...target, revision: 1, contents: roster([a, b]) };
					const result = await planTeamRoster(audienceBackend(db), edit);
					return "plan" in result ? { ...result.plan, batchMs: 0 } : result;
				};
				const [plan, view] = [await preview(), await readTeamRoster(audienceBackend(db), target)];
				expect(plan).toMatchObject({ kind: "plan" });
				for (const table of EVIDENCE_TABLES) {
					sqlite.exec(`CREATE TEMP TABLE ${table} AS SELECT * FROM main.${table} WHERE 0`);
					expect(await preview(), table).toEqual(plan);
					expect(await readTeamRoster(audienceBackend(db), target), table).toEqual(view);
				}
			}),
		));
});
