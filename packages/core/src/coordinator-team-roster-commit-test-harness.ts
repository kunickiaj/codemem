import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	bindTeam,
	choose,
	deny,
	identity,
	removePerson,
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	AUDIT,
	commitBackend,
	expectNothingWritten,
	OWNER_CHANGES,
	refused,
	reviewed,
	SIGNERS,
	storedEndings,
} from "./coordinator-space-audience-commit-test-harness.js";
import { readSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	audienceBackend,
	manyRows,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";
import { AUDIENCE_LIMITS } from "./coordinator-space-audience-read.js";
import {
	activeIn,
	removalOperations,
} from "./coordinator-team-member-removal-access-test-harness.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { commitTeamRoster, type TeamRosterCommit } from "./coordinator-team-roster-commit.js";
import { planTeamRoster, readTeamRoster } from "./coordinator-team-roster-plan.js";
import {
	choice,
	join,
	managedSpace,
	otherSpaces,
	ROSTER_CHANGES,
	type RosterContext,
	roster,
	rosterRun,
} from "./coordinator-team-roster-plan-test-harness.js";

type Device = Awaited<ReturnType<AudienceContext["device"]>>;

export interface RosterEditor extends RosterContext {
	/** Signs the edits, and is in no Space. */
	readonly admin: Device;
	readonly backend: ReturnType<typeof commitBackend>;
	/** Previews the edit and commits what the preview says, unless `change` says otherwise. */
	edit(
		contents: TeamRosterContents,
		change?: Partial<TeamRosterCommit>,
	): ReturnType<typeof commitTeamRoster>;
}
export type RosterRun = (test: (editor: RosterEditor) => Promise<void>) => Promise<void>;
type Run = RosterRun;

/** The commit request for an edit, with the digest of its preview. */
export async function reviewedRoster(
	{ db, scope, admin, teamId }: Pick<RosterEditor, "db" | "scope" | "admin" | "teamId">,
	contents: TeamRosterContents,
	returning?: TeamRosterCommit["returning"],
): Promise<TeamRosterCommit> {
	const target = { groupId: scope.groupId, teamId };
	const stored = await readTeamRoster(audienceBackend(db), target);
	const revision = stored.kind === "roster" ? stored.revision : 0;
	const edit = { ...target, contents, revision, ...(returning && { returning }) };
	const preview = await planTeamRoster(audienceBackend(db), edit);
	return {
		...edit,
		digest: "plan" in preview ? preview.plan.digest : "f".repeat(64),
		adminDevicesUpgraded: true,
		signedBy: { deviceId: admin.deviceId, publicKey: admin.publicKey },
	};
}

const members = async ({ db, scope }: AudienceContext) =>
	(
		await db.query(
			`SELECT device_id, status, membership_epoch FROM coordinator_scope_memberships
			 WHERE scope_id = ? ORDER BY device_id`,
			scope.scopeId,
		)
	).map((row) => Object.values(row as object).join(" "));

function registerWrites(run: Run) {
	it("replaces the roster, and changes the memberships of every Space that names the Team", () =>
		run(async (editor) => {
			const { db, scope, admin, a, b, teamId, edit } = editor;
			await choose(db, teamId, a.entry, "included");
			const c = await editor.device("c", { identityId: b.identityId });
			const second = await managedSpace(editor, "second", team(teamId), identity(a.identityId));
			await join(second, a);
			await removePerson(db, scope.groupId, teamId, a.identityId);
			const contents = roster([a, b], {
				deviceMode: "reviewed_allowlist",
				deviceChoices: [choice(c, "excluded"), choice(b), choice(a)],
			});

			const result = await edit(contents);

			const spaces = [
				{ scopeId: scope.scopeId, gains: [b.deviceId], loses: [a.deviceId] },
				{ scopeId: second.scope.scopeId, gains: [b.deviceId], unchanged: [a.deviceId] },
			];
			expect(result).toMatchObject({ kind: "committed", revision: 2, spaces });
			if (result.kind !== "committed") return;
			expect(await members(editor)).toEqual([`${a.deviceId} revoked 3`, `${b.deviceId} active 2`]);
			expect(await members(second)).toEqual([`${a.deviceId} active 9`, `${b.deviceId} active 7`]);
			const stored = await readTeamRoster(audienceBackend(db), { ...scope, teamId });
			expect(stored).toMatchObject({
				revision: 2,
				contents: { ...contents, deviceChoices: [choice(a), choice(b), choice(c, "excluded")] },
			});
			expect(
				await db.query("SELECT * FROM coordinator_access_commits WHERE subject_id = ?", teamId),
			).toEqual([
				{
					commit_id: result.commitId,
					group_id: scope.groupId,
					kind: "team_edit",
					subject_id: teamId,
					event: null,
					revision: 2,
					plan_digest: result.digest,
					signed_by_device_id: admin.deviceId,
					created_at: expect.any(String),
				},
			]);
		}));
}

function registerFullRoster(run: Run) {
	it("writes the largest roster with the longest IDs", () =>
		run(async (editor) => {
			const { db, teamId, edit } = editor;
			// Each of these characters takes 3 bytes.
			const id = `'${"長".repeat(250)}' || i`;
			await db.query("DELETE FROM coordinator_team_members WHERE team_id = ?", teamId);
			await db.query(
				`INSERT INTO coordinator_team_members ${manyRows(AUDIENCE_LIMITS.people)}
				 SELECT ?, ${id} FROM n`,
				teamId,
			);
			await db.query(
				`INSERT INTO coordinator_team_device_choices ${manyRows(AUDIENCE_LIMITS.choices)}
				 SELECT ?, ${id}, ${id}, ?, 'excluded' FROM n`,
				teamId,
				"a".repeat(64),
			);
			const read = () => readTeamRoster(audienceBackend(db), { ...editor.scope, teamId });
			const before = await read();
			if (before.kind !== "roster" || !before.contents) throw new Error("no roster");
			const contents = { ...before.contents, deviceMode: "reviewed_allowlist" as const };
			expect(await edit(contents)).toMatchObject({ kind: "committed", revision: 2 });
			expect(await read()).toMatchObject({ revision: 2, contents });
		}));
}

function registerRecords(run: Run) {
	it("writes a receipt and an audit row for each changed membership", () =>
		run(async (editor) => {
			const { db, scope, admin, a, b, teamId, edit } = editor;
			await removePerson(db, scope.groupId, teamId, a.identityId);
			expect(await edit(roster([b]))).toMatchObject({ kind: "committed" });
			const record = {
				actor_type: "space_audience",
				actor_id: admin.deviceId,
				outcome_applied: 1,
			};
			expect(await db.query(AUDIT, scope.scopeId)).toMatchObject([
				{ action: "revoke", device_id: a.deviceId, receipt_status: "revoked", ...record },
				{ action: "grant", device_id: b.deviceId, receipt_status: "active", ...record },
			]);
		}));

	it("gives a Team its first roster, and keeps who did that through later edits", () =>
		run(async (editor) => {
			const { db, scope, admin, a, b } = editor;
			const teamId = `${db.prefix}-new`;
			await bindTeam(db, scope.groupId, teamId);
			const commit = async (contents: TeamRosterContents, signer = admin) =>
				commitTeamRoster(
					editor.backend,
					await reviewedRoster({ ...editor, teamId, admin: signer }, contents),
				);
			const adopted = () =>
				db.query(
					`SELECT revision, adopted_by_device_id AS by, adopted_at AS at
					 FROM coordinator_teams WHERE team_id = ?`,
					teamId,
				);
			expect(await commit(roster([a]))).toMatchObject({ kind: "committed", revision: 1 });
			const [first] = (await adopted()) as object[];
			expect(first).toEqual({ revision: 1, by: admin.deviceId, at: expect.any(String) });
			expect(await commit(roster([a, b]), b)).toMatchObject({ kind: "committed", revision: 2 });
			expect(await adopted()).toEqual([{ ...first, revision: 2 }]);
		}));

	it("leaves the memberships of an archived Space alone", () =>
		run(async (editor) => {
			const { a, edit } = editor;
			const { archived } = await otherSpaces(editor);
			await join(archived, a);
			const before = await members(archived);
			const contents = roster([a], { deviceChoices: [choice(a, "excluded")] });
			expect(await edit(contents)).toMatchObject({ spaces: [{ loses: [a.deviceId] }, {}] });
			expect(await members(archived)).toEqual(before);
		}));
}

function registerExclusions(run: Run) {
	it("never brings back a revoked membership, and says why it ended", () =>
		run(async (editor) => {
			const { a, teamId, edit } = editor;
			// Its own entry admits it too, and the Team's exclusion refuses it all the same.
			await storeEntry(editor, a.entry);
			const excluded = roster([a], { deviceChoices: [choice(a, "excluded")] });
			const loss = {
				deviceId: a.deviceId,
				entryKind: "team",
				entryId: teamId,
				reason: "device_excluded",
			};
			const result = await edit(excluded);
			expect(result).toMatchObject({ spaces: [{ loses: [a.deviceId], lostAccess: [loss] }] });
			const { commitId } = result as { commitId: string };
			const reasons = [["team", teamId, "device_excluded"]];
			expect(await storedEndings(editor)).toEqual([
				{ deviceId: a.deviceId, commitId, reasons, audienceRevision: 3 },
			]);
			expect(await edit(roster([a]))).toMatchObject({
				spaces: [{ gains: [], staysRemoved: [a.deviceId] }],
			});
			expect(await members(editor)).toEqual([`${a.deviceId} revoked 3`]);
		}));

	it("stores each Space's own audience revision, and not the Team's", () =>
		run(async (editor) => {
			const { db, a, teamId, edit } = editor;
			const second = await managedSpace(editor, "second", team(teamId));
			await join(second, a);
			await db.query("UPDATE coordinator_teams SET revision = 8 WHERE team_id = ?", teamId);
			const excluded = roster([a], { deviceChoices: [choice(a, "excluded")] });
			expect(await edit(excluded)).toMatchObject({ kind: "committed", revision: 9 });
			expect(await storedEndings(editor)).toMatchObject([{ audienceRevision: 3 }]);
			expect(await storedEndings(second)).toMatchObject([{ audienceRevision: 1 }]);
		}));
}

const rosterRows = async ({ db, teamId }: RosterEditor) =>
	(
		(await db.query(
			"SELECT identity_id AS id FROM coordinator_team_members WHERE team_id = ? ORDER BY id",
			teamId,
		)) as { id: string }[]
	).map(({ id }) => id);

/** A member of a Team that takes reviewed devices only, with an unreviewed device in no Space. */
async function seedUnreviewed(editor: RosterEditor) {
	const { a, b, edit } = editor;
	const deviceMode = "reviewed_allowlist" as const;
	const unreviewed = await editor.device("unreviewed", { identityId: a.identityId });
	await storeEntry(editor, unreviewed.entry);
	const both = roster([a, b], { deviceMode, deviceChoices: [choice(a), choice(b)] });
	expect(await edit(both)).toMatchObject({ spaces: [{ gains: [b.deviceId] }] });
	return { unreviewed, deviceMode };
}

/** The same, with the member's removal on record. */
async function seedRemoved(editor: RosterEditor) {
	const { db, scope, a, teamId } = editor;
	const seeded = await seedUnreviewed(editor);
	await removePerson(db, scope.groupId, teamId, a.identityId);
	return seeded;
}

/** Leaving `a` out of the roster comes before or after the removal. Their other device stays out. */
function registerLeaving(run: Run) {
	const removal = ({ db, scope, teamId, a }: RosterEditor) =>
		removalOperations(db).recordTeamMemberRemoval({
			groupId: scope.groupId,
			teamId,
			identityId: a.identityId,
		});
	const refusal = ({ a }: RosterEditor) => ({
		kind: "refused",
		reason: "member_not_removed",
		subjectId: a.identityId,
	});

	it.each(["edit", "removal"])(
		"keeps a member's unreviewed device out when the %s comes first",
		(first) =>
			run(async (editor) => {
				const { a, b, edit } = editor;
				const { deviceMode } = await seedUnreviewed(editor);
				const without = roster([b], { deviceMode, deviceChoices: [choice(b)] });
				if (first === "edit") {
					const before = await snapshot(editor.db);
					expect(await edit(without)).toEqual(refusal(editor));
					expect(await snapshot(editor.db)).toEqual(before);
				}
				expect(await removal(editor)).toMatchObject({ access: { ended: 1 } });
				expect(await edit(without)).toMatchObject({ kind: "committed", spaces: [{ gains: [] }] });
				expect(await activeIn(editor)).toEqual([b.deviceId]);
				expect(await rosterRows(editor)).toEqual([a.identityId, b.identityId]);
			}),
	);

	it("keeps the member on the roster through a change of the device mode and back", () =>
		run(async (editor) => {
			const { a, b, edit } = editor;
			const { unreviewed, deviceMode } = await seedUnreviewed(editor);
			const people = [a, b];
			const deviceChoices = people.map((item) => choice(item));
			expect(await edit(roster(people))).toMatchObject({
				spaces: [{ gains: [unreviewed.deviceId] }],
			});
			expect(await edit(roster([b]))).toEqual(refusal(editor));
			expect(await edit(roster([b], { deviceMode, deviceChoices }))).toEqual(refusal(editor));
			const loss = { deviceId: unreviewed.deviceId, reason: "device_not_reviewed" };
			expect(await edit(roster(people, { deviceMode, deviceChoices }))).toMatchObject({
				spaces: [{ loses: [unreviewed.deviceId], lostAccess: [loss] }],
			});
			await removal(editor);
			expect(await activeIn(editor)).toEqual([b.deviceId]);
		}));
}

function registerRemovedReviews(run: Run) {
	it("lets nobody review a removed person's device, and keeps an earlier review", () =>
		run(async (editor) => {
			const { a, b, edit } = editor;
			const { unreviewed, deviceMode } = await seedRemoved(editor);
			const withChoices = (...deviceChoices: ReturnType<typeof choice>[]) =>
				roster([b], { deviceMode, deviceChoices });
			const before = await snapshot(editor.db);
			expect(await edit(withChoices(choice(unreviewed)))).toEqual({
				kind: "refused",
				reason: "member_removed",
				subjectId: a.identityId,
			});
			expect(await snapshot(editor.db)).toEqual(before);
			expect(await edit(withChoices(choice(a), choice(unreviewed, "excluded")))).toMatchObject({
				kind: "committed",
			});
		}));
}

function registerRemovedPeople(run: Run) {
	it("keeps a removed person on the roster, and their unreviewed device out, through any edit", () =>
		run(async (editor) => {
			const { a, b, edit } = editor;
			const { unreviewed, deviceMode } = await seedRemoved(editor);
			const edits = [
				roster([b], { deviceMode, deviceChoices: [choice(b)] }),
				roster([b], { deviceMode }),
				roster([a, b], { deviceMode, deviceChoices: [choice(unreviewed, "excluded")] }),
				roster([b], { deviceMode }),
			];
			for (const contents of edits) {
				const result = await edit(contents);
				expect(result).toMatchObject({ kind: "committed", spaces: [{ gains: [] }] });
				expect(result).toHaveProperty(
					"contents.memberIdentityIds",
					expect.arrayContaining([a.identityId]),
				);
				expect(await rosterRows(editor)).toContain(a.identityId);
			}
			expect(await rosterRows(editor)).toEqual([a.identityId, b.identityId]);
		}));

	it("lets their unreviewed device use its own entry once the Team no longer asks for a review", () =>
		run(async (editor) => {
			const { b, edit } = editor;
			const { unreviewed, deviceMode } = await seedRemoved(editor);
			const { deviceId } = unreviewed;
			const deviceChoices = [choice(b)];
			expect(await edit(roster([b]))).toMatchObject({ spaces: [{ gains: [deviceId] }] });
			// The roster still has the person, so the refusal comes back with the mode.
			expect(await edit(roster([b], { deviceMode, deviceChoices }))).toMatchObject({
				spaces: [{ loses: [deviceId] }],
			});
		}));

	it("stores no denial for their unreviewed device when a Space stops naming the Team", () =>
		run(async (editor) => {
			const { backend } = editor;
			const { unreviewed } = await seedRemoved(editor);
			const request = await reviewed(editor, [unreviewed.entry]);
			expect(await commitSpaceAudience(backend, request)).toMatchObject({
				kind: "committed",
				gains: [unreviewed.deviceId],
				deniedForGood: [],
			});
		}));
}

/** Makes `change` land after a commit has read its evidence and before it writes. */
export function racing(editor: RosterEditor, change: () => Promise<unknown>) {
	const { db, backend } = editor;
	const batch = async (statements: AuthLinkStatement[]) => {
		await change();
		const before = await snapshot(db);
		return backend.batch(statements).finally(async () => {
			expect(await snapshot(db)).toEqual(before);
		});
	};
	return { ...backend, batch };
}

function registerRaces(run: Run) {
	it.each(ROSTER_CHANGES)(
		"writes nothing after a change to %s since the preview",
		(_name, change) =>
			run(async (editor) => {
				const { a, b } = editor;
				const other = await otherSpaces(editor);
				const request = await reviewedRoster(editor, roster([a, b]));
				let raced = false;
				const backend = racing(editor, async () => {
					raced = true;
					await change(editor, other);
				});
				expect(await commitTeamRoster(backend, request)).toEqual(refused("audience_plan_changed"));
				expect(raced).toBe(true);
			}),
	);

	it.each(["the Team edit", "the audience edit"])(
		"commits only one of a Team edit and an audience edit of the same Space, %s first",
		(first) =>
			run(async (editor) => {
				const { a, b, teamId, backend } = editor;
				const edit = await reviewedRoster(editor, roster([a, b]));
				const audience = await reviewed(editor, [team(teamId), a.entry]);
				const [winner, loser] = [
					(on = backend) => commitTeamRoster(on, edit),
					(on = backend) => commitSpaceAudience(on, audience),
				].toSorted(() => (first === "the Team edit" ? 0 : -1)) as [
					(on?: typeof backend) => Promise<unknown>,
					(on?: typeof backend) => Promise<unknown>,
				];
				const changes = racing(editor, async () => {
					expect(await winner()).toMatchObject({ kind: "committed" });
				});
				expect(await loser(changes)).toEqual(refused("audience_plan_changed"));
			}),
	);
}

/** Which revision an ending stores tells whether the audience was edited after it. */
function registerRacedEndings(run: Run) {
	const excluding = (editor: RosterEditor) =>
		reviewedRoster(editor, roster([editor.a], { deviceChoices: [choice(editor.a, "excluded")] }));
	const audience = (editor: RosterEditor) =>
		reviewed(editor, [team(editor.teamId), editor.a.entry]);
	const revision = async ({ db, scope }: RosterEditor) => {
		const stored = await readSpaceAudience(audienceBackend(db), scope);
		return stored.kind === "audience" ? stored.revision : null;
	};

	it("stores the later revision when an audience edit gets in before a Team edit's ending", () =>
		run(async (editor) => {
			const { backend } = editor;
			const [ending, edit] = [await excluding(editor), await audience(editor)];
			const raced = racing(editor, async () => {
				expect(await commitSpaceAudience(backend, edit)).toMatchObject({ loses: [] });
			});
			expect(await commitTeamRoster(raced, ending)).toEqual(refused("audience_plan_changed"));
			expect(await storedEndings(editor)).toEqual([]);

			await commitTeamRoster(backend, await excluding(editor));
			expect(await storedEndings(editor)).toMatchObject([{ audienceRevision: 4 }]);
			expect(await revision(editor)).toBe(4);
		}));

	it("keeps the earlier revision when an audience edit comes after a Team edit's ending", () =>
		run(async (editor) => {
			const { backend } = editor;
			const [ending, edit] = [await excluding(editor), await audience(editor)];
			const raced = racing(editor, async () => {
				expect(await commitTeamRoster(backend, ending)).toMatchObject({ kind: "committed" });
			});
			expect(await commitSpaceAudience(raced, edit)).toEqual(refused("audience_plan_changed"));

			const retried = await commitSpaceAudience(backend, await audience(editor));
			expect(retried).toMatchObject({ kind: "committed", revision: 4 });
			expect(await storedEndings(editor)).toMatchObject([{ audienceRevision: 3 }]);
			expect(await revision(editor)).toBe(4);
		}));
}

function registerLaterReviews(run: Run) {
	it("writes nothing when an audience starts to name the Team", () =>
		run(async (editor) => {
			const { a, b, teamId, backend } = editor;
			const second = await managedSpace(editor, "second");
			const edit = await reviewedRoster(editor, roster([a, b]));
			const audience = await reviewed({ ...editor, scope: second.scope }, [team(teamId)]);
			const changes = racing(editor, async () => {
				expect(await commitSpaceAudience(backend, audience)).toMatchObject({ kind: "committed" });
			});
			expect(await commitTeamRoster(changes, edit)).toEqual(refused("audience_plan_changed"));
		}));

	it("commits one of two edits that were reviewed together", () =>
		run(async (editor) => {
			const { a, b, backend } = editor;
			const requests = [
				await reviewedRoster(editor, roster([a, b])),
				await reviewedRoster(editor, roster([a, b], { deviceMode: "reviewed_allowlist" })),
			];
			const results = [];
			for (const request of requests) results.push(await commitTeamRoster(backend, request));
			expect(results).toEqual([
				expect.objectContaining({ kind: "committed" }),
				refused("roster_revision_conflict"),
			]);
		}));
}

function registerChangedPlans(run: Run) {
	it.each(OWNER_CHANGES)("refuses a plan when a device that loses access %s", (_name, change) =>
		run(async (editor) => {
			const { a, b, device, backend } = editor;
			const lost = await device("lost", { membership: true, omitBinding: true });
			const request = await reviewedRoster(editor, roster([a, b]));
			await change(editor, lost);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitTeamRoster(backend, request),
			);
		}),
	);

	it.each(OWNER_CHANGES)("refuses a plan when a device that gets access %s", (_name, change) =>
		run(async (editor) => {
			const { a, b, device, backend, edit } = editor;
			const gained = await device("gained", { omitBinding: true });
			await storeEntry(editor, { ...gained.entry, ownershipBindingId: null });
			const request = await reviewedRoster(editor, roster([a, b]));
			await change(editor, gained);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitTeamRoster(backend, request),
			);
			expect(await edit(roster([a, b]))).toMatchObject({
				kind: "committed",
				spaces: [{ gains: expect.arrayContaining([gained.deviceId]) }],
			});
		}),
	);

	it("refuses a plan when the reason for a loss has changed", () =>
		run(async (editor) => {
			const { db, scope, a, teamId, backend } = editor;
			const excluded = roster([a], { deviceChoices: [choice(a, "excluded")] });
			const request = await reviewedRoster(editor, excluded);
			await deny(db, scope, teamId, a);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitTeamRoster(backend, request),
			);
		}));

	it("refuses a plan that is no longer the one reviewed", () =>
		run(async (editor) => {
			const { db, a, b, backend } = editor;
			const request = await reviewedRoster(editor, roster([a, b]));
			await turnOff(db, b);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitTeamRoster(backend, request),
			);
		}));
}

/** A Project record that names a Space. */
const fileProject = ({ db, scope }: AudienceContext, name: string) =>
	db.query(
		"INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')",
		scope.groupId,
		name,
		scope.scopeId,
	);

function registerFiledProjects(run: Run) {
	it.each<[string, (editor: RosterEditor, second: AudienceContext) => Promise<unknown>]>([
		["added", (_editor, second) => fileProject(second, `${second.scope.scopeId}-added`)],
		[
			"removed",
			({ db }, { scope }) =>
				db.query("DELETE FROM coordinator_project_spaces WHERE scope_id = ?", scope.scopeId),
		],
		[
			"written again",
			({ db }, { scope }) =>
				db.query(
					"UPDATE coordinator_project_spaces SET revision = 4 WHERE scope_id = ?",
					scope.scopeId,
				),
		],
	])("writes nothing when a record is %s between the plan and the batch", (_name, change) =>
		run(async (editor) => {
			const { a, b, teamId } = editor;
			const second = await managedSpace(editor, "second", team(teamId));
			const projectName = `${second.scope.scopeId}-garden`;
			await fileProject(second, projectName);
			const request = await reviewedRoster(editor, roster([a, b]));
			const reviewedProjects = [
				{ scopeId: editor.scope.scopeId, projects: [] },
				{ scopeId: second.scope.scopeId, projects: [{ projectName, revision: 3 }] },
			];
			const backend = racing(editor, () => change(editor, second));

			const result = await commitTeamRoster(backend, { ...request, reviewedProjects });

			expect(result).toEqual({
				kind: "refused",
				reason: "audience_projects_changed",
				scopeId: second.scope.scopeId,
			});
		}),
	);
}

function registerRequests(run: Run) {
	it.each(SIGNERS)("refuses a request signed by a device that %s", (_name, change) =>
		run(async (editor) => {
			await change(editor);
			const contents = roster([editor.a]);
			await expectNothingWritten(editor, "signer_not_current", () => editor.edit(contents));
		}),
	);

	it("asks for the upgrade confirmation when the edit adds the group's first device", () =>
		run(async (editor) => {
			const { a, b, edit } = editor;
			const unconfirmed = { adminDevicesUpgraded: false };
			await expectNothingWritten(editor, "upgrade_confirmation_required", () =>
				edit(roster([a, b]), unconfirmed),
			);
			expect(await edit(roster([a, b]))).toMatchObject({ kind: "committed" });
			// A Team edit counts as the first addition for an audience edit as well.
			const c = await editor.device("c");
			const audience = await reviewed(editor, [a.entry, b.entry, c.entry]);
			expect(
				await commitSpaceAudience(editor.backend, { ...audience, ...unconfirmed }),
			).toMatchObject({ kind: "committed", gains: [c.deviceId] });
		}));

	it("writes nothing anywhere when one Space has incomplete evidence", () =>
		run(async (editor) => {
			const { db, a, b, teamId, edit } = editor;
			const second = await managedSpace(editor, "second", team(teamId));
			await join(second, a);
			await setMembership(db, { ...a }, "membership_epoch = 1");
			await expectNothingWritten(editor, "audience_evidence_incomplete", () =>
				edit(roster([a, b])),
			);
			await storeEntry(second, identity("unknown"));
			const excluded = roster([a], { deviceChoices: [choice(a, "excluded")] });
			await expectNothingWritten(editor, "audience_evidence_incomplete", () => edit(excluded));
		}));
}

/** Gives each test a Team that a Space names, and an admin device that is in no Space. */
export function rosterEditorRun(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
	firstKey: number,
): Run {
	const run = rosterRun(withFixture, firstKey);
	return (test) =>
		run(async (context) => {
			const admin = await context.device("z-admin");
			const backend = commitBackend(context.db);
			const editor = { ...context, admin, backend };
			await test({
				...editor,
				edit: async (contents, change) =>
					commitTeamRoster(backend, {
						...(await reviewedRoster(editor, contents, change?.returning)),
						...change,
					}),
			});
		});
}

/** The rules that both stores share. */
export function registerTeamRosterCommitTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 120_000);
	describe("write", () => {
		registerWrites(run);
		registerFullRoster(run);
		registerRecords(run);
		registerExclusions(run);
	});
	describe("people who leave", () => {
		registerLeaving(run);
		registerRemovedPeople(run);
		registerRemovedReviews(run);
	});
	describe("races", () => {
		registerRaces(run);
		registerRacedEndings(run);
		registerLaterReviews(run);
		registerChangedPlans(run);
	});
	describe("requests", () => registerRequests(run));
	describe("filed Projects", () => registerFiledProjects(run));
}
