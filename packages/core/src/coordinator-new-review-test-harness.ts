import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
	choose,
	deny,
	identity,
	recordRemoval,
	removePerson,
	revoke,
	snapshot,
	team,
} from "./coordinator-audience-derivation-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { reviewed, storedEndings } from "./coordinator-space-audience-commit-test-harness.js";
import { readSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	audienceBackend,
	denySpace,
	storeEntry,
	vetoSpace,
} from "./coordinator-space-audience-plan-test-harness.js";
import { activeIn } from "./coordinator-team-member-removal-access-test-harness.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { commitTeamRoster } from "./coordinator-team-roster-commit.js";
import {
	type RosterEditor,
	reviewedRoster,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { choice, join, managedSpace, roster } from "./coordinator-team-roster-plan-test-harness.js";

type Device = RosterEditor["a"];
type Run = ReturnType<typeof rosterEditorRun>;

/**
 * A Space that names two Teams, which both take reviewed devices only and have the same person.
 * `a` is reviewed for both. `waiting` has its own entry and is reviewed for neither.
 */
async function twoTeams(editor: RosterEditor) {
	const { db, a, teamId } = editor;
	const { identityId } = a;
	const second = await editor.team(a, "reviewed_allowlist");
	const teams = [teamId, second] as const;
	await db.query(
		"UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist' WHERE team_id = ?",
		teamId,
	);
	for (const id of teams) await choose(db, id, a.entry, "included");
	const waiting = await editor.device("waiting", { membership: true, identityId });
	for (const entry of [team(second), waiting.entry]) await storeEntry(editor, entry);
	return { teams, waiting, entries: [...teams.map(team), waiting.entry] };
}

const mode = "reviewed_allowlist" as const;
const including = (editor: RosterEditor, ...devices: Device[]) =>
	roster([editor.a], {
		deviceMode: mode,
		deviceChoices: [editor.a, ...devices].map((device) => choice(device)),
	});

async function editTeam(editor: RosterEditor, teamId: string, contents: TeamRosterContents) {
	const result = await commitTeamRoster(
		editor.backend,
		await reviewedRoster({ ...editor, teamId }, contents),
	);
	if (result.kind !== "committed") throw new Error(JSON.stringify(result));
	return result.spaces;
}

const loss = ({ deviceId }: Device, teamId: string, reason = "device_not_reviewed") => ({
	deviceId,
	entryKind: "team",
	entryId: teamId,
	reason,
});

const readReviews = async ({ db, scope }: Pick<RosterEditor, "db" | "scope">) => {
	const before = await snapshot(db);
	const audience = await readSpaceAudience(audienceBackend(db), scope);
	expect(await snapshot(db)).toEqual(before);
	if (audience.kind === "refused") throw new Error(audience.reason);
	const { needsReview, reviewProblem } = audience;
	return { needsReview, reviewProblem };
};

function registerBothOrders(run: Run) {
	it.each([
		["first", 0, 1],
		["second", 1, 0],
	] as const)("keeps a device that the %s Team reviews before the other", (_name, one, other) =>
		run(async (editor) => {
			const { scope } = editor;
			const { teams, waiting, entries } = await twoTeams(editor);
			const { deviceId } = waiting;
			const waits = (...indexes: number[]) =>
				indexes.map((index) => ({ deviceId, teamId: teams[index] })).sort(byTeam);
			expect(await readReviews(editor)).toEqual({
				needsReview: waits(0, 1),
				reviewProblem: null,
			});

			const contents = including(editor, waiting);
			expect(await editTeam(editor, teams[one], contents)).toEqual([
				{
					scopeId: scope.scopeId,
					gains: [],
					loses: [],
					lostAccess: [],
					unchanged: [editor.a.deviceId, deviceId].sort(),
					staysRemoved: [],
					needsReview: waits(other),
					accountChanged: [],
				},
			]);
			expect(await readReviews(editor)).toMatchObject({ needsReview: waits(other) });
			expect(await editTeam(editor, teams[other], contents)).toMatchObject([
				{ loses: [], needsReview: [] },
			]);
			expect(await readReviews(editor)).toEqual({ needsReview: [], reviewProblem: null });

			// The review of the pair is done, so an edit of the Space keeps the device as well.
			const audience = await reviewed(editor, entries);
			expect(await commitSpaceAudience(editor.backend, audience)).toMatchObject({
				kind: "committed",
				loses: [],
			});
			expect(await activeIn(editor)).toEqual([editor.a.deviceId, deviceId].sort());
			expect(await storedEndings(editor)).toEqual([]);
		}),
	);
}
const byTeam = (a: { teamId?: string }, b: { teamId?: string }) =>
	(a.teamId ?? "") < (b.teamId ?? "") ? -1 : 1;

function registerSpaces(run: Run) {
	it("names the Teams that still have to review the device for each Space", () =>
		run(async (editor) => {
			const { teams, waiting } = await twoTeams(editor);
			const [one, two] = teams;
			const third = await editor.team(editor.a, mode);
			await choose(editor.db, third, editor.a.entry, "included");
			const only = await managedSpace(editor, "only", team(one), waiting.entry);
			const all = await managedSpace(editor, "z-all", ...[...teams, third].map(team));
			for (const space of [only, all]) await join(space, waiting);
			const { deviceId } = waiting;

			expect(await editTeam(editor, one, including(editor, waiting))).toMatchObject([
				{ needsReview: [{ deviceId, teamId: two }] },
				{ scopeId: only.scope.scopeId, loses: [], needsReview: [] },
				{
					scopeId: all.scope.scopeId,
					loses: [],
					needsReview: [two, third].sort().map((teamId) => ({ deviceId, teamId })),
				},
			]);
		}));
}

function registerOtherDevices(run: Run) {
	it("adds nothing, and keeps no other device", () =>
		run(async (editor) => {
			const { teams, waiting } = await twoTeams(editor);
			const { identityId } = waiting;
			const other = await editor.device("x-other", { membership: true, identityId });
			const candidate = await editor.device("x-candidate", { identityId });
			const ended = await editor.device("x-ended", { identityId });
			await join(editor, ended, "revoked");
			for (const { entry } of [other, candidate, ended]) await storeEntry(editor, entry);

			const contents = including(editor, waiting, candidate, ended);
			expect(await editTeam(editor, teams[0], contents)).toMatchObject([
				{
					gains: [],
					loses: [other.deviceId],
					lostAccess: teams.toSorted().map((teamId) => loss(other, teamId)),
					staysRemoved: [],
					needsReview: [{ deviceId: waiting.deviceId, teamId: teams[1] }],
				},
			]);
			expect(await activeIn(editor)).toEqual([editor.a.deviceId, waiting.deviceId].sort());
		}));
}

function registerOtherRosters(run: Run) {
	it.each<[string, (editor: RosterEditor, contents: TeamRosterContents) => TeamRosterContents]>([
		[
			"takes every device",
			(_editor, contents) => ({ ...contents, deviceMode: "person_all_devices" }),
		],
		[
			"excludes the device",
			(_editor, contents) => ({
				...contents,
				deviceChoices: contents.deviceChoices.map((item) => ({ ...item, decision: "excluded" })),
			}),
		],
		["doesn't name the device", (editor) => including(editor)],
	])("ends the access when the edited Team %s", (_name, change) =>
		run(async (editor) => {
			const { teams, waiting } = await twoTeams(editor);
			const contents = change(editor, including(editor, waiting));
			const [space] = await editTeam(editor, teams[0], contents);
			expect(space?.loses).toContain(waiting.deviceId);
			expect(space?.needsReview).toEqual([]);
			expect(await activeIn(editor)).not.toContain(waiting.deviceId);
		}),
	);

	it("ends the access when the device's person isn't on the edited Team's roster", () =>
		run(async (editor) => {
			const { b, db } = editor;
			const { waiting } = await twoTeams(editor);
			const unrelated = await editor.team(b, mode);
			await choose(db, unrelated, b.entry, "included");
			await storeEntry(editor, team(unrelated));
			const contents = roster([b], {
				deviceMode: mode,
				deviceChoices: [choice(b), choice(waiting)],
			});
			expect(await editTeam(editor, unrelated, contents)).toMatchObject([
				{ loses: [waiting.deviceId], needsReview: [] },
			]);
		}));
}

type Refuse = (editor: RosterEditor, other: string, waiting: Device) => Promise<unknown>;
const thirdTeam = async (
	editor: RosterEditor,
	deviceMode: typeof mode | "person_all_devices",
	person: Device,
) => {
	const teamId = await editor.team(person, deviceMode);
	await storeEntry(editor, team(teamId));
	return teamId;
};

/** Each refuses the device for another reason than a missing review. */
const REFUSALS: [string, reason: string, Refuse][] = [
	[
		"the other Team has a denial for it",
		"device_refused",
		({ db, scope }, other, waiting) => deny(db, scope, other, waiting),
	],
	[
		"the other Team excludes it",
		"device_excluded",
		({ db }, other, waiting) => choose(db, other, waiting.entry, "excluded"),
	],
	[
		"its person was removed from the other Team",
		"device_not_reviewed",
		({ db, scope }, other, { identityId }) => removePerson(db, scope.groupId, other, identityId),
	],
	[
		"a third Team that takes every device has a denial for it",
		"device_refused",
		async (editor, _other, waiting) =>
			deny(
				editor.db,
				editor.scope,
				await thirdTeam(editor, "person_all_devices", editor.a),
				waiting,
			),
	],
	[
		"a third Team that takes every device excludes it",
		"device_excluded",
		async (editor, _other, waiting) =>
			choose(
				editor.db,
				await thirdTeam(editor, "person_all_devices", editor.a),
				waiting.entry,
				"excluded",
			),
	],
	[
		"its person was removed from a third Team",
		"device_not_reviewed",
		async (editor, _other, waiting) =>
			removePerson(
				editor.db,
				editor.scope.groupId,
				await thirdTeam(editor, "person_all_devices", waiting),
				waiting.identityId,
			),
	],
	["it is blocked by ID", "device_refused", ({ db }, _other, w) => revoke(db, w, "device_id")],
	["its key is blocked", "device_refused", ({ db }, _other, w) => revoke(db, w, "ed25519_key")],
	["it was removed from the group", "device_refused", ({ db }, _other, w) => recordRemoval(db, w)],
	["the Space denies it", "device_refused", (editor, _other, w) => denySpace(editor, w)],
	[
		"the Space has a veto for it",
		"device_refused",
		(editor, other, w) => vetoSpace(editor, other, w),
	],
];

function registerRefusals(run: Run) {
	it.each(REFUSALS)("ends the access in this edit when %s", (_name, reason, refuse) =>
		run(async (editor) => {
			const { teams, waiting } = await twoTeams(editor);
			await refuse(editor, teams[1], waiting);

			const [space] = await editTeam(editor, teams[0], including(editor, waiting));

			expect(space).toMatchObject({ gains: [], needsReview: [] });
			expect(space?.loses).toContain(waiting.deviceId);
			const reasons = space?.lostAccess.filter(({ deviceId }) => deviceId === waiting.deviceId);
			expect(reasons?.length).toBeGreaterThan(0);
			expect(new Set(reasons?.map((item) => item.reason))).toEqual(new Set([reason]));
			expect(await activeIn(editor)).not.toContain(waiting.deviceId);
		}),
	);
}

function registerChangedReviews(run: Run) {
	it("counts a device that the Team excluded before as included for the first time", () =>
		run(async (editor) => {
			const { teams, waiting } = await twoTeams(editor);
			await choose(editor.db, teams[0], waiting.entry, "excluded");
			expect(await editTeam(editor, teams[0], including(editor, waiting))).toMatchObject([
				{ loses: [], needsReview: [{ deviceId: waiting.deviceId, teamId: teams[1] }] },
			]);
		}));

	it("needs a new preview when another Team's review has changed", () =>
		run(async (editor) => {
			const { teams, waiting } = await twoTeams(editor);
			const contents = including(editor, waiting);
			const previewed = await reviewedRoster({ ...editor, teamId: teams[0] }, contents);
			await editTeam(editor, teams[1], contents);
			expect(await commitTeamRoster(editor.backend, previewed)).toEqual({
				kind: "refused",
				reason: "audience_plan_changed",
			});
			expect(await activeIn(editor)).toContain(waiting.deviceId);
		}));
}

function registerLaterEdits(run: Run) {
	it.each(["audience", "same roster", "other roster"] as const)(
		"ends the access with the next edit that leaves the review out (%s)",
		(kind) =>
			run(async (editor) => {
				const { teams, waiting, entries } = await twoTeams(editor);
				const [one, two] = teams;
				const contents = including(editor, waiting);
				await editTeam(editor, one, contents);
				if (kind === "audience") {
					const audience = await reviewed(editor, entries);
					expect(await commitSpaceAudience(editor.backend, audience)).toMatchObject({
						loses: [waiting.deviceId],
						lostAccess: [loss(waiting, two)],
					});
				} else {
					const next =
						kind === "same roster"
							? editTeam(editor, one, contents)
							: editTeam(editor, two, including(editor));
					expect(await next).toMatchObject([
						{
							loses: [waiting.deviceId],
							lostAccess: [loss(waiting, two)],
							needsReview: [],
						},
					]);
				}
				expect(await storedEndings(editor)).toMatchObject([
					{ deviceId: waiting.deviceId, reasons: [["team", two, "device_not_reviewed"]] },
				]);
			}),
	);
}

function registerListing(run: Run) {
	it("lists only devices with a membership that a missing review would end", () =>
		run(async (editor) => {
			const { db, scope, a } = editor;
			const { teams, waiting } = await twoTeams(editor);
			const { identityId } = a;
			const [denied, candidate] = [
				await editor.device("x-denied", { membership: true, identityId }),
				await editor.device("x-candidate", { identityId }),
			];
			for (const { entry } of [denied, candidate]) await storeEntry(editor, entry);
			await deny(db, scope, teams[0], denied);
			const { deviceId } = waiting;
			const needsReview = teams.toSorted().map((teamId) => ({ deviceId, teamId }));
			expect(await readReviews(editor)).toEqual({ needsReview, reviewProblem: null });
		}));

	it("lists nothing, and says why, when the evidence is incomplete", () =>
		run(async (editor) => {
			const { waiting } = await twoTeams(editor);
			await storeEntry(editor, identity("unknown"));
			expect(await readReviews(editor)).toEqual({
				needsReview: null,
				reviewProblem: { problem: "identity_unknown", subjectId: "unknown" },
			});
			expect(await activeIn(editor)).toContain(waiting.deviceId);
		}));
}

/** The rules that both stores share. */
export function registerNewReviewTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 270_000);
	describe("one Team at a time", () => {
		registerBothOrders(run);
		registerSpaces(run);
		registerOtherDevices(run);
		registerOtherRosters(run);
		registerRefusals(run);
		registerChangedReviews(run);
		registerLaterEdits(run);
	});
	describe("the listing", () => registerListing(run));
}
