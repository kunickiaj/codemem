import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
	audienceRun,
	choose,
	deny,
	identity,
	recordRemoval,
	removePerson,
	revoke,
	setEnrollment,
	snapshot,
	team,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	type Editor,
	editorRun,
	refused,
	reviewed,
	storedEndings,
} from "./coordinator-space-audience-commit-test-harness.js";
import { type AudienceEdit, planSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	audienceBackend,
	denySpace,
	storeEntry,
	vetoSpace,
} from "./coordinator-space-audience-plan-test-harness.js";

type Device = Awaited<ReturnType<Editor["device"]>>;
type Entries = AudienceEdit["entries"];
type Run = (test: (editor: Editor) => Promise<void>) => Promise<void>;
type Mode = "person_all_devices" | "reviewed_allowlist";

const earlier = { keyFingerprint: "f".repeat(64), ownershipBindingId: "earlier" };

/** Everything that makes a Team refuse a device. */
const REFUSALS: [
	name: string,
	mode: Mode,
	refuse: (editor: Editor, teamId: string, device: Device) => Promise<unknown>,
][] = [
	...(["person_all_devices", "reviewed_allowlist"] as const).flatMap((mode): typeof REFUSALS => [
		["has a denial for", mode, ({ db, scope }, teamId, device) => deny(db, scope, teamId, device)],
		["is excluded by", mode, ({ db }, teamId, { entry }) => choose(db, teamId, entry, "excluded")],
		[
			"was excluded with an earlier key and owner by",
			mode,
			({ db }, teamId, { entry }) => choose(db, teamId, { ...entry, ...earlier }, "excluded"),
		],
	]),
	["was never reviewed for", "reviewed_allowlist", async () => {}],
];

/** What an edit says about a refused device that loses its access. */
function lossOf(refusal: string, { deviceId }: Device, teamId: string, naming: Entries) {
	const row = (entryKind: string, entryId: string, reason: string) => ({
		deviceId,
		entryKind,
		entryId,
		reason,
	});
	const byTeam = (reason: string) => [row("team", teamId, reason)];
	if (refusal.includes("excluded")) return byTeam("device_excluded");
	if (refusal.includes("reviewed")) return byTeam("device_not_reviewed");
	return naming
		.flatMap((entry) => {
			if (entry.kind === "team") return [row("team", entry.teamId, "device_refused")];
			if (entry.kind === "identity") return [row("identity", entry.identityId, "device_refused")];
			return entry.deviceId === deviceId ? [row("device", deviceId, "device_refused")] : [];
		})
		.sort((a, b) => (a.entryId < b.entryId ? -1 : 1));
}

/** Everything else that could admit the devices of this person. */
const OTHER_ENTRIES: [string, (editor: Editor, devices: Device[]) => Promise<Entries>][] = [
	["another Team", async (editor, [first]) => [team(await editor.team(first as Device))]],
	["the person", async (_editor, [first]) => [identity((first as Device).identityId)]],
	["the device itself", async (_editor, devices) => devices.map(({ entry }) => entry)],
];

/** A Team with one device it admits, and a member and a candidate that belong to the same person. */
async function seedTeam(editor: Editor, mode: Mode) {
	const { db, device } = editor;
	const teammate = await device("a", { membership: true });
	const { identityId } = teammate;
	const member = await device("b", { membership: true, identityId });
	const candidate = await device("c", { identityId });
	const teamId = await editor.team(teammate, mode);
	await choose(db, teamId, teammate.entry, "included");
	return { teammate, member, candidate, teamId, identityId };
}

async function preview({ db, scope }: Editor, entries: Entries, revision = 3) {
	const before = await snapshot(db);
	const { groupId, scopeId } = scope;
	const edit = { groupId, scopeId, revision, entries };
	const result = await planSpaceAudience(audienceBackend(db), edit);
	expect(await snapshot(db)).toEqual(before);
	return "plan" in result ? result.plan : result;
}

function registerEntries(run: Run) {
	describe.each(REFUSALS)("a device that %s the Team (%s)", (name, mode, refuse) => {
		it("isn't admitted by the Team", () =>
			run(async (editor) => {
				const { teammate, member, candidate, teamId } = await seedTeam(editor, mode);
				for (const target of [member, candidate]) await refuse(editor, teamId, target);
				const lists = {
					gains: [],
					loses: [member.deviceId],
					lostAccess: lossOf(name, member, teamId, [team(teamId)]),
					unchanged: [teammate.deviceId],
				};
				expect(await preview(editor, [team(teamId)])).toMatchObject(lists);
				expect(await editor.edit([team(teamId)])).toMatchObject(lists);
			}));

		it.each(OTHER_ENTRIES)("isn't admitted by %s while the Space names the Team", (_kind, other) =>
			run(async (editor) => {
				const { teammate, member, candidate, teamId } = await seedTeam(editor, mode);
				for (const target of [member, candidate]) await refuse(editor, teamId, target);
				const others = await other(editor, [teammate, member, candidate]);
				expect(await preview(editor, others)).toMatchObject({
					gains: [candidate.deviceId],
					unchanged: [teammate.deviceId, member.deviceId],
				});

				const lists = {
					gains: [],
					loses: [member.deviceId],
					lostAccess: lossOf(name, member, teamId, [...others, team(teamId)]),
					unchanged: [teammate.deviceId],
				};
				expect(await preview(editor, [...others, team(teamId)])).toMatchObject(lists);
				expect(await editor.edit([...others, team(teamId)])).toMatchObject(lists);
			}),
		);
	});
}

/** What refuses a device for good, whatever its Teams say about it. */
const PERMANENT: [name: string, refuse: (editor: Editor, target: Device) => Promise<unknown>][] = [
	["blocked by ID", ({ db }, target) => revoke(db, target, "device_id")],
	["blocked by key", ({ db }, target) => revoke(db, target, "ed25519_key")],
	["removed", ({ db }, target) => recordRemoval(db, target)],
	["denied for the Space", (editor, target) => denySpace(editor, target)],
	[
		"denied for the Space by an earlier recovery",
		async (editor, target) => vetoSpace(editor, await editor.team(target), target),
	],
	[
		"denied for a Team",
		async (editor, target) => {
			const teamId = await editor.team(target);
			await deny(editor.db, editor.scope, teamId, target);
			return teamId;
		},
	],
];

/** A member that one Team excludes and another hasn't reviewed. Its own entry names it too. */
async function seedReasons(editor: Editor) {
	const { teammate, member, teamId } = await seedTeam(editor, "reviewed_allowlist");
	const other = await editor.team(teammate);
	await choose(editor.db, other, member.entry, "excluded");
	return { teammate, member, teamId, other, entries: [team(teamId), team(other), member.entry] };
}

function registerPermanentReasons(run: Run) {
	it.each(PERMANENT)(
		"stores no reason that an admin can undo for a device that is also %s",
		(name, refuse) =>
			run(async (editor) => {
				// One Team excludes the device, and another hasn't reviewed it.
				const { member, entries } = await seedReasons(editor);
				const refusing = await refuse(editor, member);
				const named = name === "denied for a Team" ? [team(refusing as string)] : [];
				expect(await editor.edit([...entries, ...named])).toMatchObject({
					loses: [member.deviceId],
				});
				const endings = await storedEndings(editor);
				const reasons = endings.flatMap(({ reasons }) => reasons as string[][]);
				expect(new Set(reasons.map(([, , reason]) => reason))).toEqual(new Set(["device_refused"]));
			}),
	);
}

function registerTakenOutTeam(run: Run) {
	it("stores the permanent reason when the edit itself denies the device by taking a Team out", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			// One Team excludes the device, another hasn't reviewed it, and the third denies it.
			const { teammate, member, entries } = await seedReasons(editor);
			const denying = await editor.team(teammate);
			await storeEntry(editor, team(denying));
			await deny(db, scope, denying, member);
			expect(await editor.edit(entries)).toMatchObject({
				loses: [member.deviceId],
				deniedForGood: [member.deviceId],
			});
			const [ending] = await storedEndings(editor);
			const reasons = ending?.reasons as string[][];
			expect(reasons).toHaveLength(entries.length);
			expect(reasons.map(([, , reason]) => reason)).toEqual(reasons.map(() => "device_refused"));
		}));
}

function registerReasons(run: Run) {
	it("names only the Teams with the decisive reason", () =>
		run(async (editor) => {
			const { member, other, entries } = await seedReasons(editor);
			const { deviceId } = member;
			const result = await editor.edit(entries);
			expect(result).toMatchObject({
				lostAccess: [{ deviceId, entryKind: "team", entryId: other, reason: "device_excluded" }],
			});
			// The record says the same, for good.
			const { commitId } = result as { commitId: string };
			const reasons = [["team", other, "device_excluded"]];
			expect(await storedEndings(editor)).toEqual([
				{ deviceId, commitId, reasons, audienceRevision: 4 },
			]);
		}));

	it("stores the reasons of each device, with every entry that names a denied one", () =>
		run(async (editor) => {
			const { teammate, member, teamId, other, entries } = await seedReasons(editor);
			await deny(editor.db, editor.scope, other, member);
			await choose(editor.db, other, teammate.entry, "excluded");
			const result = await editor.edit(entries);
			expect(result).toMatchObject({ loses: [teammate.deviceId, member.deviceId] });
			const { commitId } = result as { commitId: string };
			const denied = [
				["device", member.deviceId],
				["team", teamId],
				["team", other],
			].map((entry) => [...entry, "device_refused"]);
			expect(await storedEndings(editor)).toMatchObject([
				{ deviceId: teammate.deviceId, commitId, reasons: [["team", other, "device_excluded"]] },
				{ deviceId: member.deviceId, commitId, reasons: denied },
			]);
		}));

	it("stops an edit when the reason for a loss has changed since the preview", () =>
		run(async (editor) => {
			const { member, other, entries } = await seedReasons(editor);
			const request = await reviewed(editor, entries);
			await deny(editor.db, editor.scope, other, member);
			expect(await preview(editor, entries)).toMatchObject({ loses: [member.deviceId] });
			expect(await commitSpaceAudience(editor.backend, request)).toEqual(
				refused("audience_plan_changed"),
			);
		}));
}

function registerReviews(run: Run) {
	it("admits a device once it is reviewed, and leaves nothing behind that refuses it", () =>
		run(async (editor) => {
			const { db, scope, edit } = editor;
			const { teammate, candidate, teamId } = await seedTeam(editor, "reviewed_allowlist");
			const entries = [team(teamId), candidate.entry];
			expect(await edit(entries)).toMatchObject({ gains: [], deniedForGood: [] });
			expect(await denials(editor)).toEqual([]);
			await choose(db, teamId, candidate.entry, "included");
			expect(await edit(entries)).toMatchObject({
				gains: [candidate.deviceId],
				unchanged: [teammate.deviceId],
			});
			await removePerson(db, scope.groupId, teamId, candidate.identityId);
			// Being removed from the Team doesn't end what the device's own entry gives.
			expect(await edit(entries)).toMatchObject({
				loses: [teammate.deviceId],
				unchanged: [candidate.deviceId],
			});
		}));

	it("still refuses the unreviewed device of a person who was removed from the Team", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const { member, candidate, teamId, identityId } = await seedTeam(
				editor,
				"reviewed_allowlist",
			);
			await removePerson(db, scope.groupId, teamId, identityId);
			const entries = [team(teamId), member.entry, candidate.entry];
			expect(await preview(editor, entries)).toMatchObject({ gains: [], unchanged: [] });
		}));

	it("doesn't doubt an included device whose records name different people", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const { candidate, teamId, identityId } = await seedTeam(editor, "reviewed_allowlist");
			const { identityId: other } = await editor.device("other");
			await choose(db, teamId, candidate.entry, "included");
			await removePerson(db, scope.groupId, teamId, identityId);
			await setEnrollment(db, candidate.deviceId, "identity_id = ?", other);
			expect(await preview(editor, [team(teamId), candidate.entry])).toMatchObject({
				gains: [candidate.deviceId],
			});
		}));

	it.each([
		["", false],
		[", even with a removal on record", true],
	])("refuses no device of a person who was never on the roster%s", (_name, removed) =>
		run(async (editor) => {
			const { db, scope } = editor;
			const { teamId } = await seedTeam(editor, "reviewed_allowlist");
			const outsider = await editor.device("outsider");
			if (removed) await removePerson(db, scope.groupId, teamId, outsider.identityId);
			expect(await preview(editor, [team(teamId), outsider.entry])).toMatchObject({
				gains: [outsider.deviceId],
			});
		}),
	);
}

function registerUnsure(run: Run) {
	it.each(["team_choice_changed", "ownership_unverified"] as const)(
		"stops instead of admitting a device it can't be sure about: %s",
		(problem) =>
			run(async (editor) => {
				const { db, scope, device } = editor;
				const { teammate, teamId, identityId } = await seedTeam(editor, "reviewed_allowlist");
				const target = await device("moved");
				if (problem === "team_choice_changed")
					await choose(db, teamId, { ...target.entry, ...earlier }, "included");
				else {
					await removePerson(db, scope.groupId, teamId, identityId);
					await setEnrollment(db, target.deviceId, "identity_id = ?", identityId);
				}
				expect(await preview(editor, [team(teamId), target.entry])).toEqual({
					kind: "refused",
					reason: "audience_evidence_incomplete",
					problem,
					subjectId: target.deviceId,
				});
				// The doubt is only about this device, so it stops nothing that leaves the device out.
				expect(await preview(editor, [team(teamId), teammate.entry])).toHaveProperty("digest");
			}),
	);
}

async function denials({ db, scope }: Editor) {
	const rows = (await db.query(
		`SELECT device_id, source, recorded_by_device_id FROM coordinator_space_device_denials
		 WHERE scope_id = ? ORDER BY device_id`,
		scope.scopeId,
	)) as { device_id: string; source: string; recorded_by_device_id: string }[];
	return rows.map((row) => [row.device_id, row.source, row.recorded_by_device_id]);
}

/** A Space that names a Team with a denial, an exclusion and an unreviewed device. */
async function seedNamedTeam(editor: Editor) {
	const { db, scope, device } = editor;
	const teammate = await device("a", { membership: true });
	const { identityId } = teammate;
	const [denied, excluded, unreviewed] = [
		await device("denied", { identityId }),
		await device("excluded", { identityId }),
		await device("unreviewed", { identityId }),
	];
	const teamId = await editor.team(teammate, "reviewed_allowlist");
	await choose(db, teamId, teammate.entry, "included");
	await choose(db, teamId, excluded.entry, "excluded");
	const gone = { ...denied, deviceId: `${scope.scopeId}-gone` };
	for (const target of [denied, gone]) await deny(db, scope, teamId, target);
	await storeEntry(editor, team(teamId));
	return { teammate, denied, gone, excluded, unreviewed, teamId, identityId };
}
type Named = Awaited<ReturnType<typeof seedNamedTeam>>;

/** Every edit that takes a Team out of a Space, and whether it adds the person's devices. */
const TAKE_OUT: [string, (editor: Editor, named: Named) => Promise<Entries>, adds: boolean][] = [
	["leaves the Team out", async (_editor, { teammate }) => [teammate.entry], false],
	["empties the audience", async () => [], false],
	[
		"puts another Team in its place",
		async (editor, { teammate }) => [team(await editor.team(teammate))],
		true,
	],
	["adds the person", async (_editor, { identityId }) => [identity(identityId)], true],
	[
		"adds the devices themselves",
		async (_editor, { teammate, denied, excluded, unreviewed }) =>
			[teammate, denied, excluded, unreviewed].map(({ entry }) => entry),
		true,
	],
];

function registerTakingOut(run: Run) {
	it.each(TAKE_OUT)(
		"denies the Space for good to the devices the Team denies when an edit %s",
		(_name, entriesOf, adds) =>
			run(async (editor) => {
				const { edit, admin } = editor;
				const named = await seedNamedTeam(editor);
				const { denied, gone, excluded, unreviewed, identityId } = named;
				const entries = await entriesOf(editor, named);
				const deniedForGood = [denied.deviceId, gone.deviceId].sort();
				// An admin can undo an exclusion or review a device, so neither becomes permanent.
				const gains = adds ? [excluded.deviceId, unreviewed.deviceId] : [];

				expect(await preview(editor, entries)).toMatchObject({ gains, deniedForGood });
				expect(await edit(entries)).toMatchObject({ gains, deniedForGood });

				expect(await denials(editor)).toEqual(
					deniedForGood.map((id) => [id, "team_taken_out", admin.deviceId]),
				);
				const everything = [identity(identityId), denied.entry, excluded.entry];
				const later = await edit(everything);
				expect(later).toMatchObject({ deniedForGood: [], withoutAccess: [denied.deviceId] });
				expect(await activeMembers(editor)).not.toContain(denied.deviceId);
			}),
	);

	it("writes no denial while the Space still names the Team", () =>
		run(async (editor) => {
			const { teammate, teamId } = await seedNamedTeam(editor);
			const other = await editor.team(teammate);
			for (const entries of [[team(teamId), team(other)], [team(teamId)]])
				expect(await editor.edit(entries)).toMatchObject({ deniedForGood: [] });
			expect(await denials(editor)).toEqual([]);
		}));

	it("writes one denial for a device that two Teams deny, and none that is already stored", () =>
		run(async (editor) => {
			const { db, scope, edit } = editor;
			const { teammate, denied, gone } = await seedNamedTeam(editor);
			const other = await editor.team(teammate);
			await deny(db, scope, other, denied);
			await storeEntry(editor, team(other));
			await denySpace(editor, gone);
			expect(await edit([])).toMatchObject({ deniedForGood: [denied.deviceId] });
			expect(await denials(editor)).toHaveLength(2);
		}));

	it("stores a denial for a device that something else refuses today", () =>
		run(async (editor) => {
			const { device, edit } = editor;
			const { teammate } = await seedNamedTeam(editor);
			const vetoed = await device("vetoed");
			const other = await editor.team(teammate);
			await vetoSpace(editor, other, vetoed);
			await storeEntry(editor, team(other));
			expect(await edit([])).toMatchObject({
				deniedForGood: expect.arrayContaining([vetoed.deviceId]),
			});
		}));
}

const activeMembers = async ({ db, scope }: Editor) =>
	(
		(await db.query(
			`SELECT device_id AS id FROM coordinator_scope_memberships
			 WHERE scope_id = ? AND status = 'active' ORDER BY id`,
			scope.scopeId,
		)) as { id: string }[]
	).map(({ id }) => id);

function registerTakingOutBroken(run: Run) {
	it("takes out a Team whose roster can't be read", () =>
		run(async (editor) => {
			const { denied, gone, teamId } = await seedNamedTeam(editor);
			await editor.db.query(
				"UPDATE coordinator_teams SET adopted_at = '' WHERE team_id = ?",
				teamId,
			);
			expect(await editor.edit([])).toMatchObject({
				kind: "committed",
				deniedForGood: [denied.deviceId, gone.deviceId].sort(),
			});
		}));

	it("doesn't take out a Team when it can't tell whom the Team refuses", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const { teamId, identityId } = await seedNamedTeam(editor);
			await db.query(
				`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
				 VALUES (?, ?, ?, '')`,
				scope.groupId,
				teamId,
				identityId,
			);
			expect(await preview(editor, [])).toEqual({
				kind: "refused",
				reason: "audience_evidence_incomplete",
				problem: "team_unavailable",
				subjectId: teamId,
			});
		}));
}

function registerTakingOutStale(run: Run) {
	it("writes nothing when a denial is added after the preview or during the commit", () =>
		run(async (editor) => {
			const { db, scope, device, backend } = editor;
			const { teamId } = await seedNamedTeam(editor);
			const [late, later] = [await device("late"), await device("later")];
			const stale = await reviewed(editor, []);
			await deny(db, scope, teamId, late);
			const before = await snapshot(db);
			expect(await commitSpaceAudience(backend, stale)).toEqual(refused("audience_plan_changed"));
			expect(await snapshot(db)).toEqual(before);

			const request = await reviewed(editor, []);
			const batch = async (statements: AuthLinkStatement[]) => {
				await deny(db, scope, teamId, later);
				return backend.batch(statements);
			};
			expect(await commitSpaceAudience({ ...backend, batch }, request)).toEqual(
				refused("audience_plan_changed"),
			);
			expect(await denials(editor)).toEqual([]);
		}));

	it("writes no denial when the edit's memberships can't be written", () =>
		run(async (editor) => {
			const { backend } = editor;
			const { teammate } = await seedNamedTeam(editor);
			const request = await reviewed(editor, []);
			const batch = (statements: AuthLinkStatement[]) =>
				backend.batch([...statements, { sql: "SELECT abs(-9223372036854775808)", values: [] }]);
			await expect(commitSpaceAudience({ ...backend, batch }, request)).rejects.toThrow();
			expect(await denials(editor)).toEqual([]);
			expect(await activeMembers(editor)).toEqual([teammate.deviceId]);
			expect(await commitSpaceAudience(backend, request)).toMatchObject({ kind: "committed" });
			expect(await denials(editor)).toHaveLength(2);
		}));
}

/** The rules that both stores share. */
export function registerTeamRefusalTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = editorRun(audienceRun(withFixture, 150_000));
	describe("entries", () => registerEntries(run));
	describe("reviews", () => {
		registerReviews(run);
		registerReasons(run);
		registerPermanentReasons(run);
		registerTakenOutTeam(run);
		registerUnsure(run);
	});
	describe("taking a Team out", () => {
		registerTakingOut(run);
		registerTakingOutBroken(run);
		registerTakingOutStale(run);
	});
}
