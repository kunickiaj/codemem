import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	addSpace,
	audienceRun,
	bindTeam,
	choose,
	deny,
	identity,
	removePerson,
	revoke,
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { isSnapshotChanged } from "./coordinator-auth-read-set.js";
import {
	adoptSpace,
	audienceBackend,
	denySpace,
	manyRows,
	recordEdit,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";
import { AUDIENCE_LIMITS } from "./coordinator-space-audience-read.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import {
	planTeamRoster,
	readTeamRoster,
	type TeamRosterRefusal,
} from "./coordinator-team-roster-plan.js";

type Device = Awaited<ReturnType<AudienceContext["device"]>>;
type Run = (test: (context: RosterContext) => Promise<void>) => Promise<void>;

export interface RosterContext extends AudienceContext {
	/** On the Team, and a member of the Space. The Team's roster is at revision 1. */
	readonly a: Device;
	/** Known to the coordinator, and not on the Team. */
	readonly b: Device;
	/** Named by the audience of the context's Space. */
	readonly teamId: string;
}

const refused = (reason: TeamRosterRefusal["reason"], detail: object = {}) => ({
	kind: "refused",
	reason,
	...detail,
});
const incomplete = (problem: string, subjectId: string, detail: object = {}) =>
	refused("audience_evidence_incomplete", { problem, subjectId, ...detail });

export const roster = (
	people: readonly { identityId: string }[],
	change: Partial<TeamRosterContents> = {},
): TeamRosterContents => ({
	deviceMode: "person_all_devices",
	memberIdentityIds: people.map(({ identityId }) => identityId),
	deviceChoices: [],
	...change,
});

export const choice = (
	{ entry: { deviceId, ownershipBindingId, keyFingerprint } }: Device,
	decision: "included" | "excluded" = "included",
) => ({ deviceId, ownershipBindingId, keyFingerprint, decision });

/** Another Space of the group with an audience of its own. */
export async function managedSpace(context: AudienceContext, name: string, ...entries: Entry[]) {
	const { db, scope } = context;
	const scopeId = await addSpace(context, name);
	await db.query(
		"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 1)",
		scopeId,
		scope.coordinatorId,
		scope.groupId,
	);
	const inSpace = { ...context, scope: { ...scope, scopeId } };
	for (const entry of entries) await storeEntry(inSpace, entry);
	return inSpace;
}
type Entry = Parameters<typeof storeEntry>[1];

export const join = (
	{ db, scope }: AudienceContext,
	{ deviceId }: Pick<Device, "deviceId">,
	status = "active",
) =>
	db.query(
		`INSERT INTO coordinator_scope_memberships
		 (scope_id, device_id, status, membership_epoch, updated_at) VALUES (?, ?, ?, 9, 'then')`,
		scope.scopeId,
		deviceId,
		status,
	);

/** Plans an edit of revision 1, and checks that nothing was written. */
async function plan(
	{ db, scope, teamId }: RosterContext,
	contents: TeamRosterContents,
	change: object = {},
) {
	const before = await snapshot(db);
	const edit = { groupId: scope.groupId, teamId, revision: 1, contents, ...change };
	const result = await planTeamRoster(audienceBackend(db), edit);
	expect(await snapshot(db)).toEqual(before);
	return result;
}

async function planned(...args: Parameters<typeof plan>) {
	const result = await plan(...args);
	if (!("plan" in result)) throw new Error(`refused: ${JSON.stringify(result)}`);
	return result;
}

function registerReads(run: Run) {
	it("returns the roster, its Spaces, and the devices a choice can name", () =>
		run(async (context) => {
			const { db, scope, a, b, teamId } = context;
			await choose(db, teamId, b.entry, "excluded");
			await removePerson(db, scope.groupId, teamId, b.identityId);
			await turnOff(db, b);
			const second = await managedSpace(context, "a-second", team(teamId));
			await managedSpace(context, "other", identity(a.identityId));
			expect(await readTeamRoster(audienceBackend(db), { ...scope, teamId })).toEqual({
				kind: "roster",
				groupId: scope.groupId,
				teamId,
				coordinatorId: scope.coordinatorId,
				revision: 1,
				contents: roster([a], { deviceChoices: [choice(b, "excluded")] }),
				removedIdentityIds: [b.identityId],
				scopeIds: [scope.scopeId, second.scope.scopeId],
				devices: [a, b].map(({ deviceId, identityId, entry }) => ({
					deviceId,
					identityId,
					enabled: deviceId === a.deviceId ? 1 : 0,
					keyFingerprint: entry.keyFingerprint,
					ownershipBindingId: entry.ownershipBindingId,
				})),
			});
		}));

	it("tells a Team with no roster from an unknown one and one that can't be read", () =>
		run(async (context) => {
			const { db, scope, teamId } = context;
			const read = (id: string, groupId = scope.groupId) =>
				readTeamRoster(audienceBackend(db), { groupId, teamId: id });
			const bound = `${db.prefix}-bound`;
			await bindTeam(db, scope.groupId, bound);
			await bindTeam(db, scope.otherGroup, `${bound}-elsewhere`);
			expect(await read(bound)).toMatchObject({ revision: 0, contents: null, scopeIds: [] });
			for (const id of [`${bound}-elsewhere`, "missing"])
				expect(await read(id)).toEqual(refused("team_not_found"));
			expect(await read(" ")).toEqual(refused("roster_invalid"));
			expect(await read(teamId, scope.otherGroup)).toEqual(refused("group_not_adopted"));
			await db.query("UPDATE coordinator_teams SET adopted_at = '' WHERE team_id = ?", teamId);
			expect(await read(teamId)).toEqual(refused("audience_unavailable"));
			expect(await plan(context, roster([]), { revision: 0 })).toEqual(
				refused("audience_unavailable"),
			);
		}));
}

function registerPlans(run: Run) {
	it("lists what changes in every Space that names the Team, and in no other", () =>
		run(async (context) => {
			const { db, scope, device, a, b, teamId } = context;
			await removePerson(db, scope.groupId, teamId, a.identityId);
			const revoked = await device("revoked", { identityId: b.identityId });
			const otherMember = await device("other");
			const otherTeam = await context.team(otherMember);
			const second = await managedSpace(
				context,
				"a-second",
				team(teamId),
				team(otherTeam),
				identity(a.identityId),
			);
			await join(second, a);
			await join(second, revoked, "revoked");
			// A person can have the same ID as the Team.
			await managedSpace(context, "not-named", identity(b.identityId), identity(teamId));

			const { plan: result } = await planned(context, roster([b]));

			const none = {
				...{ gains: [], loses: [], lostAccess: [], unchanged: [], staysRemoved: [] },
				needsReview: [],
				accountChanged: [],
			};
			expect(result).toEqual({
				kind: "plan",
				groupId: scope.groupId,
				teamId,
				coordinatorId: scope.coordinatorId,
				revision: 1,
				contents: roster([a, b]),
				addedIdentityIds: [b.identityId],
				spaces: [
					{
						...none,
						scopeId: scope.scopeId,
						gains: [b.deviceId, revoked.deviceId],
						loses: [a.deviceId],
					},
					{
						...none,
						scopeId: second.scope.scopeId,
						gains: [b.deviceId, otherMember.deviceId],
						unchanged: [a.deviceId],
						staysRemoved: [revoked.deviceId],
					},
				],
				archivedScopeIds: [],
				needsUpgradeConfirmation: true,
				batchMs: expect.any(Number),
				digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
			});
		}));
}

function registerRosterFields(run: Run) {
	it("gives a roster to a Team that has none", () =>
		run(async (context) => {
			const { db, scope, a, b } = context;
			const teamId = `${db.prefix}-new`;
			await bindTeam(db, scope.groupId, teamId);
			const edit = { teamId, revision: 0 };
			expect((await planned(context, roster([a, b]), edit)).plan.spaces).toEqual([]);
			await storeEntry(context, team(teamId));
			expect((await planned(context, roster([a, b]), edit)).plan.spaces).toMatchObject([
				{ gains: [b.deviceId], loses: [], unchanged: [a.deviceId] },
			]);
		}));

	it("applies the device mode and the choices", () =>
		run(async (context) => {
			const { device, a, b } = context;
			const extra = await device("extra", { identityId: b.identityId });
			const spaces = async (change: Partial<TeamRosterContents>) =>
				(await planned(context, roster([a, b], change))).plan.spaces;
			const excluded = [choice(a, "excluded"), choice(extra, "excluded")];
			expect(await spaces({ deviceChoices: excluded })).toMatchObject([
				{ gains: [b.deviceId], loses: [a.deviceId] },
			]);
			expect(
				await spaces({ deviceMode: "reviewed_allowlist", deviceChoices: [choice(extra)] }),
			).toMatchObject([{ gains: [extra.deviceId], loses: [a.deviceId] }]);
		}));

	it("leaves an archived Space alone, and says so", () =>
		run(async (context) => {
			const { db, a, b, teamId } = context;
			const second = await managedSpace(context, "second", team(teamId));
			// Broken evidence in an archived Space doesn't stop the edit.
			await join(second, { deviceId: "not-enrolled" });
			await db.query(
				"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = ?",
				second.scope.scopeId,
			);
			const { plan: result } = await planned(context, roster([a, b]));
			expect(result.spaces).toHaveLength(1);
			expect(result.archivedScopeIds).toEqual([second.scope.scopeId]);
		}));
}

function registerRefusedDevices(run: Run) {
	it("gives no access to a refused device, and applies a Space's denial only there", () =>
		run(async (context) => {
			const { db, scope, device, a, b, teamId } = context;
			const { identityId } = b;
			const [blocked, off, denied] = [
				await device("blocked", { identityId }),
				await device("off", { identityId }),
				await device("denied", { identityId }),
			];
			await revoke(db, blocked, "device_id");
			await turnOff(db, off);
			await deny(db, scope, teamId, denied);
			const second = await managedSpace(context, "second", team(teamId));
			await denySpace(second, b);
			const { plan: result } = await planned(context, roster([a, b]));
			expect(result.spaces.map(({ gains }) => gains)).toEqual([[b.deviceId], [a.deviceId]]);
		}));

	it("accepts a choice that includes a blocked device or one that is off, and gives neither access", () =>
		run(async (context) => {
			const { db, device, b } = context;
			const { identityId } = b;
			const byId = await device("by-id", { identityId });
			const byKey = await device("by-key", { identityId });
			const off = await device("off", { identityId });
			await revoke(db, byId, "device_id");
			await revoke(db, byKey, "ed25519_key");
			await turnOff(db, off);
			const { plan: result } = await planned(
				context,
				roster([context.a, b], {
					deviceMode: "reviewed_allowlist",
					deviceChoices: [b, byId, byKey, off].map((item) => choice(item)),
				}),
			);
			expect(result.contents.deviceChoices).toHaveLength(4);
			expect(result.spaces.map(({ gains }) => gains)).toEqual([[b.deviceId]]);
		}));
}

function registerRosterRefusals(run: Run) {
	it("refuses an edit based on another revision", () =>
		run(async (context) => {
			const { db, scope, a } = context;
			const conflict = refused("roster_revision_conflict");
			for (const revision of [0, 2])
				expect(await plan(context, roster([a]), { revision })).toEqual(conflict);
			const teamId = `${db.prefix}-new`;
			await bindTeam(db, scope.groupId, teamId);
			expect(await plan(context, roster([a]), { teamId })).toEqual(conflict);
		}));

	it("refuses to add a person who was removed from the Team, or is unknown", () =>
		run(async (context) => {
			const { db, scope, a, b, teamId } = context;
			for (const { identityId } of [a, b])
				await removePerson(db, scope.groupId, teamId, identityId);
			expect(await plan(context, roster([a, b]))).toEqual(
				refused("member_removed", { subjectId: b.identityId }),
			);
			// Already on the roster, so the edit doesn't add this person. The Team still refuses them.
			expect((await planned(context, roster([a]))).plan.spaces).toMatchObject([
				{ loses: [a.deviceId] },
			]);
			expect(await plan(context, roster([a, { identityId: "unknown" }]))).toEqual(
				incomplete("identity_unknown", "unknown"),
			);
			await db.query("INSERT INTO coordinator_team_members VALUES (?, 'unknown')", teamId);
			expect(await plan(context, roster([a, { identityId: "unknown" }]))).toHaveProperty("plan");
		}));
}

function registerLeaving(run: Run) {
	it.each(["person_all_devices", "reviewed_allowlist"] as const)(
		"refuses to take someone off the roster while no removal is on record (%s)",
		(deviceMode) =>
			run(async (context) => {
				const { db, scope, a, b, teamId } = context;
				const notRemoved = refused("member_not_removed", { subjectId: a.identityId });
				for (const contents of [roster([], { deviceMode }), roster([b], { deviceMode })])
					expect(await plan(context, contents)).toEqual(notRemoved);
				await removePerson(db, scope.groupId, teamId, a.identityId);
				expect((await planned(context, roster([], { deviceMode }))).plan.contents).toMatchObject({
					memberIdentityIds: [a.identityId],
				});
			}),
	);

	it("names the people it adds, and nobody who was there already", () =>
		run(async (context) => {
			const { a, b } = context;
			const added = async (contents: TeamRosterContents) =>
				(await planned(context, contents)).plan.addedIdentityIds;
			expect(await added(roster([a, b]))).toEqual([b.identityId]);
			expect(await added(roster([a]))).toEqual([]);
		}));
}

function registerRemovedOnRoster(run: Run) {
	it("counts a removed person who stays on the roster towards its size", () =>
		run(async (context) => {
			const { db, scope, a, teamId } = context;
			const others = Array.from({ length: AUDIENCE_LIMITS.people }, (_item, index) => ({
				identityId: `other-${index}`,
			}));
			// As many people as fit, so this reaches the check of the people themselves.
			expect(await plan(context, roster([a, ...others.slice(1)]))).toMatchObject({
				problem: "identity_unknown",
			});
			await removePerson(db, scope.groupId, teamId, a.identityId);
			expect(await plan(context, roster(others))).toEqual(refused("audience_too_large"));
		}));
}

function registerChoiceRefusals(run: Run) {
	it("makes a new choice name the device as it is now, and keeps an unchanged one", () =>
		run(async (context) => {
			const { db, a, b, teamId } = context;
			const old = { ...choice(b, "excluded"), keyFingerprint: "f".repeat(64) };
			const withChoice = (item: TeamRosterContents["deviceChoices"][number]) =>
				roster([a], { deviceChoices: [item] });
			const changed = incomplete("device_changed", b.deviceId);
			expect(await plan(context, withChoice(old))).toEqual(changed);
			expect(
				await plan(context, withChoice({ ...choice(b), ownershipBindingId: "earlier" })),
			).toEqual(changed);
			expect(await plan(context, withChoice({ ...choice(b), deviceId: "missing" }))).toEqual(
				incomplete("device_not_enrolled", "missing"),
			);
			await choose(db, teamId, old, "excluded");
			expect(await plan(context, withChoice(old))).toHaveProperty("plan");
			expect(await plan(context, withChoice({ ...old, decision: "included" }))).toEqual(changed);
			// An old exclusion still refuses the device once the person joins.
			expect(
				await plan(context, {
					...withChoice(old),
					memberIdentityIds: [a, b].map(({ identityId }) => identityId),
				}),
			).toMatchObject({ plan: { spaces: [{ gains: [] }] } });
		}));

	it.each<[string, Parameters<AudienceContext["device"]>[1]]>([
		["ownership_unverified", { omitBinding: true }],
		["device_key_unverified", { keyIdOverride: "f".repeat(64) }],
	])("refuses a new choice about a device with evidence problem %s", (problem, options) =>
		run(async (context) => {
			const bad = await context.device("bad", options);
			const deviceChoices = [choice(context.a), choice(bad, "excluded")];
			expect(await plan(context, roster([context.a], { deviceChoices }))).toEqual(
				incomplete(problem, bad.deviceId),
			);
		}),
	);
}

function registerBrokenSpaces(run: Run) {
	it.each<[string, (second: AudienceContext) => Promise<unknown>, object]>([
		[
			"has a member that is not enrolled",
			(second) => join(second, { deviceId: "gone" }),
			incomplete("member_not_enrolled", "gone"),
		],
		[
			"names a Team that can't be read",
			(second) => storeEntry(second, team("missing")),
			incomplete("team_unavailable", "missing"),
		],
		[
			"names another coordinator",
			({ db, scope }) =>
				db.query(
					"UPDATE coordinator_managed_scopes SET coordinator_id = 'x' WHERE scope_id = ?",
					scope.scopeId,
				),
			refused("audience_unavailable"),
		],
		[
			"is recorded in another group",
			({ db, scope }) =>
				db.query(
					"UPDATE coordinator_managed_scopes SET group_id = ? WHERE scope_id = ?",
					scope.otherGroup,
					scope.scopeId,
				),
			refused("audience_unavailable"),
		],
	])("refuses the whole edit when one Space %s, and names the Space", (_name, breakIt, answer) =>
		run(async (context) => {
			const { a, b, teamId } = context;
			const second = await managedSpace(context, "second", team(teamId));
			await breakIt(second);
			expect(await plan(context, roster([a, b]))).toEqual({
				...answer,
				scopeId: second.scope.scopeId,
			});
		}),
	);
}

function registerInvalidEdits(run: Run) {
	const pin = {
		deviceId: "a",
		ownershipBindingId: "b",
		keyFingerprint: "a".repeat(64),
		decision: "included" as const,
	};
	const choices = (...changes: object[]) =>
		roster([], { deviceChoices: changes.map((change) => ({ ...pin, ...change })) });
	it.each<[string, TeamRosterContents, object?]>([
		["the same person twice", roster([{ identityId: "a" }, { identityId: "a" }])],
		["a blank person", roster([{ identityId: " " }])],
		["two choices about one device", choices({}, { decision: "excluded" })],
		["a blank device", choices({ deviceId: "" })],
		["a blank ownership record", choices({ ownershipBindingId: "" })],
		["a fingerprint in another form", choices({ keyFingerprint: "A".repeat(64) })],
		["an unknown decision", choices({ decision: "maybe" })],
		["an unknown device mode", roster([], { deviceMode: "x" as "reviewed_allowlist" })],
		["a negative revision", roster([]), { revision: -1 }],
		["a fractional revision", roster([]), { revision: 0.5 }],
		["the last revision", roster([]), { revision: Number.MAX_SAFE_INTEGER }],
		["a blank group", roster([]), { groupId: "" }],
		["a blank Team", roster([]), { teamId: " " }],
	])("refuses %s", (_name, contents, change) =>
		run(async (context) => {
			expect(await plan(context, contents, change)).toEqual(refused("roster_invalid"));
		}),
	);
}

function registerDigest(run: Run) {
	it("gives the same digest for the same plan, and another when any part differs", () =>
		run(async (context) => {
			const { db, device, a, b, teamId } = context;
			const digest = async (...args: [TeamRosterContents, object?]) =>
				(await planned(context, ...args)).plan.digest;
			const both = roster([a, b], { deviceChoices: [choice(a), choice(b, "excluded")] });
			const reversed = {
				...both,
				memberIdentityIds: both.memberIdentityIds.toReversed(),
				deviceChoices: both.deviceChoices.toReversed(),
			};
			expect(await digest(reversed)).toBe(await digest(both));

			const digests = [await digest(both), await digest(roster([a, b]))];
			// These rosters admit the same devices.
			const elsewhere = await device("elsewhere", { otherGroup: true });
			digests.push(await digest(roster([a])), await digest(roster([a, elsewhere])));
			const deviceChoices = [choice(a)];
			digests.push(await digest(roster([a], { deviceChoices })));
			digests.push(await digest(roster([a], { deviceChoices, deviceMode: "reviewed_allowlist" })));
			await db.query("UPDATE coordinator_teams SET revision = 2 WHERE team_id = ?", teamId);
			const again = async () => digests.push(await digest(roster([a]), { revision: 2 }));
			await again();
			await setMembership(db, a, "status = 'revoked'");
			await again();
			await turnOff(db, a);
			await again();
			const second = await managedSpace(context, "second", team(teamId));
			await again();
			await db.query(
				"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = ?",
				second.scope.scopeId,
			);
			await again();
			expect(new Set(digests).size).toBe(digests.length);
		}));
}

function registerConfirmation(run: Run) {
	it("asks for the confirmation until an edit in the group has added a device", () =>
		run(async (context) => {
			const { scope, a, b } = context;
			const asks = async (contents: TeamRosterContents) =>
				(await planned(context, contents)).plan.needsUpgradeConfirmation;
			expect(await asks(roster([a, b]))).toBe(true);
			expect(await asks(roster([a]))).toBe(false);
			await recordEdit(context, { id: `${scope.scopeId}-grant`, action: "grant" });
			expect(await asks(roster([a, b]))).toBe(false);
		}));
}

/** Adds Spaces whose audience names only the Team. */
async function manySpaces(
	{ db, scope }: AudienceContext,
	count: number,
	teamId: string,
	suffix = "",
) {
	const name = `${scope.scopeId}-many-${suffix}`;
	await db.query(
		`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
		  membership_epoch, created_at, updated_at)
		 ${manyRows(count)} SELECT ? || i, 'Space', 'team', ?, ?, 1, 'then', 'then' FROM n`,
		name,
		scope.groupId,
		scope.coordinatorId,
	);
	await db.query(
		`INSERT INTO coordinator_managed_scopes ${manyRows(count)} SELECT ? || i, ?, ?, 1 FROM n`,
		name,
		scope.coordinatorId,
		scope.groupId,
	);
	await db.query(
		`INSERT INTO coordinator_space_audience_entries
		 ${manyRows(count)} SELECT ? || i, 'team', ?, NULL, NULL FROM n`,
		name,
		teamId,
	);
}

function registerLimits(run: Run) {
	it("refuses a roster with too many people or choices", () =>
		run(async (context) => {
			const many = Array.from({ length: 501 }, (_, index) => ({ identityId: `person-${index}` }));
			const tooLarge = refused("audience_too_large");
			expect(await plan(context, roster(many))).toEqual(tooLarge);
			const choices = many.map(({ identityId }) => ({
				...choice(context.a),
				deviceId: identityId,
			}));
			expect(await plan(context, roster([], { deviceChoices: choices }))).toEqual(tooLarge);
		}));

	it("refuses an edit that changes too many Spaces, and says how many there are", () =>
		run(async (context) => {
			const { a, teamId } = context;
			await manySpaces(context, AUDIENCE_LIMITS.spaces - 1, teamId);
			const { plan: allowed } = await planned(context, roster([a]));
			expect(allowed.spaces).toHaveLength(AUDIENCE_LIMITS.spaces);
			await managedSpace(context, "one-more", team(teamId));
			expect(await plan(context, roster([a]))).toEqual(
				refused("audience_too_large", { spaces: AUDIENCE_LIMITS.spaces + 1 }),
			);
		}));

	it("refuses too many membership changes over all Spaces, and says how many there are", () =>
		run(async (context) => {
			const { device, a, b, teamId } = context;
			await manySpaces(context, 401, teamId);
			const people = [a, b];
			for (const name of ["c", "d", "e"]) people.push(await device(name));
			expect(await plan(context, roster(people))).toEqual(
				refused("audience_too_large", { spaces: 402, changes: 5 * 401 + 4 }),
			);
		}));

	it("refuses when the list of changes doesn't fit in one value", () =>
		run(async (context) => {
			const { device, a, teamId } = context;
			// Each of these characters takes 3 bytes.
			await manySpaces(context, 399, teamId, "長".repeat(200));
			for (const name of ["b", "c", "d"])
				await device(`${"長".repeat(230)}${name}`, { identityId: a.identityId });
			expect(await plan(context, roster([a]))).toEqual(
				refused("audience_too_large", { spaces: 400, changes: 4 * 399 + 3 }),
			);
		}));

	it("refuses when the Spaces name too many Teams", () =>
		run(async (context) => {
			const { a } = context;
			const others: string[] = [];
			for (let index = 0; index < AUDIENCE_LIMITS.teams; index++)
				others.push(await context.team(a));
			const [last, ...rest] = others.map(team);
			for (const entry of rest) await storeEntry(context, entry);
			expect(await plan(context, roster([a]))).toHaveProperty("plan");
			if (last) await storeEntry(context, last);
			expect(await plan(context, roster([a]))).toEqual(
				refused("audience_too_large", { spaces: 1 }),
			);
		}));
}

type Change = (
	context: RosterContext,
	other: { second: AudienceContext; archived: AudienceContext; otherTeam: string },
) => Promise<unknown>;
export const ROSTER_CHANGES: [string, Change][] = [
	["the roster", ({ db, teamId, b }) => choose(db, teamId, b.entry, "excluded")],
	[
		"the roster's revision",
		({ db, teamId }) =>
			db.query("UPDATE coordinator_teams SET revision = 2 WHERE team_id = ?", teamId),
	],
	[
		"a person's removal from the Team",
		({ db, scope, teamId, b }) => removePerson(db, scope.groupId, teamId, b.identityId),
	],
	["a membership in another Space", (_context, { second }) => join(second, { deviceId: "late" })],
	["another Space's denials", ({ b }, { second }) => denySpace(second, b)],
	["another Space's audience", (_context, { second }) => storeEntry(second, identity("late"))],
	[
		"another Team in another Space",
		({ db }, { otherTeam }) =>
			db.query("INSERT INTO coordinator_team_members VALUES (?, 'late')", otherTeam),
	],
	[
		"the Spaces that name the Team",
		(context) => managedSpace(context, "late", team(context.teamId)),
	],
	[
		"an archived Space",
		({ db }, { archived }) =>
			db.query(
				"UPDATE coordinator_scopes SET status = 'active' WHERE scope_id = ?",
				archived.scope.scopeId,
			),
	],
	["a device", ({ db, b }) => turnOff(db, b)],
	["a block", ({ db, b }) => revoke(db, b, "ed25519_key")],
	[
		"the group's first addition",
		(context) => recordEdit(context, { id: `${context.scope.scopeId}-late`, action: "grant" }),
	],
];

/** One more Space with another Team, and an archived one. */
export async function otherSpaces(context: RosterContext) {
	const { db, b, teamId } = context;
	const otherTeam = await context.team(b);
	const second = await managedSpace(context, "second", team(teamId), team(otherTeam));
	const archived = await managedSpace(context, "archived", team(teamId));
	await db.query(
		"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = ?",
		archived.scope.scopeId,
	);
	return { second, archived, otherTeam };
}

function registerGuards(run: Run) {
	it.each(ROSTER_CHANGES)("stops a write after a change to %s", (_name, change) =>
		run(async (context) => {
			const { db, a, b } = context;
			const other = await otherSpaces(context);
			const { guards } = await planned(context, roster([a, b]));
			const check = () => audienceBackend(db).readBatch([...guards]);
			await expect(check()).resolves.toHaveLength(guards.length);

			await change(context, other);

			await expect(check()).rejects.toSatisfy(isSnapshotChanged);
		}),
	);
}

/** One adopted group with a Space that names a Team. */
export function rosterRun(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
	firstKey: number,
): Run {
	const run = audienceRun(withFixture, firstKey);
	return (test) =>
		run(async (context) => {
			await adoptSpace(context);
			const a = await context.device("a", { membership: true });
			const b = await context.device("b");
			const teamId = await context.team(a);
			await storeEntry(context, team(teamId));
			await test({ ...context, a, b, teamId });
		});
}

/** The rules that both stores share. */
export function registerTeamRosterPlanTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterRun(withFixture, 100_000);
	describe("read", () => registerReads(run));
	describe("plan", () => {
		registerPlans(run);
		registerRosterFields(run);
		registerRefusedDevices(run);
		registerDigest(run);
		registerConfirmation(run);
	});
	describe("refusals", () => {
		registerRosterRefusals(run);
		registerLeaving(run);
		registerRemovedOnRoster(run);
		registerChoiceRefusals(run);
		registerBrokenSpaces(run);
		registerInvalidEdits(run);
	});
	describe("limits", () => registerLimits(run));
	describe("guards", () => registerGuards(run));
}
