import Database from "better-sqlite3";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";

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

export async function withAudienceDatabase(
	use: (fixture: AudienceFixture, db: Database.Database) => Promise<void>,
) {
	const db = new Database(":memory:");
	/** The shape of a D1 result. */
	const run = (sql: string, values: readonly unknown[]) => {
		const statement = db.prepare(sql);
		if (statement.reader) return { results: statement.all(...values), meta: { changes: 0 } };
		return { results: [], meta: { changes: statement.run(...values).changes } };
	};
	try {
		initializeBaseSchema(db);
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
