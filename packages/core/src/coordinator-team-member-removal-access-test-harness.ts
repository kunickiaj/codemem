import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	audienceRun,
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
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	AUDIT,
	type Editor,
	editorRun,
	refused,
	reviewed,
} from "./coordinator-space-audience-commit-test-harness.js";
import { planSpaceAudience, readSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	adoptSpace,
	audienceBackend,
	denySpace,
	storeEntry,
	vetoSpace,
} from "./coordinator-space-audience-plan-test-harness.js";
import type { LostAccess } from "./coordinator-team-member-removal-access.js";
import { TeamMemberRemovalOperations } from "./coordinator-team-member-removals.js";
import { join, managedSpace } from "./coordinator-team-roster-plan-test-harness.js";

type Device = Awaited<ReturnType<Editor["device"]>>;
type Run = (test: (editor: Editor) => Promise<void>) => Promise<void>;
type Problem = Pick<LostAccess, "entry_kind" | "entry_id" | "problem">;

export function removalOperations(db: Pick<AudienceFixture, "batch">) {
	const batch: DeviceRemovalBackend["batch"] = async (statements) =>
		db.batch(statements.map(({ sql, values }) => ({ sql, values: values as string[] })));
	return new TeamMemberRemovalOperations({
		batch,
		all: async (statement) => (await batch([statement]))[0],
	});
}

/** A Space that names a Team, and a device whose person is in the Team. */
export interface Seat {
	readonly editor: Editor;
	readonly teamId: string;
	readonly target: Device;
}
type DeviceOptions = Parameters<Editor["device"]>[1];
type Mode = "person_all_devices" | "reviewed_allowlist";

async function seat(
	editor: Editor,
	mode: Mode = "person_all_devices",
	options: DeviceOptions = {},
): Promise<Seat> {
	const target = await editor.device("target", { membership: true, ...options });
	const teamId = await editor.team(target, mode);
	await storeEntry(editor, team(teamId));
	return { editor, teamId, target };
}

const removalOf = ({ editor, teamId, target }: Seat) => ({
	groupId: editor.scope.groupId,
	teamId,
	identityId: target.identityId,
	removedByDeviceId: editor.admin.deviceId,
});
const recordReviewed = (seated: Seat, digest: string) =>
	removalOperations(seated.editor.db).recordTeamMemberRemoval({ ...removalOf(seated), digest });
const record = (seated: Seat) =>
	removalOperations(seated.editor.db).recordTeamMemberRemoval(removalOf(seated));

/** Previews the removal, and checks that nothing was written. */
async function reviewedRemoval(seated: Seat) {
	const { db } = seated.editor;
	const before = await snapshot(db);
	const previewed = await removalOperations(db).previewTeamMemberRemoval(removalOf(seated));
	expect(await snapshot(db)).toEqual(before);
	if (!previewed) throw new Error("the group isn't adopted");
	return previewed;
}
const preview = async (seated: Seat) => (await reviewedRemoval(seated)).access;

export async function activeIn({ db, scope }: Pick<AudienceContext, "db" | "scope">) {
	const rows = (await db.query(
		`SELECT device_id AS id FROM coordinator_scope_memberships
		 WHERE scope_id = ? AND status = 'active' ORDER BY id`,
		scope.scopeId,
	)) as { id: string }[];
	return rows.map(({ id }) => id);
}

/** What a preview of the stored audience says now. */
async function auditSpace({ db, scope }: Editor) {
	const backend = audienceBackend(db);
	const audience = await readSpaceAudience(backend, scope);
	if (audience.kind !== "audience") throw new Error(audience.reason);
	const { revision, entries } = audience;
	return planSpaceAudience(backend, { ...scope, revision, entries });
}

const ownEntry = ({ editor, target }: Seat, change: object = {}) =>
	storeEntry(editor, { ...target.entry, ...change });
/** Another Team of the same person, which the Space also names. */
async function otherTeam({ editor, target }: Seat, mode: Mode = "person_all_devices") {
	const teamId = await editor.team(target, mode);
	await storeEntry(editor, team(teamId));
	return teamId;
}
/** As if the person had never been on the Team's roster. */
const takeOffRoster = ({ editor, teamId }: Seat) =>
	editor.db.query("DELETE FROM coordinator_team_members WHERE team_id = ?", teamId);
const earlier = { keyFingerprint: "f".repeat(64), ownershipBindingId: "earlier" };

type Tie = [
	name: string,
	mode: Mode,
	tie: (seated: Seat) => Promise<unknown>,
	options?: DeviceOptions,
];

const KEEPS: Tie[] = [
	["its own entry", "person_all_devices", ownEntry],
	[
		"its own entry from before it had an ownership record",
		"person_all_devices",
		(seated) => ownEntry(seated, { ownershipBindingId: null }),
	],
	[
		"an entry for its person",
		"person_all_devices",
		({ editor, target }) => storeEntry(editor, identity(target.identityId)),
	],
	["another Team", "person_all_devices", (seated) => otherTeam(seated)],
	[
		"another Team that includes it",
		"person_all_devices",
		async (seated) =>
			choose(
				seated.editor.db,
				await otherTeam(seated, "reviewed_allowlist"),
				seated.target.entry,
				"included",
			),
	],
	[
		"its own entry while it is off",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			await turnOff(seated.editor.db, seated.target);
		},
	],
	[
		"its own entry when the Team's roster includes it",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated);
			await choose(seated.editor.db, seated.teamId, seated.target.entry, "included");
		},
	],
	...(
		[
			["its own entry", (seated) => ownEntry(seated)],
			[
				"an entry for its person",
				({ editor, target }) => storeEntry(editor, identity(target.identityId)),
			],
			["another Team", (seated) => otherTeam(seated)],
		] as [string, Tie[2]][]
	).map(
		([name, tie]): Tie => [
			`${name}, in a Team that never had its person on the roster`,
			"reviewed_allowlist",
			async (seated) => {
				await takeOffRoster(seated);
				await tie(seated);
			},
		],
	),
	[
		"its own entry when another one is out of date",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated, { ownershipBindingId: null });
			await storeEntry(seated.editor, identity(seated.target.identityId));
		},
		{ omitBinding: true },
	],
];

const ENDS: Tie[] = [
	["has no other entry", "person_all_devices", async () => {}],
	["has no other entry, and isn't reviewed for the Team", "reviewed_allowlist", async () => {}],
	[
		"has no other entry, and its person was never on the roster",
		"reviewed_allowlist",
		takeOffRoster,
	],
	[
		"belongs to someone who was removed from the other Team too",
		"person_all_devices",
		async (seated) => {
			const { db, scope } = seated.editor;
			await removePerson(db, scope.groupId, await otherTeam(seated), seated.target.identityId);
		},
	],
	[
		"has no other entry, without naming the Team's review of an earlier key",
		"reviewed_allowlist",
		async (seated) => {
			const pin = { ...seated.target.entry, ...earlier };
			await choose(seated.editor.db, seated.teamId, pin, "included");
		},
	],
	[
		"shares the Space with another person's entries",
		"person_all_devices",
		async ({ editor }) => {
			const other = await editor.device("other");
			await storeEntry(editor, other.entry);
			await storeEntry(editor, identity(other.identityId));
			await storeEntry(editor, team(await editor.team(other)));
		},
	],
	[
		"belongs to the person only by its ownership record",
		"person_all_devices",
		(seated) => setEnrollment(seated.editor.db, seated.target.deviceId, "identity_id = NULL"),
	],
	[
		"belongs to the person only by its enrollment",
		"person_all_devices",
		async () => {},
		{ omitBinding: true },
	],
];

/** Refused by a decision, although another entry names it. */
const REFUSED: Tie[] = [
	[
		"is blocked, and isn't reviewed for the Team",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated);
			await revoke(seated.editor.db, seated.target, "device_id");
		},
	],

	[
		"has a denial for the Team",
		"person_all_devices",
		async (seated) => {
			const { editor, teamId, target } = seated;
			await ownEntry(seated);
			await deny(editor.db, editor.scope, teamId, target);
		},
	],

	[
		"has a denial for another Team",
		"person_all_devices",
		async (seated) => {
			const { db, scope } = seated.editor;
			await ownEntry(seated);
			await deny(db, scope, await otherTeam(seated), seated.target);
		},
	],
	[
		"is denied for the Space",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			await denySpace(seated.editor, seated.target);
		},
	],
	[
		"was denied for the Space by an earlier recovery",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			await vetoSpace(seated.editor, await seated.editor.team(seated.target), seated.target);
		},
	],
	...(["device_id", "ed25519_key"] as const).map(
		(kind): Tie => [
			`is blocked by ${kind}`,
			"person_all_devices",
			async (seated) => {
				await ownEntry(seated);
				await revoke(seated.editor.db, seated.target, kind);
			},
		],
	),
	[
		"has a removal on record for an earlier key",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			await recordRemoval(seated.editor.db, seated.target, { publicKey: "old", keyId: "old" });
		},
	],
	[
		"is blocked, when its entry names an earlier key too",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated, { keyFingerprint: earlier.keyFingerprint });
			await revoke(seated.editor.db, seated.target, "device_id");
		},
	],
];

const byDevice = ({ target }: Seat, problem: Problem["problem"]): Problem => ({
	entry_kind: "device",
	entry_id: target.deviceId,
	problem,
});
const byPerson = ({ target }: Seat, problem: Problem["problem"]): Problem => ({
	entry_kind: "identity",
	entry_id: target.identityId,
	problem,
});
const byTeam = (teamId: string, problem: Problem["problem"]): Problem => ({
	entry_kind: "team",
	entry_id: teamId,
	problem,
});

const LOST: [string, Mode, (seated: Seat) => Promise<Problem[]>, DeviceOptions?][] = [
	[
		"the Team hasn't reviewed it",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated);
			return [byTeam(seated.teamId, "device_not_reviewed")];
		},
	],
	[
		"the Team hasn't reviewed it, and its own entry is out of date too",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated, { keyFingerprint: earlier.keyFingerprint });
			return [byTeam(seated.teamId, "device_not_reviewed")];
		},
	],
	[
		"another Team of its person hasn't reviewed it",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			return [byTeam(await otherTeam(seated, "reviewed_allowlist"), "device_not_reviewed")];
		},
	],
	[
		"the Team excludes it",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			await choose(seated.editor.db, seated.teamId, seated.target.entry, "excluded");
			return [byTeam(seated.teamId, "device_excluded")];
		},
	],
	[
		"another Team excludes it with an earlier key, and the Team hasn't reviewed it",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated);
			const other = await otherTeam(seated);
			const pin = { ...seated.target.entry, ...earlier };
			await choose(seated.editor.db, other, pin, "excluded");
			return [byTeam(other, "device_excluded")];
		},
	],
	[
		"its own entry names an earlier key",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated, { keyFingerprint: earlier.keyFingerprint });
			return [byDevice(seated, "device_changed")];
		},
	],
	[
		"its own entry names an earlier ownership record",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated, { ownershipBindingId: "earlier" });
			return [byDevice(seated, "device_changed")];
		},
	],
	[
		"its key ID belongs to another key",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			return [byDevice(seated, "device_key_unverified")];
		},
		{ keyIdOverride: "0".repeat(64) },
	],
	[
		"it isn't enrolled",
		"person_all_devices",
		async (seated) => {
			await ownEntry(seated);
			return [byDevice(seated, "device_not_enrolled")];
		},
		{ otherGroup: true },
	],
	...(
		[
			["has no ownership record", { omitBinding: true }],
			["has the ownership record of another coordinator", { coordinatorId: "elsewhere" }],
			["has an ownership record for another key", {}],
		] as [string, DeviceOptions][]
	).map(([name, options]): (typeof LOST)[number] => [
		`it ${name}, and its person's entry and another Team need a matching one`,
		"person_all_devices",
		async (seated) => {
			const { editor, target } = seated;
			await storeEntry(editor, identity(target.identityId));
			const teamId = await otherTeam(seated);
			if (name.endsWith("another key"))
				await setEnrollment(editor.db, target.deviceId, "key_id = ?", "0".repeat(64));
			return [byPerson(seated, "ownership_unverified"), byTeam(teamId, "ownership_unverified")];
		},
		options,
	]),
	[
		"another Team includes it with an earlier key",
		"person_all_devices",
		async (seated) => {
			const teamId = await otherTeam(seated, "reviewed_allowlist");
			await choose(seated.editor.db, teamId, { ...seated.target.entry, ...earlier }, "included");
			return [byTeam(teamId, "team_choice_changed")];
		},
	],
	[
		"another Team, which takes every device, includes it with an earlier key",
		"person_all_devices",
		async (seated) => {
			const teamId = await otherTeam(seated);
			await choose(seated.editor.db, teamId, { ...seated.target.entry, ...earlier }, "included");
			return [byTeam(teamId, "team_choice_changed")];
		},
	],
	...(
		[
			["has no roster", "DELETE FROM coordinator_teams WHERE team_id = ?"],
			["has an unfinished roster", "UPDATE coordinator_teams SET revision = 0 WHERE team_id = ?"],
		] as const
	).map(([name, change]): (typeof LOST)[number] => [
		`another Team ${name}, so it may refuse it`,
		"person_all_devices",
		async (seated) => {
			const { editor } = seated;
			await ownEntry(seated);
			const teamId = await otherTeam(seated);
			await editor.db.query("DELETE FROM coordinator_team_members WHERE team_id = ?", teamId);
			await editor.db.query(change, teamId);
			return [byTeam(teamId, "team_unavailable")];
		},
	]),
	[
		"another Team belongs to another group, so it may refuse it",
		"person_all_devices",
		async (seated) => {
			const { db, scope } = seated.editor;
			await ownEntry(seated);
			const teamId = `${db.prefix}-foreign`;
			await bindTeam(db, scope.otherGroup, teamId);
			await db.query(
				`INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
				 VALUES (?, 1, 'person_all_devices', 'admin', '2026-01-01T00:00:00.000Z')`,
				teamId,
			);
			await storeEntry(seated.editor, team(teamId));
			return [byTeam(teamId, "team_unavailable")];
		},
	],
	[
		"the Team includes it with an earlier key, so it may refuse it",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated);
			const pin = { ...seated.target.entry, ...earlier };
			await choose(seated.editor.db, seated.teamId, pin, "included");
			return [byTeam(seated.teamId, "team_choice_changed")];
		},
	],
	[
		"its records name different people, so the Team may refuse it",
		"reviewed_allowlist",
		async (seated) => {
			await ownEntry(seated);
			await setEnrollment(seated.editor.db, seated.target.deviceId, "identity_id = 'someone'");
			return [byTeam(seated.teamId, "ownership_unverified")];
		},
	],
];

function registerRefusedDevices(run: Run) {
	it.each(REFUSED)("ends the access, and names every other entry, of a device that %s", (...tie) =>
		run(async (editor) => {
			const [, mode, prepare, options] = tie;
			const seated = await seat(editor, mode, options);
			await prepare(seated);
			const others = (await editor.db.query(
				`SELECT kind AS entry_kind, subject_id AS entry_id FROM coordinator_space_audience_entries
				 WHERE scope_id = ? AND subject_id <> ? ORDER BY 1, 2`,
				editor.scope.scopeId,
				seated.teamId,
			)) as object[];
			expect(others.length).toBeGreaterThan(0);
			const lost = {
				scope_id: editor.scope.scopeId,
				device_id: seated.target.deviceId,
				problem: "device_refused",
				permanent: true,
			};
			const access = {
				ended: 1,
				lost_access: others.map((entry) => ({ ...lost, ...entry })),
				truncated: false,
			};
			expect(await preview(seated)).toEqual(access);
			expect(await record(seated)).toMatchObject({ status: "created", access });
			expect(await activeIn(editor)).toEqual([]);
		}),
	);
}

/** Its ownership record still names the person, so an edit has to say why the access ends. */
function registerUnenrolled(run: Run) {
	it("gives the reasons of an edit for a blocked device that is no longer enrolled", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const seated = await seat(editor, "person_all_devices", { otherGroup: true });
			const { deviceId, identityId } = seated.target;
			await storeEntry(editor, identity(identityId));
			await revoke(db, seated.target, "device_id");
			expect((await preview(seated)).lost_access).toEqual([
				expect.objectContaining(byPerson(seated, "device_refused")),
			]);

			await removePerson(db, scope.groupId, seated.teamId, identityId);
			const loss = { deviceId, entryKind: "identity", entryId: identityId };
			const lists = { loses: [deviceId], lostAccess: [{ ...loss, reason: "device_refused" }] };
			expect(await auditSpace(editor)).toMatchObject({ plan: lists });
			const request = await reviewed(editor, [team(seated.teamId), identity(identityId)]);
			expect(await commitSpaceAudience(editor.backend, request)).toMatchObject(lists);
		}));
}

function registerTies(run: Run) {
	it.each(KEEPS)("keeps a device that has %s", (_name, mode, tie, options) =>
		run(async (editor) => {
			const seated = await seat(editor, mode, options);
			await tie(seated);
			const nothing = { ended: 0, lost_access: [], truncated: false };
			expect(await preview(seated)).toEqual(nothing);
			expect(await record(seated)).toMatchObject({ status: "created", access: nothing });
			expect(await activeIn(editor)).toEqual([seated.target.deviceId]);
			expect(
				await editor.db.query(
					"SELECT * FROM coordinator_access_commits WHERE group_id = ?",
					editor.scope.groupId,
				),
			).toEqual([]);
		}),
	);

	it.each(ENDS)("ends the access of a device that %s", (_name, mode, tie, options) =>
		run(async (editor) => {
			const seated = await seat(editor, mode, options);
			await tie(seated);
			const access = { ended: 1, lost_access: [], truncated: false };
			expect(await preview(seated)).toEqual(access);
			expect(await record(seated)).toMatchObject({ status: "created", access });
			expect(await activeIn(editor)).toEqual([]);
			const audit = await auditSpace(editor);
			if ("plan" in audit) expect(audit.plan.loses).toEqual([]);
		}),
	);

	it.each(LOST)("ends the access of a device, and says why, when %s", (_name, mode, tie, options) =>
		run(async (editor) => {
			const seated = await seat(editor, mode, options);
			const problems = await tie(seated);
			const where = { scope_id: editor.scope.scopeId, device_id: seated.target.deviceId };
			const access = {
				ended: 1,
				lost_access: problems.map((problem) => ({ ...where, ...problem, permanent: true })),
				truncated: false,
			};
			expect(await preview(seated)).toEqual(access);
			expect(await record(seated)).toMatchObject({ status: "created", access });
			expect(await activeIn(editor)).toEqual([]);
		}),
	);
}

function registerRecords(run: Run) {
	it("writes a receipt, an audit row and the event", () =>
		run(async (editor) => {
			const { db, scope, admin } = editor;
			const seated = await seat(editor);
			const { deviceId, identityId } = seated.target;
			await record(seated);
			expect(await db.query(AUDIT, scope.scopeId)).toEqual([
				{
					action: "revoke",
					device_id: deviceId,
					status: "revoked",
					membership_epoch: 3,
					previous_status: "active",
					previous_membership_epoch: 2,
					actor_type: "team_member_removal",
					actor_id: admin.deviceId,
					outcome_applied: 1,
					receipt_status: "revoked",
				},
			]);
			expect(
				await db.query(
					`SELECT kind, event, subject_id, revision, plan_digest, signed_by_device_id
					 FROM coordinator_access_commits WHERE group_id = ?`,
					scope.groupId,
				),
			).toEqual([
				{
					kind: "event",
					event: "team_member_removed",
					subject_id: identityId,
					revision: null,
					plan_digest: null,
					signed_by_device_id: null,
				},
			]);
		}));
}

function registerRepeats(run: Run) {
	it("answers the same when repeated, and ends what has become active since", () =>
		run(async (editor) => {
			const { db } = editor;
			const seated = await seat(editor);
			await ownEntry(seated, { ownershipBindingId: "earlier" });
			const first = await record(seated);
			const before = await snapshot(db);
			expect(await record(seated)).toEqual({ ...first, status: "existing" });
			expect(await snapshot(db)).toEqual(before);

			const second = await managedSpace(editor, "second", team(seated.teamId));
			await join(second, seated.target);
			expect(await record(seated)).toMatchObject({ status: "existing", access: { ended: 2 } });
			expect(await activeIn(second)).toEqual([]);
		}));

	it("counts only what the removal from this Team ended", () =>
		run(async (editor) => {
			const seated = await seat(editor);
			const other = await editor.team(seated.target);
			const second = await managedSpace(editor, "second", team(other));
			await join(second, seated.target);
			expect(await record(seated)).toMatchObject({ access: { ended: 1 } });
			expect(await activeIn(second)).toEqual([seated.target.deviceId]);
			expect(await record({ ...seated, teamId: other })).toMatchObject({ access: { ended: 1 } });
			expect(await activeIn(second)).toEqual([]);
			const bystander = await editor.device("bystander");
			const removal = await record({ ...seated, target: bystander });
			expect(removal).toMatchObject({ status: "created", access: { ended: 0 } });
		}));
}

function registerScope(run: Run) {
	it("changes every active Space that names the Team, and no other", () =>
		run(async (editor) => {
			const seated = await seat(editor);
			const { target, teamId } = seated;
			const teammate = await editor.device("teammate", { membership: true });
			await editor.db.query(
				"INSERT INTO coordinator_team_members VALUES (?, ?)",
				teamId,
				teammate.identityId,
			);
			const named = await managedSpace(editor, "named", team(teamId));
			// Its entry is out of date, which would end the access in a Space that names the Team.
			const stale = { ...target.entry, keyFingerprint: earlier.keyFingerprint };
			const unrelated = await managedSpace(editor, "unrelated", stale);
			for (const space of [named, unrelated]) await join(space, target);

			expect(await record(seated)).toMatchObject({ access: { ended: 2 } });

			expect(await activeIn(editor)).toEqual([teammate.deviceId]);
			expect(await activeIn(named)).toEqual([]);
			expect(await activeIn(unrelated)).toEqual([target.deviceId]);
		}));

	it.each([
		["is archived", "status = 'archived'"],
		["has moved to another group", "group_id = 'elsewhere'"],
		["names another coordinator", "coordinator_id = 'elsewhere'"],
		["has local authority", "authority_type = 'local'"],
	])("leaves the memberships of a Space alone that %s", (_name, assignment) =>
		run(async (editor) => {
			const seated = await seat(editor);
			await editor.db.query(
				`UPDATE coordinator_scopes SET ${assignment} WHERE scope_id = ?`,
				editor.scope.scopeId,
			);
			expect(await record(seated)).toMatchObject({ access: { ended: 0 } });
			expect(await activeIn(editor)).toEqual([seated.target.deviceId]);
		}),
	);
}

const numbers = (count: number) =>
	`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;

/** Adds this many Spaces with long IDs that name the Team. SQL that joins `n` can use their IDs. */
async function manySpaces({ editor: { db, scope }, teamId }: Seat, count: number) {
	const id = `'${db.prefix}-many-${"字".repeat(200)}' || i`;
	await db.query(
		`INSERT INTO coordinator_scopes (scope_id, label, kind, authority_type, coordinator_id,
		  group_id, membership_epoch, status, created_at, updated_at) ${numbers(count)}
		 SELECT ${id}, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
		  status, created_at, updated_at FROM n JOIN coordinator_scopes WHERE scope_id = ?`,
		scope.scopeId,
	);
	await db.query(
		`INSERT INTO coordinator_managed_scopes ${numbers(count)} SELECT ${id}, ?, ?, 1 FROM n`,
		scope.coordinatorId,
		scope.groupId,
	);
	await db.query(
		`INSERT INTO coordinator_space_audience_entries ${numbers(count)}
		 SELECT ${id}, 'team', ?, NULL, NULL FROM n`,
		teamId,
	);
	return id;
}

/** Gives the device a membership in each of them, and an entry for an earlier key. */
async function joinMany({ db }: Editor, id: string, count: number, { deviceId }: Device) {
	await db.query(
		`INSERT INTO coordinator_scope_memberships
		 (scope_id, device_id, membership_epoch, updated_at) ${numbers(count)}
		 SELECT ${id}, ?, 2, 'then' FROM n`,
		deviceId,
	);
	await db.query(
		`INSERT INTO coordinator_space_audience_entries ${numbers(count)}
		 SELECT ${id}, 'device', ?, ?, NULL FROM n`,
		deviceId,
		earlier.keyFingerprint,
	);
}

function registerLarge(run: Run) {
	it(
		"ends more memberships in one request than an edit can change",
		() =>
			run(async (editor) => {
				const { db } = editor;
				const seated = await seat(editor);
				const { identityId } = seated.target;
				const id = await manySpaces(seated, 500);
				await joinMany(editor, id, 500, seated.target);
				// Long IDs, so that what the write compares needs more than one of D1's largest values.
				const quotes = '"'.repeat(220);
				for (const name of ["b", "c", "d"])
					await joinMany(editor, id, 500, await editor.device(name + quotes, { identityId }));
				const last = await editor.device(`e${quotes}`, { identityId });
				await joinMany(editor, id, 500, last);

				const { access: previewed, digest } = await reviewedRemoval(seated);

				expect(previewed).toMatchObject({ ended: 2_501, truncated: true });
				expect(previewed.lost_access).toHaveLength(1_000);
				// Changes one reason that is past those that the preview lists.
				await db.query(
					`DELETE FROM coordinator_space_audience_entries WHERE kind = 'device' AND subject_id = ?
				 AND scope_id = (SELECT max(scope_id) FROM coordinator_space_audience_entries
				  WHERE subject_id = ?)`,
					last.deviceId,
					last.deviceId,
				);
				await expect(recordReviewed(seated, digest)).rejects.toThrow("team_member_removal_changed");
				const again = await reviewedRemoval(seated);
				expect(again.access).toEqual(previewed);
				const sizes: number[] = [];
				const operations = removalOperations({
					batch: (statements) => {
						for (const value of statements.flatMap(({ values }) => values))
							if (typeof value === "string") sizes.push(new TextEncoder().encode(value).length);
						return db.batch(statements);
					},
				});
				const reviewed = { ...removalOf(seated), digest: again.digest };
				expect(await operations.recordTeamMemberRemoval(reviewed)).toMatchObject({
					access: previewed,
				});
				expect(Math.max(...sizes)).toBeLessThanOrEqual(2_000_000);
				expect(sizes.filter((size) => size > 100_000).length).toBeGreaterThan(1);
				expect(
					await db.query(
						`SELECT count(*) AS active FROM coordinator_scope_memberships
					 WHERE status = 'active' AND scope_id LIKE ? || '%'`,
						db.prefix,
					),
				).toEqual([{ active: 0 }]);
			}),
		20_000,
	);
}

/** A device that the Team would admit, in a Space that doesn't name the Team yet. */
async function seedMember(editor: Editor) {
	const target = await editor.device("target");
	const teamId = await editor.team(target);
	return { seated: { editor, teamId, target }, entries: [team(teamId)] };
}

/** Every way in which an enrolled device gets its person without an edit of the Space or Team. */
const BECOMES_MEMBERS: [
	name: string,
	problem: Problem["problem"],
	before: string,
	labels: boolean,
	owns: boolean,
][] = [
	["gets its first ownership record", "device_not_reviewed", "NULL", true, true],
	["moves to the member from someone else", "device_not_reviewed", "'someone'", true, true],
	["accepts an invitation", "ownership_unverified", "NULL", true, false],
	[
		"has an ownership record that its enrollment lacks",
		"ownership_unverified",
		"NULL",
		false,
		true,
	],
];

function registerBecomesMembers(run: Run) {
	it.each(BECOMES_MEMBERS)(
		"ends the access of a device that %s after the last edit",
		(_name, problem, before, labels, owns) =>
			run(async (editor) => {
				const { db, scope } = editor;
				const teammate = await editor.device("teammate");
				const { identityId } = teammate;
				const teamId = await editor.team(teammate, "reviewed_allowlist");
				await choose(db, teamId, teammate.entry, "included");
				const target = await editor.device("target", { omitBinding: true, identityId });
				await setEnrollment(db, target.deviceId, `identity_id = ${before}`);
				const entries = [team(teamId), { ...target.entry, ownershipBindingId: null }];
				const both = [target.deviceId, teammate.deviceId];
				expect(await editor.edit(entries)).toMatchObject({ kind: "committed", gains: both });

				// What the commits of these events write.
				if (labels) await setEnrollment(db, target.deviceId, "identity_id = ?", identityId);
				if (owns) await bindOwner(editor, target, identityId);

				const seated = { editor, teamId, target };
				const lost = { entry_kind: "team", entry_id: teamId, problem, permanent: true };
				const access = {
					ended: 2,
					lost_access: [{ scope_id: scope.scopeId, device_id: target.deviceId, ...lost }],
					truncated: false,
				};
				expect(await preview(seated)).toEqual(access);
				expect(await record(seated)).toMatchObject({ status: "created", access });
				expect(await activeIn(editor)).toEqual([]);
			}),
	);

	it("leaves such a device no membership for the removal to end when an edit comes first", () =>
		run(async (editor) => {
			const { db } = editor;
			const teammate = await editor.device("teammate");
			const teamId = await editor.team(teammate, "reviewed_allowlist");
			const target = await editor.device("target", { omitBinding: true });
			const { identityId } = teammate;
			const entries = [team(teamId), { ...target.entry, ownershipBindingId: null }];
			expect(await editor.edit(entries)).toMatchObject({ gains: [target.deviceId] });
			await setEnrollment(db, target.deviceId, "identity_id = ?", identityId);
			await bindOwner(editor, target, identityId);
			expect(await editor.edit(entries)).toMatchObject({ loses: [target.deviceId] });
			expect(await record({ editor, teamId, target: teammate })).toMatchObject({
				access: { ended: 0, lost_access: [] },
			});
		}));
}

const bindOwner = ({ db, scope }: Editor, { deviceId, keyId }: Device, identityId: string) =>
	db.query(
		`INSERT INTO coordinator_device_ownership_bindings
		 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
		 VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'synthetic-source', 'then')`,
		deviceId,
		keyId,
		identityId,
		scope.coordinatorId,
		`${deviceId}-binding`,
	);

/** A Team that takes reviewed devices only never had this person, so their own entry goes on. */
function registerStrangers(run: Run) {
	it("ends nothing for a person who was never on the roster, before or after an edit", () =>
		run(async (editor) => {
			const teammate = await editor.device("teammate");
			const teamId = await editor.team(teammate, "reviewed_allowlist");
			const [early, late] = [await editor.device("early"), await editor.device("late")];
			const entries = [team(teamId), early.entry, late.entry];
			const nothing = { ended: 0, lost_access: [], truncated: false };

			expect(await record({ editor, teamId, target: early })).toMatchObject({ access: nothing });
			expect(await editor.edit(entries)).toMatchObject({
				kind: "committed",
				gains: [early.deviceId, late.deviceId],
			});
			const seated = { editor, teamId, target: late };
			expect(await preview(seated)).toEqual(nothing);
			expect(await record(seated)).toMatchObject({ access: nothing });

			expect(await activeIn(editor)).toEqual([early.deviceId, late.deviceId]);
			expect(await editor.edit(entries)).toMatchObject({ gains: [], loses: [] });
		}));
}

function registerRaces(run: Run) {
	it("ends what an edit gave just before the removal", () =>
		run(async (editor) => {
			const { seated, entries } = await seedMember(editor);
			expect(await editor.edit(entries)).toMatchObject({ gains: [seated.target.deviceId] });
			expect(await record(seated)).toMatchObject({ access: { ended: 1 } });
			expect(await activeIn(editor)).toEqual([]);
			expect(await editor.edit(entries)).toMatchObject({ kind: "committed", gains: [] });
		}));

	it("stops an edit that was previewed before the removal", () =>
		run(async (editor) => {
			const { seated, entries } = await seedMember(editor);
			const request = await reviewed(editor, entries);
			expect(await record(seated)).toMatchObject({ access: { ended: 0 } });
			expect(await commitSpaceAudience(editor.backend, request)).toEqual(
				refused("audience_plan_changed"),
			);
			expect(await activeIn(editor)).toEqual([]);
		}));

	it("stops an edit when the removal is recorded while it is being written", () =>
		run(async (editor) => {
			const { seated, entries } = await seedMember(editor);
			const request = await reviewed(editor, entries);
			const batch = async (statements: AuthLinkStatement[]) => {
				await record(seated);
				return editor.backend.batch(statements);
			};
			expect(await commitSpaceAudience({ ...editor.backend, batch }, request)).toEqual(
				refused("audience_plan_changed"),
			);
			expect(await activeIn(editor)).toEqual([]);
		}));
}

const takeOut = ({ editor }: Seat, { deviceId }: Device) =>
	editor.db.query(
		"DELETE FROM coordinator_space_audience_entries WHERE scope_id = ? AND subject_id = ?",
		editor.scope.scopeId,
		deviceId,
	);

/** The person's other devices: one with its own entry in the Space, and one without access. */
type Others = { readonly kept: Device; readonly idle: Device };

/** Each changes what the removal would end, or why. */
const EFFECT_CHANGES: [string, (seated: Seat, others: Others) => Promise<unknown>][] = [
	["another device of the person gets access", ({ editor }, { idle }) => join(editor, idle)],
	["a device that was going to lose access keeps it", (seated) => ownEntry(seated)],
	[
		"a device is going to lose access for another reason",
		(seated) => ownEntry(seated, { keyFingerprint: earlier.keyFingerprint }),
	],
	["a device that was going to keep access loses it", (seated, { kept }) => takeOut(seated, kept)],
];

function registerReviewed(run: Run) {
	it("records and ends exactly what the preview named", () =>
		run(async (editor) => {
			const seated = await seat(editor);
			await ownEntry(seated, { keyFingerprint: earlier.keyFingerprint });
			const { access, digest } = await reviewedRemoval(seated);
			expect(access).toMatchObject({ ended: 1, lost_access: [{ problem: "device_changed" }] });
			const result = await recordReviewed(seated, digest);
			expect(result).toMatchObject({ status: "created", access });
			expect(await activeIn(editor)).toEqual([]);
		}));
}

function registerChangedEffects(run: Run) {
	it.each(EFFECT_CHANGES)("records nothing when %s", (_name, change) =>
		run(async (editor) => {
			const { db } = editor;
			const seated = await seat(editor);
			const { identityId } = seated.target;
			const kept = await editor.device("kept", { membership: true, identityId });
			await storeEntry(editor, kept.entry);
			const others = { kept, idle: await editor.device("idle", { identityId }) };
			const { digest } = await reviewedRemoval(seated);

			// Between the check of the digest and the write.
			let raced = false;
			const operations = removalOperations({
				batch: async (statements) => {
					if (statements.length === 1) return db.batch(statements);
					raced = true;
					await change(seated, others);
					const before = await snapshot(db);
					return db.batch(statements).finally(async () => {
						expect(await snapshot(db)).toEqual(before);
					});
				},
			});
			await expect(
				operations.recordTeamMemberRemoval({ ...removalOf(seated), digest }),
			).rejects.toThrow(/^team_member_removal_changed$/u);
			expect(raced).toBe(true);

			// The change is stored now, so it comes before the check.
			const before = await snapshot(db);
			await expect(recordReviewed(seated, digest)).rejects.toThrow("team_member_removal_changed");
			expect(await snapshot(db)).toEqual(before);
			const { digest: current } = await reviewedRemoval(seated);
			expect(await recordReviewed(seated, current)).toMatchObject({ status: "created" });
		}),
	);
}

let unverifiedKeyIds = 0;
/** A key ID that belongs to no key, and that no other test uses. */
const unverifiedKeyId = () => String(++unverifiedKeyIds).padStart(64, "0");
const setKeyId = ({ editor, target }: Seat, keyId: string) =>
	setEnrollment(editor.db, target.deviceId, "key_id = ?", keyId);

/** Each changes the key of a device whose own entry can keep its access. */
const KEY_CHANGES: {
	name: string;
	verified: boolean;
	change: (seated: Seat) => Promise<unknown>;
	recorded: boolean;
}[] = [
	{
		name: "is replaced by another verified key",
		verified: true,
		change: async ({ editor, target }) => {
			const { publicKey, keyId, entry } = await editor.device("spare", {
				otherGroup: true,
				omitBinding: true,
			});
			const columns = "public_key = ?, fingerprint = ?, key_id = ?";
			const values = [publicKey, entry.keyFingerprint, keyId];
			await setEnrollment(editor.db, target.deviceId, columns, ...values);
		},
		recorded: false,
	},
	{
		name: "can be verified now",
		verified: false,
		change: async (seated) => {
			const keyId = await ed25519KeyIdForRevocation(seated.target.publicKey);
			if (!keyId) throw new Error("invalid synthetic fixture key");
			await setKeyId(seated, keyId);
		},
		recorded: false,
	},
	{
		name: "is replaced by another one that can't be verified",
		verified: false,
		change: (seated) => setKeyId(seated, unverifiedKeyId()),
		recorded: false,
	},
	{
		// It counts as it did in the preview, so the removal ends what the admin reviewed.
		name: "can't be verified anymore",
		verified: true,
		change: (seated) => setKeyId(seated, unverifiedKeyId()),
		recorded: true,
	},
];

/** Changes a key once, right after the removal has checked the keys or right before its write. */
function changingKeys(db: AudienceFixture, when: string, change: () => Promise<unknown>) {
	const state = { changed: false, before: [] as unknown };
	const once = async () => {
		if (state.changed) return;
		state.changed = true;
		await change();
		state.before = await snapshot(db);
	};
	const operations = removalOperations({
		batch: async (statements) => {
			if (when === "the write" && statements.length > 1) await once();
			const results = await db.batch(statements);
			const checksKeys = statements.some(({ sql }) => sql.includes("AS publicKey"));
			if (when === "the key check" && checksKeys) await once();
			return results;
		},
	});
	return { operations, state };
}

function registerKeyChanges(run: Run) {
	const cells = KEY_CHANGES.flatMap((cell) => [
		{ ...cell, moment: "right after the key check", when: "the key check" },
		{ ...cell, moment: "right before the write", when: "the write" },
	]);
	it.each(cells)(
		"ends only what was reviewed when a key $name $moment",
		({ verified, change, recorded, when }) =>
			run(async (editor) => {
				const { db } = editor;
				const options = verified ? {} : { keyIdOverride: unverifiedKeyId() };
				const seated = await seat(editor, "person_all_devices", options);
				await ownEntry(seated);
				const { deviceId, identityId } = seated.target;
				const lost = await editor.device("lost", { membership: true, identityId });
				const { access, digest } = await reviewedRemoval(seated);
				const kept = verified ? [deviceId] : [];
				expect(access.ended).toBe(2 - kept.length);

				const { operations, state } = changingKeys(db, when, () => change(seated));
				const result = operations.recordTeamMemberRemoval({ ...removalOf(seated), digest });
				if (recorded) {
					expect(await result).toMatchObject({ status: "created", access });
					expect(await activeIn(editor)).toEqual(kept);
				} else {
					await expect(result).rejects.toThrow(/^team_member_removal_changed$/u);
					expect(await snapshot(db)).toEqual(state.before);
					expect(await activeIn(editor)).toEqual([lost.deviceId, deviceId].sort());
				}
				expect(state.changed).toBe(true);
			}),
	);
}

function registerOtherPreviews(run: Run) {
	it("records when only another person's access and another Team have changed", () =>
		run(async (editor) => {
			const { db } = editor;
			const seated = await seat(editor);
			const { digest } = await reviewedRemoval(seated);
			const stranger = await editor.device("stranger", { membership: true });
			await storeEntry(editor, stranger.entry);
			const unrelated = await editor.team(stranger);
			await db.query("INSERT INTO coordinator_team_members VALUES (?, 'newcomer')", unrelated);
			expect(await recordReviewed(seated, digest)).toMatchObject({ access: { ended: 1 } });
			expect(await activeIn(editor)).toEqual([stranger.deviceId]);
		}));

	it("records nothing for a preview of another removal", () =>
		run(async (editor) => {
			const seated = await seat(editor);
			const stranger = await editor.device("stranger");
			const other = { ...seated, target: stranger };
			const { digest } = await reviewedRemoval({ ...seated, teamId: await editor.team(stranger) });
			const before = await snapshot(editor.db);
			for (const removal of [seated, other])
				await expect(recordReviewed(removal, digest)).rejects.toThrow(
					"team_member_removal_changed",
				);
			expect(await snapshot(editor.db)).toEqual(before);
		}));
}

const DENIALS = "coordinator_space_device_denials";
/** Damage that leaves the SQL of the removal working, and damage that breaks it. */
const DAMAGE: [name: string, damage: string][] = [
	["a trigger is lost", "DROP TRIGGER coordinator_space_device_denial_no_delete"],
	["a table is lost", `DROP TABLE ${DENIALS}`],
];

/** Puts back whatever is missing of the table. */
async function repairDenials(db: AudienceFixture, definitions: Definition[]) {
	const left = await denialDefinitions(db);
	for (const { name, sql } of definitions)
		if (!left.some((found) => found.name === name)) await db.query(sql);
}
type Definition = { name: string; sql: string };
const denialDefinitions = async (db: AudienceFixture) =>
	(await db.query(
		`SELECT name, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL
		 ORDER BY type <> 'table'`,
		DENIALS,
	)) as Definition[];

function registerDamage(run: Run) {
	const cells = [false, true].flatMap((withDigest) =>
		DAMAGE.map(([name, damage]) => ({ name, damage, withDigest })),
	);
	it.each(cells)(
		"records the removal, and ends the access after the repair, when $name after the check (with a digest: $withDigest)",
		({ damage, withDigest }) =>
			run(async (editor) => {
				const { db } = editor;
				const seated = await seat(editor);
				const digest = withDigest ? (await reviewedRemoval(seated)).digest : null;
				const definitions = await denialDefinitions(db);
				let damaged = false;
				const operations = removalOperations({
					batch: async (statements) => {
						if (!damaged && statements.length > 1) {
							damaged = true;
							await db.query(damage);
						}
						return db.batch(statements);
					},
				});
				try {
					await expect(
						operations.recordTeamMemberRemoval({ ...removalOf(seated), digest }),
					).rejects.toThrow("scope_membership_authority_unavailable");
					expect(damaged).toBe(true);
					expect(
						await db.query(
							"SELECT identity_id FROM coordinator_team_member_removals WHERE group_id = ?",
							editor.scope.groupId,
						),
					).toEqual([{ identity_id: seated.target.identityId }]);
					expect(await activeIn(editor)).toEqual([seated.target.deviceId]);
				} finally {
					await repairDenials(db, definitions);
				}
				expect(await record(seated)).toMatchObject({ status: "existing", access: { ended: 1 } });
				expect(await activeIn(editor)).toEqual([]);
			}),
	);
}

function registerQuickRepair(run: Run) {
	it("answers unavailable, and records the removal, when the damage is repaired right after", () =>
		run(async (editor) => {
			const { db } = editor;
			const seated = await seat(editor);
			const definitions = await denialDefinitions(db);
			let damaged = false;
			const operations = removalOperations({
				batch: async (statements) => {
					if (damaged || statements.length === 1) return db.batch(statements);
					damaged = true;
					await db.query("DROP TRIGGER coordinator_space_device_denial_no_delete");
					try {
						return await db.batch(statements);
					} finally {
						await repairDenials(db, definitions);
					}
				},
			});
			await expect(operations.recordTeamMemberRemoval(removalOf(seated))).rejects.toThrow(
				"scope_membership_authority_unavailable",
			);
			expect(await activeIn(editor)).toEqual([seated.target.deviceId]);
			expect(await record(seated)).toMatchObject({ status: "existing", access: { ended: 1 } });
		}));
}

/** What the removal writes in a group whose Spaces aren't managed here: the removal and no more. */
function registerOtherGroups(withFixture: WithFixture) {
	const run = audienceRun(withFixture, 170_000);
	it.each(["open", "frozen"] as const)("only records the removal in a group that is %s", (state) =>
		run(async (context) => {
			const { db, scope } = context;
			const target = await context.device("target", { membership: true });
			const teamId = await context.team(target);
			if (state === "frozen") {
				await adoptSpace(context, state);
				await storeEntry(context, team(teamId));
			}
			const input = { groupId: scope.groupId, teamId, identityId: target.identityId };
			const before = await snapshot(db);

			expect(await removalOperations(db).previewTeamMemberRemoval(input)).toBeNull();
			expect(await snapshot(db)).toEqual(before);
			const reviewed = { ...input, digest: "f".repeat(64) };
			await expect(removalOperations(db).recordTeamMemberRemoval(reviewed)).rejects.toThrow(
				"team_member_removal_changed",
			);
			expect(await snapshot(db)).toEqual(before);
			const result = await removalOperations(db).recordTeamMemberRemoval(input);

			expect(Object.keys(result).sort()).toEqual(["removal", "status"]);
			const after = await snapshot(db);
			const changed = after.records.filter(
				(rows, index) => JSON.stringify(rows) !== JSON.stringify(before.records[index]),
			);
			expect(changed).toEqual([expect.arrayContaining([result.removal])]);
		}),
	);

	it("previews and records nothing for an unknown group", () =>
		run(async ({ db }) => {
			const input = { groupId: "nowhere", teamId: "team", identityId: "person" };
			const reviewed = { ...input, digest: "f".repeat(64) };
			await expect(removalOperations(db).recordTeamMemberRemoval(reviewed)).rejects.toThrow(
				"group_not_found",
			);
			await expect(removalOperations(db).previewTeamMemberRemoval(input)).rejects.toThrow(
				"group_not_found",
			);
		}));
}

type WithFixture = (use: (db: AudienceFixture) => Promise<void>) => Promise<void>;

/** The rules that both stores share. */
/**
 * The history trigger of 0069 writes in the statement that records a removal. `insertChanges` is
 * what the database then counts for it. A released coordinator reads only 1 as a new removal.
 */
function registerHistoryTrigger(run: Run, insertChanges: number) {
	it("ends access and reports a new removal while the history trigger writes", () =>
		run(async (editor) => {
			const seated = await seat(editor);
			const counted: unknown[] = [];
			const operations = removalOperations({
				batch: async (statements) => {
					const results = await editor.db.batch(statements);
					const insert = statements.findIndex(({ sql }) =>
						sql.startsWith("INSERT INTO coordinator_team_member_removals"),
					);
					if (insert >= 0)
						counted.push((results[insert] as { meta: { changes: number } }).meta.changes);
					return results;
				},
			});

			const recorded = await operations.recordTeamMemberRemoval(removalOf(seated));

			expect(counted).toEqual([insertChanges]);
			expect(recorded).toMatchObject({ status: "created", access: { ended: 1 } });
			expect(await activeIn(editor)).toEqual([]);
			// A repeat writes nothing, so it is still the same removal.
			const repeated = await operations.recordTeamMemberRemoval(removalOf(seated));
			expect(repeated).toMatchObject({ status: "existing", removal: recorded.removal });
			expect(counted).toEqual([insertChanges, 0]);
		}));
}

/** A history that can't take the copy, or that says what nothing may yet write. */
function registerUnusableHistory(run: Run) {
	it("keeps neither a removal nor its effects when its history copy fails", () =>
		run(async (editor) => {
			const { db } = editor;
			const seated = await seat(editor);
			const operations = removalOperations(db);
			const earlier = { ...removalOf(seated), identityId: "earlier-person" };
			await operations.recordTeamMemberRemoval(earlier);
			const history = () => db.query("SELECT * FROM coordinator_team_membership_events");
			await db.query(`CREATE TRIGGER history_copy_fails
			 BEFORE INSERT ON coordinator_team_membership_events
			 BEGIN SELECT RAISE(ABORT, 'history_copy_failed'); END`);
			const before = [await snapshot(db), await history()];

			await expect(record(seated)).rejects.toThrow("history_copy_failed");

			expect([await snapshot(db), await history()]).toEqual(before);
			await db.query("DROP TRIGGER history_copy_fails");
			expect(await record(seated)).toMatchObject({ status: "created", access: { ended: 1 } });
			expect(await activeIn(editor)).toEqual([]);
		}));

	it("gives a removed person nothing back for a readmission in the history", () =>
		run(async (editor) => {
			const seated = await seat(editor);
			await record(seated);
			// The plan of a fresh read of the Space.
			const audit = async () => {
				const answer = await auditSpace(editor);
				if (!("plan" in answer)) throw new Error(answer.reason);
				// How long the reads took isn't part of what they say.
				return { ...answer.plan, batchMs: 0 };
			};
			const before = await audit();

			await editor.db.query(
				`INSERT INTO coordinator_team_membership_events (group_id, team_id, identity_id, kind,
				 occurred_at) VALUES (?, ?, ?, 'readmitted', 'at')`,
				editor.scope.groupId,
				seated.teamId,
				seated.target.identityId,
			);

			expect(await audit()).toEqual(before);
			expect(await record(seated)).toMatchObject({ status: "existing" });
			expect(await activeIn(editor)).toEqual([]);
		}));
}

export function registerRemovalAccessTests(withFixture: WithFixture, insertChanges: number) {
	const run = editorRun(audienceRun(withFixture, 160_000));
	describe("entries", () => {
		registerTies(run);
		registerRefusedDevices(run);
		registerUnenrolled(run);
	});
	describe("records", () => {
		registerRecords(run);
		registerRepeats(run);
		registerHistoryTrigger(run, insertChanges);
		registerUnusableHistory(run);
	});
	describe("Spaces", () => {
		registerScope(run);
		registerLarge(run);
	});
	describe("people on the roster", () => {
		registerStrangers(run);
		registerBecomesMembers(run);
	});
	describe("edits at the same time", () => registerRaces(run));
	describe("reviewed removals", () => {
		registerReviewed(run);
		registerChangedEffects(run);
		registerKeyChanges(run);
		registerOtherPreviews(run);
	});
	describe("damaged storage", () => {
		registerDamage(run);
		registerQuickRepair(run);
	});
	describe("other groups", () => registerOtherGroups(withFixture));
}
