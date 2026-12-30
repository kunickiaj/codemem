/** The Team membership history's storage contract, for SQLite and native D1. */
import { expect } from "vitest";

export type HistoryQuery = (sql: string) => Promise<Record<string, unknown>[]>;

const REMOVALS = "coordinator_team_member_removals";
const EVENTS = "coordinator_team_membership_events";

/** The statement every released coordinator records a removal with. A repeat inserts nothing. */
const releasedRemoval = (group: string, identity: string, at = "2026-01-01T00:00:00.000Z") =>
	`INSERT INTO ${REMOVALS} (group_id, team_id, identity_id, removed_by_device_id, removed_at)
 SELECT '${group}', 'team', '${identity}', 'admin', '${at}' WHERE NOT EXISTS (SELECT 1 FROM ${REMOVALS}
  WHERE group_id = '${group}' AND team_id = 'team' AND identity_id = '${identity}')`;

/** Removals from before 0069, with gaps in their numbers and clocks that disagree with them. */
export const HISTORY_SEED = (
	[
		[2, "person-a", "2099-01-01T00:00:00.000Z"],
		[5, "person-b", "2020-01-01T00:00:00.000Z"],
		[900, "person-c", "2026-01-01T00:00:00.000Z"],
	] as const
).map(
	([seq, identity, at]) =>
		`INSERT INTO ${REMOVALS} VALUES (${seq}, 'seeded', 'team', '${identity}', NULL, '${at}')`,
);

export const legacyRows = (query: HistoryQuery) =>
	query(`SELECT * FROM ${REMOVALS} ORDER BY removal_seq`);
export const events = (query: HistoryQuery) => query(`SELECT * FROM ${EVENTS} ORDER BY seq`);

/** While there is no readmission, the history is the removals, numbered as they are. */
export async function expectCopied(query: HistoryQuery) {
	const removals = await legacyRows(query);
	expect(await events(query)).toEqual(
		removals.map((row) => ({
			seq: row.removal_seq,
			group_id: row.group_id,
			team_id: row.team_id,
			identity_id: row.identity_id,
			kind: "removed",
			actor_device_id: row.removed_by_device_id,
			occurred_at: row.removed_at,
			removal_seq: row.removal_seq,
		})),
	);
}

const eventsOf = (query: HistoryQuery, group: string) =>
	query(`SELECT seq, identity_id, kind, removal_seq FROM ${EVENTS}
	 WHERE group_id = '${group}' ORDER BY seq`);

/** A history event that only a later writer will append. */
const append = (group: string, identity: string, kind: string, removalSeq = "NULL") =>
	`INSERT INTO ${EVENTS} (group_id, team_id, identity_id, kind, occurred_at, removal_seq)
 VALUES ('${group}', 'team', '${identity}', '${kind}', '2026-01-02T00:00:00.000Z', ${removalSeq})`;

async function copiesFirstRemovalsOnly(query: HistoryQuery) {
	await query(releasedRemoval("first", "person"));
	const copied = await eventsOf(query, "first");
	expect(copied).toMatchObject([{ kind: "removed" }]);
	expect(copied[0]?.seq).toBe(copied[0]?.removal_seq);
	await query(releasedRemoval("first", "person"));
	expect(await eventsOf(query, "first")).toEqual(copied);
}

async function staysAheadOfRemovals(query: HistoryQuery) {
	await query(releasedRemoval("ahead", "back"));
	await query(append("ahead", "back", "readmitted"));
	await query(append("ahead", "back", "removed"));
	await query(append("ahead", "back", "readmitted"));
	// The repeat that an older coordinator takes for the first removal still writes nothing.
	const before = await eventsOf(query, "ahead");
	await query(releasedRemoval("ahead", "back"));
	expect(await eventsOf(query, "ahead")).toEqual(before);

	await query(releasedRemoval("ahead", "other"));
	const added = (await eventsOf(query, "ahead")).at(-1);
	expect(added).toMatchObject({ identity_id: "other", kind: "removed" });
	expect(added?.seq).toBe(Number(before.at(-1)?.seq) + 1);
	expect(Number(added?.removal_seq)).toBeLessThan(Number(added?.seq));
}

const APPEND_ONLY = /team_membership_history_append_only/u;
const IMMUTABLE = /team_membership_history_immutable/u;

/** Every way to change what the history already says, or to add an event out of turn. */
function refusedWrites({ seq, removal_seq }: Record<string, unknown>): [string, RegExp][] {
	const replace = (columns: string, values: string) =>
		`INSERT OR REPLACE INTO ${EVENTS} (${columns}group_id, team_id, identity_id, kind, occurred_at)
		 VALUES (${values}'refused', 'team', 'person', 'readmitted', 'now')`;
	return [
		[`UPDATE ${EVENTS} SET occurred_at = 'then' WHERE seq = ${seq}`, IMMUTABLE],
		[`DELETE FROM ${EVENTS} WHERE seq = ${seq}`, IMMUTABLE],
		[replace("seq, ", `${seq}, `), APPEND_ONLY],
		[replace("removal_seq, ", `${removal_seq}, `), APPEND_ONLY],
		[replace("seq, ", "0, "), APPEND_ONLY],
		[append("refused", "person", "removed"), APPEND_ONLY],
		[append("refused", "stranger", "readmitted"), APPEND_ONLY],
		// A first removal that older readers would not see.
		[append("refused", "stranger", "removed"), APPEND_ONLY],
		[append("refused", "person", "readmitted", "100000"), /CHECK constraint failed/u],
		[append("refused", "person", "restored"), /CHECK constraint failed/u],
		[
			`INSERT OR REPLACE INTO ${REMOVALS} (group_id, team_id, identity_id, removed_at)
			 VALUES ('refused', 'team', 'person', 'again')`,
			APPEND_ONLY,
		],
	];
}

async function onlyAppends(query: HistoryQuery) {
	await query(releasedRemoval("refused", "person"));
	const [first] = await eventsOf(query, "refused");
	const stored = async () => [await legacyRows(query), await events(query)];
	const before = await stored();
	for (const [sql, error] of refusedWrites(first ?? {})) {
		await expect(query(sql), sql).rejects.toThrow(error);
		expect(await stored(), sql).toEqual(before);
	}
}

export const HISTORY_RULES = [
	["copies a released writer's first removal once", copiesFirstRemovalsOnly],
	["numbers a removal above a history that is ahead of the removals", staysAheadOfRemovals],
	["only ever appends, in turn", onlyAppends],
] as const;

/** Each takes a name that 0069 needs. The last could even hold the copied rows. */
export const HISTORY_COLLISIONS = [
	`CREATE TRIGGER ${EVENTS}_from_removal AFTER DELETE ON groups BEGIN SELECT 1; END`,
	`CREATE TABLE ${EVENTS} (unrelated TEXT)`,
	`CREATE TABLE ${EVENTS} (seq INTEGER PRIMARY KEY, group_id, team_id, identity_id, kind,
	 actor_device_id, occurred_at, removal_seq)`,
] as const;
