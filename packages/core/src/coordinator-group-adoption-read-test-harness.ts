import { expect, it } from "vitest";
import type { ExportedRefusal, ExportedTeam, RefusalExport } from "./adoption-refusal-export.js";
import {
	type AudienceContext,
	type AudienceRun,
	addSpace,
	bindTeam,
	claimDevice,
	deny,
	recordRemoval,
	removePerson,
	revoke,
	setEnrollment,
	setMembership,
	snapshot,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { type AdoptionRequest, previewGroupAdoption } from "./coordinator-group-adoption-read.js";
import { audienceBackend, denySpace } from "./coordinator-space-audience-plan-test-harness.js";

type Context = AudienceContext;

export const exportFor = (
	{ scope, db }: Context,
	refusals: readonly ExportedRefusal[] = [],
	teams: readonly ExportedTeam[] = [],
): RefusalExport => ({
	version: 1,
	coordinatorId: scope.coordinatorId,
	groupId: scope.groupId,
	deviceId: `${db.prefix}-admin`,
	exportedAt: "2026-10-01T00:00:00.000Z",
	spaces: [{ scopeId: scope.scopeId, refusals }],
	teams,
});

export const exportedTeam = (
	teamId: string,
	changes: Partial<ExportedTeam> = {},
): ExportedTeam => ({
	teamId,
	state: "active",
	group: "this_group",
	deviceMode: "reviewed_allowlist",
	memberIdentityIds: [],
	removedIdentityIds: [],
	choices: [],
	permanentRefusals: [],
	...changes,
});

/** Previews the group, and checks that no table and no schema changed. */
async function preview(context: Context, change: Partial<AdoptionRequest> = {}) {
	const { groupId, coordinatorId } = context.scope;
	const before = await snapshot(context.db);
	const exports = [exportFor(context)];
	const result = await previewGroupAdoption(audienceBackend(context.db), {
		groupId,
		coordinatorId,
		exports,
		...change,
	});
	expect(await snapshot(context.db)).toEqual(before);
	return result;
}

async function planned(context: Context, change: Partial<AdoptionRequest> = {}) {
	const result = await preview(context, change);
	if (result.kind === "refused") throw new Error(result.reason);
	return result;
}

const refused = (reason: string, detail: object = {}) => ({ kind: "refused", reason, ...detail });

/** Six devices with a membership, of which the coordinator itself refuses all but two. */
export async function seedMembers(context: Context) {
	const { db, scope, device } = context;
	const kept = await device("a-kept", { membership: true });
	const excluded = await device("b-excluded", { membership: true });
	const denied = await device("c-denied", { membership: true });
	const blocked = await device("d-blocked", { membership: true });
	const old = await device("e-old", { membership: true });
	const goneId = `${db.prefix}-f-gone`;
	await device("g-without");
	await denySpace(context, denied);
	await revoke(db, blocked, "device_id");
	await setMembership(db, old, "membership_epoch = 1");
	await db.query(
		`INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
		 VALUES (?, ?, 2, 'then')`,
		scope.scopeId,
		goneId,
	);
	return { kept, excluded, denied, blocked, old, goneId };
}

/** A Team with a removed person and a denial on the coordinator, and an admin device's records. */
export async function seedTeam(context: Context, members: Awaited<ReturnType<typeof seedMembers>>) {
	const { db, scope } = context;
	const { kept, excluded, denied } = members;
	const teamId = `${db.prefix}-team`;
	await bindTeam(db, scope.groupId, teamId);
	await removePerson(db, scope.groupId, teamId, excluded.identityId);
	await deny(db, scope, teamId, denied);
	const refusal = { deviceId: excluded.deviceId, reason: "excluded", teamId } as const;
	const records = exportedTeam(teamId, {
		memberIdentityIds: [kept.identityId],
		choices: [{ deviceId: kept.deviceId, decision: "included" }],
		permanentRefusals: [
			{
				deviceId: denied.deviceId,
				keyFingerprint: denied.entry.keyFingerprint,
				reason: "left_out_by_setup",
			},
		],
	});
	return { teamId, exports: [exportFor(context, [refusal], [records])] };
}

function registerWholePlan(run: AudienceRun) {
	it("plans every device from what the coordinator and an admin device have", () =>
		run(async (context) => {
			const members = await seedMembers(context);
			const { kept, excluded, denied, blocked, old, goneId } = members;
			const { teamId, exports } = await seedTeam(context, members);

			const { plan, groupState } = await planned(context, { exports });

			expect(groupState).toBe("open");
			expect(plan.stops).toEqual([]);
			const ending = (deviceId: string, reason: string) => ({ deviceId, reason, teamIds: [] });
			expect(plan.spaces).toEqual([
				{
					scopeId: context.scope.scopeId,
					entries: [kept.entry],
					endings: [
						{ ...ending(excluded.deviceId, "excluded"), teamIds: [teamId] },
						ending(denied.deviceId, "refused_by_coordinator"),
						ending(blocked.deviceId, "refused_by_coordinator"),
						ending(old.deviceId, "membership_out_of_date"),
						ending(goneId, "not_enrolled"),
					],
					deniedForGood: [],
					waitingForReview: [],
				},
			]);
			const { kind: _device, ...choice } = kept.entry;
			expect(plan.teams).toMatchObject([
				{
					teamId,
					contents: {
						memberIdentityIds: [kept.identityId, excluded.identityId],
						deviceChoices: [{ ...choice, decision: "included" }],
					},
					// The coordinator has the denial already.
					deniedForGood: [],
				},
			]);
		}));
}

function registerPlans(run: AudienceRun) {
	it("covers every active Space of the group, whatever its coordinator ID, and counts the others", () =>
		run(async (context) => {
			const { db, scope, device } = context;
			await device("a", { membership: true });
			const [other, without, archived, elsewhere] = [
				await addSpace(context, "b-other"),
				await addSpace(context, "c-without"),
				await addSpace(context, "d-archived"),
				await addSpace(context, "e-elsewhere"),
			];
			const set = (scopeId: string, assignment: string) =>
				db.query(`UPDATE coordinator_scopes SET ${assignment} WHERE scope_id = ?`, scopeId);
			await set(other, "coordinator_id = 'another-coordinator'");
			await set(without, "coordinator_id = NULL");
			await set(archived, "status = 'archived'");
			await set(elsewhere, `group_id = '${scope.otherGroup}'`);

			const { plan } = await planned(context);

			const exportedByDeviceId = `${db.prefix}-admin`;
			expect(plan.spaces.map(({ scopeId }) => scopeId)).toEqual([scope.scopeId, other, without]);
			expect(plan.archivedSpaces).toBe(1);
			expect(plan.stops).toEqual([
				{
					kind: "spaces_not_checked",
					exportedByDeviceId,
					count: 2,
					scopeIds: [other, without],
				},
				{ kind: "space_of_other_coordinator", scopeId: other },
				{ kind: "space_without_coordinator", scopeId: without },
			]);
		}));

	it("still shows who has access when the coordinator has no ID", () =>
		run(async (context) => {
			const kept = await context.device("a", { membership: true });
			const { plan } = await planned(context, { coordinatorId: null });
			expect(plan.stops).toEqual([{ kind: "coordinator_without_id" }]);
			expect(plan.spaces[0]?.entries).toEqual([kept.entry]);
		}));

	it("stops when the coordinator has bound an exported Team to another group", () =>
		run(async (context) => {
			const { db, scope } = context;
			const teamId = `${db.prefix}-elsewhere`;
			await bindTeam(db, scope.otherGroup, teamId);
			const exports = [exportFor(context, [], [exportedTeam(teamId)])];
			const { plan } = await planned(context, { exports });
			expect(plan.stops).toEqual([{ kind: "team_in_conflict", teamId }]);
		}));
}

type Device = Awaited<ReturnType<Context["device"]>>;

export interface ChangeableGroup extends Context {
	readonly a: Device;
	readonly b: Device;
	readonly c: Device;
	/** Has no ownership record. */
	readonly without: Device;
	readonly teamId: string;
}

/** A group in which each of `GROUP_CHANGES` can happen. */
export async function changeableGroup(context: Context): Promise<ChangeableGroup> {
	const { db, scope, device } = context;
	const a = await device("a", { membership: true });
	const b = await device("b", { membership: true });
	const c = await device("c", { membership: true });
	const without = await device("without", { omitBinding: true });
	const teamId = `${db.prefix}-team`;
	await bindTeam(db, scope.groupId, teamId);
	await addSpace(context, "other");
	return { ...context, a, b, c, without, teamId };
}

const setSpace = ({ db, scope }: Context, assignment: string, scopeId = scope.scopeId) =>
	db.query(`UPDATE coordinator_scopes SET ${assignment} WHERE scope_id = ?`, scopeId);

/** Everything that an adoption is worked out from. Each one has to change the digest. */
export const GROUP_CHANGES: readonly [
	change: string,
	apply: (group: ChangeableGroup) => Promise<unknown>,
][] = [
	["a device is turned off", ({ db, a }) => turnOff(db, a)],
	[
		"an enrollment names another person",
		({ db, a }) => setEnrollment(db, a.deviceId, "identity_id = 'x'"),
	],
	["a membership's epoch", ({ db, a }) => setMembership(db, a, "membership_epoch = 3")],
	["the hash of a Space's manifest", (group) => setSpace(group, "manifest_hash = 'hash'")],
	[
		"the hash of a membership's manifest",
		({ db, b }) => setMembership(db, b, "manifest_hash = 'hash'"),
	],
	["a membership ends", ({ db, a }) => setMembership(db, a, "status = 'revoked'")],
	[
		"a new membership",
		({ db, scope, without }) =>
			db.query(
				`INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
				 VALUES (?, ?, 2, 'then')`,
				scope.scopeId,
				without.deviceId,
			),
	],
	["a Space's epoch", (group) => setSpace(group, "membership_epoch = 3")],
	["a Space's coordinator", (group) => setSpace(group, "coordinator_id = NULL")],
	["a new Space", (group) => addSpace(group, "new")],
	[
		"the epoch of a Space without members",
		(group) => setSpace(group, "membership_epoch = 40", `${group.scope.scopeId}-other`),
	],
	[
		"a Space is archived",
		(group) => setSpace(group, "status = 'archived'", `${group.scope.scopeId}-other`),
	],
	["a new device", ({ device }) => device("new")],
	["an ownership record", (group) => claimDevice(group, group.without)],
	["a block of a device ID", ({ db, a }) => revoke(db, a, "device_id")],
	["a block of a key", ({ db, b }) => revoke(db, b, "ed25519_key")],
	["a removal", ({ db, c }) => recordRemoval(db, c)],
	["a denial for the Space", (group) => denySpace(group, group.c)],
	["a Team's group", ({ db, scope, teamId }) => bindTeam(db, scope.groupId, `${teamId}-new`)],
	[
		"a person's removal",
		({ db, scope, teamId, a }) => removePerson(db, scope.groupId, teamId, a.identityId),
	],
	["a denial for the Team", ({ db, scope, teamId, c }) => deny(db, scope, teamId, c)],
	[
		"a removal from a Team that isn't connected to the group",
		({ db, scope, teamId, b }) =>
			removePerson(db, scope.groupId, `${teamId}-unconnected`, b.identityId),
	],
];

function registerDigest(run: AudienceRun) {
	it("gives another digest after each change to what it read", () =>
		run(async (context) => {
			const group = await changeableGroup(context);
			const digest = async () => (await planned(context)).plan.digest;
			const seen = new Set([await digest()]);
			expect(seen).toContain(await digest());
			for (const [change, apply] of GROUP_CHANGES) {
				await apply(group);
				const next = await digest();
				expect(seen, change).not.toContain(next);
				seen.add(next);
			}
		}));
}

async function damageRoster({ db, team, device }: Context, assignment: string) {
	const teamId = await team(await device("a"));
	await db.query(`UPDATE coordinator_teams SET ${assignment} WHERE team_id = ?`, teamId);
}

function registerRefusals(run: AudienceRun) {
	it.each<[what: string, reason: string, change: (context: Context) => Promise<unknown>]>([
		[
			"a Space that already has an audience",
			"group_partly_managed",
			({ db, scope }) =>
				db.query(
					"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 1)",
					scope.scopeId,
					scope.coordinatorId,
					scope.groupId,
				),
		],
		[
			"a Team that already has a roster",
			"group_partly_managed",
			async ({ team, device }) => team(await device("a")),
		],
		[
			"a Team whose roster can't be read",
			"group_partly_managed",
			(context) => damageRoster(context, "adopted_at = 'unreadable'"),
		],
		[
			"a Team whose roster was never finished",
			"group_partly_managed",
			(context) => damageRoster(context, "revision = 0"),
		],
		[
			"more memberships than one value can hold",
			"adoption_too_large",
			({ db, scope }) =>
				db.query(
					`INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
					 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9000)
					 SELECT ?, 'device-' || i, 2, 'then' FROM n`,
					scope.scopeId,
				),
		],
	])("refuses a group with %s", (_what, reason, change) =>
		run(async (context) => {
			await change(context);
			expect(await preview(context)).toEqual(refused(reason));
		}),
	);
}

function registerManyRemovals(run: AudienceRun) {
	it("previews a group with more removals than one value can hold", () =>
		run(async (context) => {
			const { db, scope } = context;
			await db.query(
				`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
				 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9000)
				 SELECT ?, 'unconnected', printf('person-%0200d', i), 'then' FROM n`,
				scope.groupId,
			);
			expect(await preview(context)).toMatchObject({ kind: "preview" });
		}));
}

function registerUnusableSpaces(run: AudienceRun) {
	it.each([
		["gets its members from somewhere else", "authority_type = 'local'"],
		["has a malformed record", "membership_epoch = -1"],
	])("names a Space that %s", (_what, assignment) =>
		run(async (context) => {
			const { db, scope } = context;
			await db.query(
				`UPDATE coordinator_scopes SET ${assignment} WHERE scope_id = ?`,
				scope.scopeId,
			);
			expect(await preview(context)).toEqual(refused("space_unusable", { scopeId: scope.scopeId }));
		}),
	);
}

export function registerGroupAdoptionReadTests(run: AudienceRun) {
	registerWholePlan(run);
	registerPlans(run);
	registerDigest(run);
	registerRefusals(run);
	registerUnusableSpaces(run);
	registerManyRemovals(run);
}
