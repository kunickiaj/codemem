/** Audience and roster work refuses in a group whose removal history can't be trusted. */
import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
	type AudienceRun,
	audienceRun,
	removePerson,
	setEnrollment,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { guardsHold, writeGuarded } from "./coordinator-auth-read-set.js";
import { block } from "./coordinator-device-block-access-test-harness.js";
import { newDevice, signIn } from "./coordinator-event-grants-test-harness.js";
import { dropHistory } from "./coordinator-person-invitation-expiry-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { reviewed } from "./coordinator-space-audience-commit-test-harness.js";
import { planSpaceAudience, readSpaceAudience } from "./coordinator-space-audience-plan.js";
import { adoptSpace, audienceBackend } from "./coordinator-space-audience-plan-test-harness.js";
import {
	activeIn,
	removalOperations,
} from "./coordinator-team-member-removal-access-test-harness.js";
import { rewrite } from "./coordinator-team-membership-history-read-test-harness.js";
import { commitTeamRoster } from "./coordinator-team-roster-commit.js";
import {
	type RosterEditor,
	reviewedRoster,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { planTeamRoster, readTeamRoster } from "./coordinator-team-roster-plan.js";
import { roster } from "./coordinator-team-roster-plan-test-harness.js";
import { adoptedTurnOnGuards } from "./coordinator-turn-on.js";

type Run = ReturnType<typeof rosterEditorRun>;
/** Damages the history, and returns what repairs it. */
type Damage = (editor: RosterEditor) => Promise<() => Promise<unknown>>;

const EVENTS = "coordinator_team_membership_events";
const query =
	({ db }: RosterEditor) =>
	(sql: string) =>
		db.query(sql) as Promise<Record<string, unknown>[]>;

/** A removal of someone who is on no roster, so healthy work is the same with it. */
const strangerRemoved = ({ db, scope, teamId }: RosterEditor, groupId = scope.groupId) =>
	removePerson(db, groupId, teamId, `${scope.groupId}-stranger`);

const appendReadmission =
	(identityId: (editor: RosterEditor) => string): Damage =>
	async (editor) => {
		const { db, scope, teamId } = editor;
		await db.query(
			`INSERT INTO ${EVENTS} (group_id, team_id, identity_id, kind, occurred_at)
			 VALUES (?, ?, ?, 'readmitted', 'at')`,
			scope.groupId,
			teamId,
			identityId(editor),
		);
		return () => rewrite(query(editor), [`DELETE FROM ${EVENTS} WHERE kind = 'readmitted'`]);
	};

const DAMAGE: readonly (readonly [string, Damage])[] = [
	["a readmission in the history", appendReadmission(({ scope }) => `${scope.groupId}-stranger`)],
	[
		"a removal whose copy is gone",
		async (editor) => {
			const where = `WHERE group_id = '${editor.scope.groupId}'`;
			await query(editor)(`CREATE TABLE kept AS SELECT * FROM ${EVENTS} ${where}`);
			await rewrite(query(editor), [`DELETE FROM ${EVENTS} ${where}`]);
			return async () => {
				await query(editor)(`INSERT INTO ${EVENTS} SELECT * FROM kept`);
				await query(editor)("DROP TABLE kept");
			};
		},
	],
	[
		"a changed definition",
		async (editor) => {
			const name = `${EVENTS}_by_member`;
			const [index] = await query(editor)(`SELECT sql FROM sqlite_schema WHERE name = '${name}'`);
			await query(editor)(`DROP INDEX ${name}`);
			return () => query(editor)(String(index?.sql));
		},
	],
	["no history", (editor) => dropHistory(query(editor))],
];

const UNAVAILABLE = { kind: "refused", reason: "audience_unavailable" };

const turnOnGuards = ({ backend, scope, a }: RosterEditor) =>
	adoptedTurnOnGuards(backend, { groupId: scope.groupId, deviceId: a.deviceId });

/** The requests of one audience edit and one roster edit, reviewed while the history is good. */
async function reviewedEdits(editor: RosterEditor) {
	const entries = [team(editor.teamId), editor.b.entry];
	return {
		space: await reviewed(editor, entries),
		team: await reviewedRoster(editor, roster([editor.a, editor.b])),
	};
}
type Edits = Awaited<ReturnType<typeof reviewedEdits>>;

const previews = async ({ db }: RosterEditor, edits: Edits) => {
	const space = await planSpaceAudience(audienceBackend(db), edits.space);
	const roster = await planTeamRoster(audienceBackend(db), edits.team);
	if (!("plan" in space) || !("plan" in roster)) return { space, roster };
	return { space: space.plan.digest, roster: roster.plan.digest };
};

/** What only says how things stand. */
const views = async ({ db, scope, teamId }: RosterEditor) => ({
	space: await readSpaceAudience(audienceBackend(db), scope),
	team: await readTeamRoster(audienceBackend(db), { groupId: scope.groupId, teamId }),
});

function registerDamage(run: Run) {
	it.each(DAMAGE)("refuses every access change and writes nothing with %s", (_name, damage) =>
		run(async (editor) => {
			const { db, backend, a } = editor;
			const added = await newDevice(editor);
			await strangerRemoved(editor);
			const edits = await reviewedEdits(editor);
			const healthy = [await previews(editor, edits), await views(editor)];
			await turnOff(db, a);

			const repair = await damage(editor);
			const before = await snapshot(db);

			expect(await previews(editor, edits)).toEqual({ space: UNAVAILABLE, roster: UNAVAILABLE });
			expect(await commitSpaceAudience(backend, edits.space)).toEqual(UNAVAILABLE);
			expect(await commitTeamRoster(backend, edits.team)).toEqual(UNAVAILABLE);
			await signIn(editor, added);
			await expect(turnOnGuards(editor)).rejects.toThrow("scope_membership_authority_unavailable");
			expect(await snapshot(db)).toEqual(before);
			// Looking is not changing.
			await setEnrollment(db, a.deviceId, "enabled = 1");
			expect((await views(editor)).team).toMatchObject({ kind: "roster" });
			expect((await views(editor)).space).toMatchObject({ kind: "audience" });

			await repair();

			expect([await previews(editor, edits), await views(editor)]).toEqual(healthy);
			await turnOff(db, a);
			expect(await turnOnGuards(editor)).not.toBeNull();
			await setEnrollment(db, a.deviceId, "enabled = 1");
			await signIn(editor, added);
			expect(await activeIn(editor)).toContain(added.deviceId);
		}),
	);
}

/** Damage that lands after a commit has read its evidence, and before it writes. */
function racing({ backend }: RosterEditor, change: () => Promise<unknown>) {
	let changed = false;
	return {
		...backend,
		batch: async (statements: Parameters<typeof backend.batch>[0]) => {
			if (!changed) await change();
			changed = true;
			return backend.batch(statements);
		},
	};
}

function registerRaces(run: Run) {
	it.each(DAMAGE.slice(0, 3))(
		"writes nothing when a preview is committed after %s appears",
		(_name, damage) =>
			run(async (editor) => {
				const added = await newDevice(editor);
				await strangerRemoved(editor);
				await turnOff(editor.db, editor.a);
				const edits = await reviewedEdits(editor);
				const guards = await turnOnGuards(editor);
				expect(guards).not.toBeNull();
				const memberships = () =>
					editor.db.query("SELECT * FROM coordinator_scope_memberships ORDER BY rowid");
				const rosters = () => editor.db.query("SELECT * FROM coordinator_teams ORDER BY team_id");
				const before = [await memberships(), await rosters()];
				const commits = [
					(backend: RosterEditor["backend"]) => commitSpaceAudience(backend, edits.space),
					(backend: RosterEditor["backend"]) => commitTeamRoster(backend, edits.team),
				];
				for (const commit of commits) {
					let repair: (() => Promise<unknown>) | undefined;
					const backend = racing(editor, async () => {
						repair = await damage(editor);
					});
					expect(await commit(backend)).toEqual({
						kind: "refused",
						reason: "audience_plan_changed",
					});
					await repair?.();
				}
				expect(await guardsHold(editor.backend, guards ?? [])).toBe(true);
				let repair: (() => Promise<unknown>) | undefined;
				const backend = racing(editor, async () => {
					repair = await damage(editor);
				});
				await signIn({ backend }, added);
				expect(await writeGuarded(editor.backend, guards ?? [], [])).toBe("changed");
				expect([await memberships(), await rosters()]).toEqual(before);
				await repair?.();
			}),
	);

	it("writes nothing when the history goes away before the write", () =>
		run(async (editor) => {
			const edits = await reviewedEdits(editor);
			const before = await activeIn(editor);
			let repair: (() => Promise<unknown>) | undefined;
			const backend = racing(editor, async () => {
				repair = await dropHistory(query(editor));
			});
			await expect(commitSpaceAudience(backend, edits.space)).rejects.toThrow(/no such table/u);
			expect(await activeIn(editor)).toEqual(before);
			await repair?.();
		}));
}

/** Groups that aren't adopted never reach the history. */
function registerUnadopted(run: AudienceRun) {
	it.each(["open", "frozen"] as const)("answers as before for a group that is %s", (state) =>
		run(async (context) => {
			const { db, scope } = context;
			if (state === "frozen") await adoptSpace(context, state);
			const restore = await dropHistory(
				(sql) => db.query(sql) as Promise<Record<string, unknown>[]>,
			);
			expect(await readSpaceAudience(audienceBackend(db), scope)).toMatchObject({
				reason: "group_not_adopted",
			});
			const edit = { groupId: scope.groupId, teamId: "team", revision: 0, contents: roster([]) };
			expect(await planTeamRoster(audienceBackend(db), edit)).toMatchObject({
				reason: "group_not_adopted",
			});
			await restore();
		}),
	);
}

function registerElsewhere(run: Run) {
	const damage: Damage = async (editor) => {
		await strangerRemoved(editor);
		return appendReadmission(({ scope }) => `${scope.groupId}-stranger`)(editor);
	};

	it("keeps working in a group whose own history is good", () =>
		run(async (editor) => {
			const { db, scope, backend } = editor;
			const otherGroup = `${scope.groupId}-damaged`;
			await db.query("INSERT INTO groups (group_id, created_at) VALUES (?, 'then')", otherGroup);
			await strangerRemoved(editor, otherGroup);
			await query(editor)(`CREATE TABLE kept AS SELECT * FROM ${EVENTS}
			 WHERE group_id = '${otherGroup}'`);
			await rewrite(query(editor), [`DELETE FROM ${EVENTS} WHERE group_id = '${otherGroup}'`]);
			const edits = await reviewedEdits(editor);

			expect(await commitSpaceAudience(backend, edits.space)).toMatchObject({ kind: "committed" });

			await query(editor)(`INSERT INTO ${EVENTS} SELECT * FROM kept`);
			await query(editor)("DROP TABLE kept");
		}));

	it("still removes members and blocks devices with a damaged history", () =>
		run(async (editor) => {
			const { db, scope, teamId, a, b } = editor;
			await damage(editor);
			await removalOperations(db).recordTeamMemberRemoval({
				groupId: scope.groupId,
				teamId,
				identityId: a.identityId,
			});
			expect(await activeIn(editor)).not.toContain(a.deviceId);
			await block(db, b);
			expect(
				await db.query(
					"SELECT 1 AS blocked FROM coordinator_device_revocations WHERE evidence_device_id = ?",
					b.deviceId,
				),
			).not.toEqual([]);
		}));
}

export function registerTrustedTeamAudienceTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 290_000);
	describe("a damaged history", () => registerDamage(run));
	describe("damage during a write", () => registerRaces(run));
	describe("work it leaves alone", () => {
		registerElsewhere(run);
		registerUnadopted(audienceRun(withFixture, 295_000));
	});
}
