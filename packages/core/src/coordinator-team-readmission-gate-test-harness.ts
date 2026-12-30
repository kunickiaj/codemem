/** Migration 0070 and the check a readmission will write under, for SQLite and native D1. */
import { expect } from "vitest";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import {
	TEAM_MEMBER_REMOVAL_ORIGINAL_STORAGE_PRESENT_SQL,
	TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
} from "./coordinator-team-member-removals.js";
import { teamReadmissionGateOpen } from "./coordinator-team-membership-history-read.js";
import {
	events,
	expectCopied,
	HISTORY_SEED,
	type HistoryQuery,
	legacyRows,
} from "./coordinator-team-membership-history-test-harness.js";

export const GATE_TRIGGER = "coordinator_team_member_removal_no_delete";
const REMOVALS = "coordinator_team_member_removals";

export const ORIGINAL_GUARD = `CREATE TRIGGER ${GATE_TRIGGER}
BEFORE DELETE ON ${REMOVALS}
BEGIN
 SELECT RAISE(ABORT, 'team_member_removal_immutable');
END`;

export const GATED_GUARD = `CREATE TRIGGER ${GATE_TRIGGER}
BEFORE DELETE ON ${REMOVALS}
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'team_member_removal_immutable');
END`;

/** What stands where the delete guard should. None of these may be replaced or accepted. */
const ALTERED: readonly (readonly [string, string | null])[] = [
	["missing", null],
	["another error", ORIGINAL_GUARD.replace("team_member_removal_immutable", "another")],
	["a condition", ORIGINAL_GUARD.replace("BEGIN", "WHEN 0\nBEGIN")],
	["a comment", GATED_GUARD.replace("BEGIN", "BEGIN\n -- changed")],
	["another event", ORIGINAL_GUARD.replace("BEFORE DELETE", "AFTER DELETE")],
];

export interface GateSetup {
	readonly query: HistoryQuery;
	readonly store: Pick<CoordinatorStore, "createGroup" | "recordTeamMemberRemoval">;
	/** Runs 0070's statements the way this store's migrations run: all of them or none. */
	readonly migrate: (failLast?: boolean) => Promise<unknown>;
}

const value = async (query: HistoryQuery, sql: string) =>
	Object.values((await query(sql))[0] ?? {})[0];

const state = async (query: HistoryQuery) => ({
	// The migration ledger and D1's own tables aren't the coordinator's.
	schema: await query(`SELECT type, name, sql FROM sqlite_schema
 WHERE name NOT LIKE '_cf%' AND tbl_name <> 'd1_migrations' ORDER BY type, name`),
	removals: await legacyRows(query),
	events: await events(query),
	sequences: await query(`SELECT name, seq FROM sqlite_sequence
 WHERE name LIKE 'coordinator_team_member%' ORDER BY name`),
});

const readiness = async (query: HistoryQuery) => ({
	runtime: await value(query, TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL),
	olderCoordinator: await value(query, TEAM_MEMBER_REMOVAL_ORIGINAL_STORAGE_PRESENT_SQL),
	readmission: await value(query, `SELECT (${teamReadmissionGateOpen(false)}) AS open`),
});

const removal = { groupId: "gate", teamId: "team", identityId: "person" };

const replaceGuard = async (query: HistoryQuery, sql: string | null) => {
	await query(`DROP TRIGGER IF EXISTS ${GATE_TRIGGER}`);
	if (sql) await query(sql);
};

async function refusesWhatItCannotVerify({ query, migrate }: GateSetup) {
	for (const [name, altered] of ALTERED) {
		await replaceGuard(query, altered);
		const before = await state(query);
		await expect(migrate(), name).rejects.toThrow();
		expect(await state(query), name).toEqual(before);
		expect(await readiness(query), name).toMatchObject({ runtime: 0, readmission: 0 });
	}
	await replaceGuard(query, ORIGINAL_GUARD);
	// The guard is dropped by the time a later statement fails, and comes back with the rest.
	const before = await state(query);
	await expect(migrate(true)).rejects.toThrow();
	expect(await state(query)).toEqual(before);
}

async function keepsRecordingRemovals({ query, store }: GateSetup, identityId: string) {
	const input = { ...removal, identityId };
	expect(await store.recordTeamMemberRemoval(input)).toMatchObject({ status: "created" });
	expect(await store.recordTeamMemberRemoval(input)).toMatchObject({ status: "existing" });
	await expectCopied(query);
	await expect(query(`DELETE FROM ${REMOVALS}`)).rejects.toThrow("team_member_removal_immutable");
	await expect(query(`UPDATE ${REMOVALS} SET removed_at = 'x'`)).rejects.toThrow(
		"team_member_removal_immutable",
	);
}

/** A readmission will write only where this condition holds in the statement that writes. */
async function writesUnderTheGate(query: HistoryQuery) {
	await query("DELETE FROM gate_probe");
	await query(`INSERT INTO gate_probe SELECT 1 WHERE ${teamReadmissionGateOpen(false)}`);
	return (await query("SELECT x FROM gate_probe")).length;
}

async function closesWithUntrustedHistory({ query }: GateSetup) {
	const copy = "coordinator_team_membership_events_from_removal";
	const sql = String(await value(query, `SELECT sql FROM sqlite_schema WHERE name = '${copy}'`));
	await query(`DROP TRIGGER ${copy}`);
	expect(await writesUnderTheGate(query)).toBe(0);
	await query(sql);
	expect(await writesUnderTheGate(query)).toBe(1);
	// A readmission in the history isn't read yet, so it closes the gate. It stays, so this is last.
	await query(`INSERT INTO coordinator_team_membership_events
 (group_id, team_id, identity_id, kind, occurred_at)
 VALUES ('${removal.groupId}', 'team', '${removal.identityId}', 'readmitted', 'at')`);
	expect(await writesUnderTheGate(query)).toBe(0);
}

/** Starts at 0069, with the original guard. */
export async function checkTeamReadmissionGate(setup: GateSetup) {
	const { query, store, migrate } = setup;
	for (const sql of HISTORY_SEED) await query(sql);
	await query("CREATE TABLE gate_probe (x INTEGER)");
	await store.createGroup(removal.groupId);
	await keepsRecordingRemovals(setup, removal.identityId);
	expect(await readiness(query)).toEqual({ runtime: 1, olderCoordinator: 1, readmission: 0 });
	expect(await writesUnderTheGate(query)).toBe(0);
	await refusesWhatItCannotVerify(setup);

	const before = await state(query);
	await migrate();
	const after = await state(query);
	expect(after).toEqual({
		...before,
		schema: before.schema.map((entry) =>
			entry.name === GATE_TRIGGER ? { ...entry, sql: GATED_GUARD } : entry,
		),
	});
	expect(await readiness(query)).toEqual({ runtime: 1, olderCoordinator: 0, readmission: 1 });
	expect(await writesUnderTheGate(query)).toBe(1);
	await keepsRecordingRemovals(setup, "later");
	await closesWithUntrustedHistory(setup);
}
