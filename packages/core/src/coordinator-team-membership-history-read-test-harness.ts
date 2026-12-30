/** What a reader may trust the Team membership history for, on SQLite and native D1. */
import { expect } from "vitest";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import { PERSON_INVITATION_SEED } from "./coordinator-person-invitation-schema-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import {
	TEAM_MEMBERSHIP_GROUP_HEAD_SQL,
	TEAM_MEMBERSHIP_HISTORY_HEAD,
	TEAM_MEMBERSHIP_LATEST_EVENT_SQL,
	TEAM_MEMBERSHIP_REMOVED_AFTER_SQL,
} from "./coordinator-team-membership-history-read.js";
import type { HistoryQuery } from "./coordinator-team-membership-history-test-harness.js";

const EVENTS = "coordinator_team_membership_events";
const REMOVALS = "coordinator_team_member_removals";

export type HistoryReadStore = Pick<CoordinatorStore, "recordTeamMemberRemoval"> & {
	readonly personInvitations: PersonInvitationOperations;
};

interface Setup {
	readonly store: HistoryReadStore;
	readonly query: HistoryQuery;
}

const GROUP = { groupId: "adopted", teamId: "team-adopted" };
const PERSON = { ...GROUP, identityId: "person" };

const invite = ({ store }: Setup) =>
	store.personInvitations.create(
		{
			groupId: GROUP.groupId,
			destinationKind: "team",
			destinationId: GROUP.teamId,
			intendedEmail: "person@example.test",
			expiresAt: "2099-01-01T00:00:00.000Z",
		},
		"coordinator",
	);

async function issuedAfter(setup: Setup): Promise<number> {
	const created = await invite(setup);
	if (created.kind !== "created") throw new Error(created.reason);
	const [row] = await setup.query(`SELECT issued_after_removal_seq AS seq
	 FROM coordinator_person_invitations WHERE invitation_id = '${created.invitation.invitation_id}'`);
	return Number(row?.seq);
}

const stored = ({ query }: Setup) =>
	query("SELECT invitation_id FROM coordinator_person_invitations ORDER BY invitation_id");

/** No new invitation, while the removals that are on record keep their effect. */
async function expectUntrusted(setup: Setup, label: string) {
	const before = await stored(setup);
	expect(await invite(setup), label).toEqual({
		kind: "refused",
		reason: "person_invitations_unavailable",
	});
	expect(await stored(setup), label).toEqual(before);
	const removals = await setup.query(`SELECT identity_id FROM ${REMOVALS}`);
	expect(removals, label).toContainEqual({ identity_id: PERSON.identityId });
}

const GUARDS = ["append_only", "no_update", "no_delete"].map((name) => `${EVENTS}_${name}`);

/** Runs writes that the history's guards refuse, then puts the exact guards back. */
export async function rewrite(query: HistoryQuery, writes: readonly string[]) {
	const guards: string[] = [];
	for (const name of GUARDS) {
		const [row] = await query(`SELECT sql FROM sqlite_schema WHERE name = '${name}'`);
		guards.push(String(row?.sql));
		await query(`DROP TRIGGER ${name}`);
	}
	for (const sql of writes) await query(sql);
	for (const sql of guards) await query(sql);
}

const set = (change: string, seq = 1) => `UPDATE ${EVENTS} SET ${change} WHERE seq = ${seq}`;
const appendRow = (seq: number, identity: string, kind: string, removalSeq: number | "NULL") =>
	`INSERT INTO ${EVENTS} (seq, group_id, team_id, identity_id, kind, occurred_at, removal_seq)
 VALUES (${seq}, 'adopted', 'team-adopted', '${identity}', '${kind}', 'at', ${removalSeq})`;
const drop = (seq: number) => `DELETE FROM ${EVENTS} WHERE seq = ${seq}`;

/** Each damages a history of two removals, numbers 1 and 2, and then puts it back. */
type Damage = readonly [label: string, damage: string[], repair: string[]];

const DAMAGE: readonly Damage[] = [
	["another actor", [set("actor_device_id = 'other'")], [set("actor_device_id = NULL")]],
	...["occurred_at", "group_id", "team_id", "identity_id"].map(
		(column): Damage => [
			`another ${column}`,
			[set(`${column} = ${column} || 'x'`)],
			[set(`${column} = substr(${column}, 1, length(${column}) - 1)`)],
		],
	),
	[
		"a copy that is gone",
		[`CREATE TABLE kept AS SELECT * FROM ${EVENTS} WHERE seq = 1`, drop(1)],
		[`INSERT INTO ${EVENTS} SELECT * FROM kept`, "DROP TABLE kept"],
	],
	["a removal without a copy", [set("removal_seq = NULL")], [set("removal_seq = 1")]],
	[
		"the right number on the wrong event",
		[set("removal_seq = NULL"), set("removal_seq = 1", 2)],
		[set("removal_seq = 2", 2), set("removal_seq = 1")],
	],
	["a copy of no removal", [appendRow(3, "stranger", "removed", 3)], [drop(3)]],
	["a readmission", [appendRow(3, "person", "readmitted", "NULL")], [drop(3)]],
	[
		"a removal after a readmission",
		[appendRow(3, "person", "readmitted", "NULL"), appendRow(4, "person", "removed", "NULL")],
		[drop(4), drop(3)],
	],
];

async function refusesUnmatchedHistory(setup: Setup) {
	for (const [label, damage, repair] of DAMAGE) {
		await rewrite(setup.query, damage);
		await expectUntrusted(setup, label);
		await rewrite(setup.query, repair);
		expect((await invite(setup)).kind, label).toBe("created");
	}
}

/** One object of each migration. */
const DEFINITIONS = [
	`${EVENTS}_by_member`,
	`${EVENTS}_from_removal`,
	"idx_coordinator_team_member_removals_group",
];

async function refusesChangedDefinitions(setup: Setup) {
	for (const name of DEFINITIONS) {
		const [row] = await setup.query(`SELECT type, sql FROM sqlite_schema WHERE name = '${name}'`);
		await setup.query(`DROP ${row?.type} ${name}`);
		await expectUntrusted(setup, `without ${name}`);
		await setup.query(String(row?.sql));
	}
	expect((await invite(setup)).kind).toBe("created");
}

/** A removal whose explicit number is below the history is copied above it. */
async function issuesAfterTheNewestEvent(setup: Setup) {
	await setup.query(`INSERT INTO ${REMOVALS} VALUES (900, 'open', 'team-open', 'a', NULL, 'at')`);
	await setup.query(`INSERT INTO ${REMOVALS} VALUES (800, 'open', 'team-open', 'b', NULL, 'at')`);
	expect(await issuedAfter(setup)).toBe(901);
}

const literal = (sql: string, ...values: (string | number)[]) =>
	values.reduce<string>(
		(bound, value) => bound.replace("?", typeof value === "number" ? `${value}` : `'${value}'`),
		sql,
	);
const MEMBER = [GROUP.groupId, GROUP.teamId, PERSON.identityId] as const;

/** What the history says about the person now, and about links issued after each number. */
async function memberHistory({ query }: Setup, numbers: readonly number[]) {
	const [latest] = await query(literal(TEAM_MEMBERSHIP_LATEST_EVENT_SQL, ...MEMBER));
	const removedAfter: boolean[] = [];
	for (const number of numbers) {
		const rows = await query(literal(TEAM_MEMBERSHIP_REMOVED_AFTER_SQL, ...MEMBER, number));
		removedAfter.push(rows.length === 1);
	}
	const [group] = await query(literal(TEAM_MEMBERSHIP_GROUP_HEAD_SQL, GROUP.groupId));
	const [head] = await query(`SELECT ${TEAM_MEMBERSHIP_HISTORY_HEAD} AS head`);
	return {
		latest: latest?.kind,
		removedAfter,
		group: Number(group?.head),
		head: Number(head?.head),
	};
}

/**
 * The selections on their own: no reader asks them yet, and issuing a link over such a history is
 * refused until readmission exists.
 */
async function ordersLinksAcrossReadmission(setup: Setup) {
	const beforeRemoval = await issuedAfter(setup);
	await setup.store.recordTeamMemberRemoval(PERSON);
	const afterRemoval = await issuedAfter(setup);
	const removed = await memberHistory(setup, [beforeRemoval, afterRemoval]);
	expect(removed).toMatchObject({ latest: "removed", removedAfter: [true, false] });

	await setup.query(`INSERT INTO ${EVENTS} (group_id, team_id, identity_id, kind, occurred_at)
	 VALUES ('adopted', 'team-adopted', 'person', 'readmitted', 'at')`);
	const readmitted = await memberHistory(setup, [beforeRemoval, afterRemoval]);
	const afterReadmission = readmitted.head;
	expect(readmitted).toMatchObject({ latest: "readmitted", removedAfter: [true, false] });
	expect(readmitted.group).toBeGreaterThan(removed.group);

	await setup.query(`INSERT INTO ${EVENTS} (group_id, team_id, identity_id, kind, occurred_at)
	 VALUES ('adopted', 'team-adopted', 'person', 'removed', 'at')`);
	const again = await memberHistory(setup, [beforeRemoval, afterRemoval, afterReadmission]);
	expect(again).toMatchObject({ latest: "removed", removedAfter: [true, true, true] });
	expect(again.group).toBeGreaterThan(readmitted.group);
	// The highest removal number never moved, so it can't stand in for either number.
	expect(await setup.query(`SELECT max(removal_seq) AS seq FROM ${REMOVALS}`)).toEqual([
		{ seq: afterRemoval },
	]);
	expect((await setup.store.recordTeamMemberRemoval(PERSON)).status).toBe("existing");
}

/** Runs on a database that holds every migration and nothing else. */
export async function checkTeamMembershipHistoryReads(setup: Setup) {
	for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
	await ordersLinksAcrossReadmission(setup);
	// The history now holds events that nothing may write yet.
	await expectUntrusted(setup, "events of a readmission");
	await rewrite(setup.query, [drop(3), drop(2)]);

	await setup.store.recordTeamMemberRemoval({ ...GROUP, identityId: "other" });
	await refusesUnmatchedHistory(setup);
	await refusesChangedDefinitions(setup);

	// Removing still works while the history is untrusted.
	await rewrite(setup.query, [appendRow(3, "person", "readmitted", "NULL")]);
	const another = { ...GROUP, identityId: "third" };
	expect((await setup.store.recordTeamMemberRemoval(another)).status).toBe("created");
	await rewrite(setup.query, [drop(3)]);

	await issuesAfterTheNewestEvent(setup);
}
