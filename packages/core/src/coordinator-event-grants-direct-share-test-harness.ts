import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
	choose,
	deny,
	identity,
	recordRemoval,
	removePerson,
	revoke,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { disconnectAccount, relinkAccount } from "./coordinator-event-grants-test-fixture.js";
import {
	beforeWriting,
	newDevice,
	nextGains,
	personOf,
	signIn,
} from "./coordinator-event-grants-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { reviewed } from "./coordinator-space-audience-commit-test-harness.js";
import { denySpace, storeEntry } from "./coordinator-space-audience-plan-test-harness.js";
import {
	activeIn,
	removalOperations,
} from "./coordinator-team-member-removal-access-test-harness.js";
import {
	type RosterEditor,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { join, managedSpace } from "./coordinator-team-roster-plan-test-harness.js";

type Run = ReturnType<typeof rosterEditorRun>;

/** A Space that names a person directly, and that person's new device before it signs in. */
async function directShare(editor: RosterEditor) {
	const added = await newDevice(editor);
	const direct = await managedSpace(editor, "direct", identity(editor.a.identityId));
	return { added, direct };
}
type World = Awaited<ReturnType<typeof directShare>> & { editor: RosterEditor };

/** Sets up what it needs, and returns the one change that keeps the device out. */
type Stop = (world: World) => Promise<() => Promise<unknown>>;

/** Removes the person from the Team that the editor's Space names, as an admin does. */
const removeFromTeam = ({ db, scope, teamId, a }: RosterEditor) =>
	removalOperations(db).recordTeamMemberRemoval({
		groupId: scope.groupId,
		teamId,
		identityId: a.identityId,
	});

/** A Team that the direct Space doesn't name, of somebody else. */
const otherTeam = ({ editor }: World) => editor.team(editor.b);

const STOPS: [string, Stop][] = [
	[
		"its person is on no Team",
		async ({ editor: { db, scope, teamId, a } }) =>
			() =>
				removePerson(db, scope.groupId, teamId, a.identityId),
	],
	[
		"its person is only on a Team that takes reviewed devices",
		async ({ editor: { db, teamId } }) =>
			() =>
				db.query(
					"UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist' WHERE team_id = ?",
					teamId,
				),
	],
	[
		"a Team of its person excludes it",
		async ({ editor: { db, teamId }, added }) =>
			() =>
				choose(db, teamId, added.entry, "excluded"),
	],
	[
		"a Team that its person isn't on excludes it",
		async (world) => {
			const other = await otherTeam(world);
			return () => choose(world.editor.db, other, world.added.entry, "excluded");
		},
	],
	[
		"a Team that the Space doesn't name has a denial for it",
		async (world) => {
			const other = await otherTeam(world);
			return () => deny(world.editor.db, world.editor.scope, other, world.added);
		},
	],
	[
		"the Space also names a Team that still has to review it",
		async ({ editor, direct }) => {
			const reviewing = await editor.team(editor.a, "reviewed_allowlist");
			return () => storeEntry(direct, team(reviewing));
		},
	],
	[
		"its person was removed from a Team that the Space also names",
		async ({ editor, direct }) => {
			const named = await editor.team(editor.a);
			await storeEntry(direct, team(named));
			const { db, scope, a } = editor;
			return () => removePerson(db, scope.groupId, named, a.identityId);
		},
	],
	[
		"the Space denies it",
		async ({ direct, added }) =>
			() =>
				denySpace(direct, added),
	],
	[
		"it is blocked",
		async ({ editor: { db }, added }) =>
			() =>
				revoke(db, added, "device_id"),
	],
	[
		"it was removed from the group",
		async ({ editor: { db }, added }) =>
			() =>
				recordRemoval(db, added),
	],
	[
		"it is turned off",
		async ({ editor: { db }, added }) =>
			() =>
				turnOff(db, added),
	],
	[
		"its person disconnected their account",
		async ({ editor, added }) =>
			() =>
				disconnectAccount(editor.db.query, personOf(editor, added)),
	],
	[
		"its person has linked another account",
		async ({ editor, added }) =>
			() =>
				relinkAccount(editor.db.query, personOf(editor, added), {
					account: "second",
					link: "second",
				}),
	],
	[
		"its access there has ended",
		async ({ direct, added }) =>
			() =>
				join(direct, added, "revoked"),
	],
];

function registerAdditions(run: Run) {
	it("adds a new device to a Space that names its person, and to no other person's", () =>
		run(async (editor) => {
			const { added, direct } = await directShare(editor);
			const others = await managedSpace(editor, "others", identity(editor.b.identityId));

			await signIn(editor, added);

			expect(await activeIn(direct)).toEqual([added.deviceId]);
			expect(await activeIn(others)).toEqual([]);
		}));

	it("keeps a new device in step with the older one after a Team removal", () =>
		run(async (editor) => {
			const { a } = editor;
			const { added, direct } = await directShare(editor);
			await join(direct, a);
			await editor.team(a);

			// The Space doesn't name the Team, so the older device keeps the direct share.
			await removeFromTeam(editor);
			expect(await activeIn(direct)).toEqual([a.deviceId]);
			await signIn(editor, added);

			expect(await activeIn(direct)).toEqual([a.deviceId, added.deviceId].sort());
		}));

	it("leaves a new device waiting once its person is on no Team, while the older one keeps it", () =>
		run(async (editor) => {
			const { a } = editor;
			const { added, direct } = await directShare(editor);
			await join(direct, a);
			await removeFromTeam(editor);

			await signIn(editor, added);

			expect(await activeIn(direct)).toEqual([a.deviceId]);
			expect(await nextGains(direct, [identity(a.identityId)])).toEqual([added.deviceId]);
		}));
}

function registerStops(run: Run) {
	it.each(STOPS)("adds nothing to the direct share when %s", (_name, stop) =>
		run(async (editor) => {
			const world = await directShare(editor);
			const change = await stop({ ...world, editor });
			await change();

			await signIn(editor, world.added);

			expect(await activeIn(world.direct)).toEqual([]);
		}),
	);
}

function registerRaces(run: Run) {
	it.each(STOPS)(
		"adds nothing to the direct share when this lands between the read and the write: %s",
		(_name, stop) =>
			run(async (editor) => {
				const world = await directShare(editor);
				const race = beforeWriting(editor, await stop({ ...world, editor }));

				await signIn(race, world.added);

				expect(race.writes()).toBeGreaterThan(0);
				expect(await activeIn(world.direct)).toEqual([]);
			}),
	);

	it("makes an admin's Space save that was previewed before the event ask again", () =>
		run(async (editor) => {
			const { added, direct } = await directShare(editor);
			const inDirect = { ...editor, scope: direct.scope };
			const request = await reviewed(inDirect, [identity(editor.a.identityId)]);
			await signIn(editor, added);

			const saved = await commitSpaceAudience(editor.backend, request);

			expect(saved).toMatchObject({ kind: "refused", reason: "audience_plan_changed" });
			expect(await activeIn(direct)).toEqual([added.deviceId]);
		}));

	it("lets an admin's save that removes the person end the access the event gave", () =>
		run(async (editor) => {
			const { added, direct } = await directShare(editor);
			await signIn(editor, added);

			const inDirect = { ...editor, scope: direct.scope };
			const saved = await commitSpaceAudience(editor.backend, await reviewed(inDirect, []));

			expect(saved).toMatchObject({ kind: "committed" });
			expect(await activeIn(direct)).toEqual([]);
		}));
}

/** The rules for Spaces that name a person directly, which both stores share. */
export function registerDirectShareTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 290_000);
	describe("direct shares", () => registerAdditions(run));
	describe("direct share refusals", () => registerStops(run));
	describe("direct share races", () => registerRaces(run));
}
