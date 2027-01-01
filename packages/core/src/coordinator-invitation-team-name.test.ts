import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { forSpacesToo } from "./coordinator-invitation-space-destinations.js";
import {
	INVITATION_TEAM_NAME_MIGRATION,
	INVITATION_TEAM_NAME_MIGRATION_SQL,
	INVITATION_TEAM_NAME_PRESENT_SQL,
	SQLITE_INVITATION_TEAM_NAME_PRESENT_SQL,
	INVITATION_TEAM_NAME_TABLE as TABLE,
} from "./coordinator-invitation-team-name.js";
import { registerInvitationTeamNameTests } from "./coordinator-invitation-team-name-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite Team name of an invitation", () => {
	registerInvitationTeamNameTests(withSqliteCoordinator);
});

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const migration = (name: string) => readFileSync(new URL(name, migrations), "utf8");
const TRIGGER = `${TABLE}_pending_only`;
/** Another index on the invitations, which their own check refuses. */
const UNREADY = "CREATE INDEX extra ON coordinator_person_invitations (group_id)";
const OWN = `SELECT type, name, sql FROM sqlite_schema
 WHERE tbl_name = '${TABLE}' AND sql IS NOT NULL ORDER BY name`;
/** SQLite startup goes on to what 0074 installs. */
const after0074 = (rows: unknown[]) =>
	(rows as { sql: string }[]).map((row) => ({ ...row, sql: forSpacesToo(row.sql) }));
const schemaOf = (db: Database.Database) =>
	db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();

function migrated() {
	const db = new Database(":memory:");
	const apply = (name: string) => db.transaction(() => db.exec(migration(name)))();
	for (const name of readdirSync(migrations).sort())
		if (name < INVITATION_TEAM_NAME_MIGRATION) apply(name);
	return { db, apply: () => apply(INVITATION_TEAM_NAME_MIGRATION), schema: () => schemaOf(db) };
}

describe("migration 0073", () => {
	it("ships what the code expects, and leaves the frozen schema.sql alone", () => {
		const sql = migration(INVITATION_TEAM_NAME_MIGRATION);
		expect(sql).toBe(INVITATION_TEAM_NAME_MIGRATION_SQL);
		expect(createHash("sha256").update(sql).digest("hex")).toBe(
			"0af44dc5284acee1418c4a77b3ca8725378645d7381e8a62dbdcdbd11e14e122",
		);
		expect(readFileSync(new URL("schema.sql", worker), "utf8")).not.toContain(TABLE);
	});

	it("only adds its objects, the same as SQLite startup, and can run again", async () => {
		const { db, apply, schema } = migrated();
		const installed = new BetterSqliteCoordinatorStore(":memory:");
		try {
			const before = schema();
			apply();
			expect(after0074(db.prepare(OWN).all())).toEqual(installed.db.prepare(OWN).all());
			expect(schema()).toHaveLength(before.length + 2);
			const after = schema();
			apply();
			expect(schema()).toEqual(after);
		} finally {
			db.close();
			await installed.close();
		}
	});

	it.each([
		["a table of another shape", `CREATE TABLE ${TABLE} (invitation_id TEXT)`],
		["a taken name", `CREATE TRIGGER ${TRIGGER} BEFORE DELETE ON groups BEGIN SELECT 1; END`],
	])("fails and leaves nothing behind after %s", (_name, collision) => {
		const { db, apply, schema } = migrated();
		try {
			db.exec(collision);
			const before = schema();
			expect(apply).toThrow();
			expect(schema()).toEqual(before);
		} finally {
			db.close();
		}
	});

	it("fails beside a trigger that it doesn't own", () => {
		const { db, apply } = migrated();
		try {
			apply();
			db.exec(`CREATE TRIGGER extra BEFORE DELETE ON ${TABLE} BEGIN SELECT RAISE(IGNORE); END`);
			expect(db.prepare(INVITATION_TEAM_NAME_PRESENT_SQL).pluck().get()).toBe(0);
			expect(apply).toThrow(/malformed JSON/u);
		} finally {
			db.close();
		}
	});
});

describe("Team names at SQLite startup", () => {
	/** Opens a coordinator file, damages it, and opens it again. */
	async function reopened(damage: string, use: (store: BetterSqliteCoordinatorStore) => void) {
		const directory = mkdtempSync(join(tmpdir(), "invitation-team-name-"));
		const path = join(directory, "coordinator.sqlite");
		try {
			const before = new BetterSqliteCoordinatorStore(path);
			before.db.exec(damage);
			await before.close();
			const store = new BetterSqliteCoordinatorStore(path);
			try {
				use(store);
			} finally {
				await store.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
	const present = (store: BetterSqliteCoordinatorStore) =>
		store.db.prepare(SQLITE_INVITATION_TEAM_NAME_PRESENT_SQL).pluck().get();

	it("installs where wholly absent, and a temporary object makes it unready", () =>
		reopened(`DROP TABLE ${TABLE}`, (store) => {
			expect(present(store)).toBe(1);
			store.db.exec(`CREATE TEMP TABLE ${TABLE} (invitation_id TEXT)`);
			expect(present(store)).toBe(0);
		}));

	it("installs nothing beside person invitation storage that changed", () =>
		reopened(`DROP TABLE ${TABLE}; ${UNREADY}`, (store) => {
			expect(present(store)).toBe(0);
		}));

	it.each([
		["a missing trigger", `DROP TRIGGER ${TRIGGER}`],
		["another shape", `DROP TABLE ${TABLE}; CREATE TABLE ${TABLE} (invitation_id TEXT)`],
		["a taken name", `DROP TABLE ${TABLE}; CREATE VIEW ${TRIGGER} AS SELECT 1 AS one`],
	])("repairs nothing after %s", (_name, damage) =>
		reopened(damage, (store) => {
			expect(present(store)).toBe(0);
		}),
	);
});
