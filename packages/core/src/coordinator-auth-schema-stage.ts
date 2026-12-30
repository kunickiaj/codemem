import {
	ACCOUNT_UNLINK_MIGRATION_STATEMENTS,
	authBaselineReadinessSql,
	CONNECTION_SCHEMA_PRESENCE_SQL,
	hasPriorAccountSchema,
	PRIOR_ACCOUNT_CONNECTION_MIGRATION_STATEMENTS,
	readConnectionSchemaState,
} from "./coordinator-account-connection-schema.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import {
	AUTH_LINK_AUTHORITY_CUTOVER_STATEMENTS,
	AUTH_LINK_LEGACY_AUTHORITY_SCHEMA_SQL,
} from "./coordinator-auth-link-authority-upgrade.js";
import {
	COORDINATOR_D1_BASE_INVENTORY,
	COORDINATOR_D1_MIGRATION_NAMES,
} from "./coordinator-d1-schema-inventory.js";
import {
	DEVICE_REJOIN_MIGRATION_NAME,
	DEVICE_REJOIN_STORAGE_PRESENT_SQL,
} from "./coordinator-device-rejoin-schema.js";
import {
	DEVICE_REMOVAL_MIGRATION_NAME,
	DEVICE_REMOVAL_SCHEMA_READINESS_SQL,
	ENROLLMENT_REMOVAL_MIGRATION_NAME,
	ENROLLMENT_REMOVAL_TRIGGERS_READINESS_SQL,
} from "./coordinator-device-removal.js";
import {
	COORDINATOR_METADATA_MIGRATION_NAME,
	COORDINATOR_METADATA_STORAGE_PRESENT_SQL,
} from "./coordinator-invite-token-fence.js";
import {
	INVITE_TOKEN_SEAL_MIGRATION_NAME,
	INVITE_TOKEN_SEAL_STORAGE_PRESENT_SQL,
} from "./coordinator-invite-token-seal.js";
import {
	MANAGED_MEMBER_APPROVAL_MIGRATION,
	MANAGED_MEMBER_APPROVAL_PRESENT,
} from "./coordinator-managed-member-approval-schema.js";
import {
	MANAGED_SCOPE_MIGRATION_NAME,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import {
	MANAGED_TRANSFER_DRAIN_MIGRATION,
	MANAGED_TRANSFER_DRAIN_PRESENT_SQL,
} from "./coordinator-managed-transfer-drain-schema.js";
import {
	MANAGED_TRANSFER_WINDOW_MIGRATION,
	MANAGED_TRANSFER_WINDOW_PRESENT_SQL,
} from "./coordinator-managed-transfer-window-schema.js";
import {
	PROJECT_INVENTORY_MIGRATION,
	PROJECT_INVENTORY_PRESENT,
} from "./coordinator-project-inventory.js";
import {
	PROJECT_MOVES_MIGRATION_NAME,
	PROJECT_MOVES_STORAGE_PRESENT_SQL,
} from "./coordinator-project-moves.js";
import {
	PROJECT_SPACE_MIGRATION,
	PROJECT_SPACE_PRESENT_SQL,
} from "./coordinator-project-space-schema.js";
import {
	SOURCE_ATTACHMENT_MIGRATION_NAME,
	SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL,
} from "./coordinator-source-attachment-storage.js";
import { TEAM_GROUP_BINDING_MIGRATION_NAME } from "./coordinator-team-group-bindings.js";
import {
	TEAM_MEMBER_REMOVAL_MIGRATION_NAME,
	TEAM_MEMBER_REMOVAL_ORIGINAL_STORAGE_PRESENT_SQL,
} from "./coordinator-team-member-removals.js";
import {
	TEAM_ROSTER_MIGRATION_NAME,
	TEAM_ROSTER_STORAGE_PRESENT_SQL,
} from "./coordinator-team-roster-schema.js";

/**
 * Coordinator auth schema stages that numbered D1 migrations move between, in order:
 * 0045 cuts the legacy authority tables over to V2, 0046 adds the prior account
 * extension, and 0047 adds device unlink, which makes the extension current.
 */
export const COORDINATOR_AUTH_STAGE_MIGRATIONS = Object.freeze({
	authorityCutover: "0045_cut_over_auth_link_authority.sql",
	accountConnections: "0046_add_account_connections.sql",
	accountUnlink: "0047_add_account_unlink.sql",
});
export type CoordinatorAuthSchemaStage =
	| "legacy"
	| "v2"
	| "prior_extension"
	| "current"
	| "unknown";

/** Migrations whose changes a database at each recognized stage already contains. */
export const COORDINATOR_AUTH_STAGE_APPLIED: Readonly<
	Record<Exclude<CoordinatorAuthSchemaStage, "unknown">, readonly string[]>
> = Object.freeze({
	legacy: [],
	v2: [COORDINATOR_AUTH_STAGE_MIGRATIONS.authorityCutover],
	prior_extension: [
		COORDINATOR_AUTH_STAGE_MIGRATIONS.authorityCutover,
		COORDINATOR_AUTH_STAGE_MIGRATIONS.accountConnections,
	],
	current: Object.values(COORDINATOR_AUTH_STAGE_MIGRATIONS),
});

/**
 * Read-only diagnosis of the auth schema stage. Every query reads sqlite_master or
 * checks rows; nothing is written. Anything partial, extra or unrecognized is `unknown`.
 */
export async function readCoordinatorAuthSchemaStage(
	backend: Pick<AuthLinkBackend, "first">,
): Promise<CoordinatorAuthSchemaStage> {
	const state = await readConnectionSchemaState(backend);
	if (state === "ready") return "current";
	if (state === "v2") return "v2";
	if (await hasPriorAccountSchema(backend)) return "prior_extension";
	const present = await backend.first<{ present: number }>({
		sql: CONNECTION_SCHEMA_PRESENCE_SQL,
		values: [],
	});
	if (present?.present) return "unknown";
	const legacy = await backend.first<{ recognized: number }>({
		sql: AUTH_LINK_LEGACY_AUTHORITY_SCHEMA_SQL,
		values: [],
	});
	return legacy?.recognized === 1 ? "legacy" : "unknown";
}

function stageGuardSql(stage: "v2" | "prior_extension" | "current"): string {
	const readiness = authBaselineReadinessSql(stage);
	if (stage === "v2") return `((${readiness})=10) AND NOT (${CONNECTION_SCHEMA_PRESENCE_SQL})`;
	return `(${readiness})=1`;
}
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** The last numbered migration a database at each baseline stage contains. */
const STAGE_LAST_MIGRATION: Readonly<Record<"v2" | "prior_extension" | "current", string>> = {
	v2: COORDINATOR_AUTH_STAGE_MIGRATIONS.authorityCutover,
	prior_extension: COORDINATOR_AUTH_STAGE_MIGRATIONS.accountConnections,
	current: COORDINATOR_AUTH_STAGE_MIGRATIONS.accountUnlink,
};

// Several migrations need managed Space storage. The baseline statement joins the check once,
// because a copy of it for each of them would exceed D1's statement limit. A WITH name can't be
// used here: D1's SQLite counts its tables again for each reference and refuses the statement.
const MANAGED_SCOPE_READY_SQL = "managed_scope_storage.present";

/**
 * The last migration a baseline can record, and the last one that schema.sql contains.
 * Both are frozen. Every check made the statement longer, and D1 accepts 100,000 bytes.
 * Only `wrangler d1 migrations apply` runs and records a later migration.
 */
export const COORDINATOR_D1_BASELINE_LAST_MIGRATION = PROJECT_SPACE_MIGRATION;

/**
 * Migrations numbered after the last auth stage, through the last one a baseline can
 * record. They do not change the stage, so a current database may or may not contain
 * one. A baseline records each of them only when its own readiness query finds its
 * storage. Do not add a later migration here.
 */
const POST_STAGE_MIGRATION_READINESS_SQL: Readonly<Record<string, string>> = Object.freeze({
	[DEVICE_REMOVAL_MIGRATION_NAME]: DEVICE_REMOVAL_SCHEMA_READINESS_SQL,
	[ENROLLMENT_REMOVAL_MIGRATION_NAME]: ENROLLMENT_REMOVAL_TRIGGERS_READINESS_SQL,
	// The readiness protocol was retired. Keep checking its historical D1 schema
	// so baselining can distinguish installed migrations from pending ones.
	"0050_add_boundary_readiness.sql": `SELECT (
		EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordinator_boundary_readiness')
		AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordinator_boundary_readiness_projects')
		AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_coordinator_boundary_readiness_projects_boundary'))`,
	[DEVICE_REJOIN_MIGRATION_NAME]: DEVICE_REJOIN_STORAGE_PRESENT_SQL,
	[TEAM_MEMBER_REMOVAL_MIGRATION_NAME]: TEAM_MEMBER_REMOVAL_ORIGINAL_STORAGE_PRESENT_SQL,
	[COORDINATOR_METADATA_MIGRATION_NAME]: COORDINATOR_METADATA_STORAGE_PRESENT_SQL,
	[INVITE_TOKEN_SEAL_MIGRATION_NAME]: INVITE_TOKEN_SEAL_STORAGE_PRESENT_SQL,
	"0056_add_readiness_preparations.sql": `SELECT EXISTS (
		SELECT 1 FROM pragma_table_info('groups')
		WHERE name='readiness_generation' AND type='TEXT' AND "notnull"=0 AND dflt_value IS NULL)`,
	"0057_bind_boundary_readiness.sql": `SELECT (
		EXISTS (SELECT 1 FROM pragma_table_info('groups') WHERE name='readiness_coordinator_id')
		AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordinator_readiness_bindings')
		AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordinator_readiness_discards'))`,
	[PROJECT_MOVES_MIGRATION_NAME]: PROJECT_MOVES_STORAGE_PRESENT_SQL,
	[PROJECT_INVENTORY_MIGRATION]: PROJECT_INVENTORY_PRESENT,
	[SOURCE_ATTACHMENT_MIGRATION_NAME]: SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL,
	[TEAM_ROSTER_MIGRATION_NAME]: TEAM_ROSTER_STORAGE_PRESENT_SQL,
	[MANAGED_SCOPE_MIGRATION_NAME]: MANAGED_SCOPE_READY_SQL,
	[MANAGED_TRANSFER_WINDOW_MIGRATION]: `SELECT
		(${MANAGED_SCOPE_READY_SQL}) AND (${MANAGED_TRANSFER_WINDOW_PRESENT_SQL})`,
	[MANAGED_MEMBER_APPROVAL_MIGRATION]: `SELECT
		(${MANAGED_SCOPE_READY_SQL}) AND (${MANAGED_MEMBER_APPROVAL_PRESENT})`,
	[MANAGED_TRANSFER_DRAIN_MIGRATION]: `SELECT
		(${MANAGED_SCOPE_READY_SQL}) AND (${MANAGED_TRANSFER_DRAIN_PRESENT_SQL})`,
	[PROJECT_SPACE_MIGRATION]: `SELECT (${PROJECT_SPACE_PRESENT_SQL})`,
});

/**
 * Migrations a baseline never records, because data they write must exist
 * before they count as applied: 0053 binds existing Teams and checks that it
 * bound every Team of one group. `wrangler d1 migrations apply` runs and
 * records them; each is safe to run on a database that already has its objects.
 */
const APPLY_ONLY_MIGRATIONS: readonly string[] = Object.freeze([TEAM_GROUP_BINDING_MIGRATION_NAME]);

/**
 * Migrations that only `wrangler d1 migrations apply` records, never a baseline: 0053,
 * and every migration after the last one a baseline can record.
 */
export function coordinatorD1ApplyOnlyMigrations(): readonly string[] {
	const baselined = coordinatorD1BaselineMigrations("current");
	return COORDINATOR_D1_MIGRATION_NAMES.filter((name) => !baselined.includes(name));
}

/**
 * Every numbered migration, from 0001, that a baseline of a database at `stage` can
 * record. For `current` the list ends with the migrations after the last auth stage,
 * through COORDINATOR_D1_BASELINE_LAST_MIGRATION, which the baseline statement records
 * only when their storage exists.
 */
export function coordinatorD1BaselineMigrations(
	stage: "v2" | "prior_extension" | "current",
): readonly string[] {
	const last =
		stage === "current" ? COORDINATOR_D1_BASELINE_LAST_MIGRATION : STAGE_LAST_MIGRATION[stage];
	return COORDINATOR_D1_MIGRATION_NAMES.slice(
		0,
		COORDINATOR_D1_MIGRATION_NAMES.indexOf(last) + 1,
	).filter((name) => !APPLY_ONLY_MIGRATIONS.includes(name));
}

/**
 * The migrations of coordinatorD1BaselineMigrations(stage) that the baseline statement
 * records only when their own storage exists. Without it they stay unrecorded and the
 * next `wrangler d1 migrations apply` runs them.
 */
export function coordinatorD1ConditionalBaselineMigrations(
	stage: "v2" | "prior_extension" | "current",
): readonly string[] {
	const conditional = Object.keys(POST_STAGE_MIGRATION_READINESS_SQL);
	return coordinatorD1BaselineMigrations(stage).filter((name) => conditional.includes(name));
}

// One CASE rather than a chain of ANDs: D1 refuses an expression tree deeper than
// 100, and each migration after the last auth stage added a level to the chain.
const POST_STAGE_GUARD_SQL = `(CASE column1 ${Object.entries(POST_STAGE_MIGRATION_READINESS_SQL)
	.map(([name, readiness]) => `WHEN ${quote(name)} THEN (${readiness})`)
	.join(" ")} ELSE 1 END)`;

// Check every V2 table for every stage, without relying on the narrower V2 readiness query.
// Group column names per table to avoid repeating long names near D1's statement-size limit.
const BASE_INVENTORY_SQL = `NOT EXISTS (SELECT 1 FROM (VALUES ${Object.entries(
	COORDINATOR_D1_BASE_INVENTORY,
)
	.map(([table, columns]) => `(${quote(table)},${quote(JSON.stringify(columns))})`)
	.join(
		",",
	)}) e, json_each(e.column2) c WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info(e.column1) p WHERE p.name = c.value))`;

/**
 * One explicit statement that records, in Wrangler's existing `d1_migrations` ledger, every
 * numbered migration from 0001 through `stage`. It re-checks auth-stage readiness and the
 * remaining table and column names in the same statement. Failed checks write nothing
 * (or fail to compile), and names already recorded are skipped. A migration numbered
 * after the last auth stage is recorded only when its storage exists; otherwise it is
 * left for `wrangler d1 migrations apply`. A missing ledger
 * fails with `no such table: d1_migrations`. Nothing runs it automatically.
 */
export function coordinatorAuthStageBaselineSql(
	stage: "v2" | "prior_extension" | "current",
	ledger = "d1_migrations",
): string {
	const names = coordinatorD1BaselineMigrations(stage);
	return `INSERT INTO ${ledger} (name) SELECT column1 FROM (VALUES ${names.map((n) => `(${quote(n)})`).join(",")}) CROSS JOIN (${MANAGED_SCOPE_STORAGE_PRESENT_SQL}) AS managed_scope_storage WHERE (${stageGuardSql(stage)}) AND ${BASE_INVENTORY_SQL} AND ${POST_STAGE_GUARD_SQL} AND column1 NOT IN (SELECT name FROM ${ledger})`;
}

const statementFile = (header: string[], statements: readonly string[]) =>
	`${header.map((line) => `-- ${line}`).join("\n")}\n${statements.map((sql) => `${sql.trim().replace(/;$/u, "")};`).join("\n")}\n`;

/**
 * Exact text of the numbered D1 migrations, generated from the same statements the
 * SQLite coordinator runs. Each one first checks its starting schema and aborts before
 * any change on anything else; Wrangler records it only when the whole file succeeds.
 */
export const COORDINATOR_AUTH_STAGE_MIGRATION_SQL: Readonly<Record<string, string>> = Object.freeze(
	{
		[COORDINATOR_AUTH_STAGE_MIGRATIONS.authorityCutover]: statementFile(
			[
				"Legacy controller-attested link authority -> V2 authority kinds and device-claim proof.",
				"Starts only from the exact legacy schema with no pending attempts; preserves rowids and rows.",
			],
			AUTH_LINK_AUTHORITY_CUTOVER_STATEMENTS,
		),
		[COORDINATOR_AUTH_STAGE_MIGRATIONS.accountConnections]: statementFile(
			[
				"V2 -> account connections: refresh, connection history and browser ordering.",
				"Starts only from intact V2 without account management; retains every link, proof and session.",
			],
			PRIOR_ACCOUNT_CONNECTION_MIGRATION_STATEMENTS,
		),
		[COORDINATOR_AUTH_STAGE_MIGRATIONS.accountUnlink]: statementFile(
			[
				"Account connections -> current account management: device unlink receipts and archive guard.",
				"Starts only from the exact 0046 schema; adds storage and guards without rebuilding tables.",
			],
			ACCOUNT_UNLINK_MIGRATION_STATEMENTS,
		),
	},
);
