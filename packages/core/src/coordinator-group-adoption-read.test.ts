import { describe, expect, it } from "vitest";
import {
	audienceRun,
	bindTeam,
	deny,
	recordRemoval,
	removePerson,
} from "./coordinator-audience-derivation-test-harness.js";
import { groupAdoptionOperations } from "./coordinator-group-adoption-read.js";
import {
	exportFor,
	registerGroupAdoptionReadTests,
} from "./coordinator-group-adoption-read-test-harness.js";
import { audienceBackend, denySpace } from "./coordinator-space-audience-plan-test-harness.js";
import {
	EVIDENCE_TABLES,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";

describe("SQLite group adoption preview", () => {
	registerGroupAdoptionReadTests(
		audienceRun((use) => withAudienceDatabase((fixture) => use(fixture)), 120_000),
	);

	it("reads the stored tables when temporary ones have the same names", () =>
		withAudienceDatabase((fixture, sqlite) =>
			audienceRun(
				(use) => use(fixture),
				121_000,
			)(async (context) => {
				const { db, scope, device } = context;
				const [a, b, c] = [
					await device("a", { membership: true }),
					await device("b", { membership: true }),
					await device("c", { membership: true }),
				];
				await bindTeam(db, scope.groupId, "team");
				await removePerson(db, scope.groupId, "team", a.identityId);
				await deny(db, scope, "team", a);
				await denySpace(context, b);
				await recordRemoval(db, c);
				const request = {
					groupId: scope.groupId,
					coordinatorId: scope.coordinatorId,
					exports: [exportFor(context)],
				};
				const backend = audienceBackend(db);
				const preview = () => groupAdoptionOperations(backend).preview(request);
				const expected = await preview();
				expect(expected).toMatchObject({ kind: "preview" });
				for (const table of EVIDENCE_TABLES) {
					sqlite.exec(`CREATE TEMP TABLE ${table} AS SELECT * FROM main.${table} WHERE 0`);
					expect(await preview(), table).toEqual(expected);
				}
			}),
		));
});
