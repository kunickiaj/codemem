import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	type AudienceRun,
	addSpace,
	audienceRun,
	choose,
	claimDevice,
	identity,
	removePerson,
	revoke,
	setEnrollment,
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { type AudienceCommit, commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	type AudienceEdit,
	planSpaceAudience,
	readSpaceAudience,
} from "./coordinator-space-audience-plan.js";
import {
	adoptSpace,
	audienceBackend,
	CHANGES,
	denySpace,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";

import { AUDIENCE_ACTOR_TYPE, membershipStatements } from "./coordinator-space-membership-write.js";

type Entries = AudienceEdit["entries"];
type Device = Awaited<ReturnType<AudienceContext["device"]>>;

export function commitBackend(db: AudienceFixture) {
	const { first, readBatch } = audienceBackend(db);
	const batch = (statements: AuthLinkStatement[]) =>
		db.batch(statements.map(({ sql, values }) => ({ sql, values: values as string[] })));
	return { first, readBatch, batch };
}

export interface Editor extends AudienceContext {
	admin: Device;
	/** Previews the edit and commits what the preview says, unless `change` says otherwise. */
	edit(entries: Entries, change?: Partial<AudienceCommit>): ReturnType<typeof commitSpaceAudience>;
	backend: ReturnType<typeof commitBackend>;
}

/** The commit request for an edit, with the digest of its preview. */
export async function reviewed(
	{ db, scope, admin }: Pick<Editor, "db" | "scope" | "admin">,
	entries: Entries,
	returning?: readonly string[],
): Promise<AudienceCommit> {
	const { groupId, scopeId } = scope;
	const audience = await readSpaceAudience(audienceBackend(db), scope);
	const revision = audience.kind === "audience" ? audience.revision : 0;
	const edit = { groupId, scopeId, revision, entries, ...(returning && { returning }) };
	const preview = await planSpaceAudience(audienceBackend(db), edit);
	return {
		...edit,
		digest: "plan" in preview ? preview.plan.digest : "f".repeat(64),
		adminDevicesUpgraded: true,
		signedBy: { deviceId: admin.deviceId, publicKey: admin.publicKey },
	};
}

const MEMBERS = `SELECT device_id, role, status, membership_epoch, coordinator_id, group_id,
 manifest_hash FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id`;
export const AUDIT = `SELECT a.action, a.device_id, a.status, a.membership_epoch, a.previous_status,
 a.previous_membership_epoch, a.actor_type, a.actor_id, r.outcome_applied, r.status AS receipt_status
 FROM coordinator_scope_membership_audit_log a
 JOIN coordinator_scope_membership_effect_receipts r ON r.effect_id = a.effect_id
 WHERE a.scope_id = ? ORDER BY a.device_id`;

/** The request of each stored revocation, by Space and device. */
export async function storedEndings({ db, scope }: Pick<Editor, "db" | "scope">) {
	const rows = (await db.query(
		`SELECT device_id, request_json FROM coordinator_scope_membership_effect_receipts
		 WHERE scope_id = ? AND action = 'revoke' ORDER BY device_id`,
		scope.scopeId,
	)) as { device_id: string; request_json: string }[];
	return rows.map((row) => ({ deviceId: row.device_id, ...JSON.parse(row.request_json) }));
}

export type EditorRun = (test: (editor: Editor) => Promise<void>) => Promise<void>;

export const refused = (reason: string) => expect.objectContaining({ kind: "refused", reason });

/** Runs an edit that has to be refused, and checks that it wrote nothing. */
export async function expectNothingWritten(
	{ db }: Pick<Editor, "db">,
	reason: string,
	commit: () => Promise<unknown>,
) {
	const before = await snapshot(db);
	expect(await commit()).toEqual(refused(reason));
	expect(await snapshot(db)).toEqual(before);
}

/** Keeps one device, removes one and adds one. */
async function editThree(editor: Editor) {
	const { device, edit } = editor;
	const kept = await device("kept", { membership: true });
	const lost = await device("lost", { membership: true });
	const gained = await device("gained");
	await storeEntry(editor, identity("earlier"));
	const result = await edit([kept.entry, gained.entry]);
	if (result.kind !== "committed") throw new Error(result.reason);
	return { kept, lost, gained, result };
}

function registerWrites(run: EditorRun) {
	it("replaces the audience and records the edit", () =>
		run(async (editor) => {
			const { db, scope, admin } = editor;
			const { kept, lost, gained, result } = await editThree(editor);

			const lists = { gains: [gained.deviceId], loses: [lost.deviceId], staysRemoved: [] };
			expect(result).toMatchObject({ revision: 4, ...lists, unchanged: [kept.deviceId] });
			const audience = await readSpaceAudience(audienceBackend(db), scope);
			expect(audience).toMatchObject({ revision: 4, entries: [gained.entry, kept.entry] });
			expect(
				await db.query(
					`SELECT group_id, kind, subject_id, revision, plan_digest, signed_by_device_id
					 FROM coordinator_access_commits WHERE commit_id = ?`,
					result.commitId,
				),
			).toEqual([
				{
					group_id: scope.groupId,
					kind: "audience_edit",
					subject_id: scope.scopeId,
					revision: 4,
					plan_digest: result.digest,
					signed_by_device_id: admin.deviceId,
				},
			]);
		}));

	it("changes exactly the memberships of the preview", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			await db.query(
				"UPDATE coordinator_scopes SET manifest_hash = 'manifest' WHERE scope_id = ?",
				scope.scopeId,
			);
			const { kept, lost, gained } = await editThree(editor);

			const old = { role: "member", coordinator_id: null, group_id: null, manifest_hash: null };
			const active = { status: "active", membership_epoch: 2 };
			expect(await db.query(MEMBERS, scope.scopeId)).toEqual([
				{
					device_id: gained.deviceId,
					role: "member",
					...active,
					coordinator_id: scope.coordinatorId,
					group_id: scope.groupId,
					manifest_hash: "manifest",
				},
				{ device_id: kept.deviceId, ...old, ...active },
				{ device_id: lost.deviceId, ...old, status: "revoked", membership_epoch: 3 },
			]);
		}));
}

function registerRecords(run: EditorRun) {
	it("writes a receipt and an audit row for each changed membership", () =>
		run(async (editor) => {
			const { db, scope, admin } = editor;
			const { lost, gained } = await editThree(editor);

			const actor = { actor_type: "space_audience", actor_id: admin.deviceId, outcome_applied: 1 };
			expect(await db.query(AUDIT, scope.scopeId)).toEqual([
				{
					action: "grant",
					device_id: gained.deviceId,
					status: "active",
					membership_epoch: 2,
					previous_status: null,
					previous_membership_epoch: null,
					...actor,
					receipt_status: "active",
				},
				{
					action: "revoke",
					device_id: lost.deviceId,
					status: "revoked",
					membership_epoch: 3,
					previous_status: "active",
					previous_membership_epoch: 2,
					...actor,
					receipt_status: "revoked",
				},
			]);
		}));
}

function registerEndings(run: EditorRun) {
	it("stores no reason for a device that no entry names any more, and none for a grant", () =>
		run(async (editor) => {
			const { lost, result } = await editThree(editor);
			const { commitId } = result;
			expect(await storedEndings(editor)).toEqual([
				{ deviceId: lost.deviceId, commitId, reasons: [], audienceRevision: 4 },
			]);
			expect(
				await editor.db.query(
					`SELECT request_json FROM coordinator_scope_membership_effect_receipts
					 WHERE scope_id = ? AND action = 'grant'`,
					editor.scope.scopeId,
				),
			).toEqual([{ request_json: JSON.stringify({ commitId }) }]);
		}));

	it("keeps the audience revision of each ending through later edits", () =>
		run(async (editor) => {
			const { device, edit } = editor;
			const first = await device("first", { membership: true });
			const second = await device("second", { membership: true });
			const other = await device("other");
			await edit([second.entry]);
			await edit([second.entry, other.entry]);
			await edit([other.entry]);
			expect(await storedEndings(editor)).toMatchObject([
				{ deviceId: first.deviceId, audienceRevision: 4 },
				{ deviceId: second.deviceId, audienceRevision: 6 },
			]);
		}));

	it("ends no access in a Space that has no audience revision", () =>
		run(async (editor) => {
			const { db, scope, device } = editor;
			const a = await device("a", { membership: true });
			const second = await addSpace(editor, "second");
			await db.query(
				"UPDATE coordinator_scope_memberships SET scope_id = ? WHERE scope_id = ?",
				second,
				scope.scopeId,
			);
			const before = await snapshot(db);
			await expect(
				writeMemberships(editor, ["none", [[second, [], [a.deviceId], []]]]),
			).rejects.toThrow("space_audience_commit_incomplete");
			expect(await snapshot(db)).toEqual(before);
		}));
}

function registerOtherWrites(run: EditorRun) {
	it("records an edit that changes no membership", () =>
		run(async ({ db, scope, device, edit }) => {
			const a = await device("a", { membership: true });
			expect(await edit([a.entry])).toMatchObject({ revision: 4, unchanged: [a.deviceId] });
			expect(await edit([identity(a.identityId)])).toMatchObject({ revision: 5 });
			expect(await db.query(AUDIT, scope.scopeId)).toEqual([]);
		}));

	it("leaves the members and the audience of another Space alone", () =>
		run(async (editor) => {
			const { db, scope, device, edit } = editor;
			const a = await device("a", { membership: true });
			const other = { ...scope, scopeId: `${scope.scopeId}-other` };
			await db.query(
				`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
				 membership_epoch, created_at, updated_at) VALUES (?, 'Other', 'team', ?, ?, 2, 'then', 'then')`,
				other.scopeId,
				other.groupId,
				other.coordinatorId,
			);
			await db.query(
				"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 3)",
				other.scopeId,
				other.coordinatorId,
				other.groupId,
			);
			await storeEntry({ ...editor, scope: other }, a.entry);
			await db.query(
				`INSERT INTO coordinator_scope_memberships
				 (scope_id, device_id, membership_epoch, updated_at) VALUES (?, ?, 2, 'then')`,
				other.scopeId,
				a.deviceId,
			);
			const read = () => readSpaceAudience(audienceBackend(db), other);
			const before = await read();

			expect(await edit([])).toMatchObject({ loses: [a.deviceId] });

			expect(await read()).toEqual(before);
		}));
}

type SpaceLists = [scopeId: string, gains: string[], loses: string[], unchanged: string[]];

export const writeMemberships = (
	{ admin, backend }: Editor,
	[commitId, spaces]: [commitId: string, spaces: SpaceLists[]],
) =>
	backend.batch(
		membershipStatements({
			commitId,
			actor: { type: AUDIENCE_ACTOR_TYPE, id: admin.deviceId },
			now: "now",
			spaces: spaces.map(([scopeId, gains, loses, unchanged]) => ({
				scopeId,
				gains,
				loses,
				lostAccess: [],
				unchanged,
			})),
		}),
	);

function registerSeveralSpaces(run: EditorRun) {
	it("writes the changes of several Spaces, or none of them", () =>
		run(async (editor) => {
			const { db, scope, device } = editor;
			const [a, b] = [await device("a", { membership: true }), await device("b")];
			const second = await addSpace(editor, "second");
			await db.query(
				"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 1)",
				second,
				scope.coordinatorId,
				scope.groupId,
			);
			const write = (...args: Parameters<typeof writeMemberships>[1]) =>
				writeMemberships(editor, args);
			const stored = async () =>
				(
					await db.query(
						`SELECT m.scope_id, m.device_id, m.status, m.membership_epoch - s.membership_epoch AS ahead
						 FROM coordinator_scope_memberships m JOIN coordinator_scopes s USING (scope_id)
						 WHERE s.group_id = ? ORDER BY m.scope_id, m.device_id`,
						scope.groupId,
					)
				).map((row) => Object.values(row as object).join(" "));

			await write("first", [
				[scope.scopeId, [b.deviceId], [a.deviceId], []],
				[second, [a.deviceId, b.deviceId], [], []],
			]);
			const expected = [
				`${scope.scopeId} ${a.deviceId} revoked 1`,
				`${scope.scopeId} ${b.deviceId} active 0`,
				`${second} ${a.deviceId} active 0`,
				`${second} ${b.deviceId} active 0`,
			];
			expect(await stored()).toEqual(expected);

			// The second Space has one more member than the plan says.
			const before = await snapshot(db);
			await expect(
				write("second", [
					[scope.scopeId, [], [b.deviceId], []],
					[second, [], [a.deviceId], []],
				]),
			).rejects.toThrow("space_audience_commit_incomplete");
			expect(await snapshot(db)).toEqual(before);
		}));
}

function registerRefusedDevices(run: EditorRun) {
	it("never brings back a revoked membership", () =>
		run(async ({ db, scope, device, edit }) => {
			const a = await device("a", { membership: true });
			expect(await edit([])).toMatchObject({ loses: [a.deviceId] });
			for (const entry of [a.entry, identity(a.identityId)]) {
				expect(await edit([entry])).toMatchObject({ gains: [], staysRemoved: [a.deviceId] });
				expect(await db.query(MEMBERS, scope.scopeId)).toMatchObject([
					{ device_id: a.deviceId, status: "revoked" },
				]);
			}
		}));

	it("ends a membership that already has the largest epoch", () =>
		run(async ({ db, scope, device, edit }) => {
			const a = await device("a", { membership: true });
			await setMembership(db, a, `membership_epoch = ${Number.MAX_SAFE_INTEGER}`);
			expect(await edit([])).toMatchObject({ kind: "committed" });
			expect(await db.query(MEMBERS, scope.scopeId)).toMatchObject([
				{ status: "revoked", membership_epoch: Number.MAX_SAFE_INTEGER },
			]);
		}));

	it("ends the membership of a device the Space denies, and does not add it", () =>
		run(async (editor) => {
			const { db, scope, device, edit } = editor;
			const member = await device("a", { membership: true });
			const candidate = await device("b", { identityId: member.identityId });
			for (const target of [member, candidate]) await denySpace(editor, target);
			expect(await edit([identity(member.identityId)])).toMatchObject({ kind: "committed" });
			expect(await db.query(MEMBERS, scope.scopeId)).toMatchObject([
				{ device_id: member.deviceId, status: "revoked" },
			]);
		}));
}

function registerStale(run: EditorRun) {
	it.each(CHANGES)("writes nothing after a change to %s since the preview", (_name, change) =>
		run(async (editor) => {
			const { db, device, backend } = editor;
			const a = await device("a", { membership: true });
			const teamId = await editor.team(a);
			const request = await reviewed(editor, [a.entry, team(teamId)]);
			let raced = false;
			// The change lands after the commit has read the evidence and before it writes.
			const batch = async (statements: AuthLinkStatement[]) => {
				raced = true;
				await change(editor, { a, teamId });
				const before = await snapshot(db);
				return backend.batch(statements).finally(async () => {
					expect(await snapshot(db)).toEqual(before);
				});
			};
			expect(await commitSpaceAudience({ ...backend, batch }, request)).toEqual(
				refused("audience_plan_changed"),
			);
			expect(raced).toBe(true);
		}),
	);

	it("commits one of two edits that were reviewed together", () =>
		run(async (editor) => {
			const { device, backend } = editor;
			const [a, b] = [await device("a"), await device("b")];
			const requests = [await reviewed(editor, [a.entry]), await reviewed(editor, [b.entry])];
			const results = [];
			for (const request of requests) results.push(await commitSpaceAudience(backend, request));
			expect(results).toEqual([
				expect.objectContaining({ kind: "committed" }),
				refused("audience_revision_conflict"),
			]);
		}));

	it.each(OWNER_CHANGES)("refuses a plan when a device that loses access %s", (_name, change) =>
		run(async (editor) => {
			const { db, scope, device, backend } = editor;
			const lost = await device("lost", { membership: true, omitBinding: true });
			const request = await reviewed(editor, []);
			await change({ db, scope }, lost);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(backend, request),
			);
		}),
	);

	it("refuses a plan that is no longer the one reviewed", () =>
		run(async (editor) => {
			const { db, device, backend } = editor;
			const [a, b] = [await device("a"), await device("b")];
			const request = await reviewed(editor, [a.entry, b.entry]);
			await turnOff(db, b);
			const changed = "audience_plan_changed";
			await expectNothingWritten(editor, changed, () => commitSpaceAudience(backend, request));
		}));
}

/** Each changes who the Team can admit later. None changes who has access now. */
const ROSTER_EDITS: [string, (editor: Editor, teamId: string) => Promise<unknown>][] = [
	[
		"the Team takes in another person",
		({ db }, teamId) =>
			db.query("INSERT INTO coordinator_team_members VALUES (?, 'newcomer')", teamId),
	],
	[
		"a person without a device leaves the Team",
		({ db, scope }, teamId) => removePerson(db, scope.groupId, teamId, "bystander"),
	],
	[
		"the Team's device rule changes",
		({ db }, teamId) =>
			db.query(
				"UPDATE coordinator_teams SET device_mode = 'person_all_devices' WHERE team_id = ?",
				teamId,
			),
	],
	[
		"the Team decides about a device that isn't enrolled",
		({ db }, teamId) => {
			const pin = { deviceId: "absent", ownershipBindingId: "b", keyFingerprint: "f".repeat(64) };
			return choose(db, teamId, pin, "excluded");
		},
	],
];

/** A Team with one reviewed device and one person without a device. */
async function reviewedTeam(editor: Editor, name: string) {
	const member = await editor.device(name);
	const teamId = await editor.team(member, "reviewed_allowlist");
	await choose(editor.db, teamId, member.entry, "included");
	await editor.db.query("INSERT INTO coordinator_team_members VALUES (?, 'bystander')", teamId);
	return { teamId, member };
}

/**
 * An ownership record never changes, so no release brings these about. The digest covers them all
 * the same. `other` belongs to somebody else on the Team.
 */
const GAIN_CHANGES: [
	string,
	(
		editor: Pick<Editor, "db" | "device">,
		devices: { readonly gained: Device; readonly other: Device },
	) => Promise<unknown>,
][] = [
	[
		"has another key",
		async ({ db, device }, { gained }) => {
			const spare = await device("spare", { otherGroup: true, omitBinding: true });
			const { publicKey, keyId, entry } = spare;
			const keys = [publicKey, entry.keyFingerprint, keyId];
			const columns = "public_key = ?, fingerprint = ?, key_id = ?";
			await setEnrollment(db, gained.deviceId, columns, ...keys);
			await setOwnership(db, gained, "key_id = ?", keyId);
		},
	],
	[
		"belongs to another person",
		async ({ db }, { gained, other }) => {
			await setEnrollment(db, gained.deviceId, "identity_id = ?", other.identityId);
			await setOwnership(db, gained, "identity_id = ?", other.identityId);
		},
	],
	[
		"has another ownership record",
		({ db }, { gained }) =>
			setOwnership(db, gained, "binding_id = ?", `${gained.deviceId}-another`),
	],
];

const setOwnership = (
	db: AudienceFixture,
	{ deviceId }: Device,
	assignment: string,
	value: string,
) =>
	db.query(
		`UPDATE coordinator_device_ownership_bindings SET ${assignment} WHERE device_id = ?`,
		value,
		deviceId,
	);

const OWNERSHIP_TRIGGER = "coordinator_device_ownership_immutable_update";

/** Lets `work` change ownership records, which the schema refuses. */
async function withOwnershipChanges(db: AudienceFixture, work: () => Promise<void>) {
	const [trigger] = (await db.query(
		"SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
		OWNERSHIP_TRIGGER,
	)) as { sql: string }[];
	if (!trigger) throw new Error("the ownership trigger is missing");
	await db.query(`DROP TRIGGER ${OWNERSHIP_TRIGGER}`);
	try {
		await work();
	} finally {
		await db.query(trigger.sql);
	}
}

function registerTeamGains(run: EditorRun) {
	const cells = GAIN_CHANGES.flatMap(([name, change]) =>
		(["before the check", "between the check and the write"] as const).map((when) => ({
			name,
			change,
			when,
		})),
	);
	it.each(cells)(
		"writes nothing when a device that gets access through a Team $name $when",
		({ change, when }) =>
			run(async (editor) => {
				const { db, backend, device } = editor;
				const [gained, other] = [await device("gained"), await device("other")];
				const teamId = await editor.team(gained);
				await db.query(
					"INSERT INTO coordinator_team_members VALUES (?, ?)",
					teamId,
					other.identityId,
				);
				await withOwnershipChanges(db, async () => {
					const request = await reviewed(editor, [team(teamId)]);
					const makeChange = () => change(editor, { gained, other });
					if (when === "before the check") await makeChange();
					let before = await snapshot(db);
					const batch: typeof backend.batch = async (statements) => {
						if (when !== "before the check") await makeChange();
						before = await snapshot(db);
						return backend.batch(statements);
					};
					expect(await commitSpaceAudience({ ...backend, batch }, request)).toEqual(
						refused("audience_plan_changed"),
					);
					expect(await snapshot(db)).toEqual(before);
				});
				const gains = [gained.deviceId, other.deviceId];
				expect(await editor.edit([team(teamId)])).toMatchObject({ kind: "committed", gains });
			}),
	);
}

function registerGains(run: EditorRun) {
	it.each(OWNER_CHANGES)("writes nothing when a device with its own entry %s", (_name, change) =>
		run(async (editor) => {
			const gained = await editor.device("gained", { omitBinding: true });
			const entry = { ...gained.entry, ownershipBindingId: null };
			// The edit repeats an entry that is stored and hasn't given access yet.
			await storeEntry(editor, entry);
			const request = await reviewed(editor, [entry]);
			await change(editor, gained);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(editor.backend, request),
			);
			expect(await editor.edit([entry])).toMatchObject({ gains: [gained.deviceId] });
		}),
	);
}

function registerRosterEdits(run: EditorRun) {
	const named = [
		["the edit adds", false],
		["the Space already names", true],
	] as const;
	const cells = ROSTER_EDITS.flatMap(([name, change]) =>
		named.map(([which, stored]) => ({ name, change, which, stored })),
	);

	it.each(cells)("writes nothing when $name, for a Team that $which", ({ change, stored }) =>
		run(async (editor) => {
			const { db, backend } = editor;
			const { teamId, member } = await reviewedTeam(editor, "member");
			if (stored) await storeEntry(editor, team(teamId));
			const entries = [team(teamId)];
			const request = await reviewed(editor, entries);

			// Between the check of the digest and the write.
			let raced = false;
			const batch = async (statements: AuthLinkStatement[]) => {
				raced = true;
				await change(editor, teamId);
				const before = await snapshot(db);
				return backend.batch(statements).finally(async () => {
					expect(await snapshot(db)).toEqual(before);
				});
			};
			expect(await commitSpaceAudience({ ...backend, batch }, request)).toEqual(
				refused("audience_plan_changed"),
			);
			expect(raced).toBe(true);

			// The change is stored now, so it comes before the check.
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(backend, request),
			);
			expect(await editor.edit(entries)).toMatchObject({ gains: [member.deviceId] });
		}),
	);

	it("writes nothing when the roster of a Team that the edit takes out has changed", () =>
		run(async (editor) => {
			const { teamId } = await reviewedTeam(editor, "member");
			await storeEntry(editor, team(teamId));
			const request = await reviewed(editor, []);
			await ROSTER_EDITS[0]?.[1](editor, teamId);
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(editor.backend, request),
			);
		}));
}

function registerOtherRosterEdits(run: EditorRun) {
	it.each(ROSTER_EDITS)("writes when %s, but the Space doesn't name that Team", (_name, change) =>
		run(async (editor) => {
			const { backend } = editor;
			const { teamId, member } = await reviewedTeam(editor, "member");
			const other = await reviewedTeam(editor, "other");
			const request = await reviewed(editor, [team(teamId)]);
			const batch = async (statements: AuthLinkStatement[]) => {
				await change(editor, other.teamId);
				return backend.batch(statements);
			};
			expect(await commitSpaceAudience({ ...backend, batch }, request)).toMatchObject({
				kind: "committed",
				gains: [member.deviceId],
			});
		}),
	);
}

/** Each changes whom a device without an ownership record belongs to. */
export const OWNER_CHANGES: [
	string,
	(
		editor: Pick<Editor, "db" | "scope">,
		device: Awaited<ReturnType<Editor["device"]>>,
	) => Promise<unknown>,
][] = [
	["gets an ownership record", claimDevice],
	[
		"is enrolled for another person",
		({ db }, { deviceId }) => setEnrollment(db, deviceId, "identity_id = 'another-person'"),
	],
];

/** Each makes the admin device one that may not sign an edit. */
export const SIGNERS: [
	string,
	(editor: Pick<Editor, "db" | "admin" | "scope">) => Promise<unknown>,
][] = [
	["is off", ({ db, admin }) => turnOff(db, admin)],
	["is blocked by ID", ({ db, admin }) => revoke(db, admin, "device_id")],
	["is blocked by key", ({ db, admin }) => revoke(db, admin, "ed25519_key")],
	[
		"is blocked by key and has no stored key ID",
		async ({ db, admin }) => {
			await setEnrollment(db, admin.deviceId, "key_id = NULL");
			await revoke(db, { ...admin, deviceId: `${admin.deviceId}-other` }, "ed25519_key");
		},
	],
	[
		"has another key",
		({ db, admin }) => setEnrollment(db, admin.deviceId, "key_id = NULL, public_key = 'other'"),
	],
	[
		"was removed from the group",
		({ db, admin, scope }) =>
			db.query(
				`INSERT INTO coordinator_device_removals
				 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
				 VALUES (?, ?, ?, 'earlier key', 'earlier', NULL, 'then')`,
				`${admin.deviceId}-removal`,
				scope.groupId,
				admin.deviceId,
			),
	],
	[
		"has the key of a removed device",
		({ db, admin, scope }) =>
			db.query(
				`INSERT INTO coordinator_device_removals
				 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
				 VALUES (?, ?, ?, ?, 'earlier', NULL, 'then')`,
				`${admin.deviceId}-removal`,
				scope.groupId,
				`${admin.deviceId}-earlier`,
				admin.publicKey,
			),
	],
];

function registerRequests(run: EditorRun) {
	it.each(SIGNERS)("refuses a request signed by a device that %s", (_name, change) =>
		run(async (editor) => {
			await change(editor);
			await expectNothingWritten(editor, "signer_not_current", () => editor.edit([]));
		}),
	);

	it("refuses a request signed by a device of another group", () =>
		run(async (editor) => {
			const { deviceId, publicKey } = await editor.device("other", { otherGroup: true });
			await expectNothingWritten(editor, "signer_not_current", () =>
				editor.edit([], { signedBy: { deviceId, publicKey } }),
			);
		}));

	it("lets an admin device edit a Space that denies the device itself", () =>
		run(async (editor) => {
			await denySpace(editor, editor.admin);
			expect(await editor.edit([])).toMatchObject({ kind: "committed" });
		}));

	it("asks for the upgrade confirmation until an edit has added a device", () =>
		run(async (editor) => {
			const { device, edit } = editor;
			const [a, b] = [await device("a", { membership: true }), await device("b")];
			const c = await device("c");
			const unconfirmed = { adminDevicesUpgraded: false };
			expect(await edit([a.entry], unconfirmed)).toMatchObject({ kind: "committed" });
			await expectNothingWritten(editor, "upgrade_confirmation_required", () =>
				edit([a.entry, b.entry], unconfirmed),
			);
			expect(await edit([a.entry, b.entry])).toMatchObject({ gains: [b.deviceId] });
			expect(await edit([a.entry, b.entry, c.entry], unconfirmed)).toMatchObject({
				gains: [c.deviceId],
			});
		}));

	it("answers with the preview's refusal", () =>
		run(async (editor) => {
			const { db, edit, device } = editor;
			const a = await device("a", { membership: true });
			await expectNothingWritten(editor, "audience_evidence_incomplete", () =>
				edit([identity("unknown")]),
			);
			await setMembership(db, a, "membership_epoch = 1");
			await expectNothingWritten(editor, "audience_evidence_incomplete", () => edit([a.entry]));
		}));
}

/** Stores a Project record that names the Space. */
export const fileProject = (
	{ db, scope }: Pick<Editor, "db" | "scope">,
	name: string,
	group = scope.groupId,
) =>
	db.query(
		"INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')",
		group,
		name,
		scope.scopeId,
	);

function registerFiledProjects(run: EditorRun) {
	it("writes while the records naming the Space are the reviewed ones", () =>
		run(async (editor) => {
			const { device, edit, scope } = editor;
			const a = await device("a");
			const names = Array.from({ length: 150 }, (_, index) => `${scope.scopeId}-${index}`);
			for (const name of names) await fileProject(editor, name);
			await fileProject(editor, names[0] as string, `${scope.groupId}-elsewhere`);
			const reviewedProjects = names.map((projectName) => ({ projectName, revision: 3 }));

			expect(await edit([a.entry], { reviewedProjects })).toMatchObject({ kind: "committed" });
		}));

	it.each<[string, (editor: Editor) => Promise<unknown>]>([
		["added", (editor) => fileProject(editor, `${editor.scope.scopeId}-added`)],
		[
			"removed",
			({ db, scope }) =>
				db.query("DELETE FROM coordinator_project_spaces WHERE scope_id = ?", scope.scopeId),
		],
		[
			"saved again",
			({ db, scope }) =>
				db.query(
					"UPDATE coordinator_project_spaces SET revision = 4 WHERE scope_id = ?",
					scope.scopeId,
				),
		],
	])("writes nothing when a record is %s between the plan and the batch", (_name, change) =>
		run(async (editor) => {
			const { db, device, backend } = editor;
			const a = await device("a");
			const projectName = `${editor.scope.scopeId}-garden`;
			await fileProject(editor, projectName);
			const request = await reviewed(editor, [a.entry]);
			const before = await snapshot(db);
			let raced = false;
			const batch = async (statements: AuthLinkStatement[]) => {
				raced = true;
				await change(editor);
				return backend.batch(statements);
			};
			const reviewedProjects = [{ projectName, revision: 3 }];

			const result = await commitSpaceAudience(
				{ ...backend, batch },
				{ ...request, reviewedProjects },
			);

			expect(result).toEqual(refused("audience_projects_changed"));
			expect(raced).toBe(true);
			expect(await snapshot(db)).toEqual(before);
		}),
	);
}

/** Gives each test an adopted group with an admin device that is not in the Space. */
export function editorRun(run: AudienceRun): EditorRun {
	return (test) =>
		run(async (context) => {
			await adoptSpace(context);
			const admin = await context.device("z-admin");
			const backend = commitBackend(context.db);
			const editor = { ...context, admin, backend };
			await test({
				...editor,
				edit: async (entries, change) =>
					commitSpaceAudience(backend, {
						...(await reviewed(editor, entries, change?.returning)),
						...change,
					}),
			});
		});
}

/** The rules that both stores share. */
export function registerSpaceAudienceCommitTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = editorRun(audienceRun(withFixture, 80_000));
	describe("write", () => {
		registerWrites(run);
		registerRecords(run);
		registerEndings(run);
		registerOtherWrites(run);
	});
	describe("devices without access", () => registerSeveralSpaces(run));
	describe("devices without access", () => registerRefusedDevices(run));
	describe("stale plans", () => registerStale(run));
	describe("devices that get access", () => {
		registerGains(run);
		registerTeamGains(run);
	});
	describe("roster edits", () => {
		registerRosterEdits(run);
		registerOtherRosterEdits(run);
	});
	describe("requests", () => registerRequests(run));
	describe("filed Projects", () => registerFiledProjects(run));
}
