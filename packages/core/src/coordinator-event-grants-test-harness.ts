import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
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
import { grantAccessAfterEvent } from "./coordinator-event-grants.js";
import {
	disconnectAccount,
	linkAccount,
	relinkAccount,
	revokeAccount,
	revokeEarlierAccount,
} from "./coordinator-event-grants-test-fixture.js";
import { planSpaceAudience } from "./coordinator-space-audience-plan.js";
import {
	audienceBackend,
	denySpace,
	recordEdit,
	storeEntry,
	vetoSpace,
} from "./coordinator-space-audience-plan-test-harness.js";
import { activeIn } from "./coordinator-team-member-removal-access-test-harness.js";
import {
	type RosterEditor,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { join, managedSpace } from "./coordinator-team-roster-plan-test-harness.js";

type Device = RosterEditor["a"];
type Space = Pick<RosterEditor, "db" | "scope">;
type Run = ReturnType<typeof rosterEditorRun>;
type Target = Pick<Device, "deviceId">;

const EVENT = "device_claimed" as const;
/** An earlier edit added a device, so an event may add one too. */
export const confirmFirst = (editor: RosterEditor) =>
	recordEdit(editor, { id: `${editor.scope.scopeId}-first`, action: "grant" });

export const personOf = ({ scope }: Pick<RosterEditor, "scope">, { identityId }: Device) => ({
	coordinatorId: scope.coordinatorId,
	identityId,
});
/** Another device of a person who has an account. */
export async function linkedDevice(
	editor: RosterEditor,
	suffix: string,
	options: Parameters<RosterEditor["device"]>[1] = {},
) {
	const device = await editor.device(suffix, options);
	const { coordinatorId, identityId } = { ...personOf(editor, device), ...options };
	await linkAccount(editor.db.query, { coordinatorId, identityId });
	return device;
}

export const signIn = (
	{ backend }: Pick<RosterEditor, "backend">,
	{ deviceId }: Target,
	groupIds?: string[],
) => grantAccessAfterEvent(backend, { event: EVENT, deviceId, groupIds });

/** A second device of the person on the Team, which the Team admits and which has no access yet. */
export async function newDevice(editor: RosterEditor) {
	await confirmFirst(editor);
	return linkedDevice(editor, "new", { identityId: editor.a.identityId });
}

async function expectNoAccess(editor: RosterEditor, device: Target) {
	const before = await snapshot(editor.db);
	await signIn(editor, device);
	expect(await snapshot(editor.db)).toEqual(before);
}

/** What a preview of the stored audience would add. */
export async function nextGains({ db, scope }: Space, entries: Parameters<typeof storeEntry>[1][]) {
	const { groupId, scopeId } = scope;
	const { revision } = (
		(await db.query(
			"SELECT revision FROM coordinator_managed_scopes WHERE scope_id = ?",
			scopeId,
		)) as { revision: number }[]
	)[0] as { revision: number };
	const edit = { groupId, scopeId, revision, entries };
	const preview = await planSpaceAudience(audienceBackend(db), edit);
	return "plan" in preview ? preview.plan.gains : preview;
}

function registerAdditions(run: Run) {
	it("adds the device to every Space whose Teams admit it, and records why", () =>
		run(async (editor) => {
			const { db, scope, a, b, teamId } = editor;
			const added = await newDevice(editor);
			const { deviceId } = added;
			const also = await editor.team(a);
			const second = await managedSpace(editor, "second", team(also), team(teamId));
			const unnamed = await managedSpace(editor, "unnamed", team(await editor.team(b)));

			await signIn(editor, added);

			expect(await activeIn(editor)).toEqual([a.deviceId, deviceId].sort());
			expect(await activeIn(second)).toEqual([deviceId]);
			expect(await activeIn(unnamed)).toEqual([]);
			const commits = await db.query(
				"SELECT * FROM coordinator_access_commits WHERE kind = 'event' AND group_id = ?",
				scope.groupId,
			);
			expect(commits).toEqual([
				{
					commit_id: expect.any(String),
					group_id: scope.groupId,
					kind: "event",
					subject_id: deviceId,
					event: EVENT,
					revision: null,
					plan_digest: null,
					signed_by_device_id: null,
					created_at: expect.any(String),
				},
			]);
			const [{ commit_id: commitId }] = commits as [{ commit_id: string }];
			const grants = await db.query(
				`SELECT a.scope_id, a.action, a.status, a.membership_epoch, a.previous_status, a.actor_type,
				 a.actor_id, r.request_json, r.outcome_applied, m.membership_epoch AS stored_epoch
				 FROM coordinator_scope_membership_audit_log a
				 JOIN coordinator_scope_membership_effect_receipts r ON r.effect_id = a.effect_id
				 JOIN coordinator_scope_memberships m ON m.scope_id = a.scope_id AND m.device_id = a.device_id
				 WHERE a.device_id = ? ORDER BY a.scope_id`,
				deviceId,
			);
			const grant = (scopeId: string, epoch: number) => ({
				scope_id: scopeId,
				action: "grant",
				status: "active",
				membership_epoch: epoch,
				previous_status: null,
				actor_type: "device_event",
				actor_id: deviceId,
				request_json: JSON.stringify({ commitId }),
				outcome_applied: 1,
				stored_epoch: epoch,
			});
			expect(grants).toEqual([grant(scope.scopeId, 2), grant(second.scope.scopeId, 7)]);

			await expectNoAccess(editor, added);
		}));
}

function registerPartialAdditions(run: Run) {
	it("adds a device that the Team has reviewed, and one of the Team's Space with other entries", () =>
		run(async (editor) => {
			const { db, a, teamId } = editor;
			await db.query(
				"UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist' WHERE team_id = ?",
				teamId,
			);
			await choose(db, teamId, a.entry, "included");
			await storeEntry(editor, identity(a.identityId));
			const added = await newDevice(editor);
			await storeEntry(editor, added.entry);
			await expectNoAccess(editor, added);

			await choose(db, teamId, added.entry, "included");
			await signIn(editor, added);

			expect(await activeIn(editor)).toContain(added.deviceId);
		}));

	it("adds the device only in the groups that the event names", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			await signIn(editor, added, [editor.scope.otherGroup]);
			expect(await activeIn(editor)).not.toContain(added.deviceId);
			await signIn(editor, added, [editor.scope.otherGroup, editor.scope.groupId]);
			expect(await activeIn(editor)).toContain(added.deviceId);
		}));

	it("counts each Space alone when one of its Teams refuses the device", () =>
		run(async (editor) => {
			const { a, teamId } = editor;
			const refusing = await editor.team(a, "reviewed_allowlist");
			const added = await newDevice(editor);
			const both = await managedSpace(editor, "both", team(teamId), team(refusing));
			const member = await managedSpace(editor, "member", team(teamId), team(refusing));
			await join(member, added);

			await signIn(editor, added);

			expect(await activeIn(editor)).toContain(added.deviceId);
			expect(await activeIn(both)).toEqual([]);
			expect(await activeIn(member)).toEqual([added.deviceId]);
		}));
}

type Change = (editor: RosterEditor, device: Device) => Promise<unknown>;
const scopeRow = ({ db, scope }: RosterEditor, assignment: string) =>
	db.query(`UPDATE coordinator_scopes SET ${assignment} WHERE scope_id = ?`, scope.scopeId);
/** Another Team of the Space. It has the same person. */
const alsoNamed = async (editor: RosterEditor, mode?: "reviewed_allowlist") => {
	const teamId = await editor.team(editor.a, mode);
	await storeEntry(editor, team(teamId));
	return teamId;
};

/** Each stops the device, whether it was there before the event or lands right after it. */
const STOPS: [string, Change][] = [
	["the Team has a denial for it", ({ db, scope, teamId }, d) => deny(db, scope, teamId, d)],
	["the Team excludes it", ({ db, teamId }, { entry }) => choose(db, teamId, entry, "excluded")],
	[
		"its person was removed from the Team",
		({ db, scope, teamId }, { identityId }) => removePerson(db, scope.groupId, teamId, identityId),
	],
	[
		"another Team of the Space has a denial for it",
		async (editor, d) => deny(editor.db, editor.scope, await alsoNamed(editor), d),
	],
	[
		"another Team of the Space excludes it",
		async (editor, { entry }) => choose(editor.db, await alsoNamed(editor), entry, "excluded"),
	],
	[
		"another Team of the Space still has to review it",
		(editor) => alsoNamed(editor, "reviewed_allowlist"),
	],
	[
		"its person was removed from another Team of the Space",
		async (editor, { identityId }) =>
			removePerson(editor.db, editor.scope.groupId, await alsoNamed(editor), identityId),
	],
	["the Space denies it", (editor, d) => denySpace(editor, d)],
	["the Space has a veto for it", (editor, d) => vetoSpace(editor, editor.teamId, d)],
	["it is blocked by ID", ({ db }, d) => revoke(db, d, "device_id")],
	["its key is blocked", ({ db }, d) => revoke(db, d, "ed25519_key")],
	["it was removed from the group", ({ db }, d) => recordRemoval(db, d)],
	["it is turned off", ({ db }, d) => turnOff(db, d)],
	[
		"its person disconnected their account",
		(editor, d) => disconnectAccount(editor.db.query, personOf(editor, d)),
	],
	[
		"its person's account was revoked",
		(editor, d) => revokeAccount(editor.db.query, personOf(editor, d)),
	],
	[
		"an earlier account of its person was revoked",
		(editor, d) => revokeEarlierAccount(editor.db.query, personOf(editor, d)),
	],
	[
		"its person has linked another account",
		(editor, d) =>
			relinkAccount(editor.db.query, personOf(editor, d), { account: "second", link: "second" }),
	],
	["its access there has ended", (editor, d) => join(editor, d, "revoked")],
	["the Space is archived", (editor) => scopeRow(editor, "status = 'archived'")],
	[
		"the group is archived",
		({ db, scope }) =>
			db.query("UPDATE groups SET archived_at = 'then' WHERE group_id = ?", scope.groupId),
	],
	[
		"the enrollment names somebody else",
		({ db }, { deviceId }) => setEnrollment(db, deviceId, "identity_id = 'somebody-else'"),
	],
	[
		"the stored fingerprint isn't its key's",
		({ db }, { deviceId }) => setEnrollment(db, deviceId, "fingerprint = ?", "f".repeat(64)),
	],
];

function registerStops(run: Run) {
	it.each(STOPS)("adds nothing when %s", (_name, stop) =>
		run(async (editor) => {
			const added = await newDevice(editor);
			await stop(editor, added);
			await expectNoAccess(editor, added);
		}),
	);

	it.each<[string, Parameters<RosterEditor["device"]>[1]]>([
		["has no ownership record", { omitBinding: true }],
		["has an ownership record of another coordinator", { coordinatorId: "elsewhere" }],
	])("adds nothing for a device that %s", (_name, options) =>
		run(async (editor) => {
			await confirmFirst(editor);
			const { identityId } = editor.a;
			await expectNoAccess(editor, await linkedDevice(editor, "new", { ...options, identityId }));
		}),
	);
}

function registerWaits(run: Run) {
	it("adds nothing for an entry that names the person or the device", () =>
		run(async (editor) => {
			await confirmFirst(editor);
			const added = await linkedDevice(editor, "new");
			await storeEntry(editor, identity(added.identityId));
			await storeEntry(editor, added.entry);
			const unrelated = await editor.team(editor.b);
			await storeEntry(editor, team(unrelated));

			await expectNoAccess(editor, added);

			const entries = [identity(added.identityId), added.entry];
			expect(await nextGains(editor, entries)).toContain(added.deviceId);
		}));

	it("adds nothing for the person's entry when the Team stops admitting the person", () =>
		run(async (editor) => {
			const { db, scope, teamId } = editor;
			const added = await newDevice(editor);
			const { identityId, entry } = added;
			await storeEntry(editor, identity(identityId));
			await storeEntry(editor, entry);
			await removePerson(db, scope.groupId, teamId, identityId);
			await expectNoAccess(editor, added);
			const entries = [team(teamId), identity(identityId), entry];
			expect(await nextGains(editor, entries)).toContain(added.deviceId);
		}));

	it("never adds the first device in a group", () =>
		run(async (editor) => {
			const { db, scope, a } = editor;
			const added = await linkedDevice(editor, "new", { identityId: a.identityId });
			await expectNoAccess(editor, added);
			// Neither an edit that only ended access nor an earlier event counts.
			const record = (id: string, commit: object) =>
				recordEdit(editor, { id: `${scope.scopeId}-${id}`, action: "grant", ...commit });
			await record("ending", { action: "revoke" });
			await record("event", { kind: "event", audit: { actorType: "device_event" } });
			await expectNoAccess(editor, added);
			expect(await nextGains(editor, [team(editor.teamId)])).toEqual([added.deviceId]);

			await confirmFirst(editor);
			await signIn(editor, added);
			expect(await activeIn(editor)).toContain(added.deviceId);
			expect(
				await db.query(
					"SELECT 1 AS n FROM coordinator_scope_memberships WHERE device_id = ?",
					added.deviceId,
				),
			).toHaveLength(1);
		}));
}

function registerRemovedPeople(run: Run) {
	it("lets an edit decide about a person who was removed from one Team of the Space", () =>
		run(async (editor) => {
			const { db, scope, a, teamId } = editor;
			const added = await newDevice(editor);
			const other = await editor.team(a);
			await removePerson(db, scope.groupId, other, a.identityId);
			const both = await managedSpace(editor, "both", team(teamId), team(other));

			await signIn(editor, added);

			// The other Team counts only where a Space names it.
			expect(await activeIn(editor)).toContain(added.deviceId);
			expect(await activeIn(both)).toEqual([]);
			const next = await nextGains({ db, scope: both.scope }, [team(teamId), team(other)]);
			expect(next).toContain(added.deviceId);
		}));
}

function registerOtherEvidence(run: Run) {
	it("adds the device although the evidence about other devices is out of date", () =>
		run(async (editor) => {
			const { db, scope, a, teamId } = editor;
			const added = await newDevice(editor);
			const other = await editor.device("other", { identityId: a.identityId });
			await setEnrollment(db, other.deviceId, "fingerprint = ?", "f".repeat(64));
			await db.query(
				`INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
				 VALUES (?, ?, 2, 'then')`,
				scope.scopeId,
				`${scope.scopeId}-gone`,
			);
			expect(await nextGains(editor, [team(teamId)])).toMatchObject({ kind: "refused" });

			await signIn(editor, added);

			expect(await activeIn(editor)).toContain(added.deviceId);
			expect(await activeIn(editor)).not.toContain(other.deviceId);
		}));

	it("adds nothing in a Space that names a Team without a roster here", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			const space = await managedSpace(editor, "x", team(editor.teamId), team("unknown"));
			await signIn(editor, added);
			expect(await activeIn(editor)).toContain(added.deviceId);
			expect(await activeIn(space)).toEqual([]);
		}));
}

/** Runs `first` right before the first write, after everything has been read. */
export function beforeWriting(editor: RosterEditor, first: () => Promise<unknown>) {
	let writes = 0;
	const batch = async (statements: AuthLinkStatement[]) => {
		if (writes++ === 0) await first();
		return editor.backend.batch(statements);
	};
	return { backend: { ...editor.backend, batch }, writes: () => writes };
}

function registerRaces(run: Run) {
	it.each(STOPS)(
		"adds nothing when this happens between the read and the write: %s",
		(_name, stop) =>
			run(async (editor) => {
				const added = await newDevice(editor);
				let after: unknown;
				const race = beforeWriting(editor, async () => {
					await stop(editor, added);
					after = await snapshot(editor.db);
				});
				await signIn(race, added);
				expect(race.writes()).toBe(1);
				expect(await snapshot(editor.db)).toEqual(after);
			}),
	);

	it("tries again when something else in the group has changed", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			const race = beforeWriting(editor, () => join(editor, editor.b));
			await signIn(race, added);
			expect(race.writes()).toBe(2);
			expect(await activeIn(editor)).toContain(added.deviceId);
		}));

	it("adds the device once when two events run together", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			const race = beforeWriting(editor, () => signIn(editor, added));
			await signIn(race, added);
			expect(race.writes()).toBe(1);
			expect(await activeIn(editor)).toContain(added.deviceId);
		}));
}

function registerFailures(run: Run) {
	it("adds the device once when the reply to the write is lost", () =>
		run(async (editor) => {
			const added = await newDevice(editor);
			let writes = 0;
			const batch = async (statements: AuthLinkStatement[]) => {
				await editor.backend.batch(statements);
				writes += 1;
				throw new Error("reply_lost");
			};
			await signIn({ backend: { ...editor.backend, batch } }, added);
			expect(writes).toBe(1);
			expect(await activeIn(editor)).toContain(added.deviceId);
			await expectNoAccess(editor, added);
		}));

	it.each(["first", "readBatch", "batch"] as const)(
		"leaves the device waiting for the next edit when %s fails",
		(method) =>
			run(async (editor) => {
				const added = await newDevice(editor);
				const before = await snapshot(editor.db);
				const fail = async () => {
					throw new Error("unavailable");
				};
				await signIn({ backend: { ...editor.backend, [method]: fail } }, added);
				expect(await snapshot(editor.db)).toEqual(before);
				expect(await nextGains(editor, [team(editor.teamId)])).toEqual([added.deviceId]);
			}),
	);
}

/** The rules that both stores share. */
export function registerEventGrantTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = rosterEditorRun(withFixture, 280_000);
	describe("additions", () => registerAdditions(run));
	describe("each Space and group alone", () => registerPartialAdditions(run));
	describe("refusals", () => registerStops(run));
	describe("devices that wait", () => registerWaits(run));
	describe("people removed from another Team", () => registerRemovedPeople(run));
	describe("evidence about others", () => registerOtherEvidence(run));
	describe("races", () => registerRaces(run));
	describe("failures", () => registerFailures(run));
}
