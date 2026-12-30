/** A create that can't issue still ends what has expired, on SQLite and native D1. */
import { expect } from "vitest";
import { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	PERSON_CLAIM,
	PERSON_CLEARED,
	PERSON_INVITATION_SEED,
	signInsOf,
	startSignIn,
	updateInvitation,
} from "./coordinator-person-invitation-schema-test-harness.js";
import { TEAM_MEMBERSHIP_HISTORY_BACKFILL_SQL } from "./coordinator-team-membership-history-schema.js";

type Query = (sql: string) => Promise<Record<string, unknown>[]>;

interface Setup {
	readonly store: { readonly personInvitations: PersonInvitationOperations };
	readonly query: Query;
}

const EVENTS = "coordinator_team_membership_events";
const KEYS = { current: "ab".repeat(32) };
/** Between the two invitations' expiry times. */
const LATER = Date.parse("2050-01-01T00:00:00.000Z");

const input = (year: number) =>
	({
		groupId: "adopted",
		destinationKind: "team",
		destinationId: "team-adopted",
		intendedEmail: "person@example.test",
		expiresAt: `${year}-01-01T00:00:00.000Z`,
	}) as const;

const stored = async (query: Query, id: string) => ({
	rows: await query(`SELECT * FROM coordinator_person_invitations WHERE invitation_id = '${id}'`),
	signIns: await signInsOf(query, id),
});

/** A claimed invitation with a sign-in in progress. */
async function claimed({ store, query }: Setup, year: number) {
	const created = await store.personInvitations.create(input(year), "coordinator");
	if (created.kind !== "created") throw new Error(created.reason);
	const id = created.invitation.invitation_id;
	await updateInvitation(query, id, PERSON_CLAIM);
	await startSignIn(query, id);
	return id;
}

const count = async (query: Query) =>
	(await query("SELECT invitation_id FROM coordinator_person_invitations")).length;

interface Attempt {
	readonly keys?: { current: string };
	/** Runs once, between the check that the history is installed and what follows it. */
	readonly afterCheck?: () => Promise<void>;
}

/** Creates at a time when one invitation has expired, and says what that left behind. */
function createLater({ store }: Setup, { keys = KEYS, afterCheck }: Attempt = {}) {
	const { backend } = store.personInvitations.storage();
	let pending = afterCheck;
	const operations = new PersonInvitationOperations(
		{
			all: async (statement) => {
				const result = await backend.all(statement);
				if (pending && statement.sql.includes(EVENTS)) {
					const run = pending;
					pending = undefined;
					await run();
				}
				return result;
			},
			batch: (statements) => backend.batch(statements),
		},
		() => keys,
		{ clock: () => LATER },
	);
	return operations.create(input(2099), "coordinator");
}

/** Drops every history object and returns a way to put them back. */
export async function dropHistory(query: Query) {
	const objects = await query(`SELECT type, name, sql FROM sqlite_schema
	 WHERE (tbl_name = '${EVENTS}' OR name = '${EVENTS}_from_removal') AND sql IS NOT NULL
	 ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`);
	await query(`DROP TRIGGER ${EVENTS}_from_removal`);
	await query(`DROP TABLE ${EVENTS}`);
	return async () => {
		for (const { sql } of objects) await query(String(sql));
		await query(TEAM_MEMBERSHIP_HISTORY_BACKFILL_SQL);
	};
}

const REFUSED = { kind: "refused", reason: "person_invitations_unavailable" };

/** Each breaks something, tries to create, and repairs it. */
const ATTEMPTS: readonly [string, (setup: Setup) => Promise<void>][] = [
	[
		"a changed definition",
		async (setup) => {
			const name = `${EVENTS}_by_member`;
			const [index] = await setup.query(`SELECT sql FROM sqlite_schema WHERE name = '${name}'`);
			await setup.query(`DROP INDEX ${name}`);
			expect(await createLater(setup)).toEqual(REFUSED);
			await setup.query(String(index?.sql));
		},
	],
	[
		"no history",
		async (setup) => {
			const restore = await dropHistory(setup.query);
			expect(await createLater(setup)).toEqual(REFUSED);
			await restore();
		},
	],
	[
		"no history and an unusable key",
		async (setup) => {
			const restore = await dropHistory(setup.query);
			await expect(createLater(setup, { keys: { current: "unusable" } })).rejects.toThrow();
			await restore();
		},
	],
	[
		// The database's error reaches the caller.
		"a history that goes away after it was checked",
		async (setup) => {
			let restore: (() => Promise<void>) | undefined;
			const afterCheck = async () => {
				restore = await dropHistory(setup.query);
			};
			await expect(createLater(setup, { afterCheck })).rejects.toThrow(/no such table/u);
			await restore?.();
		},
	],
	[
		// Last, so that the create after the loop follows its removal.
		"a trigger of someone else's on the removals",
		async (setup) => {
			await setup.query(`CREATE TRIGGER other AFTER INSERT ON coordinator_team_member_removals
			 BEGIN SELECT 1; END`);
			expect(await createLater(setup)).toEqual(REFUSED);
			await setup.query("DROP TRIGGER other");
		},
	],
];

export async function checkExpiryWithoutHistory(setup: Setup) {
	const { query } = setup;
	for (const sql of PERSON_INVITATION_SEED) await query(sql);
	const live = await claimed(setup, 2099);
	const kept = await stored(query, live);
	expect(kept.signIns).toHaveLength(1);
	await query(`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id,
	 removed_at) VALUES ('adopted', 'team-adopted', 'removed-person', 'then')`);
	const denials = () => query("SELECT * FROM coordinator_team_member_removals");
	const denied = await denials();

	for (const [label, attempt] of ATTEMPTS) {
		const expired = await claimed(setup, 2040);
		const before = await count(query);

		await attempt(setup);

		const after = await stored(query, expired);
		expect(after.rows, label).toMatchObject([{ ...PERSON_CLEARED, state: "cancelled" }]);
		expect(after.signIns, label).toEqual([]);
		expect(await stored(query, live), label).toEqual(kept);
		expect(await count(query), label).toBe(before);
		expect(await denials(), label).toEqual(denied);
	}
	expect(await createLater(setup)).toMatchObject({ kind: "created" });
}
