import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	addSpace,
	bindTeam,
	choose,
	deny,
	identity,
	recordRemoval,
	removePerson,
	revoke,
	setEnrollment,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	expectNothingWritten,
	fileProject,
	refused,
	reviewed,
	SIGNERS,
} from "./coordinator-space-audience-commit-test-harness.js";
import { planSpaceAudience, readSpaceAudience } from "./coordinator-space-audience-plan.js";
import { denySpace, storeEntry } from "./coordinator-space-audience-plan-test-harness.js";
import {
	commitGiveBack,
	type GiveBackCommit,
	planGiveBack,
} from "./coordinator-space-give-back.js";
import {
	type RosterEditor,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { planTeamRoster, readTeamRoster } from "./coordinator-team-roster-plan.js";
import { choice, roster } from "./coordinator-team-roster-plan-test-harness.js";

type Device = Awaited<ReturnType<AudienceContext["device"]>>;
type Use = (use: (db: AudienceFixture) => Promise<void>) => Promise<void>;

/** Device `a` has lost the Space because the Team left it out. */
export interface GiveBackEditor extends RosterEditor {
	/** Changes what the Team says about `a`. */
	decide(decision: "included" | "excluded"): Promise<void>;
	/** Stores the audience again, with these entries added. */
	editAudience(...added: Entries): ReturnType<typeof commitSpaceAudience>;
	preview(): ReturnType<typeof preview>;
	request(change?: Partial<GiveBackCommit>): Promise<GiveBackCommit>;
	/** Previews, and commits what the preview says, unless `change` says otherwise. */
	giveBack(change?: Partial<GiveBackCommit>): ReturnType<typeof commitGiveBack>;
	/** The status and epoch of the membership of `a`. */
	membership(): Promise<unknown>;
}
type Entries = Parameters<typeof reviewed>[1];
export type GiveBackRun = (test: (editor: GiveBackEditor) => Promise<void>) => Promise<void>;

async function preview({ db, backend, scope }: RosterEditor) {
	const before = await snapshot(db);
	const planned = await planGiveBack(backend, scope);
	expect(await snapshot(db)).toEqual(before);
	if (!("plan" in planned)) throw new Error(`refused: ${planned.reason}`);
	return planned.plan;
}

function giveBackEditor(editor: RosterEditor): GiveBackEditor {
	const { db, scope, admin, backend, a, edit } = editor;
	const request: GiveBackEditor["request"] = async (change) => {
		const { digest, revision } = await preview(editor);
		return {
			groupId: scope.groupId,
			scopeId: scope.scopeId,
			revision,
			deviceIds: [a.deviceId],
			digest,
			adminDevicesUpgraded: true,
			signedBy: { deviceId: admin.deviceId, publicKey: admin.publicKey },
			...change,
		};
	};
	return {
		...editor,
		async decide(decision) {
			const result = await edit(roster([a], { deviceChoices: [choice(a, decision)] }));
			if (result.kind !== "committed") throw new Error(result.reason);
		},
		async editAudience(...added) {
			const audience = await readSpaceAudience(backend, scope);
			if (audience.kind !== "audience") throw new Error(audience.reason);
			const entries = [...audience.entries, ...added];
			return commitSpaceAudience(backend, await reviewed(editor, entries));
		},
		preview: () => preview(editor),
		request,
		giveBack: async (change) => commitGiveBack(backend, await request(change)),
		membership: async () =>
			(
				await db.query(
					`SELECT status, membership_epoch AS epoch FROM coordinator_scope_memberships
					 WHERE scope_id = ? AND device_id = ?`,
					scope.scopeId,
					a.deviceId,
				)
			)[0],
	};
}

export function giveBackRun(use: Use, firstKey: number): GiveBackRun {
	const run = rosterEditorRun(use, firstKey);
	return (test) =>
		run(async (rosterEditor) => {
			const editor = giveBackEditor(rosterEditor);
			const { groupId, coordinatorId, scopeId } = editor.scope;
			await editor.db.query(
				`UPDATE coordinator_scope_memberships SET group_id = ?, coordinator_id = ?
				 WHERE scope_id = ?`,
				groupId,
				coordinatorId,
				scopeId,
			);
			await editor.decide("excluded");
			expect(await editor.membership()).toEqual({ status: "revoked", epoch: 3 });
			await test(editor);
		});
}

const active = (epoch: number) => ({ status: "active", epoch });
const revoked = (epoch: number) => ({ status: "revoked", epoch });

const GIVEN_BACK = `SELECT r.request_json, a.action, a.actor_type, a.actor_id, a.previous_status,
  a.previous_membership_epoch, a.status, a.membership_epoch
 FROM coordinator_scope_membership_effect_receipts r
 JOIN coordinator_scope_membership_audit_log a ON a.effect_id = r.effect_id
 WHERE r.scope_id = ? AND r.action = 'grant'`;

function registerWrites(run: GiveBackRun) {
	it("gives the Space back once the Team includes the device by name", () =>
		run(async (editor) => {
			const { scope, a, teamId, decide, giveBack, membership } = editor;
			const problem = { deviceId: a.deviceId, problem: "not_included", teamIds: [teamId] };
			await editor.edit(roster([a]));
			expect(await editor.preview()).toMatchObject({ devices: [], notReturnable: [problem] });
			await decide("included");
			const before = await readSpaceAudience(editor.backend, scope);

			expect(await editor.preview()).toMatchObject({
				revision: 3,
				devices: [
					{
						deviceId: a.deviceId,
						identityId: a.identityId,
						keyFingerprint: a.entry.keyFingerprint,
						ownershipBindingId: a.entry.ownershipBindingId,
						reasons: [{ teamId, reason: "device_excluded" }],
						nextEpoch: 4,
					},
				],
				notReturnable: [],
			});
			expect(await giveBack()).toMatchObject({ kind: "committed", deviceIds: [a.deviceId] });

			expect(await membership()).toEqual(active(4));
			const after = await readSpaceAudience(editor.backend, scope);
			expect(after).toEqual({ ...before, members: expect.anything() });
			expect(after).toMatchObject({ members: [{ status: "active", current: true }] });
		}));
}

function registerRecords(run: GiveBackRun) {
	it("records who gave it back, and which ending that undid", () =>
		run(async (editor) => {
			const { db, scope, admin } = editor;
			await editor.decide("included");
			const plan = await editor.preview();
			const result = await editor.giveBack();
			if (result.kind !== "committed") throw new Error(result.reason);
			const { commitId, digest } = result;
			expect(
				await db.query("SELECT * FROM coordinator_access_commits WHERE commit_id = ?", commitId),
			).toMatchObject([
				{
					group_id: scope.groupId,
					kind: "event",
					subject_id: scope.scopeId,
					event: "access_given_back",
					signed_by_device_id: admin.deviceId,
				},
			]);
			const undoes = plan.devices[0]?.effectId;
			expect(await db.query(GIVEN_BACK, scope.scopeId)).toEqual([
				{
					request_json: JSON.stringify({ commitId, undoes, planDigest: digest }),
					action: "grant",
					actor_type: "space_give_back",
					actor_id: admin.deviceId,
					previous_status: "revoked",
					previous_membership_epoch: 3,
					status: "active",
					membership_epoch: 4,
				},
			]);
		}));
}

function registerEpochs(run: GiveBackRun) {
	it("stores an epoch above the Space's", () =>
		run(async ({ db, scope, decide, giveBack, membership }) => {
			await decide("included");
			await db.query(
				"UPDATE coordinator_scopes SET membership_epoch = 40 WHERE scope_id = ?",
				scope.scopeId,
			);
			expect(await giveBack()).toMatchObject({ kind: "committed" });
			expect(await membership()).toEqual(active(41));
		}));

	it("gives the Space back again after a second loss, judged by its own record", () =>
		run(async ({ decide, giveBack, membership }) => {
			await decide("included");
			await giveBack();
			await decide("excluded");
			expect(await membership()).toEqual(revoked(5));
			await decide("included");
			expect(await giveBack()).toMatchObject({ kind: "committed" });
			expect(await membership()).toEqual(active(6));
		}));

	it("gives the Space back after a missing review, and to nobody else", () =>
		run(async (editor) => {
			const { a, b, teamId, device, edit, decide } = editor;
			await decide("included");
			await editor.giveBack();
			const mode = { deviceMode: "reviewed_allowlist" } as const;
			await edit(roster([a, b], mode));
			// The audience admits this one now, and it had never lost the Space.
			await device("waits", { identityId: a.identityId });
			await edit(roster([a, b], { ...mode, deviceChoices: [choice(a), choice(b)] }));
			await editor.db.query(
				"DELETE FROM coordinator_scope_memberships WHERE device_id = ?",
				b.deviceId,
			);

			const reasons = [{ teamId, reason: "device_not_reviewed" }];
			const { devices, notReturnable } = await editor.preview();
			expect(devices).toMatchObject([{ deviceId: a.deviceId, reasons }]);
			expect(notReturnable).toEqual([]);
			expect(await editor.giveBack()).toMatchObject({ deviceIds: [a.deviceId] });
			expect(await editor.membership()).toEqual(active(6));
			expect(
				await editor.db.query(
					"SELECT device_id FROM coordinator_scope_memberships WHERE scope_id = ?",
					editor.scope.scopeId,
				),
			).toEqual([{ device_id: a.deviceId }]);
		}));
}

const direct = (source: string) => `INSERT INTO coordinator_scope_membership_effect_receipts
 (effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
  membership_epoch, updated_at, created_at)
 SELECT '${source}' || scope_id, 'revoke', '{"actorType":"admin"}', 1, scope_id, device_id, role,
  status, membership_epoch, 'later', 'later' FROM coordinator_scope_memberships
 WHERE scope_id = ? AND device_id = ?`;

/** A removal of this device, or of an earlier one with its key, that a rejoin has lifted. */
async function recordLifted(db: AudienceFixture, device: Device, deviceId = device.deviceId) {
	await recordRemoval(db, device, { deviceId });
	await db.query(
		`UPDATE coordinator_device_removals SET lifted_at = 'later', lifted_by_invite_id = 'invite'
		 WHERE device_id = ?`,
		deviceId,
	);
}

type Change = (editor: GiveBackEditor) => Promise<unknown>;
/** Another Team of the Space, which has reviewed nobody. Its audience entry was always there. */
async function secondTeam({ db, scope, b, team: seed }: GiveBackEditor) {
	const teamId = await seed(b);
	await storeEntry({ db, scope } as AudienceContext, team(teamId));
	return teamId;
}

/** Everything that decides against the device after it has lost the Space. */
const LATER_DECISIONS: [what: string, problem: string | null, change: Change][] = [
	["a block of the device", null, ({ db, a }) => revoke(db, a, "device_id")],
	["a block of its key", null, ({ db, a }) => revoke(db, a, "ed25519_key")],
	["a denial for the Space", null, (editor) => denySpace(editor, editor.a)],
	["a denial for the Team", null, ({ db, scope, teamId, a }) => deny(db, scope, teamId, a)],
	["turning the device off", null, ({ db, a }) => turnOff(db, a)],
	["a removal of the device", null, ({ db, a }) => recordRemoval(db, a)],
	[
		"a removal that a rejoin has lifted",
		"device_removed_before",
		({ db, a }) => recordLifted(db, a),
	],
	[
		"a removal of an earlier device with the same key",
		"device_removed_before",
		({ db, a }) => recordLifted(db, a, `${a.deviceId}-earlier`),
	],
	[
		"a direct revoke",
		"ended_for_good",
		({ db, scope, a }) => db.query(direct("direct:"), scope.scopeId, a.deviceId),
	],
	[
		"a direct revoke whose ID looks like an edit's",
		"ended_for_good",
		({ db, scope, a }) => db.query(direct("audience:x:"), scope.scopeId, a.deviceId),
	],
	["an edit that stores the same audience", "audience_changed", (editor) => editor.editAudience()],
	[
		"an edit about another device",
		"audience_changed",
		(editor) => editor.editAudience(editor.b.entry),
	],
	["another exclusion", null, (editor) => editor.decide("excluded")],
	["an exclusion that is only deleted", "not_included", ({ a, edit }) => edit(roster([a]))],
	[
		"an inclusion with another ownership record",
		null,
		async ({ db, teamId, a }) => {
			await db.query("DELETE FROM coordinator_team_device_choices WHERE team_id = ?", teamId);
			await choose(db, teamId, { ...a.entry, ownershipBindingId: "earlier" }, "included");
		},
	],
	["another Team of the Space that hasn't included it", "not_included", secondTeam],
	[
		"another Team of the Space that excludes it",
		null,
		async (editor) => choose(editor.db, await secondTeam(editor), editor.a.entry, "excluded"),
	],
	[
		"the removal of its person from the Team, while another entry admits the device",
		"person_removed",
		async (editor) => {
			const { db, scope, teamId, a } = editor;
			await storeEntry(editor, identity(a.identityId));
			await removePerson(db, scope.groupId, teamId, a.identityId);
		},
	],
	[
		"another source of the Space",
		"space_source_changed",
		async ({ db, scope }) => {
			for (const table of ["memberships", "membership_effect_receipts", "membership_audit_log"])
				await db.query(
					`UPDATE coordinator_scope_${table} SET manifest_hash = 'old' WHERE scope_id = ?`,
					scope.scopeId,
				);
		},
	],
	[
		"a new source of the Space, when the ending didn't record the old one",
		"space_source_changed",
		({ db, scope }) =>
			db.query(
				"UPDATE coordinator_scopes SET manifest_hash = 'new' WHERE scope_id = ?",
				scope.scopeId,
			),
	],
];

function registerLaterDecisions(run: GiveBackRun) {
	it.each(LATER_DECISIONS)("refuses after %s", (_what, problem, change) =>
		run(async (editor) => {
			await editor.decide("included");
			await change(editor);
			const request = await editor.request().catch(() => null);
			if (request) {
				const { devices, notReturnable } = await editor.preview();
				expect(devices).toEqual([]);
				const { deviceId } = editor.a;
				expect(notReturnable).toEqual(
					problem ? [expect.objectContaining({ deviceId, problem })] : [],
				);
				await expectNothingWritten(editor, "device_not_returnable", () => editor.giveBack());
			} else
				await expectNothingWritten(editor, "audience_evidence_incomplete", () =>
					planGiveBack(editor.backend, editor.scope),
				);
			expect(await editor.membership()).toMatchObject({ status: "revoked" });
		}),
	);

	it.each(LATER_DECISIONS)(
		"writes nothing when this happens right before the write: %s",
		(_what, _problem, change) =>
			run(async (editor) => {
				await editor.decide("included");
				const request = await editor.request();
				let before: unknown;
				const batch = async (statements: AuthLinkStatement[]) => {
					await change(editor);
					before = await snapshot(editor.db);
					return editor.backend.batch(statements);
				};
				expect(await commitGiveBack({ ...editor.backend, batch }, request)).toEqual(
					refused("audience_plan_changed"),
				);
				expect(before).toBeDefined();
				expect(await snapshot(editor.db)).toEqual(before);
			}),
	);
}

function registerOtherChanges(run: GiveBackRun) {
	it("refuses while the Space is archived, and after a removal in that time", () =>
		run(async (editor) => {
			const { db, scope, teamId, a, decide } = editor;
			const setStatus = (status: string) =>
				db.query(
					"UPDATE coordinator_scopes SET status = ? WHERE scope_id = ?",
					status,
					scope.scopeId,
				);
			await storeEntry(editor, identity(a.identityId));
			await decide("included");
			const request = await editor.request();
			await setStatus("archived");
			await expectNothingWritten(editor, "audience_unavailable", () =>
				commitGiveBack(editor.backend, request),
			);
			await removePerson(db, scope.groupId, teamId, a.identityId);
			await setStatus("active");
			expect(await editor.preview()).toMatchObject({
				devices: [],
				notReturnable: [{ deviceId: a.deviceId, problem: "person_removed" }],
			});
		}));

	it("isn't stopped by a Team of the group that the Space doesn't name", () =>
		run(async (editor) => {
			const { db, scope, a, decide } = editor;
			await decide("included");
			await bindTeam(db, scope.groupId, `${scope.scopeId}-elsewhere`);
			await deny(db, scope, `${scope.scopeId}-elsewhere`, a);
			expect(await editor.giveBack()).toMatchObject({ kind: "committed" });
		}));
}

const projectNames = ({ scope }: GiveBackEditor) => ({
	filed: `${scope.scopeId}-filed`,
	elsewhere: `${scope.scopeId}-elsewhere`,
});
const moveProject =
	(name: "filed" | "elsewhere", spaceOf: (scopeId: string) => string): Change =>
	(editor) =>
		updateProject(name, `scope_id = '${spaceOf(editor.scope.scopeId)}'`)(editor);
const anotherSpace = (scopeId: string) => `${scopeId}-another`;
const updateProject =
	(name: "filed" | "elsewhere", assignment: string): Change =>
	(editor) =>
		editor.db.query(
			`UPDATE coordinator_project_spaces SET ${assignment} WHERE project_name = ?`,
			projectNames(editor)[name],
		);

const PROJECT_CHANGES: [what: string, change: Change][] = [
	["filed", (editor) => fileProject(editor, `${editor.scope.scopeId}-added`)],
	["moved in", moveProject("elsewhere", (scopeId) => scopeId)],
	["moved out", moveProject("filed", anotherSpace)],
	["written again", updateProject("filed", "revision = revision + 1")],
	[
		"deleted",
		(editor) =>
			editor.db.query(
				"DELETE FROM coordinator_project_spaces WHERE project_name = ?",
				projectNames(editor).filed,
			),
	],
];

function registerFiledProjects(run: GiveBackRun) {
	/** One Project is filed in the Space, and one in another Space. */
	const filedRun: GiveBackRun = (test) =>
		run(async (editor) => {
			const { filed, elsewhere } = projectNames(editor);
			await fileProject(editor, filed);
			await fileProject(editor, elsewhere);
			await addSpace(editor, "another");
			await moveProject("elsewhere", anotherSpace)(editor);
			await fileProject(editor, filed, editor.scope.otherGroup);
			await editor.decide("included");
			await test(editor);
		});

	it("lists the records of this Space, and gives it back while they are the same", () =>
		filedRun(async (editor) => {
			const { projects } = await editor.preview();
			expect(projects).toEqual([{ projectName: projectNames(editor).filed, revision: 3 }]);
			expect(await editor.giveBack()).toMatchObject({ kind: "committed" });
		}));

	it.each(PROJECT_CHANGES)("refuses when a record was %s after the preview", (_what, change) =>
		filedRun(async (editor) => {
			const request = await editor.request();
			await change(editor);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitGiveBack(editor.backend, request),
			);
		}),
	);

	it.each(PROJECT_CHANGES)(
		"writes nothing when a record is %s right before the write",
		(_what, change) =>
			filedRun(async (editor) => {
				const request = await editor.request();
				let before: unknown;
				const batch = async (statements: AuthLinkStatement[]) => {
					await change(editor);
					before = await snapshot(editor.db);
					return editor.backend.batch(statements);
				};
				expect(await commitGiveBack({ ...editor.backend, batch }, request)).toEqual(
					refused("audience_plan_changed"),
				);
				expect(before).toBeDefined();
				expect(await snapshot(editor.db)).toEqual(before);
			}),
	);
}

const receipt =
	(assignment: string): Change =>
	({ db, scope }) =>
		db.query(
			`UPDATE coordinator_scope_membership_effect_receipts AS r SET ${assignment}
			 WHERE r.scope_id = ? AND r.action = 'revoke'`,
			scope.scopeId,
		);
const text = (sql: string) => receipt(`request_json = ${sql}`);

/** Gives the receipt and its audit row another ID. */
const renamed =
	(effectId: string): Change =>
	async ({ db, scope }) => {
		for (const table of ["effect_receipts", "audit_log"])
			await db.query(
				`UPDATE coordinator_scope_membership_${table} SET effect_id = ${effectId}
				 WHERE scope_id = ? AND action = 'revoke'`,
				scope.scopeId,
			);
	};

/** Records that no edit writes. Each is about the ending of `a`. */
const FOREIGN_RECORDS: [what: string, change: Change][] = [
	["no JSON", text("'{'")],
	["no object", text("'null'")],
	["no reasons", text("json_remove(request_json, '$.reasons')")],
	["an empty list of reasons", text("json_set(request_json, '$.reasons', json('[]'))")],
	["no audience revision", text("json_remove(request_json, '$.audienceRevision')")],
	["an extra field", text("json_set(request_json, '$.extra', 1)")],
	["repeated reasons", text('replace(request_json, \'"reasons"\', \'"reasons":[],"reasons"\')')],
	[
		"another order",
		text(
			"json_set(json_remove(request_json, '$.commitId'), '$.commitId', json_extract(request_json, '$.commitId'))",
		),
	],
	["another spelling", text("replace(request_json, ',', ', ')")],
	[
		"a refusal among the reasons",
		text("json_insert(request_json, '$.reasons[#]', json_array('team', 'x', 'device_refused'))"),
	],
	[
		"a reason of an entry that isn't a Team",
		text("json_set(request_json, '$.reasons[0][0]', 'identity')"),
	],
	["the Team of another Space", text("json_set(request_json, '$.reasons[0][1]', 'elsewhere')")],
	["another reason", text("json_set(request_json, '$.reasons[0][2]', 'device_refused')")],
	["a commit that isn't stored", text("json_set(request_json, '$.commitId', 'unknown')")],
	["another ID than an edit's", renamed("replace(effect_id, 'audience:', 'adoption:')")],
	["a number that no edit writes", renamed("effect_id || 'x'")],
	["an epoch below the membership's", receipt("membership_epoch = 2")],
	["an outcome that wasn't applied", receipt("outcome_applied = 0")],
	[
		"a commit of another group",
		async (editor) => {
			const { db, scope } = editor;
			const commitId = `${scope.scopeId}-foreign`;
			await db.query(
				`INSERT INTO coordinator_access_commits
				 (commit_id, group_id, kind, subject_id, revision, plan_digest, signed_by_device_id,
				  created_at) VALUES (?, ?, 'team_edit', ?, 2, ?, 'admin', 'then')`,
				commitId,
				scope.otherGroup,
				`${scope.scopeId}-elsewhere`,
				"a".repeat(64),
			);
			const effectId = `audience:${commitId}:0`;
			await receipt(`request_json = json_set(request_json, '$.commitId', '${commitId}'),
			 effect_id = '${effectId}'`)(editor);
			await db.query(
				`UPDATE coordinator_scope_membership_audit_log SET effect_id = ?
				 WHERE scope_id = ? AND action = 'revoke'`,
				effectId,
				scope.scopeId,
			);
		},
	],
	...[
		["actor type", "actor_type = 'admin'"],
		["signer", "actor_id = 'somebody'"],
		["role", "role = 'admin'"],
		["earlier role", "previous_role = 'admin'"],
		["earlier status", "previous_status = 'revoked'"],
		["group", "group_id = 'elsewhere'"],
		["coordinator", "coordinator_id = 'elsewhere'"],
		["manifest", "manifest_hash = 'other'"],
		["time", "created_at = 'later'"],
	].map(([what, assignment]): [string, Change] => [
		`an audit row with another ${what}`,
		({ db, scope }) =>
			db.query(
				`UPDATE coordinator_scope_membership_audit_log SET ${assignment}
				 WHERE scope_id = ? AND action = 'revoke'`,
				scope.scopeId,
			),
	]),
	[
		"no audit row",
		({ db, scope }) =>
			db.query(
				"DELETE FROM coordinator_scope_membership_audit_log WHERE scope_id = ?",
				scope.scopeId,
			),
	],
	[
		"an epoch near the largest",
		async (editor) => {
			const epoch = Number.MAX_SAFE_INTEGER - 5;
			await receipt(`membership_epoch = ${epoch}`)(editor);
			for (const table of ["memberships", "membership_audit_log"])
				await editor.db.query(
					`UPDATE coordinator_scope_${table} SET membership_epoch = ? WHERE scope_id = ?`,
					epoch,
					editor.scope.scopeId,
				);
		},
	],
];

function registerForeignRecords(run: GiveBackRun) {
	it.each(FOREIGN_RECORDS)("refuses an ending whose record has %s", (_what, change) =>
		run(async (editor) => {
			await editor.decide("included");
			await change(editor);
			expect(await editor.preview()).toMatchObject({
				devices: [],
				notReturnable: [{ problem: "ended_for_good", teamIds: [] }],
			});
			await expectNothingWritten(editor, "device_not_returnable", () => editor.giveBack());
		}),
	);
}

function registerRequests(run: GiveBackRun) {
	it.each<[what: string, reason: string, change: (editor: GiveBackEditor) => object]>([
		["no device", "audience_invalid", () => ({ deviceIds: [] })],
		["a device twice", "audience_invalid", ({ a }) => ({ deviceIds: [a.deviceId, a.deviceId] })],
		[
			"more than 100 devices",
			"audience_too_large",
			() => ({ deviceIds: Array.from({ length: 101 }, (_, index) => `d-${index}`) }),
		],
		[
			"a device that wasn't in the preview",
			"device_not_returnable",
			({ a, b }) => ({ deviceIds: [a.deviceId, b.deviceId] }),
		],
		["another digest", "audience_plan_changed", () => ({ digest: "f".repeat(64) })],
		["another revision", "audience_revision_conflict", () => ({ revision: 2 })],
		[
			"no confirmation about the admin devices",
			"upgrade_confirmation_required",
			() => ({ adminDevicesUpgraded: false }),
		],
		["another group", "group_not_adopted", ({ scope }) => ({ groupId: scope.otherGroup })],
	])("stores nothing for a request with %s", (_what, reason, change) =>
		run(async (editor) => {
			await editor.decide("included");
			const request = await editor.request(change(editor));
			await expectNothingWritten(editor, reason, () => commitGiveBack(editor.backend, request));
		}),
	);

	it("asks about the admin devices each time", () =>
		run(async (editor) => {
			await editor.decide("included");
			await editor.giveBack();
			await editor.decide("excluded");
			await editor.decide("included");
			await expectNothingWritten(editor, "upgrade_confirmation_required", () =>
				editor.giveBack({ adminDevicesUpgraded: false }),
			);
		}));

	it("refuses when the device's key has changed since the preview", () =>
		run(async (editor) => {
			await editor.decide("included");
			const request = await editor.request();
			await setEnrollment(editor.db, editor.a.deviceId, "key_id = NULL, public_key = 'other'");
			expect(await commitGiveBack(editor.backend, request)).toMatchObject({ kind: "refused" });
			expect(await editor.membership()).toEqual(revoked(3));
		}));

	it.each(SIGNERS)("refuses a request signed by a device that %s", (_what, change) =>
		run(async (editor) => {
			await editor.decide("included");
			await change(editor);
			await expectNothingWritten(editor, "signer_not_current", () => editor.giveBack());
		}),
	);
}

function registerSettledLosses(run: GiveBackRun) {
	const lost = ({ a, teamId }: GiveBackEditor) => ({
		deviceId: a.deviceId,
		reasons: [{ teamId, reason: "device_excluded" }],
		effectId: expect.any(String),
	});

	it("names whom an audience edit keeps out for good, and then never gives it back", () =>
		run(async (editor) => {
			const { backend, scope, teamId, a, b, editAudience, membership } = editor;
			const entries = [team(teamId), b.entry];
			const planned = async () => {
				const { groupId, scopeId } = scope;
				const audience = await readSpaceAudience(backend, scope);
				const revision = audience.kind === "audience" ? audience.revision : 0;
				const result = await planSpaceAudience(backend, { groupId, scopeId, revision, entries });
				return "plan" in result ? result.plan.becomesPermanent : result;
			};
			expect(await planned()).toEqual([lost(editor)]);
			await editor.decide("included");
			expect(await planned()).toEqual([lost(editor)]);

			expect(await editAudience(b.entry)).toMatchObject({ kind: "committed" });

			expect(await planned()).toEqual([]);
			expect(await editor.preview()).toMatchObject({
				devices: [],
				notReturnable: [{ deviceId: a.deviceId, problem: "audience_changed" }],
			});
			// No other way brings the device back either.
			for (const entry of [a.entry, identity(a.identityId)])
				expect(await editAudience(entry)).toMatchObject({ gains: [], staysRemoved: [a.deviceId] });
			expect(await membership()).toEqual(revoked(3));
		}));
}

function registerChangedLosses(run: GiveBackRun) {
	it("refuses an audience edit when a device has lost the Space since its preview", () =>
		run(async (editor) => {
			const { backend, teamId, b } = editor;
			await editor.decide("included");
			await editor.giveBack();
			const request = await reviewed(editor, [team(teamId), b.entry]);
			await editor.decide("excluded");
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(backend, request),
			);
		}));

	it("refuses an audience edit when a loss has become permanent since its preview", () =>
		run(async (editor) => {
			const { db, scope, backend, a, b, teamId } = editor;
			const request = await reviewed(editor, [team(teamId), b.entry]);
			await db.query(direct("direct:"), scope.scopeId, a.deviceId);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(backend, request),
			);
		}));

	it("refuses an audience edit when a loss was undone and happened again since its preview", () =>
		run(async (editor) => {
			const { backend, teamId, b } = editor;
			const request = await reviewed(editor, [team(teamId), b.entry]);
			await editor.decide("included");
			await editor.giveBack();
			await editor.decide("excluded");
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(backend, request),
			);
		}));

	it.each<[denial: string, change: Change]>([
		["the Space", (editor) => denySpace(editor, editor.a)],
		["the Team", ({ db, scope, teamId, a }) => deny(db, scope, teamId, a)],
	])("names nobody whom a denial for %s keeps out already", (_denial, change) =>
		run(async (editor) => {
			await change(editor);
			const { groupId, scopeId } = editor.scope;
			const edit = { groupId, scopeId, revision: 3, entries: [team(editor.teamId)] };
			expect(await planSpaceAudience(editor.backend, edit)).toMatchObject({
				plan: { becomesPermanent: [] },
			});
		}),
	);
}

function registerWrongKeys(run: GiveBackRun) {
	it("refuses a new entry with another key, also when a Team keeps the device out", () =>
		run(async (editor) => {
			const { groupId, scopeId } = editor.scope;
			const { a, b, teamId, backend } = editor;
			const plan = (keyFingerprint: string) =>
				planSpaceAudience(backend, {
					...{ groupId, scopeId, revision: 3 },
					entries: [team(teamId), { ...a.entry, keyFingerprint }],
				});
			expect(await plan(a.entry.keyFingerprint)).toMatchObject({ plan: { gains: [] } });
			expect(await plan(b.entry.keyFingerprint)).toMatchObject({
				reason: "audience_evidence_incomplete",
				problem: "device_changed",
				subjectId: a.deviceId,
			});
		}));
}

/** What an exclusion of `a` says about its loss, and whether a give-back can undo it afterwards. */
function registerPermanentLosses(run: GiveBackRun) {
	const elsewhere = async (editor: GiveBackEditor) => {
		const other = await secondTeam(editor);
		await removePerson(editor.db, editor.scope.groupId, other, editor.a.identityId);
	};
	it.each<[what: string, permanent: boolean, change: Change]>([
		["nothing else is wrong", false, async () => {}],
		["its person was removed from another Team of the Space", true, elsewhere],
		["the group removed the device before", true, ({ db, a }) => recordLifted(db, a)],
		[
			"the group removed its key before",
			true,
			({ db, a }) => recordLifted(db, a, `${a.deviceId}-earlier`),
		],
		[
			"its membership doesn't name the Space's source",
			true,
			({ db, scope }) =>
				db.query(
					"UPDATE coordinator_scopes SET manifest_hash = 'new' WHERE scope_id = ?",
					scope.scopeId,
				),
		],
	])("says whether a loss is permanent when %s", (_what, permanent, change) =>
		run(async (editor) => {
			const { a, scope, teamId, backend } = editor;
			await editor.decide("included");
			await editor.giveBack();
			await storeEntry(editor, a.entry);
			await change(editor);

			const target = { groupId: scope.groupId, teamId };
			const contents = roster([a], { deviceChoices: [choice(a, "excluded")] });
			const current = await readTeamRoster(backend, target);
			const revision = current.kind === "roster" ? current.revision : 0;
			const planned = await planTeamRoster(backend, { ...target, revision, contents });
			expect(planned).toMatchObject({
				plan: { spaces: [{ lostAccess: [{ deviceId: a.deviceId, permanent }] }] },
			});

			await editor.decide("excluded");
			await editor.decide("included");
			const { devices } = await editor.preview();
			expect(devices.map(({ deviceId }) => deviceId)).toEqual(permanent ? [] : [a.deviceId]);
		}),
	);
}

/** The rules that both stores share. */
export function registerGiveBackTests(use: Use) {
	const run = giveBackRun(use, 160_000);
	// First, because D1 keeps the removals of later tests, and those forbid a device without a key ID.
	describe("requests", () => registerRequests(run));
	describe("write", () => {
		registerWrites(run);
		registerRecords(run);
		registerEpochs(run);
	});
	describe("later decisions", () => {
		registerLaterDecisions(run);
		registerOtherChanges(run);
	});
	describe("filed Projects", () => registerFiledProjects(run));
	describe("records", () => registerForeignRecords(run));
	describe("losses that an edit settles", () => {
		registerSettledLosses(run);
		registerChangedLosses(run);
		registerWrongKeys(run);
	});
	describe("permanent losses", () => registerPermanentLosses(run));
}
