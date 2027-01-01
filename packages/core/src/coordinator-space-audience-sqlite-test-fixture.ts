import Database from "better-sqlite3";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import { installAccountConnectionSchemaSync } from "./coordinator-account-connection-schema.js";
import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";
import type { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { SPACE_AUDIENCE_TABLES } from "./coordinator-space-audience-schema.js";

/** Every table an edit is worked out from. */
export const EVIDENCE_TABLES = [
	"groups",
	"enrolled_devices",
	"coordinator_scopes",
	"coordinator_scope_memberships",
	"coordinator_scope_membership_audit_log",
	"coordinator_device_ownership_bindings",
	"coordinator_device_removals",
	"coordinator_device_revocations",
	"coordinator_managed_scopes",
	"coordinator_preserved_scope_vetoes",
	"coordinator_team_recovery_denials",
	"coordinator_team_group_bindings",
	"coordinator_teams",
	"coordinator_team_members",
	"coordinator_team_device_choices",
	"coordinator_team_member_removals",
	"coordinator_space_audience_entries",
	"coordinator_space_device_denials",
	"coordinator_access_commits",
	"coordinator_group_access",
];

let template: Buffer | undefined;

/**
 * A new coordinator's database, built once: building one per case would put the property tests over
 * their time budget. It has the account tables, as every store start installs them, and without
 * which no invitation can be recognised.
 */
function emptyCoordinator(): Buffer {
	if (template) return template;
	const db = new Database(":memory:");
	initializeBaseSchema(db);
	installAccountConnectionSchemaSync({
		first: <T>(sql: string) => db.prepare(sql).get() as T | undefined,
		run: (sql) => {
			db.prepare(sql).run();
		},
	});
	template = db.serialize();
	db.close();
	return template;
}

export async function withAudienceDatabase(
	use: (fixture: AudienceFixture, db: Database.Database) => Promise<void>,
) {
	const db = new Database(emptyCoordinator());
	/** The shape of a D1 result. */
	const run = (sql: string, values: readonly unknown[]) => {
		const statement = db.prepare(sql);
		if (statement.reader) return { results: statement.all(...values), meta: { changes: 0 } };
		return { results: [], meta: { changes: statement.run(...values).changes } };
	};
	try {
		await use(
			{
				prefix: "sqlite-plan",
				query: async (sql, ...values) => run(sql, values).results,
				batch: async (statements) =>
					db.transaction(() => statements.map(({ sql, values }) => run(sql, values))).deferred(),
			},
			db,
		);
	} finally {
		db.close();
	}
}

/** Takes every audience table away, and returns what puts them back with their rows. */
export async function loseAudienceTables(db: Pick<AudienceFixture, "query">) {
	const names = SPACE_AUDIENCE_TABLES.map((name) => `'${name}'`).join(", ");
	const definitions = (await db.query(
		`SELECT type, sql FROM sqlite_schema WHERE tbl_name IN (${names}) AND sql IS NOT NULL`,
	)) as { type: string; sql: string }[];
	const stored: [table: string, rows: Record<string, string>[]][] = [];
	for (const table of SPACE_AUDIENCE_TABLES)
		stored.push([table, (await db.query(`SELECT * FROM ${table}`)) as Record<string, string>[]]);
	for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await db.query(`DROP TABLE ${table}`);
	return async () => {
		const [tables, others] = [true, false].map((wanted) =>
			definitions.filter(({ type }) => (type === "table") === wanted),
		) as [typeof definitions, typeof definitions];
		for (const { sql } of tables) await db.query(sql);
		for (const [table, rows] of stored)
			for (const row of rows)
				await db.query(
					`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`,
					...Object.values(row),
				);
		for (const { sql } of others) await db.query(sql);
	};
}

/** Uses the store's own database, so that a test can call the store itself. */
export const fixtureOf = ({ db }: ReturnType<typeof setupStore>): AudienceFixture => {
	const execute = (sql: string, values: readonly unknown[]) => {
		const statement = db.prepare(sql);
		if (statement.reader) return { results: statement.all(...values), meta: { changes: 0 } };
		return { results: [], meta: { changes: statement.run(...values).changes } };
	};
	return {
		prefix: "store",
		query: async (sql, ...values) => execute(sql, values).results,
		batch: async (statements) =>
			db.transaction(() => statements.map(({ sql, values }) => execute(sql, values)))(),
	};
};
