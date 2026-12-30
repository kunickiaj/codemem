import { afterEach, describe, expect, it, vi } from "vitest";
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
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	AUDIT,
	type Editor,
	type EditorRun,
	editorRun,
	expectNothingWritten,
	refused,
	reviewed,
} from "./coordinator-space-audience-commit-test-harness.js";
import { planSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	denySpace,
	storeEntry,
	vetoSpace,
} from "./coordinator-space-audience-plan-test-harness.js";

type Device = Awaited<ReturnType<Editor["device"]>>;
type Entries = Parameters<Editor["edit"]>[0];

const NOW = Date.UTC(2027, 0, 1);
/** Sets the coordinator's clock. The signature check, which these tests leave out, has its own. */
export const clock = (at: number) => vi.spyOn(Date, "now").mockReturnValue(at);

async function preview({ db, scope, backend }: Editor, entries: Entries, returning: string[]) {
	const before = await snapshot(db);
	const { revision } = (
		await db.query(
			"SELECT revision FROM coordinator_managed_scopes WHERE scope_id = ?",
			scope.scopeId,
		)
	)[0] as { revision: number };
	const { groupId, scopeId } = scope;
	const result = await planSpaceAudience(backend, {
		groupId,
		scopeId,
		revision,
		entries,
		returning,
	});
	expect(await snapshot(db)).toEqual(before);
	return "plan" in result ? result.plan : result;
}

async function membership({ db, scope }: Editor, { deviceId }: Device) {
	const [row] = (await db.query(
		`SELECT status, membership_epoch AS epoch FROM coordinator_scope_memberships
		 WHERE scope_id = ? AND device_id = ?`,
		scope.scopeId,
		deviceId,
	)) as { status: string; epoch: number }[];
	return row;
}

/** `a` was in the Space, and an admin has taken it out. Its membership ended with number 3. */
async function takenOut(editor: Editor, name = "a") {
	const device = await editor.device(name, { membership: true });
	expect(await editor.edit([])).toMatchObject({ loses: [device.deviceId] });
	expect(await membership(editor, device)).toEqual({ status: "revoked", epoch: 3 });
	return device;
}

/** What a direct revocation stores when the access has already ended. */
export async function endAgain(db: AudienceFixture, { deviceId }: Device) {
	const effectId = `a-later-${deviceId}`;
	const receipts = "coordinator_scope_membership_effect_receipts";
	await db.query(
		`INSERT INTO ${receipts} (effect_id, action, request_json, outcome_applied, scope_id, device_id,
		  role, status, membership_epoch, coordinator_id, group_id, updated_at, created_at)
		 SELECT ?, action, '{}', 1, scope_id, device_id, role, status, membership_epoch,
		  coordinator_id, group_id, updated_at, created_at FROM ${receipts}
		 WHERE device_id = ? AND action = 'revoke' LIMIT 1`,
		effectId,
		deviceId,
	);
	await db.query(
		`INSERT INTO coordinator_scope_membership_audit_log (effect_id, action, scope_id, device_id, status, membership_epoch,
		  previous_status, previous_membership_epoch, actor_type, created_at)
		 SELECT effect_id, action, scope_id, device_id, status, membership_epoch, status,
		  membership_epoch, 'admin', created_at FROM ${receipts} WHERE effect_id = ?`,
		effectId,
	);
}

/** Stores more removals of the device, and of people from Teams, than one read may return. */
async function removeOften(db: AudienceFixture, groupId: string, { publicKey }: Device) {
	const many = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 800)";
	const long = "hex(zeroblob(1000))";
	await db.query(
		`INSERT INTO coordinator_device_removals (removal_id, group_id, device_id, public_key,
		  fingerprint, removed_at)
		 ${many} SELECT 'often-' || i, ?, 'earlier-' || i, ?, 'f-' || i, ${long} FROM n`,
		groupId,
		publicKey,
	);
	await db.query(
		`UPDATE coordinator_device_removals SET lifted_at = 'later', lifted_by_invite_id = 'i'
		 WHERE removal_id LIKE 'often-%'`,
	);
	await db.query(
		`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
		 ${many} SELECT ?, 'some-team', 'person-' || i, ${long} FROM n`,
		groupId,
	);
}

/** A removal from the group, and the sign-in or invitation that lifted it. */
export async function removeAndRejoin(db: AudienceFixture, device: Device) {
	await recordRemoval(db, device);
	await db.query(
		`UPDATE coordinator_device_removals SET lifted_at = 'later', lifted_by_invite_id = 'invite'
		 WHERE device_id = ?`,
		device.deviceId,
	);
}

function registerReturns(run: EditorRun) {
	it.each<[string, (editor: Editor, device: Device) => Entries | Promise<Entries>]>([
		["its own entry", (_editor, device) => [device.entry]],
		["its person", (_editor, device) => [identity(device.identityId)]],
		["a Team", async (editor, device) => [team(await editor.team(device))]],
	])("adds a device back that the edit names, by %s", (_what, entriesFor) =>
		run(async (editor) => {
			clock(NOW);
			const a = await takenOut(editor);
			const entries = await entriesFor(editor, a);
			const back = { deviceId: a.deviceId, keyFingerprint: a.entry.keyFingerprint };

			const plan = await preview(editor, entries, [a.deviceId]);
			expect(plan).toMatchObject({ gains: [a.deviceId], staysRemoved: [], returning: [back] });
			const result = await editor.edit(entries, { returning: [a.deviceId] });

			expect(result).toMatchObject({ kind: "committed", gains: [a.deviceId], returning: [back] });
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: NOW + 1 });
			expect(await editor.db.query(AUDIT, editor.scope.scopeId)).toContainEqual({
				action: "grant",
				device_id: a.deviceId,
				status: "active",
				membership_epoch: NOW + 1,
				previous_status: "revoked",
				previous_membership_epoch: 3,
				actor_type: "space_audience",
				actor_id: editor.admin.deviceId,
				outcome_applied: 1,
				receipt_status: "active",
			});
		}),
	);
}

function registerOtherDevices(run: EditorRun) {
	it("leaves out every device that the edit doesn't name", () =>
		run(async (editor) => {
			const a = await editor.device("a", { membership: true });
			const b = await editor.device("b", { membership: true });
			await editor.edit([]);
			const entries = [a.entry, b.entry];

			expect(await preview(editor, entries, [])).toMatchObject({
				gains: [],
				staysRemoved: [a.deviceId, b.deviceId],
				returning: [],
				canReturn: [{ deviceId: a.deviceId }, { deviceId: b.deviceId }],
			});
			const result = await editor.edit(entries, { returning: [a.deviceId] });

			expect(result).toMatchObject({ gains: [a.deviceId], staysRemoved: [b.deviceId] });
			expect(result).toMatchObject({ canReturn: [{ deviceId: b.deviceId }] });
			expect(await membership(editor, b)).toEqual({ status: "revoked", epoch: 3 });
		}));

	it("adds back a device that is still on the list, next to a new one", () =>
		run(async (editor) => {
			const a = await editor.device("a", { membership: true });
			const added = await editor.device("b");
			await storeEntry(editor, a.entry);
			await setMembership(editor.db, a, "status = 'revoked'");
			const entries = [a.entry, added.entry];

			const result = await editor.edit(entries, { returning: [a.deviceId] });

			expect(result).toMatchObject({ gains: [a.deviceId, added.deviceId], loses: [] });
			expect(await membership(editor, a)).toMatchObject({ status: "active" });
			expect(await membership(editor, added)).toEqual({ status: "active", epoch: 2 });
		}));

	it("answers a request without the field as before", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const result = await editor.edit([a.entry]);
			expect(result).toMatchObject({ kind: "committed", gains: [], staysRemoved: [a.deviceId] });
			expect(result).toMatchObject({ returning: undefined, canReturn: undefined });
			expect(await membership(editor, a)).toEqual({ status: "revoked", epoch: 3 });
		}));
}

function registerFacts(run: EditorRun) {
	it("shows how the device lost the Space, its removal, and its person's removals from Teams", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const a = await editor.device("a", { membership: true });
			const teamId = await editor.team(a);
			const other = await editor.team(a);
			await choose(db, teamId, a.entry, "excluded");
			await editor.edit([team(teamId), a.entry]);
			await db.query("DELETE FROM coordinator_team_device_choices WHERE team_id = ?", teamId);
			await removeAndRejoin(db, a);
			await removePerson(db, scope.groupId, other, a.identityId);

			expect(await preview(editor, [a.entry], [a.deviceId])).toMatchObject({
				returning: [
					{
						deviceId: a.deviceId,
						identityId: a.identityId,
						keyFingerprint: a.entry.keyFingerprint,
						ownershipBindingId: a.entry.ownershipBindingId,
						recordedAs: "space_audience",
						reasons: [{ entryKind: "team", entryId: teamId, reason: "device_excluded" }],
						earlierKeyFingerprint: a.entry.keyFingerprint,
						removal: { removedAt: "then", liftedAt: "later" },
						teamRemovals: [{ teamId: other, identityId: a.identityId, removedAt: "then" }],
					},
				],
			});
			expect(await editor.edit([a.entry], { returning: [a.deviceId] })).toMatchObject({
				gains: [a.deviceId],
			});
		}));

	it("shows why the device lost the Space when another admin ended its access again later", () =>
		run(async (editor) => {
			const { db } = editor;
			const a = await editor.device("a", { membership: true });
			const teamId = await editor.team(a);
			await choose(db, teamId, a.entry, "excluded");
			await editor.edit([team(teamId), a.entry]);
			await endAgain(db, a);

			expect(await preview(editor, [a.entry], [a.deviceId])).toMatchObject({
				returning: [
					{
						recordedAs: "space_audience",
						reasons: [{ entryKind: "team", entryId: teamId, reason: "device_excluded" }],
					},
				],
			});
		}));
}

function registerMissingFacts(run: EditorRun) {
	it("adds a device back in a group with a long history of other removals", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const a = await takenOut(editor);
			const b = await editor.device("b");
			await removeOften(db, scope.groupId, b);
			expect(await editor.edit([a.entry], { returning: [a.deviceId] })).toMatchObject({
				gains: [a.deviceId],
			});
		}));

	it("says when no reason and no earlier key is recorded", () =>
		run(async (editor) => {
			const a = await editor.device("a", { membership: true });
			await setMembership(editor.db, a, "status = 'revoked', updated_at = 'before'");
			expect(await preview(editor, [identity(a.identityId)], [a.deviceId])).toMatchObject({
				returning: [
					{
						endedAt: "before",
						recordedAs: null,
						reasons: [],
						earlierKeyFingerprint: null,
						removal: null,
						teamRemovals: [],
					},
				],
			});
		}));
}

function registerNumbers(run: EditorRun) {
	it("allows later edits, another loss and another return after a number from the clock", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const b = await editor.device("b");
			const back = { returning: [a.deviceId] };
			clock(NOW);
			await editor.edit([a.entry], back);

			expect(await editor.edit([a.entry, b.entry])).toMatchObject({ gains: [b.deviceId] });
			expect(await membership(editor, b)).toEqual({ status: "active", epoch: 2 });
			await editor.edit([b.entry]);
			expect(await membership(editor, a)).toEqual({ status: "revoked", epoch: NOW + 2 });
			await editor.edit([a.entry, b.entry], back);
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: NOW + 3 });
			clock(NOW + 60_000);
			await editor.edit([]);
			await editor.edit([a.entry], back);
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: NOW + 60_001 });
		}));

	it("stores a number above the ended one and the Space's when the clock is behind", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const a = await takenOut(editor);
			clock(0);
			await editor.edit([a.entry], { returning: [a.deviceId] });
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: 4 });
			await editor.edit([]);
			await db.query(
				"UPDATE coordinator_scopes SET membership_epoch = 40 WHERE scope_id = ?",
				scope.scopeId,
			);
			await editor.edit([a.entry], { returning: [a.deviceId] });
			expect(await membership(editor, a)).toEqual({ status: "active", epoch: 41 });
		}));

	it("writes nothing while the coordinator's clock is far ahead", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			for (const at of [Date.UTC(2100, 0, 1), 8.64e15]) {
				clock(at);
				const save = () => editor.edit([a.entry], { returning: [a.deviceId] });
				await expectNothingWritten(editor, "coordinator_clock_wrong", save);
			}
			// Nothing else needs the clock for a number.
			const b = await editor.device("b");
			expect(await editor.edit([b.entry])).toMatchObject({ gains: [b.deviceId] });
		}));

	it("leaves room for later losses below the largest number", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			await setMembership(editor.db, a, `membership_epoch = ${Number.MAX_SAFE_INTEGER - 10}`);
			expect(await preview(editor, [a.entry], [a.deviceId])).toEqual(
				refused("device_not_returnable"),
			);
			expect(await preview(editor, [a.entry], [])).toMatchObject({ canReturn: [] });
		}));
}

type Change = (editor: Editor, device: Device) => Promise<unknown>;

/** What keeps a device out, although an entry names it. */
const STAYS_OUT: [string, Change][] = [
	["it's blocked", ({ db }, a) => revoke(db, a, "device_id")],
	["its key is blocked", ({ db }, a) => revoke(db, a, "ed25519_key")],
	["it was removed and hasn't rejoined", ({ db }, a) => recordRemoval(db, a)],
	["it's turned off", ({ db }, a) => turnOff(db, a)],
	["it was refused for this Space", (editor, a) => denySpace(editor, a)],
	[
		"the adoption refused it for this Space",
		async (editor, a) => vetoSpace(editor, await editor.team(a), a),
	],
	[
		"a Team of the Space excludes it",
		async (editor, a) => {
			const teamId = await editor.team(a);
			await storeEntry(editor, team(teamId));
			await choose(editor.db, teamId, a.entry, "excluded");
		},
	],
	[
		"a Team of the Space has a refusal for it",
		async (editor, a) => {
			const teamId = await editor.team(a);
			await storeEntry(editor, team(teamId));
			await deny(editor.db, editor.scope, teamId, a);
		},
	],
	["it has never lost the Space", ({ db }, a) => setMembership(db, a, "status = 'active'")],
];

function registerRefusals(run: EditorRun) {
	it.each(STAYS_OUT)("refuses to add a device back when %s", (_what, change) =>
		run(async (editor) => {
			const a = await takenOut(editor);
			await change(editor, a);
			const teams = (await editor.db.query(
				`SELECT subject_id AS id FROM coordinator_space_audience_entries
				 WHERE scope_id = ? AND kind = 'team'`,
				editor.scope.scopeId,
			)) as { id: string }[];
			const entries = [a.entry, ...teams.map(({ id }) => team(id))];
			const answer = { kind: "refused", reason: "device_not_returnable", subjectId: a.deviceId };
			expect(await preview(editor, entries, [a.deviceId])).toMatchObject(answer);
			const save = () => editor.edit(entries, { returning: [a.deviceId] });
			await expectNothingWritten(editor, "device_not_returnable", save);
		}),
	);

	it("refuses a name that no ended access belongs to, and one that is given twice", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const b = await editor.device("b");
			const entries = [a.entry, b.entry];
			for (const name of [b.deviceId, "unknown"])
				expect(await preview(editor, entries, [name])).toMatchObject({
					reason: "device_not_returnable",
					subjectId: name,
				});
			for (const names of [[a.deviceId, a.deviceId], [""]])
				expect(await preview(editor, entries, names)).toEqual(refused("audience_invalid"));
		}));
}

/** What the preview has shown differently, or not at all. */
const CHANGES: [string, Change][] = [
	["was removed and has rejoined", ({ db }, a) => removeAndRejoin(db, a)],
	[
		"lost its person's place in another Team",
		async ({ db, scope, team: seed }, a) =>
			removePerson(db, scope.groupId, await seed(a), a.identityId),
	],
	[
		"belongs to another person",
		({ db }, a) => setEnrollment(db, a.deviceId, "identity_id = 'someone-else'"),
	],
	["has another key", ({ db }, a) => setEnrollment(db, a.deviceId, "fingerprint = 'changed'")],
	[
		"would get the Space from another source",
		({ db, scope }) =>
			db.query(
				"UPDATE coordinator_scopes SET manifest_hash = 'other' WHERE scope_id = ?",
				scope.scopeId,
			),
	],
	["lost the Space once more by a direct revocation", ({ db }, a) => endAgain(db, a)],
	["has another ended access", ({ db }, a) => setMembership(db, a, "membership_epoch = 7")],
	["was blocked", ({ db }, a) => revoke(db, a, "device_id")],
	["was refused for this Space", (editor, a) => denySpace(editor, a)],
];

/** Makes the change right before the write, which then has to write nothing. */
async function expectRaceRefused(
	editor: Editor,
	request: Parameters<typeof commitSpaceAudience>[1],
	change: () => Promise<unknown>,
) {
	let before: unknown;
	const batch = async (statements: AuthLinkStatement[]) => {
		await change();
		before = await snapshot(editor.db);
		return editor.backend.batch(statements);
	};
	expect(await commitSpaceAudience({ ...editor.backend, batch }, request)).toEqual(
		refused("audience_plan_changed"),
	);
	expect(await snapshot(editor.db)).toEqual(before);
}

function registerStale(run: EditorRun) {
	const name = "writes nothing when the device %s between the preview and the save";
	it.each(CHANGES)(name, (_what, change) =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const request = await reviewed(editor, [a.entry], [a.deviceId]);
			await change(editor, a);
			const before = await snapshot(editor.db);
			expect(await commitSpaceAudience(editor.backend, request)).toMatchObject({ kind: "refused" });
			expect(await snapshot(editor.db)).toEqual(before);
		}),
	);

	it.each(CHANGES)("writes nothing when the device %s right before the write", (_what, change) =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const request = await reviewed(editor, [a.entry], [a.deviceId]);
			await expectRaceRefused(editor, request, () => change(editor, a));
		}),
	);

	it("writes nothing when a Team of the Space refuses the device right before the write", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const teamId = await editor.team(a);
			await storeEntry(editor, team(teamId));
			const request = await reviewed(editor, [a.entry, team(teamId)], [a.deviceId]);
			await expectRaceRefused(editor, request, () => deny(editor.db, editor.scope, teamId, a));
		}));

	it("writes nothing when the preview showed another earlier key", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			await editor.edit([a.entry]);
			const request = await reviewed(editor, [a.entry], [a.deviceId]);
			// The database was restored, and the audience has the same revision without the entry.
			await editor.db.query(
				"DELETE FROM coordinator_space_audience_entries WHERE scope_id = ?",
				editor.scope.scopeId,
			);
			expect(await commitSpaceAudience(editor.backend, request)).toEqual(
				refused("audience_plan_changed"),
			);
		}));

	it("writes only the names that the admin reviewed", () =>
		run(async (editor) => {
			const a = await editor.device("a", { membership: true });
			const b = await editor.device("b", { membership: true });
			await editor.edit([]);
			const request = await reviewed(editor, [a.entry, b.entry], [a.deviceId]);
			for (const returning of [undefined, [], [b.deviceId], [a.deviceId, b.deviceId]])
				await expectNothingWritten(editor, "audience_plan_changed", () =>
					commitSpaceAudience(editor.backend, { ...request, returning }),
				);
		}));
}

function registerCompetingSaves(run: EditorRun) {
	it.each(["the return", "the other edit"])(
		"stores one of two competing saves, %s first",
		(first) =>
			run(async (editor) => {
				const a = await takenOut(editor);
				const b = await editor.device("b");
				const saves = [
					await reviewed(editor, [a.entry], [a.deviceId]),
					await reviewed(editor, [b.entry]),
				];
				if (first !== "the return") saves.reverse();
				const results = [];
				for (const save of saves) results.push(await commitSpaceAudience(editor.backend, save));
				expect(results).toEqual([
					expect.objectContaining({ kind: "committed" }),
					refused("audience_revision_conflict"),
				]);
				const status = first === "the return" ? "active" : "revoked";
				expect(await membership(editor, a)).toMatchObject({ status });
			}),
	);

	it("doesn't bring a device back when an earlier save is sent again", () =>
		run(async (editor) => {
			const a = await takenOut(editor);
			const request = await reviewed(editor, [a.entry], [a.deviceId]);
			expect(await commitSpaceAudience(editor.backend, request)).toMatchObject({
				kind: "committed",
			});
			await editor.edit([]);
			await expectNothingWritten(editor, "audience_revision_conflict", () =>
				commitSpaceAudience(editor.backend, request),
			);
		}));
}

/** The rules that both stores share. */
export function registerSpaceReturnTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = editorRun(audienceRun(withFixture, 310_000));
	afterEach(() => vi.restoreAllMocks());
	describe("devices that an edit adds back", () => {
		registerReturns(run);
		registerOtherDevices(run);
	});
	describe("what the preview shows", () => {
		registerFacts(run);
		registerMissingFacts(run);
	});
	describe("the number of the new membership", () => registerNumbers(run));
	describe("devices that stay out", () => registerRefusals(run));
	describe("saves that no longer fit", () => {
		registerStale(run);
		registerCompetingSaves(run);
	});
}
