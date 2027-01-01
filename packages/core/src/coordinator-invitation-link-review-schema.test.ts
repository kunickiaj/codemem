import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import {
	INVITATION_LINK_REVIEW_MIGRATION,
	INVITATION_LINK_REVIEW_MIGRATION_SQL,
	INVITATION_LINK_REVIEW_PRESENT_SQL,
	INVITATION_LINK_REVIEW_TABLE,
	SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL,
} from "./coordinator-invitation-link-review-schema.js";
import { forSpacesToo } from "./coordinator-invitation-space-destinations.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const read = (name: string) => readFileSync(new URL(name, migrations), "utf8");
const OWN = `SELECT type, name, sql FROM sqlite_schema
 WHERE tbl_name = '${INVITATION_LINK_REVIEW_TABLE}' AND sql IS NOT NULL ORDER BY name`;
/** SQLite startup goes on to what 0074 installs. */
const after0074 = (rows: unknown[]) =>
	(rows as { sql: string }[]).map((row) => ({ ...row, sql: forSpacesToo(row.sql) }));
const FIRST_TRIGGER = "coordinator_invitation_link_reviews_from_claim";

it("ships the approved bytes in 0072 and leaves them out of the frozen schema.sql", () => {
	const sql = read(INVITATION_LINK_REVIEW_MIGRATION);
	expect(createHash("sha256").update(sql).digest("hex")).toBe(
		"add98158d5a0a400d7a72979d946c14ac66c194a27332f1f4bb9b1a770470708",
	);
	expect(sql).toBe(INVITATION_LINK_REVIEW_MIGRATION_SQL);
	expect(readFileSync(new URL("schema.sql", worker), "utf8")).not.toContain(
		INVITATION_LINK_REVIEW_TABLE,
	);
});

function migrated() {
	const db = new Database(":memory:");
	const apply = (name: string) => db.transaction(() => db.exec(read(name)))();
	for (const name of readdirSync(migrations).sort())
		if (name < INVITATION_LINK_REVIEW_MIGRATION) apply(name);
	return {
		db,
		apply: () => apply(INVITATION_LINK_REVIEW_MIGRATION),
		schema: () => db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(),
		present: () => db.prepare(INVITATION_LINK_REVIEW_PRESENT_SQL).pluck().get(),
	};
}

it("only adds its objects, the same as SQLite startup, and can run again", async () => {
	const { db, apply, schema, present } = migrated();
	const installed = new BetterSqliteCoordinatorStore(":memory:");
	try {
		const before = schema();
		apply();
		const added = db.prepare(OWN).all();
		expect(after0074(added)).toEqual(installed.db.prepare(OWN).all());
		expect(schema()).toHaveLength(before.length + added.length + 2); // Two automatic indexes.
		const after = schema();
		apply();
		expect(schema()).toEqual(after);
		expect(present()).toBe(1);
	} finally {
		db.close();
		await installed.close();
	}
});

it.each([
	["a table of another shape", `CREATE TABLE ${INVITATION_LINK_REVIEW_TABLE} (invitation_id TEXT)`],
	["a taken name", `CREATE TRIGGER ${FIRST_TRIGGER} BEFORE DELETE ON groups BEGIN SELECT 1; END`],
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
	const { db, apply, present } = migrated();
	try {
		apply();
		db.exec(`CREATE TRIGGER extra BEFORE DELETE ON ${INVITATION_LINK_REVIEW_TABLE}
		 BEGIN SELECT RAISE(IGNORE); END`);
		expect(present()).toBe(0);
		expect(apply).toThrow(/malformed JSON/u);
	} finally {
		db.close();
	}
});

it.each([
	["a missing trigger", [`DROP TRIGGER ${FIRST_TRIGGER}`]],
	[
		"a table of another shape",
		[
			`DROP TABLE ${INVITATION_LINK_REVIEW_TABLE}`,
			`CREATE TABLE ${INVITATION_LINK_REVIEW_TABLE} (invitation_id TEXT)`,
		],
	],
	[
		"a taken name",
		[
			`DROP TABLE ${INVITATION_LINK_REVIEW_TABLE}`,
			`CREATE VIEW ${FIRST_TRIGGER} AS SELECT 1 AS one`,
		],
	],
])("repairs nothing at SQLite startup after %s", async (_name, damage) => {
	const directory = mkdtempSync(join(tmpdir(), "invitation-link-review-"));
	const path = join(directory, "coordinator.sqlite");
	const schema = (store: BetterSqliteCoordinatorStore) =>
		store.db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
	try {
		const before = new BetterSqliteCoordinatorStore(path);
		for (const sql of damage) before.db.exec(sql);
		const expected = schema(before);
		await before.close();

		const store = new BetterSqliteCoordinatorStore(path);
		try {
			expect(schema(store)).toEqual(expected);
			expect(store.db.prepare(SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL).pluck().get()).toBe(0);
			await store.createGroup("still-works");
		} finally {
			await store.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("installs where wholly absent, and a temporary object makes it unready", async () => {
	const directory = mkdtempSync(join(tmpdir(), "invitation-link-review-"));
	const path = join(directory, "coordinator.sqlite");
	try {
		const before = new BetterSqliteCoordinatorStore(path);
		before.db.exec(`DROP TABLE ${INVITATION_LINK_REVIEW_TABLE}`);
		await before.close();

		const store = new BetterSqliteCoordinatorStore(path);
		const ready = () => store.db.prepare(SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL).pluck().get();
		try {
			expect(ready()).toBe(1);
			for (const shadow of [
				`CREATE TEMP TABLE ${INVITATION_LINK_REVIEW_TABLE} (invitation_id TEXT)`,
				`CREATE TEMP TRIGGER fixture BEFORE INSERT ON main.${INVITATION_LINK_REVIEW_TABLE}
				 BEGIN SELECT RAISE(IGNORE); END`,
			]) {
				store.db.exec(shadow);
				expect(ready()).toBe(0);
				store.db.exec(
					shadow.includes("TRIGGER")
						? "DROP TRIGGER temp.fixture"
						: `DROP TABLE temp.${INVITATION_LINK_REVIEW_TABLE}`,
				);
			}
		} finally {
			await store.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

const INVITATION_TRIGGER = "coordinator_person_invitations_no_delete";
/** Leaves 0068 with a definition that isn't its own, which SQLite startup doesn't repair. */
const UNREADY = `DROP TRIGGER ${INVITATION_TRIGGER};
 CREATE TRIGGER ${INVITATION_TRIGGER} BEFORE DELETE ON groups BEGIN SELECT 1; END`;

/** Starts a store on a database that lacks only the review table, and counts its objects. */
async function reinstall(before: string, onInstall?: string) {
	const directory = mkdtempSync(join(tmpdir(), "invitation-link-review-"));
	const path = join(directory, "coordinator.sqlite");
	try {
		const first = new BetterSqliteCoordinatorStore(path);
		first.db.exec(`DROP TABLE ${INVITATION_LINK_REVIEW_TABLE}; ${before}`);
		await first.close();
		const original = Database.prototype.transaction;
		let reached = false;
		const spy = vi.spyOn(Database.prototype, "transaction").mockImplementation(function (
			this: Database.Database,
			run,
		) {
			// Lands after the installer's first look and before its transaction.
			if (String(run).includes("INVITATION_LINK_REVIEW_SCHEMA_SQL")) {
				reached = true;
				if (onInstall) this.exec(onInstall);
			}
			return original.call(this, run) as ReturnType<typeof original>;
		} as typeof original);
		try {
			const store = new BetterSqliteCoordinatorStore(path);
			const installed = store.db.prepare(OWN).all().length;
			await store.close();
			return { installed, reached };
		} finally {
			spy.mockRestore();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

it("installs only beside person invitation storage that is exactly as shipped", async () => {
	expect(await reinstall("")).toEqual({ installed: 4, reached: true });
	expect(await reinstall(UNREADY)).toEqual({ installed: 0, reached: false });
});

it.each([
	["the person invitation storage changes", UNREADY],
	["a name is taken", `CREATE VIEW ${FIRST_TRIGGER} AS SELECT 1 AS one`],
])("installs nothing when %s just before its transaction", async (_name, change) => {
	expect(await reinstall("", change)).toEqual({ installed: 0, reached: true });
});
