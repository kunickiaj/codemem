import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import {
	TEAM_MEMBER_REMOVAL_OBJECTS,
	TEAM_MEMBER_REMOVAL_ORIGINAL_STORAGE_PRESENT_SQL,
	TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
	TEAM_READMISSION_GATE_MIGRATION,
	TEAM_READMISSION_GATE_MIGRATION_SQL,
} from "./coordinator-team-member-removals.js";
import { teamReadmissionGateOpen } from "./coordinator-team-membership-history-read.js";
import { checkTeamMembershipHistoryReads } from "./coordinator-team-membership-history-read-test-harness.js";
import type { HistoryQuery } from "./coordinator-team-membership-history-test-harness.js";
import {
	checkTeamReadmissionGate,
	GATE_TRIGGER,
	GATED_GUARD,
	ORIGINAL_GUARD,
} from "./coordinator-team-readmission-gate-test-harness.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const read = (name: string) => readFileSync(new URL(name, migrations), "utf8");
const inviteTokenKeys = { current: randomBytes(32).toString("hex") };

const queryOf =
	(db: Database.Database): HistoryQuery =>
	async (sql) => {
		const statement = db.prepare(sql);
		if (statement.reader) return statement.all() as Record<string, unknown>[];
		statement.run();
		return [];
	};
const migrate = (db: Database.Database, sql = TEAM_READMISSION_GATE_MIGRATION_SQL) =>
	db.transaction(() => db.exec(sql))();
const guard = (db: Database.Database) =>
	db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").pluck().get(GATE_TRIGGER);

/** Opens a coordinator on a database built by the migrations before one of them. */
async function withStore(
	use: (path: string) => Promise<void>,
	before = TEAM_READMISSION_GATE_MIGRATION,
) {
	const directory = mkdtempSync(join(tmpdir(), "team-gate-"));
	try {
		const path = join(directory, "coordinator.sqlite");
		const db = new Database(path);
		for (const name of readdirSync(migrations).sort())
			if (name < before) db.transaction(() => db.exec(read(name)))();
		db.close();
		await use(path);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

async function opened<T>(path: string, use: (store: BetterSqliteCoordinatorStore) => T) {
	const store = new BetterSqliteCoordinatorStore(path, { inviteTokenKeys });
	try {
		return await use(store);
	} finally {
		await store.close();
	}
}

it("ships the same SQL in 0070 and leaves the frozen schema.sql alone", () => {
	expect(read(TEAM_READMISSION_GATE_MIGRATION)).toBe(TEAM_READMISSION_GATE_MIGRATION_SQL);
	expect(readFileSync(new URL("schema.sql", worker), "utf8")).not.toContain("FOR EACH ROW");
});

it("replaces only the delete guard on SQLite, and only a guard it knows", () =>
	withStore((path) =>
		opened(path, (store) =>
			checkTeamReadmissionGate({
				store,
				query: queryOf(store.db),
				migrate: async (failLast) =>
					migrate(
						store.db,
						failLast
							? `${TEAM_READMISSION_GATE_MIGRATION_SQL}SELECT json('fail');`
							: TEAM_READMISSION_GATE_MIGRATION_SQL,
					),
			}),
		),
	));

it("never changes the guard just by opening a SQLite coordinator", () =>
	withStore(async (path) => {
		for (let start = 0; start < 2; start += 1)
			await opened(path, ({ db }) => expect(guard(db)).toBe(ORIGINAL_GUARD));
		await opened(path, ({ db }) => {
			migrate(db);
			migrate(db);
		});
		await opened(path, ({ db }) => expect(guard(db)).toBe(GATED_GUARD));
	}));

it("reads the history and issues invitations the same way behind the gate", () =>
	withStore((path) =>
		opened(path, async (store) => {
			migrate(store.db);
			await checkTeamMembershipHistoryReads({ store, query: queryOf(store.db) });
		}),
	));

const removal = { groupId: "gate", teamId: "team", identityId: "person" };
const removalNames = TEAM_MEMBER_REMOVAL_OBJECTS.map(({ name }) => name);

/** The schema, the sequences and every row of the removals and their history. */
function snapshot(db: Database.Database) {
	const schema = db
		.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
		.all() as { type: string; name: string }[];
	const tables = schema.filter(
		({ type, name }) => type === "table" && name.startsWith("coordinator_team_member"),
	);
	return {
		schema,
		rows: tables.map(({ name }) => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()),
		sequences: db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all(),
	};
}

it.each([
	["the delete guard", "DROP TRIGGER coordinator_team_member_removal_no_delete"],
	["the removals table", "DROP TABLE coordinator_team_member_removals"],
])("opens a gated database without %s and leaves it unavailable", (_name, damage) =>
	withStore(async (path) => {
		await opened(path, async (store) => {
			migrate(store.db);
			await store.createGroup(removal.groupId);
			await store.recordTeamMemberRemoval(removal);
		});
		const db = new Database(path);
		db.exec(damage);
		const damaged = snapshot(db);
		db.close();

		await opened(path, async (store) => {
			expect(snapshot(store.db)).toEqual(damaged);
			for (const sql of [
				TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
				TEAM_MEMBER_REMOVAL_ORIGINAL_STORAGE_PRESENT_SQL,
			])
				expect(store.db.prepare(sql).pluck().get()).toBe(0);
			await expect(store.listTeamMemberRemovals({ groupId: removal.groupId })).rejects.toThrow(
				"team_member_removal_unavailable",
			);
			await expect(store.recordTeamMemberRemoval(removal)).rejects.toThrow(
				"team_member_removal_unavailable",
			);
			if (damage.startsWith("DROP TRIGGER"))
				expect(
					store.db
						.prepare(`SELECT ${teamReadmissionGateOpen(true)}`)
						.pluck()
						.get(),
				).toBe(0);
		});
	}),
);

it.each([
	["a new database", "0001"],
	["a database from before 0052", "0052"],
])("installs the whole removal storage in %s", (_name, before) =>
	withStore(
		(path) =>
			opened(path, ({ db }) => {
				const installed = db
					.prepare("SELECT name FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL")
					.pluck()
					.all("coordinator_team_member_removals");
				expect(installed).toEqual(expect.arrayContaining(removalNames));
				expect(guard(db)).toBe(ORIGINAL_GUARD);
				expect(db.prepare(TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL).pluck().get()).toBe(1);
			}),
		before,
	),
);
