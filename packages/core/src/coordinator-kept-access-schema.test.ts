import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
	BetterSqliteCoordinatorStore,
	connectCoordinator,
} from "./better-sqlite-coordinator-store.js";
import {
	KEPT_ACCESS,
	KEPT_ACCESS_MIGRATION,
	KEPT_ACCESS_MIGRATION_SQL,
	KEPT_ACCESS_PRESENT_SQL,
} from "./coordinator-kept-access-schema.js";
import { KEPT_ACCESS_COLLISIONS } from "./coordinator-kept-access-test-harness.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const read = (name: string) => readFileSync(new URL(name, migrations), "utf8");
const present = (db: Database.Database) => db.prepare(KEPT_ACCESS_PRESENT_SQL).pluck().get();
const schema = (db: Database.Database) =>
	db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
const apply = (db: Database.Database, name: string) => db.transaction(() => db.exec(read(name)))();

/** A database with every migration before this one. */
function before(path = ":memory:") {
	const db = new Database(path);
	for (const name of readdirSync(migrations).sort())
		if (name < KEPT_ACCESS_MIGRATION) apply(db, name);
	return db;
}

/** Opens the coordinator on a database file that `prepare` left. */
async function startsOn(
	prepare: (db: Database.Database) => void,
	check: (store: BetterSqliteCoordinatorStore) => Promise<void>,
) {
	const directory = mkdtempSync(join(tmpdir(), "kept-access-"));
	const path = join(directory, "coordinator.sqlite");
	try {
		const older = before(path);
		prepare(older);
		older.close();
		const inviteTokenKeys = { current: randomBytes(32).toString("hex") };
		const store = new BetterSqliteCoordinatorStore(path, { inviteTokenKeys });
		try {
			await check(store);
		} finally {
			await store.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

it("ships the same SQL in 0071 and leaves it out of the frozen schema.sql", () => {
	expect(read(KEPT_ACCESS_MIGRATION)).toBe(KEPT_ACCESS_MIGRATION_SQL);
	expect(readFileSync(new URL("schema.sql", worker), "utf8")).not.toContain(KEPT_ACCESS);
});

it("adds one table and nothing else, however often it runs", () => {
	const db = before();
	try {
		const old = schema(db);
		apply(db, KEPT_ACCESS_MIGRATION);
		const installed = schema(db);
		expect(installed).toEqual(expect.arrayContaining(old));
		expect(present(db)).toBe(1);
		apply(db, KEPT_ACCESS_MIGRATION);
		expect(schema(db)).toEqual(installed);
		const added = installed.filter(
			(row) => !old.some((o) => JSON.stringify(o) === JSON.stringify(row)),
		);
		expect(added).toEqual([
			expect.objectContaining({ type: "table", name: KEPT_ACCESS }),
			expect.objectContaining({ type: "index", sql: null }),
		]);
	} finally {
		db.close();
	}
});

it.each(KEPT_ACCESS_COLLISIONS)("changes nothing when the migration meets %s", (collision) => {
	const db = before();
	try {
		db.exec(collision);
		const expected = schema(db);
		expect(() => apply(db, KEPT_ACCESS_MIGRATION)).toThrow();
		expect(schema(db)).toEqual(expected);
	} finally {
		db.close();
	}
});

it("is installed when SQLite starts on an older database", () =>
	startsOn(
		() => {},
		async ({ db }) => expect(present(db)).toBe(1),
	));

it.each(KEPT_ACCESS_COLLISIONS)("starts SQLite and still records removals after %s", (collision) =>
	startsOn(
		(db) => db.exec(collision),
		async (store) => {
			expect(present(store.db)).toBe(0);
			await store.createGroup("group");
			const removal = { groupId: "group", teamId: "team", identityId: "person" };
			expect(await store.recordTeamMemberRemoval(removal)).toMatchObject({ status: "created" });
			expect(await store.keptAccess.read("group")).toMatchObject({ kind: "refused" });
		},
	),
);

it("doesn't answer while a temporary table has its name", async () => {
	const inviteTokenKeys = { current: randomBytes(32).toString("hex") };
	const store = new BetterSqliteCoordinatorStore(":memory:", { inviteTokenKeys });
	try {
		await store.createGroup("group");
		expect(await store.keptAccess.read("group")).toMatchObject({ kind: "view" });
		store.db.exec(`CREATE TEMP TABLE ${KEPT_ACCESS} (scope_id TEXT)`);
		expect(await store.keptAccess.read("group")).toMatchObject({ kind: "refused" });
	} finally {
		await store.close();
	}
});

it.each([
	`CREATE INDEX extra ON ${KEPT_ACCESS} (group_id)`,
	`ALTER TABLE ${KEPT_ACCESS} ADD COLUMN extra TEXT`,
	`DROP TABLE ${KEPT_ACCESS}`,
])("doesn't count as present after %s", (damage) => {
	const db = connectCoordinator(":memory:");
	try {
		expect(present(db)).toBe(1);
		db.exec(damage);
		expect(present(db)).toBe(0);
	} finally {
		db.close();
	}
});

/**
 * The table only takes an entry off a list. Before adding a file, make sure that nothing which
 * gives, checks, ends or blocks access reads it.
 */
it("is named only by the files that store and list what an admin kept", () => {
	const packages = join(import.meta.dirname, "../..");
	const isTest = (path: string) => /(\.test\.|test-(harness|fixture|setup)|fixtures?\.)/.test(path);
	const files = readdirSync(packages).flatMap((name) => {
		const root = join(packages, name, "src");
		try {
			return readdirSync(root, { recursive: true, encoding: "utf8" }).map((file) =>
				join(root, file),
			);
		} catch {
			return [];
		}
	});
	const naming = (pattern: RegExp) =>
		files
			.filter((path) => /\.tsx?$/u.test(path) && !isTest(path))
			.filter((path) => pattern.test(readFileSync(path, "utf8")))
			.map((path) => relative(packages, path))
			.sort();

	expect(naming(/coordinator_kept_access|\bKEPT_ACCESS\b/u)).toEqual([
		// Only to see whether the name is free before it installs the table.
		"core/src/better-sqlite-coordinator-store.ts",
		"core/src/coordinator-kept-access-schema.ts",
		"core/src/coordinator-kept-access.ts",
	]);
	// Everything else goes through these. The stores and the four saves only delete rows or carry them on.
	expect(naming(/coordinator-kept-access(-route|-schema)?\.js"/u)).toEqual([
		"core/src/better-sqlite-coordinator-store.ts",
		"core/src/coordinator-api.ts",
		"core/src/coordinator-first-time-invitation-completion.ts",
		"core/src/coordinator-kept-access-route.ts",
		"core/src/coordinator-kept-access.ts",
		"core/src/coordinator-person-invitation-space-approval.ts",
		"core/src/coordinator-space-audience-commit.ts",
		"core/src/coordinator-store-contract.ts",
		"core/src/coordinator-team-roster-commit.ts",
		"core/src/d1-coordinator-store.ts",
		"core/src/kept-access-client.ts",
	]);
	expect(naming(/\bkeptAccess\??\.(read|keep)\b|\boperations\.(read|keep)\(/u)).toContain(
		"core/src/coordinator-kept-access-route.ts",
	);
	expect(naming(/\bkeptAccess\??\.(read|keep)\b/u)).toEqual([]);
	expect(naming(/coordinatorReadKeptAccessAction\(/u)).toEqual([
		"core/src/adopted-refused-access.ts",
		"core/src/kept-access-client.ts",
	]);
});
