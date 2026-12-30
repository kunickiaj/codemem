import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	choose,
	identity,
	removePerson,
	revoke,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { refused, reviewed } from "./coordinator-space-audience-commit-test-harness.js";
import { denySpace } from "./coordinator-space-audience-plan-test-harness.js";
import { clock, endAgain, removeAndRejoin } from "./coordinator-space-returns-test-harness.js";
import { commitTeamRoster } from "./coordinator-team-roster-commit.js";
import {
	type RosterEditor,
	type RosterRun,
	racing,
	reviewedRoster,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { planTeamRoster } from "./coordinator-team-roster-plan.js";
import { choice, join, managedSpace, roster } from "./coordinator-team-roster-plan-test-harness.js";

type Device = Pick<RosterEditor["a"], "deviceId">;
const NOW = Date.UTC(2027, 0, 1);

async function membership({ db, scope }: AudienceContext, { deviceId }: Device) {
	const [row] = await db.query(
		`SELECT status, membership_epoch AS epoch FROM coordinator_scope_memberships
		 WHERE scope_id = ? AND device_id = ?`,
		scope.scopeId,
		deviceId,
	);
	return row;
}

const pair = ({ scope }: AudienceContext, { deviceId }: Device) => ({
	scopeId: scope.scopeId,
	deviceId,
});

/** The Team gives `a` two Spaces, and then an edit excludes the device. */
async function excluded(editor: RosterEditor) {
	const { a, teamId, edit } = editor;
	const second = await managedSpace(editor, "second", team(teamId));
	await join(second, a);
	const without = roster([a], { deviceChoices: [choice(a, "excluded")] });
	expect(await edit(without)).toMatchObject({
		spaces: [{ loses: [a.deviceId] }, { loses: [a.deviceId] }],
	});
	return { second, included: roster([a], { deviceChoices: [choice(a)] }) };
}

function registerReturns(run: RosterRun) {
	it("adds a device back to the one Space that the edit names, and not to another", () =>
		run(async (editor) => {
			clock(NOW);
			const { a, teamId, edit } = editor;
			const { second, included } = await excluded(editor);
			const back = {
				deviceId: a.deviceId,
				identityId: a.identityId,
				keyFingerprint: a.entry.keyFingerprint,
				recordedAs: "space_audience",
				reasons: [{ entryKind: "team", entryId: teamId, reason: "device_excluded" }],
			};

			const result = await edit(included, { returning: [pair(editor, a)] });

			expect(result).toMatchObject({
				kind: "committed",
				spaces: [
					{ gains: [a.deviceId], staysRemoved: [], returning: [back], canReturn: [] },
					{ gains: [], staysRemoved: [a.deviceId], returning: [], canReturn: [back] },
				],
			});
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: NOW + 1 });
			expect(await membership(second, a)).toEqual({ status: "revoked", epoch: 10 });

			// The other one can follow later, and the first Space stays as it is.
			expect(await edit(included, { returning: [pair(second, a)] })).toMatchObject({
				spaces: [{ unchanged: [a.deviceId] }, { gains: [a.deviceId] }],
			});
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: NOW + 1 });
			expect(await membership(second, a)).toEqual({ status: "active", epoch: NOW + 1 });
		}));

	it("adds nobody back who isn't named, next to a new device", () =>
		run(async (editor) => {
			const { a, b, edit } = editor;
			const { second } = await excluded(editor);
			// An older client gets the answer that it knows.
			const known = await edit(roster([a]));
			if (known.kind !== "committed") throw new Error(known.reason);
			for (const space of known.spaces) {
				expect(space).toMatchObject({ gains: [], staysRemoved: [a.deviceId] });
				for (const name of ["returning", "canReturn"]) expect(space).not.toHaveProperty(name);
			}
			const space = {
				...{ gains: [b.deviceId], staysRemoved: [a.deviceId], returning: [] },
				canReturn: [{ deviceId: a.deviceId }],
			};
			expect(await edit(roster([a, b]), { returning: [] })).toMatchObject({
				...{ kind: "committed", spaces: [space, space] },
			});
			expect(await membership(editor, a)).toEqual({ status: "revoked", epoch: 3 });
			for (const space of [editor, second])
				expect(await membership(space, b)).toMatchObject({ status: "active" });
		}));

	it("writes nothing while the coordinator's clock is far ahead", () =>
		run(async (editor) => {
			const { included } = await excluded(editor);
			clock(Date.UTC(2100, 0, 1));
			const before = await snapshot(editor.db);
			expect(await editor.edit(included, { returning: [pair(editor, editor.a)] })).toEqual(
				refused("coordinator_clock_wrong"),
			);
			expect(await snapshot(editor.db)).toEqual(before);
			// Another edit doesn't need the clock.
			expect(await editor.edit(included)).toMatchObject({ kind: "committed" });
		}));
}

type Change = (editor: RosterEditor) => Promise<unknown>;

/** Each of these keeps the device out, although the edit includes it. */
const STAYS_OUT: [string, Change][] = [
	["it's blocked", ({ db, a }) => revoke(db, a, "device_id")],
	["it's turned off", ({ db, a }) => turnOff(db, a)],
	["it was refused for this Space", (editor) => denySpace(editor, editor.a)],
	[
		"its person was removed from the Team",
		({ db, scope, teamId, a }) => removePerson(db, scope.groupId, teamId, a.identityId),
	],
];

function registerRefusals(run: RosterRun) {
	it.each(STAYS_OUT)("refuses to add a device back when %s", (_what, change) =>
		run(async (editor) => {
			await excluded(editor);
			await change(editor);
			const { db, scope, teamId, a, backend } = editor;
			const returning = [pair(editor, a)];
			const edit = {
				groupId: scope.groupId,
				teamId,
				revision: 2,
				contents: roster([a]),
				returning,
			};
			const before = await snapshot(db);
			expect(await planTeamRoster(backend, edit)).toEqual({
				...{ kind: "refused", reason: "device_not_returnable" },
				...{ scopeId: scope.scopeId, subjectId: a.deviceId },
			});
			expect(
				await commitTeamRoster(backend, {
					...(await reviewedRoster(editor, roster([a]))),
					returning,
				}),
			).toMatchObject({ kind: "refused" });
			expect(await snapshot(db)).toEqual(before);
		}),
	);
}

function registerWrongNames(run: RosterRun) {
	it("refuses a Space that doesn't name the Team, a device that never lost it, and a pair given twice", () =>
		run(async (editor) => {
			const { a, b, scope, teamId, backend } = editor;
			await excluded(editor);
			const other = await managedSpace(editor, "other", identity(a.identityId));
			await join(other, a, "revoked");
			const target = { groupId: scope.groupId, teamId, revision: 2, contents: roster([a, b]) };
			const plan = (...returning: ReturnType<typeof pair>[]) =>
				planTeamRoster(backend, { ...target, returning });
			for (const named of [pair(other, a), pair(editor, b)])
				expect(await plan(pair(editor, a), named)).toEqual({
					...{ kind: "refused", reason: "device_not_returnable" },
					...{ scopeId: named.scopeId, subjectId: named.deviceId },
				});
			for (const pairs of [
				[pair(editor, a), pair(editor, a)],
				[{ scopeId: "", deviceId: a.deviceId }],
				[{ scopeId: scope.scopeId, deviceId: "" }],
			])
				expect(await plan(...pairs)).toEqual(refused("roster_invalid"));
		}));

	it("needs every other Team of the Space to admit the device too", () =>
		run(async (editor) => {
			const { a, db } = editor;
			const { included } = await excluded(editor);
			const other = await editor.team(a);
			await db.query(
				"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
				editor.scope.scopeId,
				other,
			);
			await choose(db, other, a.entry, "excluded");
			const back = { returning: [pair(editor, a)] };
			expect(await editor.edit(included, back)).toMatchObject({ reason: "device_not_returnable" });
		}));
}

/** Saves the audience of the Space again, as another admin may. It changes nobody's access. */
async function editSpace(editor: RosterEditor, space: AudienceContext = editor) {
	const request = await reviewed({ ...editor, scope: space.scope }, [team(editor.teamId)]);
	expect(await commitSpaceAudience(editor.backend, request)).toMatchObject({
		kind: "committed",
		...{ gains: [], loses: [] },
	});
}

const CHANGES: [string, Change][] = [
	["the Space was edited", (editor) => editSpace(editor)],
	["another admin ended the access once more", ({ db, a }) => endAgain(db, a)],
	["the device was removed and has rejoined", ({ db, a }) => removeAndRejoin(db, a)],
	[
		"the Space comes from another source",
		({ db, scope }) =>
			db.query(
				"UPDATE coordinator_scopes SET manifest_hash = 'other' WHERE scope_id = ?",
				scope.scopeId,
			),
	],
];

function registerStale(run: RosterRun) {
	it.each(CHANGES)("writes nothing when %s between the preview and the save", (_what, change) =>
		run(async (editor) => {
			const { included } = await excluded(editor);
			const request = await reviewedRoster(editor, included, [pair(editor, editor.a)]);
			await change(editor);
			const before = await snapshot(editor.db);
			expect(await commitTeamRoster(editor.backend, request)).toEqual(
				refused("audience_plan_changed"),
			);
			expect(await snapshot(editor.db)).toEqual(before);
		}),
	);

	it.each(CHANGES)("writes nothing when %s right before the write", (_what, change) =>
		run(async (editor) => {
			const { included } = await excluded(editor);
			const request = await reviewedRoster(editor, included, [pair(editor, editor.a)]);
			const raced = racing(editor, () => change(editor));
			expect(await commitTeamRoster(raced, request)).toEqual(refused("audience_plan_changed"));
		}),
	);
}

function registerCompetingSaves(run: RosterRun) {
	it("saves when only a Space was edited that gets no device back", () =>
		run(async (editor) => {
			const { second, included } = await excluded(editor);
			const request = await reviewedRoster(editor, included, [pair(editor, editor.a)]);
			await editSpace(editor, second);
			expect(await commitTeamRoster(editor.backend, request)).toMatchObject({ kind: "committed" });
		}));

	it("writes only the pairs that the admin reviewed", () =>
		run(async (editor) => {
			const { second, included } = await excluded(editor);
			const [first, other] = [pair(editor, editor.a), pair(second, editor.a)];
			const request = await reviewedRoster(editor, included, [first]);
			const before = await snapshot(editor.db);
			for (const returning of [undefined, [], [other], [first, other]])
				expect(await commitTeamRoster(editor.backend, { ...request, returning })).toEqual(
					refused("audience_plan_changed"),
				);
			expect(await snapshot(editor.db)).toEqual(before);
		}));

	it.each(["the Team edit", "the Space edit"])(
		"adds a device back once when both edits do it, %s first",
		(first) =>
			run(async (editor) => {
				const { a, teamId, backend } = editor;
				const { included } = await excluded(editor);
				expect(await editor.edit(included)).toMatchObject({ kind: "committed" });
				const roster = await reviewedRoster(editor, included, [pair(editor, a)]);
				const audience = await reviewed(editor, [team(teamId)], [a.deviceId]);
				const saves = [
					(on = backend) => commitTeamRoster(on, roster),
					(on = backend) => commitSpaceAudience(on, audience),
				];
				const [winner, loser] = first === "the Team edit" ? saves : saves.reverse();
				const raced = racing(editor, async () => {
					expect(await winner?.()).toMatchObject({ kind: "committed" });
				});
				expect(await loser?.(raced)).toEqual(refused("audience_plan_changed"));
				expect(await membership(editor, a)).toMatchObject({ status: "active" });
			}),
	);
}

/** The rules that both stores share. */
export function registerTeamReturnTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 330_000);
	afterEach(() => vi.restoreAllMocks());
	describe("devices that an edit adds back", () => registerReturns(run));
	describe("devices that stay out", () => {
		registerRefusals(run);
		registerWrongNames(run);
	});
	describe("saves that no longer fit", () => {
		registerStale(run);
		registerCompetingSaves(run);
	});
}
