import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	audienceRun,
	choose,
	identity,
	revoke,
	team,
} from "./coordinator-audience-derivation-test-harness.js";
import {
	type RevocationFixture,
	revocationInput,
} from "./coordinator-device-revocation-test-harness.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import {
	type ClosedState,
	closeGroup,
	refusalCode,
} from "./coordinator-group-access-gate-test-harness.js";
import type { FenceFixture } from "./coordinator-legacy-membership-fence-test-harness.js";
import { projectInvite } from "./coordinator-project-revocation-test-harness.js";
import { recipientInvite } from "./coordinator-recipient-revocation-test-harness.js";
import {
	adoptSpace,
	denySpace,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { managedSpace } from "./coordinator-team-roster-plan-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type WithFixture = (use: (f: FenceFixture) => Promise<void>) => Promise<void>;
type Act = (store: CoordinatorStore) => Promise<unknown>;
interface Subject {
	groupId: string;
	deviceId: string;
	scopeId: string;
}

const device = (deviceId: string, publicKey = CANONICAL_PUBLIC_KEY) => ({
	deviceId,
	publicKey,
	fingerprint: fingerprintPublicKey(publicKey),
});

const inviteFixture = (f: FenceFixture, { groupId, deviceId }: Subject): RevocationFixture => ({
	store: f.store as RevocationFixture["store"],
	input: { ...revocationInput(), groupId, deviceId },
	exec: f.exec,
	rows: (table) => f.rows(`SELECT * FROM ${table}`),
});

const olderInvite = (f: FenceFixture, groupId: string, policy: string) =>
	f.store.createInvite({ groupId, policy, expiresAt: "2099-01-01T00:00:00Z" });

async function joinRequest(f: FenceFixture, { groupId, deviceId }: Subject): Promise<Act> {
	const invite = await olderInvite(f, groupId, "approval_required");
	const request = await f.store.createJoinRequest({
		...device(deviceId),
		groupId,
		inviteId: invite.invite_id,
		token: invite.token,
	});
	return (store) => store.reviewJoinRequest({ requestId: request.request_id, approved: true });
}

/** Every change that can make a stored membership count again, up to the change itself. */
export const RESTORING_CHANGES: Record<string, (f: FenceFixture, s: Subject) => Promise<Act>> = {
	"an admin turning a device on": async (f, { groupId, deviceId }) => {
		await f.store.enrollDevice(groupId, device(deviceId));
		await f.store.setDeviceEnabled(groupId, deviceId, false);
		return (store) => store.setDeviceEnabled(groupId, deviceId, true);
	},
	"an admin enrolling a device": async (_f, { groupId, deviceId }) => {
		return (store) => store.enrollDevice(groupId, device(deviceId));
	},
	"an admin replacing a device's key": async (f, { groupId, deviceId }) => {
		await f.store.enrollDevice(groupId, device(deviceId));
		return (store) => store.enrollDevice(groupId, device(deviceId, UNRELATED_PUBLIC_KEY));
	},
	"an older invitation": async (f, { groupId, deviceId }) => {
		const { invite_id: inviteId } = await olderInvite(f, groupId, "auto_admit");
		return (store) => store.enrollDevice(groupId, device(deviceId), { inviteId });
	},
	"an approved join request": joinRequest,
	"an approved join request with another key": async (f, s) => {
		await f.store.enrollDevice(s.groupId, device(s.deviceId, UNRELATED_PUBLIC_KEY));
		return joinRequest(f, s);
	},
	"a Team member invitation": async (f, s) => {
		const { input } = await recipientInvite(inviteFixture(f, s), "team_member");
		return (store) => store.consumeRecipientInvite(input);
	},
	"an add-device invitation": async (f, s) => {
		const { input } = await recipientInvite(inviteFixture(f, s), "add_device");
		return (store) => store.consumeRecipientInvite(input);
	},
	"a Project invitation": async (f, s) => {
		const { input } = await projectInvite(
			inviteFixture(f, s),
			`share_${Buffer.from(s.groupId).toString("hex").padStart(40, "0").slice(-40)}`,
		);
		const recipientActorId = `${s.deviceId}-owner`;
		return (store) => store.consumeProjectInvite({ ...input, recipientActorId });
	},
	"an inactive Space turning active": async (f, { scopeId }) => {
		await f.store.updateScope({ scopeId, status: "inactive" });
		return (store) => store.updateScope({ scopeId, status: "active" });
	},
	"unarchiving the group": async (f, { groupId }) => {
		await f.store.archiveGroup(groupId);
		return (store) => store.unarchiveGroup(groupId);
	},
};
export const CHANGES = Object.keys(RESTORING_CHANGES);
const STATES: ClosedState[] = ["frozen", "adopted"];

/** The subject with a membership that is stored but may not count, and the change that is next. */
export async function arrangeRestoringChange(f: FenceFixture, change: string, prefix: string) {
	const base = `${prefix}-${CHANGES.indexOf(change)}`;
	const subject = {
		groupId: `${base}-group`,
		deviceId: `${base}-device`,
		scopeId: `${base}-space`,
	};
	const { groupId, deviceId, scopeId } = subject;
	await f.store.createGroup(groupId);
	await f.store.createScope({ scopeId, label: "Space", groupId, coordinatorId: "coordinator" });
	await f.exec(
		`INSERT INTO coordinator_scope_memberships
		(scope_id, device_id, status, coordinator_id, group_id, updated_at)
		VALUES (?, ?, 'active', 'coordinator', ?, 'then')`,
		scopeId,
		deviceId,
		groupId,
	);
	const act = await RESTORING_CHANGES[change]?.(f, subject);
	if (!act) throw new Error(`No such change: ${change}`);
	return { ...subject, act };
}

/** The empty audience that an adoption gives a Space. */
export const addAudience = (
	f: Pick<FenceFixture, "exec">,
	{ groupId, scopeId }: Omit<Subject, "deviceId">,
) =>
	f.exec(
		`INSERT INTO coordinator_managed_scopes (scope_id, coordinator_id, group_id, revision)
		VALUES (?, 'coordinator', ?, 1)`,
		scopeId,
		groupId,
	);

const TABLES = [
	"groups",
	"enrolled_devices",
	"coordinator_invites",
	"coordinator_join_requests",
	"coordinator_scopes",
];
const groupRows = (f: FenceFixture, { groupId, scopeId }: Omit<Subject, "deviceId">) =>
	Promise.all([
		...TABLES.map((table) => f.rows(`SELECT * FROM ${table} WHERE group_id = ?`, groupId)),
		f.rows("SELECT * FROM coordinator_scope_memberships WHERE scope_id = ?", scopeId),
	]);

const outcome = (change: Promise<unknown>) =>
	change.then(
		() => "done",
		(error: { code?: string; message: string }) => error.code ?? error.message,
	);

/** The rules that both stores share. `prefix` keeps IDs apart in a database shared by tests. */
export function registerRestoredAccessContract(withFixture: WithFixture, prefix: string) {
	registerRefusals(withFixture, prefix);
	registerSpaceWithoutAudience(withFixture, prefix);
	registerAllowedChanges(withFixture, prefix);
	registerRepeats(withFixture, prefix);
}

function registerRefusals(withFixture: WithFixture, prefix: string) {
	for (const state of STATES)
		it.each(CHANGES)(`refuses %s in a group that is ${state}, until access has ended`, (change) =>
			withFixture(async (f) => {
				const s = await arrangeRestoringChange(f, change, `${prefix}-${state}`);
				await closeGroup(f.exec, s.groupId, state);
				if (state === "adopted") await addAudience(f, s);
				const before = await groupRows(f, s);

				expect(await outcome(s.act(f.store))).toBe(refusalCode(state));
				expect(await groupRows(f, s)).toEqual(before);

				const { scopeId, deviceId } = s;
				await f.store.revokeScopeMembership({ effectId: `${scopeId}-end`, scopeId, deviceId });
				expect(await outcome(s.act(f.store))).toBe("done");
				expect(await groupRows(f, s)).not.toEqual(before);
			}),
		);
}

function registerSpaceWithoutAudience(withFixture: WithFixture, prefix: string) {
	it("keeps a Space without an audience inactive in an adopted group", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-no-audience`;
			const scopeId = `${groupId}-space`;
			await f.store.createGroup(groupId);
			await f.store.createScope({ scopeId, label: "Space", groupId, coordinatorId: "coordinator" });
			const turn = (status: string) => outcome(f.store.updateScope({ scopeId, status }));
			await turn("inactive");
			await closeGroup(f.exec, groupId, "adopted");

			expect(await turn("active")).toBe("scope_membership_managed");
			expect(await f.store.listScopes({ groupId })).toEqual([]);

			await addAudience(f, { groupId, scopeId });
			expect(await turn("active")).toBe("done");
		}));
}

function registerAllowedChanges(withFixture: WithFixture, prefix: string) {
	it.each(CHANGES)("allows %s in an open group, and after a freeze is cancelled", (change) =>
		withFixture(async (f) => {
			const open = await arrangeRestoringChange(f, change, `${prefix}-open`);
			expect(await outcome(open.act(f.store))).toBe("done");

			const cancelled = await arrangeRestoringChange(f, change, `${prefix}-cancelled`);
			await closeGroup(f.exec, cancelled.groupId, "frozen");
			expect(await outcome(cancelled.act(f.store))).toBe("group_access_frozen");
			await f.exec("DELETE FROM coordinator_group_access WHERE group_id = ?", cancelled.groupId);
			expect(await outcome(cancelled.act(f.store))).toBe("done");
		}),
	);

	it("unarchives a group whose archive time is empty", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-empty-time`;
			await f.store.createGroup(groupId);
			await f.store.archiveGroup(groupId, "");

			expect(await f.store.unarchiveGroup(groupId)).toBe(true);
			expect(await f.store.getGroup(groupId)).toMatchObject({ archived_at: null });
			expect(await f.store.unarchiveGroup(groupId)).toBe(false);
			expect(await f.store.unarchiveGroup(`${groupId}-missing`)).toBe(false);
		}));

	it("doesn't count a membership of another device or in another group", () =>
		withFixture(async (f) => {
			const other = await arrangeRestoringChange(
				f,
				"an admin enrolling a device",
				`${prefix}-other`,
			);
			const groupId = `${prefix}-elsewhere`;
			await f.store.createGroup(groupId);
			await closeGroup(f.exec, groupId, "frozen");
			await closeGroup(f.exec, other.groupId, "frozen");

			await f.store.enrollDevice(groupId, device(other.deviceId));
			await f.store.enrollDevice(other.groupId, device(`${prefix}-newcomer`));

			expect(await f.store.getEnrollment(groupId, other.deviceId)).toMatchObject({ enabled: 1 });
		}));
}

function registerRepeats(withFixture: WithFixture, prefix: string) {
	it.each(["a Team member invitation", "an add-device invitation", "a Project invitation"])(
		"answers a repeated acceptance of %s in a closed group",
		(change) =>
			withFixture(async (f) => {
				const s = await arrangeRestoringChange(f, change, `${prefix}-repeat`);
				await s.act(f.store);
				await closeGroup(f.exec, s.groupId, "frozen");

				expect(await s.act(f.store)).toMatchObject({ status: "existing" });
			}),
	);

	it("still enrolls a device that is on with the same key, and turns it off", () =>
		withFixture(async (f) => {
			const s = await arrangeRestoringChange(f, "an admin enrolling a device", `${prefix}-same`);
			await s.act(f.store);
			await closeGroup(f.exec, s.groupId, "frozen");

			await f.store.enrollDevice(s.groupId, { ...device(s.deviceId), displayName: "Renamed" });
			expect(await f.store.getEnrollment(s.groupId, s.deviceId)).toMatchObject({
				display_name: "Renamed",
			});
			expect(await f.store.setDeviceEnabled(s.groupId, s.deviceId, false)).toBe(true);
			expect(await f.store.archiveGroup(s.groupId)).toBe(true);
		}));
}

/** D1 reads before its batch, so the group can close in between. `racing` runs the change then. */
export function registerRestoredAccessRaces(
	withFixture: WithFixture,
	racing: (f: FenceFixture, beforeBatch: () => Promise<void>) => CoordinatorStore,
	prefix: string,
) {
	for (const state of STATES)
		it.each(CHANGES)(`writes nothing for %s when the group becomes ${state} first`, (change) =>
			withFixture(async (f) => {
				const s = await arrangeRestoringChange(f, change, `${prefix}-race-${state}`);
				const before = await groupRows(f, s);
				const store = racing(f, () => closeGroup(f.exec, s.groupId, state));

				expect(await outcome(s.act(store))).toBe(refusalCode(state));
				expect(await groupRows(f, s)).toEqual(before);
			}),
		);
}

/* Turning a device on in an adopted group, which checks every Space first. */

type Store = Pick<CoordinatorStore, "setDeviceEnabled">;
export type WithStore = (
	use: (db: AudienceFixture, store: Store) => Promise<void>,
) => Promise<void>;
/** A store that runs `change` between what a turn-on reads and what it writes. */
export type Racing = (db: AudienceFixture, change: () => Promise<void>) => Store;

type State = "open" | "frozen" | "adopted";
type Roster = Awaited<ReturnType<typeof seedRoster>> & { store: Store };

/**
 * A Space of a group, with device `a` that has a membership at the Space's epoch, 2, and a Team
 * of its person. The group is open.
 */
async function seedRoster(context: AudienceContext) {
	const a = await context.device("a", { membership: true });
	const b = await context.device("b");
	const teamId = await context.team(a);
	return { ...context, a, b, teamId };
}

/** Adopts the group, where the Space then names the Team. */
async function adopt(roster: AudienceContext & { teamId: string }) {
	await adoptSpace(roster);
	await storeEntry(roster, team(roster.teamId));
}

export function turnOnRun(withStore: WithStore, firstKey: number) {
	let store: Store | undefined;
	const run = audienceRun(
		(use) =>
			withStore(async (db, opened) => {
				store = opened;
				await use(db);
			}),
		firstKey,
	);
	return (test: (roster: Roster) => Promise<void>, { state = "adopted" as State } = {}) =>
		run(async (context) => {
			const roster = { ...(await seedRoster(context)), store: store as Store };
			if (state === "adopted") await adopt(roster);
			if (state === "frozen") {
				const exec = (sql: string, ...values: string[]) => context.db.query(sql, ...values);
				await closeGroup(exec, context.scope.groupId, state, context.scope.coordinatorId);
			}
			await test(roster);
		});
}

const MEMBERSHIP = "SELECT status, membership_epoch AS epoch FROM coordinator_scope_memberships";

async function read({ db, scope, a }: Roster) {
	const [device] = (await db.query(
		"SELECT enabled FROM enrolled_devices WHERE device_id = ?",
		a.deviceId,
	)) as { enabled: number }[];
	const [membership] = await db.query(
		`${MEMBERSHIP} WHERE scope_id = ? AND device_id = ?`,
		scope.scopeId,
		a.deviceId,
	);
	return { on: device?.enabled === 1, membership: membership ?? null };
}

export const turnOff = ({ store, scope, a }: Roster) =>
	store.setDeviceEnabled(scope.groupId, a.deviceId, false);
const turnOn = ({ store, scope, a }: Roster) =>
	store.setDeviceEnabled(scope.groupId, a.deviceId, true);

const MEMBERSHIPS = {
	none: "DELETE FROM coordinator_scope_memberships WHERE scope_id = ? AND device_id = ?",
	ended: `UPDATE coordinator_scope_memberships SET status = 'revoked'
	 WHERE scope_id = ? AND device_id = ?`,
	below: `UPDATE coordinator_scope_memberships SET membership_epoch = 1
	 WHERE scope_id = ? AND device_id = ?`,
	equal: `UPDATE coordinator_scope_memberships SET membership_epoch = 2
	 WHERE scope_id = ? AND device_id = ?`,
	above: `UPDATE coordinator_scope_memberships SET membership_epoch = 5
	 WHERE scope_id = ? AND device_id = ?`,
};

const active = (epoch: number) => ({ status: "active", epoch });
const ended = { status: "revoked", epoch: 2 };
const on = (membership: object | null) => ({ on: true, membership });
const frozen = (epoch: number) => ({ on: false, membership: active(epoch) });

// The membership, then the device after a turn-on in an open, a frozen and an adopted group.
const CELLS = [
	["none", on(null), on(null), on(null)],
	["ended", on(ended), on(ended), on(ended)],
	["below", on(active(1)), frozen(1), on(active(1))],
	["equal", on(active(3)), frozen(2), on(active(3))],
	["above", on(active(6)), frozen(5), on(active(6))],
] as const;

function registerEveryCell(run: ReturnType<typeof turnOnRun>) {
	it.each(
		CELLS.flatMap(([membership, ...cells]) =>
			(["open", "frozen", "adopted"] as const).map((state, index) => ({
				membership,
				state,
				after: cells[index],
			})),
		),
	)(
		"turns on a device with a membership that is $membership, in a group that is $state",
		({ membership, state, after }) =>
			run(
				async (roster) => {
					const { db, scope, a } = roster;
					await turnOff(roster);
					await db.query(MEMBERSHIPS[membership], scope.scopeId, a.deviceId);

					const result = turnOn(roster);

					if (after?.on) await expect(result).resolves.toBe(true);
					else await expect(result).rejects.toMatchObject({ code: "group_access_frozen" });
					expect(await read(roster)).toEqual(after);
				},
				{ state },
			),
	);
}

type Arrange = (roster: Roster) => Promise<unknown>;
export const forgetEntries = ({ db, scope }: Roster) =>
	db.query("DELETE FROM coordinator_space_audience_entries WHERE scope_id = ?", scope.scopeId);
async function onlyEntry(roster: Roster, entry: Parameters<typeof storeEntry>[1]) {
	await forgetEntries(roster);
	await storeEntry(roster, entry);
}

const ADMITS: [string, Arrange][] = [
	["its own entry", (r) => onlyEntry(r, r.a.entry)],
	["its person's entry", (r) => onlyEntry(r, identity(r.a.identityId))],
	["a Team, beside another device's own entry", (r) => storeEntry(r, r.b.entry)],
	[
		"a Team, although another device of the person has no owner record",
		(r) => r.device("c", { identityId: r.a.identityId, omitBinding: true }),
	],
];

const REFUSES: [string, string, Arrange][] = [
	["a Team excludes it", "device_excluded", (r) => choose(r.db, r.teamId, r.a.entry, "excluded")],
	["the Space denies it", "device_refused", (r) => denySpace(r, r.a)],
	["it's blocked", "device_refused", (r) => revoke(r.db, r.a, "device_id")],
	["no entry names it", "not_in_audience", forgetEntries],
	[
		"a Team hasn't reviewed it",
		"device_not_reviewed",
		async (r) => onlyEntry(r, team(await r.team(r.a, "reviewed_allowlist"))),
	],
	[
		"its own entry has another key",
		"device_changed",
		(r) => onlyEntry(r, { ...r.a.entry, keyFingerprint: "f".repeat(64) }),
	],
	[
		"its enrollment names another person than its owner record",
		"ownership_unverified",
		({ db, a }) =>
			db.query("UPDATE enrolled_devices SET identity_id = 'other' WHERE device_id = ?", a.deviceId),
	],
	[
		"the Space has no audience",
		"audience_unavailable",
		async (r) => {
			await forgetEntries(r);
			await r.db.query(
				"DELETE FROM coordinator_managed_scopes WHERE scope_id = ?",
				r.scope.scopeId,
			);
		},
	],
];

const refusal = (...spaces: object[]) => ({ code: "scope_membership_managed", spaces });

function registerAudienceAnswers(run: ReturnType<typeof turnOnRun>) {
	it.each(ADMITS)("turns the device on when the Space admits it by %s", (_name, arrange) =>
		run(async (roster) => {
			await turnOff(roster);
			await arrange(roster);

			expect(await turnOn(roster)).toBe(true);
			expect(await read(roster)).toEqual(on(active(3)));
		}),
	);

	it.each(REFUSES)("refuses, names the Space and changes nothing when %s", (_n, reason, arrange) =>
		run(async (roster) => {
			await turnOff(roster);
			await arrange(roster);

			const { scopeId } = roster.scope;
			await expect(turnOn(roster)).rejects.toMatchObject(
				refusal({ scopeId, label: "Space", reason }),
			);
			expect(await read(roster)).toEqual({ on: false, membership: active(2) });
		}),
	);

	it.each(REFUSES)("leaves a device that stayed on alone when %s", (_name, _reason, arrange) =>
		run(async (roster) => {
			await arrange(roster);

			// Turning on a device that is on restores nothing, so no Space is asked.
			await turnOn(roster).catch(() => false);

			expect((await read(roster)).membership).toEqual(active(2));
		}),
	);
}

const joinAt7 = (roster: Roster, scopeId: string) =>
	roster.db.query(
		`INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
		 VALUES (?, ?, 7, 'then')`,
		scopeId,
		roster.a.deviceId,
	);

/** A second managed Space that holds a membership of the device and admits nobody. */
async function refusingSpace(roster: Roster) {
	const { scopeId } = (await managedSpace(roster, "second")).scope;
	await joinAt7(roster, scopeId);
	return scopeId;
}

const epochs = (roster: Roster) =>
	roster.db.query(`${MEMBERSHIP} WHERE device_id = ? ORDER BY scope_id`, roster.a.deviceId);

function registerSeveralSpaces(run: ReturnType<typeof turnOnRun>) {
	it("refuses the whole turn-on when one of two Spaces refuses, and ends nothing", () =>
		run(async (roster) => {
			await turnOff(roster);
			const scopeId = await refusingSpace(roster);

			await expect(turnOn(roster)).rejects.toMatchObject(
				refusal({ scopeId, label: "Space", reason: "not_in_audience" }),
			);
			expect((await read(roster)).on).toBe(false);
			expect(await epochs(roster)).toEqual([active(2), active(7)]);
		}));

	it("doesn't ask an inactive Space, whose memberships give nothing", () =>
		run(async (roster) => {
			await turnOff(roster);
			const scopeId = await refusingSpace(roster);
			await roster.db.query(
				"UPDATE coordinator_scopes SET status = 'inactive' WHERE scope_id = ?",
				scopeId,
			);

			expect(await turnOn(roster)).toBe(true);
			expect((await read(roster)).on).toBe(true);
		}));
}

/** Each returns the change, which runs as one statement. */
const CHANGES_IN_BETWEEN: [string, (roster: Roster) => Promise<() => Promise<unknown>>][] = [
	["the audience loses its entries", async (r) => () => forgetEntries(r)],
	["the Space denies the device", async (r) => () => denySpace(r, r.a)],
	[
		"another Space gets a membership of the device",
		async (r) => {
			const { scopeId } = (await managedSpace(r, "second")).scope;
			return () => joinAt7(r, scopeId);
		},
	],
];

function registerRaces(run: ReturnType<typeof turnOnRun>, racing: Racing) {
	it.each(CHANGES_IN_BETWEEN)("writes nothing when %s before the write", (_name, arrange) =>
		run(async (roster) => {
			await turnOff(roster);
			const change = await arrange(roster);
			const store = racing(roster.db, async () => {
				await change();
			});

			const result = store.setDeviceEnabled(roster.scope.groupId, roster.a.deviceId, true);

			await expect(result).rejects.toMatchObject({ code: "scope_membership_changed" });
			expect((await read(roster)).on).toBe(false);
		}),
	);
}

/** The rules that both stores share. */
export function registerTurnOnTests(withStore: WithStore, racing: Racing) {
	const run = turnOnRun(withStore, 400_000);
	describe("every membership and group state", () => registerEveryCell(run));
	describe("what the audience says", () => registerAudienceAnswers(run));
	describe("several Spaces", () => registerSeveralSpaces(run));
	describe("changes in between", () => registerRaces(run, racing));
}
