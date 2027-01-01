import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { INVITATION_SPACE_MIGRATION } from "./coordinator-invitation-space-destinations.js";
import {
	INVITATION_SPACE_MIGRATION_SQL,
	invitationSpacesPresent,
} from "./coordinator-invitation-space-migration.js";
import { registerInvitationSpaceStorageTests } from "./coordinator-invitation-space-migration-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite storage for a Space invitation's approval", () => {
	registerInvitationSpaceStorageTests(withSqliteCoordinator);
});

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const migrations = new URL("migrations/", worker);
const read = (name: string) => readFileSync(new URL(name, migrations), "utf8");
const names = () => readdirSync(migrations).sort();
const apply = (db: Database.Database, from: string, to: string) => {
	for (const name of names())
		if (name >= from && name <= to) db.transaction(() => db.exec(read(name)))();
};
const OWN = `SELECT type, name, sql FROM sqlite_schema
 WHERE tbl_name IN ('coordinator_invitation_link_reviews', 'coordinator_invitation_team_names')
 AND sql IS NOT NULL ORDER BY name`;
const ready = (db: Database.Database) =>
	db
		.prepare(`SELECT ${invitationSpacesPresent(false)}`)
		.pluck()
		.get();

/** A coordinator at 0073 with a Team's claimed invitation, its review and its name. */
function withTeamReview(db: Database.Database) {
	const at = "2026-01-01T00:00:00.000Z";
	const until = "2026-01-02T00:00:00.000Z";
	db.pragma("ignore_check_constraints = ON");
	const triggers = db
		.prepare(
			"SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'coordinator_invitation_link_reviews'",
		)
		.all() as { name: string; sql: string }[];
	for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
	db.exec(`INSERT INTO coordinator_invitation_link_reviews (invitation_id, approval_id, identity_id,
	 approved_by_device_id, approved_by_key_id, review_digest, claimed_at, approved_at, expires_at)
	 VALUES ('invitation', 'approval', 'identity', 'device', '${"a".repeat(64)}', '${"b".repeat(64)}',
	 '${at}', '${at}', '${until}')`);
	for (const { sql } of triggers) db.exec(sql);
}
const reviews = (db: Database.Database) =>
	db.prepare("SELECT * FROM coordinator_invitation_link_reviews").all();

const EARLIER = [
	[
		"0072_add_invitation_link_reviews.sql",
		"05d94e511811106dbd0de17367b02e3f69768a00deabd4f7660a42e611c8d164",
		"coordinator_invitation_link_reviews_from_claim",
		/invitation_link_review_schema_conflict|malformed JSON/u,
	],
	[
		"0073_add_invitation_team_names.sql",
		"0e79ff94454f93c485c2f9dca6d503d9373836a053cc26a6890d7faea9b4aaa2",
		"coordinator_invitation_team_names_pending_only",
		/invitation_team_name_schema_conflict|malformed JSON/u,
	],
] as const;

describe.each(EARLIER)("%s beside 0074", (name, digest, trigger, conflict) => {
	it("creates what it did before: only its closing check changed", () => {
		const created = read(name).split("\nSELECT CASE")[0] ?? "";
		expect(createHash("sha256").update(`${created}\n`).digest("hex")).toBe(digest);
	});

	it("runs again after 0074 and keeps 0074's trigger", () => {
		const db = new Database(":memory:");
		try {
			apply(db, "", INVITATION_SPACE_MIGRATION);
			const before = db.prepare(OWN).all();
			apply(db, name, name);
			expect(db.prepare(OWN).all()).toEqual(before);
		} finally {
			db.close();
		}
	});

	it("still fails beside a third text for its trigger", () => {
		const db = new Database(":memory:");
		try {
			apply(db, "", INVITATION_SPACE_MIGRATION);
			const found = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").pluck();
			const third = String(found.get(trigger)).replace("('team', 'space')", "('team', 'other')");
			db.exec(`DROP TRIGGER ${trigger}; ${third}`);
			expect(() => apply(db, name, name)).toThrow(conflict);
		} finally {
			db.close();
		}
	});
});

describe("migration 0074", () => {
	it("ships what the code expects", () => {
		const sql = read(INVITATION_SPACE_MIGRATION);
		expect(sql).toBe(INVITATION_SPACE_MIGRATION_SQL);
		expect(createHash("sha256").update(sql).digest("hex")).toBe(
			"dc78ec4f0f35e7c02d020c3987d87d39c782a83777632ad90839d12bff017ff8",
		);
		// It changes no table and no row.
		expect(sql.replace(/TRIGGER[\s\S]*?\nEND;/gu, "")).not.toMatch(
			/^(CREATE|ALTER|INSERT|UPDATE|DELETE|DROP TABLE)/mu,
		);
	});

	it("gives a new, a 0067 and a 0073 database the same schema as SQLite startup", async () => {
		const fresh = new Database(":memory:");
		const upgraded = new Database(":memory:");
		const reviewed = new Database(":memory:");
		const started = new BetterSqliteCoordinatorStore(":memory:");
		try {
			apply(fresh, "", INVITATION_SPACE_MIGRATION);
			apply(upgraded, "", "0067_z");
			apply(upgraded, "0068", INVITATION_SPACE_MIGRATION);
			apply(reviewed, "", "0073_z");
			withTeamReview(reviewed);
			const before = reviews(reviewed);
			apply(reviewed, "0074", INVITATION_SPACE_MIGRATION);
			expect(reviews(reviewed)).toEqual(before);
			const shipped = fresh.prepare(OWN).all();
			for (const db of [upgraded, reviewed, started.db])
				expect(db.prepare(OWN).all()).toEqual(shipped);
			expect(ready(fresh)).toBe(1);
			apply(fresh, INVITATION_SPACE_MIGRATION, INVITATION_SPACE_MIGRATION);
			expect(fresh.prepare(OWN).all()).toEqual(shipped);
		} finally {
			for (const db of [fresh, upgraded, reviewed]) db.close();
			await started.close();
		}
	});

	it("lets 0072 to 0074 run again on a database that has them, without changing it", () => {
		const db = new Database(":memory:");
		try {
			apply(db, "", "0073_z");
			withTeamReview(db);
			apply(db, "0074", INVITATION_SPACE_MIGRATION);
			const schema = () => db.prepare("SELECT type, name, sql FROM sqlite_schema").all();
			const before = { schema: schema(), reviews: reviews(db) };
			apply(db, "0072", INVITATION_SPACE_MIGRATION);
			expect({ schema: schema(), reviews: reviews(db) }).toEqual(before);
		} finally {
			db.close();
		}
	});

	it("is not there at 0073, and fails beside a trigger that it doesn't own", () => {
		const db = new Database(":memory:");
		try {
			apply(db, "", "0073_z");
			expect(ready(db)).toBe(0);
			db.exec(
				"CREATE TRIGGER extra BEFORE DELETE ON coordinator_invitation_team_names BEGIN SELECT 1; END",
			);
			const before = db.prepare(OWN).all();
			expect(() => apply(db, "0074", INVITATION_SPACE_MIGRATION)).toThrow(/malformed JSON/u);
			expect(db.prepare(OWN).all()).toEqual(before);
		} finally {
			db.close();
		}
	});

	const REVIEW_TRIGGER = "coordinator_invitation_link_reviews_from_claim";
	const NAME_TRIGGER = "coordinator_invitation_team_names_pending_only";

	/** Installs a file, puts `triggers` back as before 0074, and opens it again. */
	async function reopened(triggers: readonly string[]) {
		const directory = mkdtempSync(join(tmpdir(), "invitation-spaces-"));
		const path = join(directory, "coordinator.sqlite");
		try {
			const before = new BetterSqliteCoordinatorStore(path);
			const shipped = before.db.prepare(OWN).all();
			for (const name of triggers) {
				const sql = before.db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").pluck();
				const old = String(sql.get(name)).replace("IN ('team', 'space')", "= 'team'");
				before.db.exec(`DROP TRIGGER ${name}; ${old}`);
			}
			const left = before.db.prepare(OWN).all();
			await before.close();
			const store = new BetterSqliteCoordinatorStore(path);
			try {
				return { shipped, left, opened: store.db.prepare(OWN).all() };
			} finally {
				await store.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	it("upgrades a coordinator file that SQLite startup installed earlier", async () => {
		const { opened, shipped } = await reopened([REVIEW_TRIGGER, NAME_TRIGGER]);
		expect(opened).toEqual(shipped);
	});

	it.each([REVIEW_TRIGGER, NAME_TRIGGER])(
		"leaves a mix alone where only %s is old",
		async (old) => {
			const { opened, left } = await reopened([old]);
			expect(opened).toEqual(left);
		},
	);
});
