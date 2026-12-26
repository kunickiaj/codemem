import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { connectCoordinator, initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import {
	ACCOUNT_CONNECTION_SCHEMA_READINESS_SQL,
	AUTH_V2_SCHEMA_READINESS_SQL,
	authBaselineReadinessSql,
	PRIOR_ACCOUNT_CONNECTION_SCHEMA_READINESS_SQL,
	readConnectionSchemaState,
} from "./coordinator-account-connection-schema.js";
import { prepareHistoricalAccountDatabase } from "./coordinator-auth-historical-test-fixture.js";
import {
	COORDINATOR_AUTH_STAGE_MIGRATION_SQL,
	COORDINATOR_AUTH_STAGE_MIGRATIONS,
	coordinatorAuthStageBaselineSql,
	coordinatorD1BaselineMigrations,
	readCoordinatorAuthSchemaStage,
} from "./coordinator-auth-schema-stage.js";
import { D1_MAX_STATEMENT_BYTES } from "./coordinator-auth-store-test-fixtures.js";
import {
	COORDINATOR_D1_BASE_INVENTORY,
	COORDINATOR_D1_MIGRATION_NAMES,
} from "./coordinator-d1-schema-inventory.js";
import { DEVICE_REJOIN_MIGRATION_NAME } from "./coordinator-device-rejoin-schema.js";
import {
	DEVICE_REMOVAL_MIGRATION_NAME,
	ENROLLMENT_REMOVAL_MIGRATION_NAME,
} from "./coordinator-device-removal.js";
import {
	MANAGED_MEMBER_APPROVAL_MIGRATION,
	MANAGED_MEMBER_APPROVAL_SCHEMA,
} from "./coordinator-managed-member-approval-schema.js";
import { MANAGED_SCOPE_MIGRATION_NAME } from "./coordinator-managed-scope-schema.js";
import {
	MANAGED_TRANSFER_DRAIN_MIGRATION,
	MANAGED_TRANSFER_DRAIN_SCHEMA_SQL,
} from "./coordinator-managed-transfer-drain-schema.js";
import {
	MANAGED_TRANSFER_WINDOW_MIGRATION,
	MANAGED_TRANSFER_WINDOW_SCHEMA_SQL,
} from "./coordinator-managed-transfer-window-schema.js";
import { nativeBackend } from "./coordinator-owner-enrollment-start-test-fixtures.js";
import {
	PROJECT_SPACE_MIGRATION,
	PROJECT_SPACE_SCHEMA_SQL,
} from "./coordinator-project-space-schema.js";
import {
	SOURCE_ATTACHMENT_MIGRATION_NAME,
	SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL,
} from "./coordinator-source-attachment-storage.js";
import {
	SPACE_AUDIENCE_MIGRATION,
	SPACE_AUDIENCE_OBJECTS,
	SPACE_AUDIENCE_TABLES,
} from "./coordinator-space-audience-schema.js";
import { TEAM_GROUP_BINDING_MIGRATION_NAME } from "./coordinator-team-group-bindings.js";
import { TEAM_MEMBER_REMOVAL_MIGRATION_NAME } from "./coordinator-team-member-removals.js";
import { TEAM_ROSTER_MIGRATION_NAME } from "./coordinator-team-roster-schema.js";

const migrations = new URL("../../cloudflare-coordinator-worker/migrations/", import.meta.url);
const numbered = readdirSync(migrations)
	.filter((name) => name.endsWith(".sql"))
	.sort();
const { authorityCutover, accountConnections, accountUnlink } = COORDINATOR_AUTH_STAGE_MIGRATIONS;
const migrationText = (name: string) => readFileSync(new URL(name, migrations), "utf8");
/**
 * Runs one migration file in one transaction, as local applyD1Migrations does through one
 * atomic binding batch. Whether remote Wrangler applies are atomic is not verified here.
 */
const apply = (db: Database.Database, name: string) =>
	db.transaction(() => db.exec(migrationText(name)))();

const databases: Database.Database[] = [];
const directories: string[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

/** A database built only from the numbered chain, through `last` (inclusive). */
function chainThrough(last: string): Database.Database {
	const db = new Database(":memory:");
	databases.push(db);
	for (const name of numbered.filter((n) => n <= last)) apply(db, name);
	return db;
}
const stage = (db: Database.Database) => readCoordinatorAuthSchemaStage(nativeBackend(db));
const sourceAttachmentObjects = (db: Database.Database) =>
	db
		.prepare<[], { type: string; name: string; sql: string | null }>(
			"SELECT type, name, sql FROM sqlite_master WHERE tbl_name GLOB 'coordinator_source_attachment*' ORDER BY name",
		)
		.all()
		.map(({ sql, ...identity }) => ({ ...identity, sql: sql?.replace(/\s+/gu, " ") ?? null }));

/** Every object definition and every auth row, for no-write assertions. */
function everything(db: Database.Database) {
	const objects = db
		.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
		.all() as { type: string; name: string; sql: string | null }[];
	const rows = ({ name, sql }: { name: string; sql: string | null }) =>
		sql?.includes("WITHOUT ROWID")
			? db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()
			: db.prepare(`SELECT rowid, * FROM "${name}" ORDER BY rowid`).all();
	return objects.map((object) => ({
		...object,
		rows: object.type === "table" ? rows(object) : [],
	}));
}
function v2HistoryFile() {
	const directory = mkdtempSync(join(tmpdir(), "auth-stage-"));
	directories.push(directory);
	const path = join(directory, "fixture.sqlite");
	const db = new Database(path);
	databases.push(db);
	prepareHistoricalAccountDatabase(db, { authority: "device_claim" });
	// The rest of the V2 coordinator file that an earlier release's startup created.
	initializeBaseSchema(db);
	return { path, db };
}

describe("numbered auth-stage migrations", () => {
	it("are the generated statements the SQLite coordinator runs", () => {
		// Assert: the committed files cannot drift from the shared statement arrays.
		for (const [name, text] of Object.entries(COORDINATOR_AUTH_STAGE_MIGRATION_SQL))
			expect(migrationText(name)).toBe(text);
		// The three stages are consecutive. Later migrations do not change the auth stage.
		expect(numbered.slice(numbered.indexOf(authorityCutover)).slice(0, 3)).toEqual([
			authorityCutover,
			accountConnections,
			accountUnlink,
		]);
	});

	it("take a fresh database from the chain alone to the current schema at each recognized stage", async () => {
		// Act / Assert: no export, baseline or out-of-band install is needed.
		const db = chainThrough(numbered[numbered.indexOf(authorityCutover) - 1] as string);
		expect(await stage(db)).toBe("legacy");
		apply(db, authorityCutover);
		expect(await stage(db)).toBe("v2");
		apply(db, accountConnections);
		expect(await stage(db)).toBe("prior_extension");
		apply(db, accountUnlink);
		expect(await stage(db)).toBe("current");
		expect(await readConnectionSchemaState(nativeBackend(db))).toBe("ready");
	});

	it("open a fresh SQLite coordinator on the current schema", async () => {
		const db = connectCoordinator(":memory:");
		databases.push(db);
		expect(await stage(db)).toBe("current");
		expect(db.prepare(SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL).pluck().get()).toBe(1);
	});

	it("installs source attachment storage only on initializing a 0059 SQLite coordinator", () => {
		const directory = mkdtempSync(join(tmpdir(), "source-attachment-"));
		directories.push(directory);
		const path = join(directory, "fixture.sqlite");
		const old = new Database(path);
		for (const name of numbered.filter((name) => name < SOURCE_ATTACHMENT_MIGRATION_NAME))
			apply(old, name);
		old.exec("INSERT INTO groups(group_id, created_at) VALUES ('existing-group', 't')");
		const before = everything(old);
		old.close();

		const existing = connectCoordinator(path, { existingOnly: true });
		databases.push(existing);
		const ready = existing.prepare(SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL).pluck();
		expect(ready.get()).toBe(0);
		expect(everything(existing)).toEqual(before);
		databases.push(connectCoordinator(path));
		expect(ready.get()).toBe(1);
		expect(existing.prepare("SELECT group_id, created_at FROM groups").all()).toEqual([
			{ group_id: "existing-group", created_at: "t" },
		]);
		expect(sourceAttachmentObjects(existing)).toEqual(
			sourceAttachmentObjects(chainThrough(SOURCE_ATTACHMENT_MIGRATION_NAME)),
		);
	});

	it("installs the same source attachment objects from SQLite startup, Worker schema, and 0060", () => {
		const sqlite = connectCoordinator(":memory:");
		databases.push(sqlite);
		const migrated = sourceAttachmentObjects(chainThrough(SOURCE_ATTACHMENT_MIGRATION_NAME));
		expect(sourceAttachmentObjects(sqlite)).toEqual(migrated);
		expect(sourceAttachmentObjects(fromWorkerSchema())).toEqual(migrated);
	});

	it("upgrade existing V2 history to current and keep every original row", async () => {
		// Arrange
		const { db } = v2HistoryFile();
		expect(await stage(db)).toBe("v2");
		const before = everything(db).filter(({ type }) => type === "table");
		// Act
		apply(db, accountConnections);
		apply(db, accountUnlink);
		// Assert: original rows keep their values over their original columns.
		expect(await stage(db)).toBe("current");
		for (const table of before) {
			const columns = Object.keys((table.rows[0] as object | undefined) ?? {});
			if (columns.length === 0) continue;
			const order = columns[0] === "rowid" ? "rowid" : "1";
			const after = db
				.prepare(
					`SELECT ${columns.map((c) => `"${c}"`).join(",")} FROM "${table.name}" ORDER BY ${order}`,
				)
				.all();
			expect(after).toEqual(table.rows);
		}
	});

	it.each([
		["the cutover on V2", "v2", authorityCutover],
		["the extension on current", "current", accountConnections],
		["unlink on V2", "v2", accountUnlink],
	] as const)("refuse %s before any change", async (_label, from, name) => {
		// Arrange
		const db =
			from === "v2" ? chainThrough(authorityCutover) : chainThrough(numbered.at(-1) as string);
		const before = everything(db);
		// Act / Assert: the first statement aborts the file.
		expect(() => apply(db, name)).toThrow();
		expect(everything(db)).toEqual(before);
	});

	it("refuse a partial extension, leaving rows, proofs and definitions untouched", async () => {
		// Arrange: V2 history plus one object of the extension, as an interrupted manual install.
		const { path, db } = v2HistoryFile();
		db.exec(
			"CREATE TABLE coordinator_auth_account_connection_orders (coordinator_id TEXT PRIMARY KEY, last_order INTEGER NOT NULL)",
		);
		const before = everything(db);
		expect(await stage(db)).toBe("unknown");
		// Act
		const migrate = () => apply(db, accountConnections);
		const finish = () => apply(db, accountUnlink);
		const opened = connectCoordinator(path);
		databases.push(opened);
		// Assert: neither migration nor startup writes; authentication still asks for an upgrade.
		expect(migrate).toThrow();
		expect(finish).toThrow();
		expect(everything(db)).toEqual(before);
		expect(await readConnectionSchemaState(nativeBackend(opened))).toBe("upgrade_required");
		expect(everything(opened)).toEqual(before);
	});
});

// Wrangler's own ledger table, as `wrangler d1 migrations list` creates it.
const ledger = `CREATE TABLE IF NOT EXISTS d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`;
const names = (db: Database.Database) =>
	(db.prepare("SELECT name FROM d1_migrations ORDER BY id").all() as { name: string }[]).map(
		({ name }) => name,
	);
const current = () => chainThrough(numbered.at(-1) as string);
/** Every numbered migration a baseline records: all but 0053, which only apply records. */
const baselined = numbered.filter((name) => name !== TEAM_GROUP_BINDING_MIGRATION_NAME);
const fromWorkerSchema = () => {
	const db = new Database(":memory:");
	databases.push(db);
	db.exec(readFileSync(new URL("../schema.sql", migrations), "utf8"));
	return db;
};
const qualificationObjects = (source: Database.Database) =>
	everything(source).filter(
		({ name }) =>
			name === "coordinator_owner_enrollment_qualifications" ||
			name.startsWith("owner_enrollment_qualification_"),
	);

const runtimeReadiness = {
	v2: AUTH_V2_SCHEMA_READINESS_SQL,
	prior_extension: PRIOR_ACCOUNT_CONNECTION_SCHEMA_READINESS_SQL,
	current: ACCOUNT_CONNECTION_SCHEMA_READINESS_SQL,
};

describe("compact baseline DDL constants", () => {
	it.each(["v2", "prior_extension", "current"] as const)(
		"changes only the right-hand DDL expressions for %s",
		(stage) => {
			const db = new Database(":memory:");
			databases.push(db);
			const compact = authBaselineReadinessSql(stage);
			const expectedExpressions = compact.matchAll(/ = (CAST\(X'[0-9a-f]+' AS TEXT\))/gu);
			const expanded = runtimeReadiness[stage].replace(
				/ = (rtrim\(replace\([^\n]+?, char\(59\)\))/gu,
				(_match, original: string) => {
					const folded = expectedExpressions.next().value?.[1];
					if (!folded) throw new Error("missing folded DDL expression");
					const sameBytes = db.prepare(`SELECT hex(${original}) IS hex(${folded})`).pluck();
					expect(sameBytes.get()).toBe(1);
					return ` = ${folded}`;
				},
			);
			expect(expanded).not.toBe(runtimeReadiness[stage]);
			expect(expanded).toBe(compact);
			expect(expectedExpressions.next().done).toBe(true);
		},
	);
});

function baselineOutcome(db: Database.Database, statement: string) {
	// Roll back successful inserts before trying the other statement on the same ledger.
	db.exec("SAVEPOINT baseline_comparison");
	try {
		const result = db.prepare(statement).run();
		return { changes: result.changes, names: names(db) };
	} catch (error) {
		if (!(error instanceof Database.SqliteError)) throw error;
		return { error: error.message, code: error.code, names: names(db) };
	} finally {
		db.exec("ROLLBACK TO baseline_comparison; RELEASE baseline_comparison");
	}
}

describe("compact baseline ledger parity", () => {
	it.each([
		["fresh Worker", fromWorkerSchema],
		["partial post-stage inventory", () => chainThrough(DEVICE_REMOVAL_MIGRATION_NAME)],
		[
			"malformed auth trigger",
			() => {
				const db = current();
				db.exec("DROP TRIGGER coordinator_auth_device_claims_immutable_delete");
				db.exec(`CREATE TRIGGER coordinator_auth_device_claims_immutable_delete
				BEFORE DELETE ON coordinator_auth_device_claims
				BEGIN SELECT RAISE(ABORT, 'auth_device_claim_immutablE'); END`);
				return db;
			},
		],
		["V2", () => chainThrough(authorityCutover)],
		["prior extension", () => chainThrough(accountConnections)],
		["current", current],
	] as const)("preserves every stage's ledger result on %s", (fixture, makeDb) => {
		const db = makeDb();
		db.exec(ledger);
		for (const stage of ["v2", "prior_extension", "current"] as const) {
			const compact = coordinatorAuthStageBaselineSql(stage);
			const original = compact.replace(authBaselineReadinessSql(stage), runtimeReadiness[stage]);
			expect(original).not.toBe(compact);
			const outcome = baselineOutcome(db, compact);
			// The expanded reference runs only on local SQLite and can exceed D1's SQL limit.
			if (!process.env.CODEMEM_D1_STATEMENT_CAPTURE_DIR)
				expect(outcome).toEqual(baselineOutcome(db, original));
			if (stage !== "current") continue;
			if (fixture === "malformed auth trigger") expect(outcome).toEqual({ changes: 0, names: [] });
			if (fixture === "partial post-stage inventory") {
				const installed = numbered.filter((name) => name <= DEVICE_REMOVAL_MIGRATION_NAME);
				expect(outcome).toEqual({ changes: installed.length, names: installed });
			}
		}
	});
});

it("records 0062 only when all managed scope definitions match", () => {
	const throughScope = baselined.filter((name) => name <= MANAGED_SCOPE_MIGRATION_NAME);
	const db = chainThrough(TEAM_ROSTER_MIGRATION_NAME);
	db.exec(ledger);
	const baseline = coordinatorAuthStageBaselineSql("current");
	db.exec(baseline);
	expect(names(db)).toEqual(throughScope.filter((name) => name !== MANAGED_SCOPE_MIGRATION_NAME));

	apply(db, MANAGED_SCOPE_MIGRATION_NAME);
	db.exec("DROP TABLE coordinator_preserved_scope_vetoes");
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_SCOPE_MIGRATION_NAME);

	// Keep every column and the foreign keys, but weaken one constraint.
	db.exec(migrationText(MANAGED_SCOPE_MIGRATION_NAME).replaceAll("BETWEEN 1 AND", "BETWEEN 0 AND"));
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_SCOPE_MIGRATION_NAME);

	db.exec("DROP TABLE coordinator_preserved_scope_vetoes");
	apply(db, MANAGED_SCOPE_MIGRATION_NAME);
	db.exec(baseline);
	expect(names(db)).toEqual(throughScope);
});

it("records 0063 only when the managed scope and transfer window definitions both match", () => {
	expect(migrationText(MANAGED_TRANSFER_WINDOW_MIGRATION)).toBe(MANAGED_TRANSFER_WINDOW_SCHEMA_SQL);
	const db = chainThrough(MANAGED_SCOPE_MIGRATION_NAME);
	db.exec(ledger);
	const baseline = coordinatorAuthStageBaselineSql("current");
	apply(db, MANAGED_TRANSFER_WINDOW_MIGRATION);
	db.exec("DROP TABLE coordinator_preserved_scope_vetoes");
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_TRANSFER_WINDOW_MIGRATION);

	apply(db, MANAGED_SCOPE_MIGRATION_NAME);
	db.exec("DROP TABLE coordinator_managed_transfer_windows");
	db.exec(migrationText(MANAGED_TRANSFER_WINDOW_MIGRATION).replace("16384", "16385"));
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_TRANSFER_WINDOW_MIGRATION);

	db.exec("DROP TABLE coordinator_managed_transfer_windows");
	apply(db, MANAGED_TRANSFER_WINDOW_MIGRATION);
	db.exec(baseline);
	expect(names(db)).toEqual(baselined.filter((name) => name <= MANAGED_TRANSFER_WINDOW_MIGRATION));
});

it("records 0064 only when the approval table and its managed scope storage match", () => {
	expect(migrationText(MANAGED_MEMBER_APPROVAL_MIGRATION)).toBe(MANAGED_MEMBER_APPROVAL_SCHEMA);
	const db = chainThrough(MANAGED_TRANSFER_WINDOW_MIGRATION);
	db.exec(ledger);
	const baseline = coordinatorAuthStageBaselineSql("current");
	db.exec(migrationText(MANAGED_MEMBER_APPROVAL_MIGRATION).replace("8192", "8193"));
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_MEMBER_APPROVAL_MIGRATION);
	db.exec("DROP TABLE coordinator_managed_member_revocation_approvals");
	apply(db, MANAGED_MEMBER_APPROVAL_MIGRATION);
	db.exec("DROP TABLE coordinator_preserved_scope_vetoes");
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_MEMBER_APPROVAL_MIGRATION);
	apply(db, MANAGED_SCOPE_MIGRATION_NAME);
	db.exec(baseline);
	expect(names(db)).toEqual(baselined.filter((name) => name <= MANAGED_MEMBER_APPROVAL_MIGRATION));
});

it("records 0065 only when both drain tables and the active permit index match", () => {
	expect(migrationText(MANAGED_TRANSFER_DRAIN_MIGRATION)).toBe(MANAGED_TRANSFER_DRAIN_SCHEMA_SQL);
	const db = chainThrough(MANAGED_MEMBER_APPROVAL_MIGRATION);
	db.exec(ledger);
	const baseline = coordinatorAuthStageBaselineSql("current");
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_TRANSFER_DRAIN_MIGRATION);
	apply(db, MANAGED_TRANSFER_DRAIN_MIGRATION);
	db.exec("DROP INDEX coordinator_managed_transfer_active_permits");
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_TRANSFER_DRAIN_MIGRATION);
	db.exec(
		migrationText(MANAGED_TRANSFER_DRAIN_MIGRATION).replace(
			"WHERE completed = 0",
			"WHERE completed = 1",
		),
	);
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_TRANSFER_DRAIN_MIGRATION);
	db.exec("DROP INDEX coordinator_managed_transfer_active_permits");
	apply(db, MANAGED_TRANSFER_DRAIN_MIGRATION);
	db.exec(`CREATE TRIGGER fixture_drain_trigger BEFORE UPDATE ON coordinator_managed_transfer_permits
		BEGIN SELECT 1; END`);
	db.exec(baseline);
	expect(names(db)).not.toContain(MANAGED_TRANSFER_DRAIN_MIGRATION);
	db.exec("DROP TRIGGER fixture_drain_trigger");
	db.exec(baseline);
	expect(names(db)).toEqual(baselined.filter((name) => name <= MANAGED_TRANSFER_DRAIN_MIGRATION));
});
it("records 0066 only when both Project-to-Space tables and their indexes match", () => {
	expect(migrationText(PROJECT_SPACE_MIGRATION)).toBe(PROJECT_SPACE_SCHEMA_SQL);
	const db = chainThrough(MANAGED_TRANSFER_DRAIN_MIGRATION);
	db.exec(ledger);
	const baseline = coordinatorAuthStageBaselineSql("current");
	db.exec(baseline);
	expect(names(db)).not.toContain(PROJECT_SPACE_MIGRATION);
	apply(db, PROJECT_SPACE_MIGRATION);
	db.exec("DROP INDEX coordinator_project_space_changes_from");
	db.exec(baseline);
	expect(names(db)).not.toContain(PROJECT_SPACE_MIGRATION);
	apply(db, PROJECT_SPACE_MIGRATION);
	db.exec(`CREATE TRIGGER fixture_project_space_trigger BEFORE UPDATE ON coordinator_project_spaces
		BEGIN SELECT 1; END`);
	db.exec(baseline);
	expect(names(db)).not.toContain(PROJECT_SPACE_MIGRATION);
	db.exec("DROP TRIGGER fixture_project_space_trigger");
	db.exec(baseline);
	expect(names(db)).toEqual(baselined.filter((name) => name <= PROJECT_SPACE_MIGRATION));
});
it("records 0067 only when every audience object matches and managed Space storage is ready", () => {
	const db = chainThrough(PROJECT_SPACE_MIGRATION);
	db.exec(ledger);
	const baseline = coordinatorAuthStageBaselineSql("current");
	const recorded = () => {
		db.exec(baseline);
		return names(db).includes(SPACE_AUDIENCE_MIGRATION);
	};
	expect(recorded()).toBe(false);
	for (const { type, name } of SPACE_AUDIENCE_OBJECTS.filter(({ type }) => type !== "table")) {
		apply(db, SPACE_AUDIENCE_MIGRATION);
		db.exec(`DROP ${type} ${name}`);
		expect(recorded()).toBe(false);
	}
	apply(db, SPACE_AUDIENCE_MIGRATION);
	// SQLite keeps a trigger's or an index's table name as it was typed.
	const tables = SPACE_AUDIENCE_TABLES.flatMap((table) => [table, table.toUpperCase()]);
	for (const table of [...tables, "coordinator_managed_scopes"]) {
		db.exec(`CREATE TRIGGER fixture_trigger BEFORE UPDATE ON ${table} BEGIN SELECT 1; END`);
		expect(recorded()).toBe(false);
		db.exec("DROP TRIGGER fixture_trigger");
	}
	db.exec("CREATE UNIQUE INDEX fixture_index ON coordinator_access_commits (created_at)");
	expect(recorded()).toBe(false);
	db.exec("DROP INDEX fixture_index");
	expect(recorded()).toBe(true);
	expect(names(db)).toEqual(baselined);
});

describe("ledger baseline of migrations after the last auth stage", () => {
	it("records the roster migration only when all three table definitions match", () => {
		const db = chainThrough(SOURCE_ATTACHMENT_MIGRATION_NAME);
		db.exec(ledger);
		const baseline = coordinatorAuthStageBaselineSql("current");
		db.exec(baseline);
		expect(names(db)).not.toContain(TEAM_ROSTER_MIGRATION_NAME);

		db.exec("CREATE TABLE coordinator_team_device_choices (team_id TEXT)");
		apply(db, TEAM_ROSTER_MIGRATION_NAME);
		db.exec(baseline);
		expect(names(db)).not.toContain(TEAM_ROSTER_MIGRATION_NAME);

		db.exec("DROP TABLE coordinator_team_device_choices");
		apply(db, TEAM_ROSTER_MIGRATION_NAME);
		db.exec(baseline);
		expect(names(db)).toContain(TEAM_ROSTER_MIGRATION_NAME);
	});

	it("does not baseline source attachment storage without the immutable assignment guard", () => {
		const db = chainThrough("0059_add_project_inventory.sql");
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).not.toContain(SOURCE_ATTACHMENT_MIGRATION_NAME);

		apply(db, SOURCE_ATTACHMENT_MIGRATION_NAME);
		db.exec("DROP TRIGGER coordinator_source_attachment_assignment_no_delete");
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).not.toContain(SOURCE_ATTACHMENT_MIGRATION_NAME);

		apply(db, SOURCE_ATTACHMENT_MIGRATION_NAME);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toContain(SOURCE_ATTACHMENT_MIGRATION_NAME);
	});

	it("does not baseline rejoin storage until its audit guard exists", () => {
		const db = current();
		db.exec("DROP TRIGGER coordinator_device_rejoin_audit_no_delete");
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(baselined.filter((name) => name !== DEVICE_REJOIN_MIGRATION_NAME));

		apply(db, DEVICE_REJOIN_MIGRATION_NAME);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db).toSorted()).toEqual(baselined);
	});

	it("does not baseline Team member removal storage until its delete guard exists", () => {
		const db = current();
		db.exec("DROP TRIGGER coordinator_team_member_removal_no_delete");
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(
			baselined.filter((name) => name !== TEAM_MEMBER_REMOVAL_MIGRATION_NAME),
		);

		apply(db, TEAM_MEMBER_REMOVAL_MIGRATION_NAME);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db).toSorted()).toEqual(baselined);
	});

	it("never baselines 0053, so migrations apply runs its backfill", () => {
		// A database created from schema.sql has the binding table, but no backfill ran.
		const db = fromWorkerSchema();
		db.exec(`INSERT INTO groups(group_id, created_at) VALUES ('group-a', 't');
			INSERT INTO coordinator_invites(invite_id, group_id, token, policy, expires_at, created_at, invite_kind, policy_team_id)
			VALUES ('prior', 'group-a', 'prior-token', 'auto_admit', 'later', 't', 'team_member', 'team-a')`);
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(
			numbered.filter((name) => name !== TEAM_GROUP_BINDING_MIGRATION_NAME),
		);
		expect(db.prepare("SELECT COUNT(*) FROM coordinator_team_group_bindings").pluck().get()).toBe(
			0,
		);

		apply(db, TEAM_GROUP_BINDING_MIGRATION_NAME);

		expect(
			db.prepare("SELECT team_id, group_id FROM coordinator_team_group_bindings").all(),
		).toEqual([{ team_id: "team-a", group_id: "group-a" }]);
		// A second baseline still leaves 0053 for apply, which records it.
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(baselined);
	});

	it.each([
		[
			"numbered order",
			[
				DEVICE_REMOVAL_MIGRATION_NAME,
				ENROLLMENT_REMOVAL_MIGRATION_NAME,
				"0050_add_boundary_readiness.sql",
			],
		],
		[
			"readiness storage installed first",
			[
				"0050_add_boundary_readiness.sql",
				DEVICE_REMOVAL_MIGRATION_NAME,
				ENROLLMENT_REMOVAL_MIGRATION_NAME,
			],
		],
	])("records only each migration's own objects: %s", (_name, migrations) => {
		const db = chainThrough(accountUnlink);
		db.exec(ledger);
		const expected = numbered.filter((name) => name <= accountUnlink);

		for (const migration of migrations) {
			apply(db, migration);
			expected.push(migration);
			db.exec(coordinatorAuthStageBaselineSql("current"));

			expect(names(db).toSorted()).toEqual(expected.toSorted());
		}
	});
});

describe("guarded ledger baseline", () => {
	it("leaves at least 3,000 bytes in the current D1 baseline statement", () => {
		const bytes = Buffer.byteLength(coordinatorAuthStageBaselineSql("current"), "utf8");

		expect(bytes).toBeLessThanOrEqual(D1_MAX_STATEMENT_BYTES - 3_000);
	});

	it("baselines a fresh Worker schema without prerequisite repairs", () => {
		const db = fromWorkerSchema();
		expect(qualificationObjects(db)).toEqual(qualificationObjects(current()));
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(baselined);
	});

	it("requires qualification storage repair before baselining an older Worker schema", () => {
		const db = fromWorkerSchema();
		db.exec("DROP TABLE IF EXISTS coordinator_owner_enrollment_qualifications");
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual([]);
		const before = everything(db);
		apply(db, "0035_add_owner_enrollment_qualifications.sql");
		const repaired = everything(db);
		expect(repaired.filter(({ name }) => before.some((object) => object.name === name))).toEqual(
			before,
		);
		const reference = current();
		expect(qualificationObjects(db)).toEqual(qualificationObjects(reference));
		apply(db, "0035_add_owner_enrollment_qualifications.sql");
		expect(everything(db)).toEqual(repaired);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(baselined);
	});

	it("pins every table and column through V2 without excluding auth tables", () => {
		const db = chainThrough(authorityCutover);
		const tables = db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.all() as { name: string }[];
		const inventory = Object.fromEntries(
			tables.map(({ name }) => [
				name,
				(db.pragma(`table_info("${name}")`) as { name: string }[]).map((c) => c.name),
			]),
		);
		// Assert
		expect([...COORDINATOR_D1_MIGRATION_NAMES]).toEqual(numbered);
		expect(inventory).toEqual(COORDINATOR_D1_BASE_INVENTORY);
	});

	it("records the whole numbered prefix of an existing current database once", async () => {
		// Arrange: current schema with no ledger, then the empty ledger Wrangler creates.
		const db = current();
		expect(await stage(db)).toBe("current");
		expect(() => db.exec(coordinatorAuthStageBaselineSql("current"))).toThrow(
			/no such table: d1_migrations/u,
		);
		db.exec(ledger);
		// Act
		db.exec(coordinatorAuthStageBaselineSql("current"));
		db.exec(coordinatorAuthStageBaselineSql("current"));
		// Assert: from 0001, so no later apply replays earlier migrations.
		expect(names(db)).toEqual(baselined);
		expect(coordinatorD1BaselineMigrations("v2")).toEqual(
			numbered.slice(0, numbered.indexOf(authorityCutover) + 1),
		);
	});

	it("leaves a migration after the last auth stage for apply when its storage is missing", async () => {
		// Arrange: a current database that the chain built before device removal storage existed.
		const db = chainThrough(accountUnlink);
		db.exec(ledger);
		expect(await stage(db)).toBe("current");
		// Act
		db.exec(coordinatorAuthStageBaselineSql("current"));
		// Assert: the baseline stops at the last stage, and the next apply runs cleanly.
		expect(names(db)).toEqual(numbered.slice(0, numbered.indexOf(accountUnlink) + 1));
		for (const name of numbered.filter((n) => n > accountUnlink)) apply(db, name);
		db.exec(coordinatorAuthStageBaselineSql("current"));
		expect(names(db)).toEqual(baselined);
	});

	it.each([
		["table", "DROP TABLE coordinator_scope_membership_effect_receipts"],
		["column", "ALTER TABLE coordinator_invites DROP COLUMN reviewed_intent_json"],
		["attestations table", "DROP TABLE coordinator_auth_controller_attestations"],
		["purge floors table", "DROP TABLE coordinator_auth_signin_purge_floors"],
	])("records nothing when an earlier %s is missing", async (_kind, damage) => {
		// Arrange: auth is current, but part of the earlier chain never ran.
		const db = current();
		db.exec(damage);
		db.exec(ledger);
		expect(await stage(db)).toBe("current");
		// Act
		db.exec(coordinatorAuthStageBaselineSql("current"));
		// Assert
		expect(names(db)).toEqual([]);
	});

	it.each([
		["current", "v2"],
		["v2", "current"],
		["prior_extension", "v2"],
	] as const)(
		"writes nothing when asked to baseline %s on a %s database",
		async (claimed, actual) => {
			// Arrange
			const db = actual === "v2" ? chainThrough(authorityCutover) : current();
			db.exec(ledger);
			// Act: the guard either compiles and selects nothing or names a missing object.
			const baseline = () => db.exec(coordinatorAuthStageBaselineSql(claimed));
			// Assert
			if (actual === "v2" && claimed !== "v2") expect(baseline).toThrow(/no such (table|column)/);
			else baseline();
			expect(names(db)).toEqual([]);
		},
	);

	it.each([
		["sessions table", "DROP TABLE coordinator_auth_sessions"],
		["browser transactions table", "DROP TABLE coordinator_auth_browser_transactions"],
		["profile column", "ALTER TABLE coordinator_auth_account_profiles DROP COLUMN display_name"],
	])("records nothing on V2 without its %s", (_kind, damage) => {
		const db = chainThrough(authorityCutover);
		db.exec(damage);
		db.exec(ledger);
		db.exec(coordinatorAuthStageBaselineSql("v2"));
		expect(names(db)).toEqual([]);
	});
});

it("baselines a database between migrations 0048 and 0049 through 0048 and leaves 0049 for apply", () => {
	// Arrange: the chain through device removal storage, without the enrollment triggers.
	const db = chainThrough(DEVICE_REMOVAL_MIGRATION_NAME);
	db.exec(ledger);
	// Act
	db.exec(coordinatorAuthStageBaselineSql("current"));
	const between = names(db);
	apply(db, ENROLLMENT_REMOVAL_MIGRATION_NAME);
	db.exec(coordinatorAuthStageBaselineSql("current"));
	// Assert
	expect(between).toEqual(numbered.slice(0, numbered.indexOf(DEVICE_REMOVAL_MIGRATION_NAME) + 1));
	expect(names(db)).toEqual(
		numbered.slice(0, numbered.indexOf(ENROLLMENT_REMOVAL_MIGRATION_NAME) + 1),
	);
	expect(between).toHaveLength(names(db).length - 1);
});
