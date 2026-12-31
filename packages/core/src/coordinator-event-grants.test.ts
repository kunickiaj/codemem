import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect } from "vitest";
import {
	type AudienceFixture,
	choose,
	deny,
	identity,
	recordRemoval,
	removePerson,
	revoke,
	setEnrollment,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { registerChangedAccountTests } from "./coordinator-changed-account-test-harness.js";
import { registerDirectShareTests } from "./coordinator-event-grants-direct-share-test-harness.js";
import { disconnectAccount, relinkAccount } from "./coordinator-event-grants-test-fixture.js";
import {
	confirmFirst,
	linkedDevice,
	nextGains,
	registerEventGrantTests,
	signIn,
} from "./coordinator-event-grants-test-harness.js";
import { denySpace, storeEntry } from "./coordinator-space-audience-plan-test-harness.js";
import { fixtureOf } from "./coordinator-space-audience-sqlite-test-fixture.js";
import {
	type RosterEditor,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { join } from "./coordinator-team-roster-plan-test-harness.js";

/** The whole store, because an event also reads the account links. */
async function withStore(use: (db: AudienceFixture) => Promise<void>) {
	const opened = setupStore("SQLite");
	try {
		await use(fixtureOf(opened));
	} finally {
		await opened.store.close();
	}
}

describe("SQLite access after an event", () => {
	registerEventGrantTests((use) => withStore(use));
	registerDirectShareTests((use) => withStore(use));
	registerChangedAccountTests((use) => withStore(use));
});

const run = rosterEditorRun((use) => withStore(use), 285_000);
type Device = RosterEditor["a"];

/** The first value comes up in most runs, so that every other condition often holds. */
const mostly = (usual: string, ...values: string[]) =>
	gen.constantFrom(...Array<string>(values.length * 5).fill(usual), ...values);
const mode = gen.constantFrom("person_all_devices", "reviewed_allowlist");
const decision = gen.constantFrom("none", "included", "included", "excluded", "stale", "denied");
const shape = gen.record({
	modes: gen.tuple(mode, mode),
	decisions: gen.tuple(decision, decision),
	namesSecond: gen.bool(),
	removedFromFirst: gen.constantFrom(false, false, false, true),
	removedFromSecond: gen.constantFrom(false, false, true),
	person: mostly("member", "other"),
	record: mostly("current", "missing", "elsewhere"),
	account: mostly("linked", "linkedAgain", "disconnected", "changed"),
	state: mostly("on", "off", "unknownKey", "blocked", "removed", "denied"),
	membership: mostly("none", "active", "revoked"),
	ownEntry: gen.bool(),
	personEntry: gen.bool(),
	others: gen.array(gen.constantFrom("none", "included", "excluded"), { maxLength: 2 }),
});

const STATES: Record<string, (editor: RosterEditor, device: Device) => Promise<unknown>> = {
	off: ({ db }, device) => turnOff(db, device),
	unknownKey: ({ db }, { deviceId }) => setEnrollment(db, deviceId, "key_id = NULL"),
	blocked: ({ db }, device) => revoke(db, device, "device_id"),
	removed: ({ db }, device) => recordRemoval(db, device),
	denied: (editor, device) => denySpace(editor, device),
};

const ACCOUNTS: Record<string, typeof disconnectAccount> = {
	linkedAgain: (query, person) => relinkAccount(query, person, { account: "first", link: "again" }),
	disconnected: disconnectAccount,
	changed: (query, person) => relinkAccount(query, person, { account: "second", link: "second" }),
};

async function decide({ db, scope }: RosterEditor, teamId: string, device: Device, how: string) {
	const old = { ...device.entry, keyFingerprint: "f".repeat(64) };
	if (how === "denied") await deny(db, scope, teamId, device);
	else if (how === "stale") await choose(db, teamId, old, "included");
	else if (how !== "none") await choose(db, teamId, device.entry, how as "included" | "excluded");
}

const members = ({ db, scope }: RosterEditor) =>
	db.query(
		`SELECT device_id, status, membership_epoch FROM coordinator_scope_memberships
		 WHERE scope_id = ? ORDER BY device_id`,
		scope.scopeId,
	) as Promise<{ device_id: string }[]>;

type Shape = Parameters<Parameters<typeof property<typeof shape>>[1]>[0];

/** Two Teams that have the same people and other devices, and the device in question. */
async function seedTeams(editor: RosterEditor, { modes, others }: Shape) {
	const { db, a, teamId } = editor;
	const [mode, secondMode] = modes as ("person_all_devices" | "reviewed_allowlist")[];
	await db.query("UPDATE coordinator_teams SET device_mode = ? WHERE team_id = ?", mode, teamId);
	for (const [index, how] of others.entries()) {
		const other = await editor.device(`other${index}`, { identityId: a.identityId });
		await decide(editor, teamId, other, how);
	}
	return editor.team(a, secondMode);
}

async function seedDevice(editor: RosterEditor, { person, record }: Shape) {
	const { identityId } = person === "member" ? editor.a : editor.b;
	return linkedDevice(editor, "new", {
		identityId,
		omitBinding: record === "missing",
		...(record === "elsewhere" ? { coordinatorId: "elsewhere" } : {}),
	});
}

/** Returns the Teams that the Space names. */
async function seedShape(editor: RosterEditor, device: Device, input: Shape) {
	const { db, scope, a, teamId } = editor;
	const second = await seedTeams(editor, input);
	await decide(editor, teamId, device, input.decisions[0]);
	await decide(editor, second, device, input.decisions[1]);
	if (input.removedFromFirst) await removePerson(db, scope.groupId, teamId, a.identityId);
	if (input.removedFromSecond) await removePerson(db, scope.groupId, second, a.identityId);
	if (input.namesSecond) await storeEntry(editor, team(second));
	if (input.ownEntry) await storeEntry(editor, device.entry);
	if (input.personEntry) await storeEntry(editor, identity(device.identityId));
	if (input.membership !== "none") await join(editor, device, input.membership);
	await STATES[input.state]?.(editor, device);
	return input.namesSecond ? [team(teamId), team(second)] : [team(teamId)];
}

// Every other device has current evidence here, so only this device or a Team can stop the preview.
propTest(
	"adds the device exactly when a preview of its Teams would, no Team lost its person, and they have an account and had no other",
	{ maxRuns: 250, failureDir: ".tmp/tear-failures", timeout: 60_000 },
	property(shape, (input) =>
		run(async (editor) => {
			await confirmFirst(editor);
			const device = await seedDevice(editor, input);
			const gains = await nextGains(editor, await seedShape(editor, device, input));
			const before = await members(editor);
			const { coordinatorId } =
				input.record === "elsewhere" ? { coordinatorId: "elsewhere" } : editor.scope;
			await ACCOUNTS[input.account]?.(editor.db.query, {
				coordinatorId,
				identityId: device.identityId,
			});

			await signIn(editor, device);

			const { deviceId } = device;
			// Both Teams have the same people, and the device can belong to somebody else.
			const personRemoved =
				input.person === "member" &&
				(input.removedFromFirst || (input.namesSecond && input.removedFromSecond));
			const added =
				Array.isArray(gains) &&
				gains.includes(deviceId) &&
				!personRemoved &&
				["linked", "linkedAgain"].includes(input.account);
			const after = await members(editor);
			expect(after.filter(({ device_id: id }) => id !== deviceId || !added)).toEqual(before);
			expect(after).toHaveLength(before.length + (added ? 1 : 0));
		}),
	),
);
