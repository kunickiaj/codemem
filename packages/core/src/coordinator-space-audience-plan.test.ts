import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	audienceRun,
	choose,
	recordRemoval,
	removePerson,
	revoke,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { planSpaceAudience, readSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	adoptSpace,
	audienceBackend,
	denySpace,
	registerSpaceAudiencePlanTests,
	storeEntry,
	vetoSpace,
} from "./coordinator-space-audience-plan-test-harness.js";
import { withAudienceDatabase } from "./coordinator-space-audience-sqlite-test-fixture.js";

const EVIDENCE_TABLES = [
	"groups",
	"enrolled_devices",
	"coordinator_scopes",
	"coordinator_scope_memberships",
	"coordinator_scope_membership_audit_log",
	"coordinator_device_ownership_bindings",
	"coordinator_device_removals",
	"coordinator_device_revocations",
	"coordinator_managed_scopes",
	"coordinator_preserved_scope_vetoes",
	"coordinator_team_recovery_denials",
	"coordinator_team_group_bindings",
	"coordinator_teams",
	"coordinator_team_members",
	"coordinator_team_device_choices",
	"coordinator_team_member_removals",
	"coordinator_space_audience_entries",
	"coordinator_space_device_denials",
	"coordinator_access_commits",
	"coordinator_group_access",
];

/** One Team whose devices are each refused for another reason, except the first. */
async function seedEveryRefusal(context: AudienceContext) {
	const { db, scope, device } = context;
	const gained = await device("gained");
	const { identityId } = gained;
	const refused = async (name: string) => device(name, { identityId });
	const teamId = await context.team(gained);
	await removePerson(db, scope.groupId, teamId, (await device("person")).identityId);
	await db.query(
		"INSERT INTO coordinator_team_members VALUES (?, ?)",
		teamId,
		`${db.prefix}-person-identity`,
	);
	await recordRemoval(db, await refused("removed"));
	await recordRemoval(db, await refused("removed-key"), { deviceId: "earlier" });
	await revoke(db, await refused("blocked"), "device_id");
	await revoke(db, await refused("blocked-key"), "ed25519_key");
	await denySpace(context, await refused("denied"));
	await vetoSpace(context, teamId, await refused("vetoed"));
	await choose(db, teamId, (await refused("excluded")).entry, "excluded");
	const member = await device("member", { membership: true });
	const lost = await device("lost", { membership: true });
	await storeEntry(context, member.entry);
	return {
		entries: [{ kind: "team" as const, teamId }, member.entry],
		expected: {
			gains: [gained.deviceId],
			loses: [lost.deviceId],
			unchanged: [member.deviceId],
			staysRemoved: [],
		},
	};
}

describe("SQLite Space audience", () => {
	registerSpaceAudiencePlanTests((use) => withAudienceDatabase((fixture) => use(fixture)));

	it.each([
		["the audience tables are missing", "DROP TABLE coordinator_space_device_denials"],
		["a trigger is missing", "DROP TRIGGER coordinator_access_commit_no_delete"],
		[
			"a temporary trigger is on an audience table",
			`CREATE TEMP TRIGGER quiet BEFORE INSERT ON main.coordinator_space_audience_entries
			 BEGIN SELECT RAISE(IGNORE); END`,
		],
		[
			"a trigger names the revision's table in other letters",
			`CREATE TRIGGER quiet BEFORE UPDATE ON Coordinator_Managed_Scopes
			 BEGIN SELECT RAISE(IGNORE); END`,
		],
		[
			"a temporary trigger is on the revision's table",
			`CREATE TEMP TRIGGER quiet BEFORE UPDATE ON main.coordinator_managed_scopes
			 BEGIN SELECT RAISE(IGNORE); END`,
		],
	])("is unavailable when %s", (_name, sql) =>
		withAudienceDatabase(async (fixture, db) => {
			db.prepare("INSERT INTO groups (group_id, created_at) VALUES ('group', 'then')").run();
			await closeGroup((text, ...values) => fixture.query(text, ...values), "group", "adopted");
			const read = () =>
				readSpaceAudience(
					audienceBackend(fixture),
					{ groupId: "group", scopeId: "space" },
					{ checkTemp: true },
				);
			expect(await read()).toEqual({ kind: "refused", reason: "space_not_found" });
			db.exec(sql);
			expect(await read()).toEqual({ kind: "refused", reason: "audience_unavailable" });
		}),
	);

	it("is unavailable when the tables change between its two reads", () =>
		withAudienceDatabase(async (fixture, db) => {
			db.exec(`INSERT INTO groups (group_id, created_at) VALUES ('group', 'then');
			 INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
			  membership_epoch, created_at, updated_at)
			  VALUES ('space', 'Space', 'team', 'group', 'coordinator', 1, 'then', 'then');
			 INSERT INTO coordinator_managed_scopes VALUES ('space', 'coordinator', 'group', 1)`);
			await closeGroup((text, ...values) => fixture.query(text, ...values), "group", "adopted");
			const backend = audienceBackend(fixture);
			let reads = 0;
			const readBatch = <T>(statements: AuthLinkStatement[]) => {
				if (++reads === 2) db.exec("DROP TRIGGER coordinator_access_commit_no_delete");
				return backend.readBatch<T>(statements);
			};
			const target = { groupId: "group", scopeId: "space" };
			expect(await readSpaceAudience(backend, target)).toMatchObject({ kind: "audience" });
			expect(await readSpaceAudience({ ...backend, readBatch }, target)).toEqual({
				kind: "refused",
				reason: "audience_unavailable",
			});
		}));

	it("reads the stored tables when temporary ones have the same names", () =>
		withAudienceDatabase((fixture, sqlite) =>
			audienceRun(
				(use) => use(fixture),
				95_000,
			)(async (context) => {
				const { db, scope } = context;
				await adoptSpace(context);
				const { entries, expected } = await seedEveryRefusal(context);
				const { groupId, scopeId } = scope;
				const preview = async () => {
					const edit = { groupId, scopeId, revision: 3, entries };
					const result = await planSpaceAudience(audienceBackend(db), edit);
					return "plan" in result ? result.plan : result;
				};
				expect(await preview()).toMatchObject(expected);
				for (const table of EVIDENCE_TABLES) {
					sqlite.exec(`CREATE TEMP TABLE ${table} AS SELECT * FROM main.${table} WHERE 0`);
					expect(await preview(), table).toMatchObject(expected);
				}
			}),
		));
});
