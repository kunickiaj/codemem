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
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import {
	adoptSpace,
	denySpace,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { managedSpace } from "./coordinator-team-roster-plan-test-harness.js";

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
