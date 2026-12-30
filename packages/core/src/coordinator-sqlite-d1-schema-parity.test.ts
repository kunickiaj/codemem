import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import { workerSchemaSql } from "./coordinator-auth-store-test-fixtures.js";

// List exact names, so another object in any of these features still fails parity.
// coordinator-d1-schema-parity.test.ts checks the D1-only definitions against migrations.
const D1_ONLY = [
	// The retired boundary readiness protocol leaves its historical objects in D1.
	"index idx_coordinator_boundary_readiness_projects_boundary",
	"table coordinator_boundary_readiness",
	"table coordinator_boundary_readiness_projects",
	"table coordinator_readiness_bindings",
	"table coordinator_readiness_discards",
	// D1 uses the unique index to arbitrate concurrent requests. SQLite does the
	// pending-pair checks and writes in one transaction.
	"index idx_coordinator_reciprocal_pending_pair",
	// D1 migration 0037 installs the receipt ledger. SQLite has an explicit
	// owner-resolution upgrade, and opening a fresh store does not run it.
	"index idx_legacy_owner_resolutions_device",
	"index idx_legacy_owner_resolutions_key",
	"table coordinator_legacy_owner_resolutions",
	"trigger legacy_owner_resolution_immutable_delete",
	"trigger legacy_owner_resolution_immutable_update",
	"trigger legacy_owner_resolution_insert_collision",
	// Only the configured Worker serves the owner qualification issuance route.
	"table coordinator_owner_enrollment_audit_log",
	"table coordinator_owner_enrollment_qualifications",
	"trigger owner_enrollment_qualification_immutable_delete",
	"trigger owner_enrollment_qualification_immutable_update",
	"trigger owner_enrollment_qualification_insert_active",
	"trigger owner_enrollment_qualification_insert_collision",
	"trigger owner_enrollment_qualification_revocation_update",
	// The Worker's relay admission routes read metadata and enforce quotas in D1.
	// Opening the self-hosted coordinator does not provision this relay storage.
	"table relay_admission_audiences",
	"table relay_admission_authority_policy",
	"table relay_admission_readiness",
	"table relay_admission_realms",
	"trigger relay_admission_audience_collision",
	"trigger relay_admission_audience_delete",
	"trigger relay_admission_audience_insert",
	"trigger relay_admission_audience_update",
	"trigger relay_admission_policy_collision",
	"trigger relay_admission_policy_delete",
	"trigger relay_admission_policy_insert",
	"trigger relay_admission_policy_update",
	"trigger relay_admission_readiness_collision",
	"trigger relay_admission_readiness_delete",
	"trigger relay_admission_readiness_insert",
	"trigger relay_admission_readiness_update",
	"trigger relay_admission_realm_collision",
	"trigger relay_admission_realm_delete",
	"trigger relay_admission_realm_insert",
	"trigger relay_admission_realm_update",
	"table admission_budget_allocations",
	"table admission_budget_buckets",
	"trigger admission_budget_allocation_collision",
	"trigger admission_budget_allocation_delete",
	"trigger admission_budget_allocation_insert",
	"trigger admission_budget_allocation_keys",
	"trigger admission_budget_allocation_update",
	"trigger admission_budget_bucket_allocation",
	"trigger admission_budget_bucket_delete",
	"trigger admission_budget_bucket_update",
];

// Translate only the known differences. The rest of each definition must match.
const D1_DEFINITION_ADJUSTMENTS = new Map([
	[
		"table coordinator_invites",
		// SQLite appends the removal sequence after the token encryption columns.
		(sql: string) =>
			sql.replace(
				",issued_after_removal_seq INTEGER,token_ciphertext TEXT,token_key_id TEXT)",
				",token_ciphertext TEXT,token_key_id TEXT,issued_after_removal_seq INTEGER)",
			),
	],
	[
		"table coordinator_reciprocal_approvals",
		// D1 stores the two columns used by its pending-pair unique index.
		(sql: string) =>
			sql.replace(",pending_pair_low_device_id TEXT,pending_pair_high_device_id TEXT,", ","),
	],
	[
		"table groups",
		// D1 retains the group columns from the retired boundary readiness protocol.
		(sql: string) => sql.replace(",readiness_generation TEXT,readiness_coordinator_id TEXT,", ","),
	],
	[
		"trigger coordinator_team_member_removal_no_delete",
		// D1 applies 0070. Opening a fresh SQLite coordinator installs the 0052 trigger.
		(sql: string) =>
			sql.replace(
				"ON coordinator_team_member_removals FOR EACH ROW BEGIN",
				"ON coordinator_team_member_removals BEGIN",
			),
	],
]);

function normalizeSql(sql: string): string {
	// Preserve quoted literals and identifiers byte for byte, including comment
	// markers or whitespace inside them. Normalize only SQL formatting.
	return sql
		.replace(
			/('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])|--[^\n]*|\/\*[\s\S]*?\*\/|\s*([(),])\s*|\s+/gu,
			(_match, quoted: string | undefined, punctuation: string | undefined) =>
				quoted ?? punctuation ?? " ",
		)
		.trim()
		.replace(/^CREATE ((?:UNIQUE )?\w+) IF NOT EXISTS /iu, "CREATE $1 ");
}

interface SchemaObject {
	type: string;
	name: string;
	sql: string;
}

function definitions(db: Database.Database): Map<string, string> {
	// The table DDL includes the constraints that create implicit indexes.
	// Omit SQLite bookkeeping objects and compare all explicit definitions.
	const objects = db
		.prepare<[], SchemaObject>(
			`SELECT type, name, sql FROM sqlite_schema
			 WHERE name NOT GLOB 'sqlite_*' AND sql IS NOT NULL ORDER BY type, name`,
		)
		.all();
	return new Map(objects.map(({ type, name, sql }) => [`${type} ${name}`, normalizeSql(sql)]));
}

function compareDefinitions(sqlite: Map<string, string>, d1: Map<string, string>) {
	const knownDifferences: string[] = [];
	const unexpected: { object: string; sqlite: string; d1: string }[] = [];
	for (const [object, sqliteSql] of sqlite) {
		const d1Sql = d1.get(object);
		if (d1Sql === undefined || sqliteSql === d1Sql) continue;
		const adjust = D1_DEFINITION_ADJUSTMENTS.get(object);
		if (adjust?.(d1Sql) === sqliteSql) knownDifferences.push(object);
		else unexpected.push({ object, sqlite: sqliteSql, d1: d1Sql });
	}
	return {
		sqliteOnly: [...sqlite.keys()].filter((object) => !d1.has(object)),
		d1Only: [...d1.keys()].filter((object) => !sqlite.has(object)),
		knownDifferences,
		unexpected,
	};
}

it("compares every explicit definition from fresh self-hosted and D1 coordinators", () => {
	const sqlite = connectCoordinator(":memory:");
	const d1 = new Database(":memory:");
	try {
		d1.exec(workerSchemaSql());
		const differences = compareDefinitions(definitions(sqlite), definitions(d1));

		expect.soft(differences.sqliteOnly, "Objects present only in self-hosted SQLite").toEqual([]);
		expect.soft(differences.d1Only, "Objects present only in D1").toEqual([...D1_ONLY].sort());
		expect.soft(differences.unexpected, "Additional differences in shared definitions").toEqual([]);
		expect
			.soft(differences.knownDifferences, "Schema differences explained by the test")
			.toEqual([...D1_DEFINITION_ADJUSTMENTS.keys()]);
	} finally {
		d1.close();
		sqlite.close();
	}
});
