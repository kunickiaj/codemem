import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import {
	COORDINATOR_AUTH_STAGE_MIGRATIONS,
	coordinatorAuthStageBaselineSql,
	coordinatorD1ApplyOnlyMigrations,
} from "./coordinator-auth-schema-stage.js";
import {
	TEAM_MEMBER_REMOVAL_MIGRATION_NAME,
	TEAM_READMISSION_GATE_MIGRATION,
} from "./coordinator-team-member-removals.js";

const directory = new URL("../../cloudflare-coordinator-worker/migrations/", import.meta.url);
const migrations = readdirSync(directory)
	.filter((name) => name.endsWith(".sql"))
	.sort();
const stages = migrations.filter((name) => name >= COORDINATOR_AUTH_STAGE_MIGRATIONS.accountUnlink);
const applyOnly = coordinatorD1ApplyOnlyMigrations();
/** The built-in coordinator no longer creates this storage, because its feature was retired. */
const RETIRED = [
	"0050_add_boundary_readiness.sql",
	"0056_add_readiness_preparations.sql",
	"0057_bind_boundary_readiness.sql",
];
const LEDGER = "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)";

const folders: string[] = [];
afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

function apply(db: Database.Database, name: string) {
	db.transaction(() => db.exec(readFileSync(new URL(name, directory), "utf8")))();
}

/**
 * A baseline checks 0052 as released coordinators do, so behind the gate of 0070 it leaves 0052
 * for apply, which changes nothing there.
 */
const behindGate = (last: string) =>
	last >= TEAM_READMISSION_GATE_MIGRATION ? [TEAM_MEMBER_REMOVAL_MIGRATION_NAME] : [];

/** A database file that stopped at `last`, with one Space and one member. */
function databaseAt(last: string) {
	const folder = mkdtempSync(path.join(tmpdir(), "coordinator-upgrade-"));
	folders.push(folder);
	const file = path.join(folder, "coordinator.sqlite");
	const db = new Database(file);
	for (const name of migrations.filter((name) => name <= last)) apply(db, name);
	db.exec(`INSERT INTO groups (group_id, created_at) VALUES ('group-a', 'then');
	 INSERT INTO coordinator_scopes (scope_id, label, coordinator_id, group_id, created_at, updated_at)
	  VALUES ('space-a', 'Space A', 'coordinator-a', 'group-a', 'then', 'then');
	 INSERT INTO coordinator_scope_memberships
	  (scope_id, device_id, role, status, membership_epoch, updated_at)
	  VALUES ('space-a', 'device-a', 'member', 'active', 1, 'then');`);
	return { db, file };
}

const members = (db: Database.Database) =>
	db.prepare("SELECT * FROM coordinator_scope_memberships").all();
/** Run the baseline on a database without a ledger, and list what it recorded. */
function baseline(db: Database.Database) {
	db.exec(LEDGER);
	db.exec(coordinatorAuthStageBaselineSql("current"));
	return db.prepare<[], string>("SELECT name FROM d1_migrations ORDER BY name").pluck().all();
}
const objects = (db: Database.Database) =>
	db
		.prepare("SELECT type || ' ' || name FROM sqlite_schema WHERE tbl_name <> 'd1_migrations'")
		.pluck()
		.all()
		.toSorted();

const complete = new Database(":memory:");
for (const name of migrations) apply(complete, name);
const completeObjects = objects(complete);
complete.close();

describe.each(stages)("a coordinator database that stopped at %s", (last) => {
	it("gets exactly the missing migrations after a baseline", () => {
		const { db } = databaseAt(last);
		try {
			const before = members(db);
			const recorded = baseline(db);
			const unrecorded = [...applyOnly, ...behindGate(last)];
			expect(recorded).toEqual(migrations.filter((n) => n <= last && !unrecorded.includes(n)));

			for (const name of migrations) if (!recorded.includes(name)) apply(db, name);
			expect(objects(db)).toEqual(completeObjects);
			expect(members(db)).toEqual(before);
		} finally {
			db.close();
		}
	});

	it("gets the missing storage when the built-in coordinator opens it", () => {
		const { db, file } = databaseAt(last);
		const before = members(db);
		db.close();
		const opened = connectCoordinator(file);
		try {
			const retired = RETIRED.filter((name) => name > last);
			const absent = [...applyOnly, ...retired, ...behindGate(last)];
			expect(baseline(opened)).toEqual(migrations.filter((name) => !absent.includes(name)));
			expect(members(opened)).toEqual(before);
		} finally {
			opened.close();
		}
	});
});
