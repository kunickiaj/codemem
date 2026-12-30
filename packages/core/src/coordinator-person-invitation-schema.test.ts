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
	PERSON_INVITATION_MIGRATION,
	PERSON_INVITATION_MIGRATION_SQL,
	PERSON_INVITATION_PRESENT_SQL,
	PERSON_INVITATION_TABLES,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";
import {
	checkSignInUnreadableExpiry,
	PERSON_INVITATION_RULES,
	PERSON_INVITATION_SEED,
} from "./coordinator-person-invitation-schema-test-harness.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const read = (name: string) => readFileSync(new URL(name, migrations), "utf8");

it("ships the same DDL in 0068 and leaves it out of the frozen schema.sql", () => {
	expect(read(PERSON_INVITATION_MIGRATION)).toBe(PERSON_INVITATION_MIGRATION_SQL);
	const pristine = readFileSync(new URL("schema.sql", worker), "utf8");
	for (const table of PERSON_INVITATION_TABLES) expect(pristine).not.toContain(table);
});

it("adds only the new objects to a migrated database, or nothing on a name collision", () => {
	const db = new Database(":memory:");
	const installed = connectCoordinator(":memory:");
	const apply = (name: string) => db.transaction(() => db.exec(read(name)))();
	const schema = () =>
		db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all() as {
			name: string;
		}[];
	try {
		for (const name of readdirSync(migrations).sort())
			if (name < PERSON_INVITATION_MIGRATION) apply(name);
		for (const sql of PERSON_INVITATION_SEED) db.exec(sql);
		db.exec(
			"CREATE TRIGGER coordinator_person_invitations_no_delete BEFORE DELETE ON groups BEGIN SELECT 1; END",
		);
		const collided = schema();
		expect(() => apply(PERSON_INVITATION_MIGRATION)).toThrow(/malformed JSON/u);
		expect(schema()).toEqual(collided);
		db.exec("DROP TRIGGER coordinator_person_invitations_no_delete");
		const before = schema();
		const groups = db.prepare("SELECT * FROM groups").all();
		apply(PERSON_INVITATION_MIGRATION);

		expect(db.prepare("SELECT * FROM groups").all()).toEqual(groups);
		const added = schema().filter((object) => !before.some(({ name }) => name === object.name));
		expect(schema()).toHaveLength(before.length + added.length);
		const own = `SELECT name, sql FROM sqlite_schema WHERE tbl_name IN
		 ('${PERSON_INVITATION_TABLES.join("','")}') AND sql IS NOT NULL ORDER BY name`;
		expect(db.prepare(own).all()).toEqual(installed.prepare(own).all());
		expect(db.prepare(PERSON_INVITATION_PRESENT_SQL).pluck().get()).toBe(1);
		for (const table of PERSON_INVITATION_TABLES)
			expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
		installed.exec(`CREATE TEMP TRIGGER fixture BEFORE INSERT ON main.coordinator_person_invitations
		 BEGIN SELECT RAISE(IGNORE); END`);
		expect(installed.prepare(SQLITE_PERSON_INVITATION_PRESENT_SQL).pluck().get()).toBe(0);
	} finally {
		db.close();
		installed.close();
	}
});

// Each takes a name that 0068 needs: one skips a definition and one fails during DDL.
it.each([
	"CREATE TRIGGER coordinator_person_invitations_no_delete BEFORE DELETE ON groups BEGIN SELECT 1; END",
	"CREATE TABLE coordinator_person_invitations (unrelated TEXT)",
])("does not install partial storage at SQLite startup after %s", async (collision) => {
	const directory = mkdtempSync(join(tmpdir(), "person-invitation-"));
	const path = join(directory, "coordinator.sqlite");
	const schema = (store: BetterSqliteCoordinatorStore) =>
		store.db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
	try {
		const before = new BetterSqliteCoordinatorStore(path);
		for (const table of [...PERSON_INVITATION_TABLES].reverse())
			before.db.exec(`DROP TABLE ${table}`);
		before.db.exec(collision);
		const expected = schema(before);
		await before.close();

		const store = new BetterSqliteCoordinatorStore(path);
		try {
			expect(schema(store)).toEqual(expected);
			expect(store.db.prepare(SQLITE_PERSON_INVITATION_PRESENT_SQL).pluck().get()).toBe(0);
			await store.createGroup("still-works");
		} finally {
			await store.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

async function runRule(
	check: (typeof PERSON_INVITATION_RULES)[number][1],
	options: { ignoreChecks?: boolean } = {},
) {
	const db = connectCoordinator(":memory:");
	try {
		for (const sql of PERSON_INVITATION_SEED) db.exec(sql);
		if (options.ignoreChecks) db.pragma("ignore_check_constraints = ON");
		await check(async (sql) => {
			const statement = db.prepare(sql);
			if (statement.reader) return statement.all() as Record<string, unknown>[];
			statement.run();
			return [];
		});
	} finally {
		db.close();
	}
}

it.each(PERSON_INVITATION_RULES)("in SQLite, %s", (_name, check) => runRule(check));

// The first three rules end invitations. With CHECKs off, only the triggers can refuse.
it.each(PERSON_INVITATION_RULES.slice(0, 3))(
	"in SQLite, the triggers alone also hold that %s",
	(_name, check) => runRule(check, { ignoreChecks: true }),
);

it("in SQLite, refuses a sign-in when the stored expiry can't be read", () =>
	runRule(checkSignInUnreadableExpiry, { ignoreChecks: true }));
