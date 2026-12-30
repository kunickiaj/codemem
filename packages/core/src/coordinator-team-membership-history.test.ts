import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
	BetterSqliteCoordinatorStore,
	connectCoordinator,
} from "./better-sqlite-coordinator-store.js";
import {
	TEAM_MEMBERSHIP_HISTORY_MIGRATION,
	TEAM_MEMBERSHIP_HISTORY_MIGRATION_SQL,
	TEAM_MEMBERSHIP_HISTORY_OBJECTS,
	TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL,
} from "./coordinator-team-membership-history-schema.js";
import {
	events,
	expectCopied,
	HISTORY_COLLISIONS,
	HISTORY_RULES,
	HISTORY_SEED,
	type HistoryQuery,
	legacyRows,
} from "./coordinator-team-membership-history-test-harness.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const read = (name: string) => readFileSync(new URL(name, migrations), "utf8");

const queryOf =
	(db: Database.Database): HistoryQuery =>
	async (sql) => {
		const statement = db.prepare(sql);
		if (statement.reader) return statement.all() as Record<string, unknown>[];
		statement.run();
		return [];
	};
const schema = (db: Database.Database) =>
	db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all() as {
		name: string;
		sql: string | null;
	}[];
const present = (db: Database.Database) =>
	db.prepare(TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL).pluck().get();
const apply = (db: Database.Database, name: string) => db.transaction(() => db.exec(read(name)))();

/** A database at 0068 with removals in it. */
function beforeHistory(path = ":memory:") {
	const db = new Database(path);
	for (const name of readdirSync(migrations).sort())
		if (name < TEAM_MEMBERSHIP_HISTORY_MIGRATION) apply(db, name);
	for (const sql of HISTORY_SEED) db.exec(sql);
	return db;
}

it("ships the same SQL in 0069 and leaves it out of the frozen schema.sql", () => {
	expect(read(TEAM_MEMBERSHIP_HISTORY_MIGRATION)).toBe(TEAM_MEMBERSHIP_HISTORY_MIGRATION_SQL);
	const pristine = readFileSync(new URL("schema.sql", worker), "utf8");
	expect(pristine).not.toContain("coordinator_team_membership_events");
});

it("copies every removal in order and only adds objects, however often it runs", async () => {
	const db = beforeHistory();
	try {
		const before = schema(db);
		const removals = await legacyRows(queryOf(db));
		apply(db, TEAM_MEMBERSHIP_HISTORY_MIGRATION);

		await expectCopied(queryOf(db));
		expect(await legacyRows(queryOf(db))).toEqual(removals);
		expect((await events(queryOf(db))).map((row) => row.seq)).toEqual([2, 5, 900]);
		const added = schema(db).filter(({ name }) => !before.some((old) => old.name === name));
		expect(added.flatMap(({ name, sql }) => (sql ? [name] : [])).sort()).toEqual(
			TEAM_MEMBERSHIP_HISTORY_OBJECTS.map(({ name }) => name).sort(),
		);
		expect(schema(db)).toEqual(expect.arrayContaining(before));
		expect(present(db)).toBe(1);

		const installed = [schema(db), await events(queryOf(db))];
		apply(db, TEAM_MEMBERSHIP_HISTORY_MIGRATION);
		expect([schema(db), await events(queryOf(db))]).toEqual(installed);
	} finally {
		db.close();
	}
});

it.each(HISTORY_COLLISIONS)("changes nothing when the migration meets %s", async (collision) => {
	const db = beforeHistory();
	try {
		db.exec(collision);
		const expected = [schema(db), await legacyRows(queryOf(db))];
		expect(() => apply(db, TEAM_MEMBERSHIP_HISTORY_MIGRATION)).toThrow();
		expect([schema(db), await legacyRows(queryOf(db))]).toEqual(expected);
	} finally {
		db.close();
	}
});

/** Runs `check` with a database file that the coordinator store can open. */
async function withDatabaseFile(check: (path: string) => Promise<void>) {
	const directory = mkdtempSync(join(tmpdir(), "team-history-"));
	try {
		await check(join(directory, "coordinator.sqlite"));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

async function opened<T>(path: string, use: (store: BetterSqliteCoordinatorStore) => T) {
	const store = new BetterSqliteCoordinatorStore(path);
	try {
		return await use(store);
	} finally {
		await store.close();
	}
}

it("installs and fills the history when SQLite starts on an older database", () =>
	withDatabaseFile(async (path) => {
		beforeHistory(path).close();
		const first = await opened(path, async ({ db }) => {
			expect(present(db)).toBe(1);
			await expectCopied(queryOf(db));
			return [schema(db), await events(queryOf(db))];
		});
		await opened(path, async ({ db }) =>
			expect([schema(db), await events(queryOf(db))]).toEqual(first),
		);
	}));

const removal = { groupId: "group", teamId: "team", identityId: "person" };

it.each(HISTORY_COLLISIONS)("starts SQLite and still records removals after %s", (collision) =>
	withDatabaseFile(async (path) => {
		const older = beforeHistory(path);
		older.exec(collision);
		older.close();
		await opened(path, async (store) => {
			expect(present(store.db)).toBe(0);
			const mine = schema(store.db).filter(({ sql }) => sql?.includes("membership_history"));
			expect(mine).toEqual([]);
			await store.createGroup(removal.groupId);
			expect(await store.recordTeamMemberRemoval(removal)).toMatchObject({ status: "created" });
			expect((await store.listTeamMemberRemovals(removal)).items).toHaveLength(1);
		});
	}),
);

it("leaves storage that it can't complete in order as it is", () =>
	withDatabaseFile(async (path) => {
		await opened(path, async (store) => {
			await store.createGroup(removal.groupId);
			await store.recordTeamMemberRemoval(removal);
			// A removal that went uncopied, below an event that is already in the history.
			store.db.exec("DROP TRIGGER coordinator_team_membership_events_from_removal");
			await store.recordTeamMemberRemoval({ ...removal, identityId: "uncopied" });
			store.db.exec(`INSERT INTO coordinator_team_membership_events (seq, group_id, team_id,
			 identity_id, kind, occurred_at) VALUES (50, 'group', 'team', 'person', 'readmitted', 'now')`);
		});
		const copied = await opened(path, async ({ db }) => {
			expect(present(db)).toBe(0);
			return events(queryOf(db));
		});
		expect(copied).toHaveLength(2);
	}));

it.each([
	["no copy trigger", "DROP TRIGGER coordinator_team_membership_events_from_removal"],
	["no member index", "DROP INDEX coordinator_team_membership_events_by_member"],
	[
		"a delete guard that guards nothing",
		`DROP TRIGGER coordinator_team_membership_events_no_delete;
		 CREATE TRIGGER coordinator_team_membership_events_no_delete
		 BEFORE DELETE ON coordinator_team_membership_events WHEN 0 BEGIN SELECT 1; END`,
	],
	[
		"a trigger of someone else's",
		`CREATE TRIGGER other BEFORE INSERT ON coordinator_team_membership_events
		 BEGIN SELECT RAISE(IGNORE); END`,
	],
])("does not report storage with %s as present", (_name, damage) => {
	const db = connectCoordinator(":memory:");
	try {
		expect(present(db)).toBe(1);
		db.exec(damage);
		expect(present(db)).toBe(0);
	} finally {
		db.close();
	}
});

it.each(HISTORY_RULES)("on SQLite, %s", async (_name, check) => {
	const db = connectCoordinator(":memory:");
	try {
		await check(queryOf(db));
	} finally {
		db.close();
	}
});
