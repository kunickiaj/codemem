import { type Database, tableExists } from "./db.js";
import {
	type ProjectBoundaryMigrationRecordRow,
	projectBoundaryMigrationRecordFromRow,
} from "./project-boundary-migration-records.js";

export const PROJECT_MOVE_RECIPIENTS_PENDING = "project_move_recipients_pending";

/*
 * While a Project is held, reconciliation leaves copied devices alone. An admin device
 * of an earlier release cleared the hold when it recorded a move's recipients. Nothing
 * clears holds anymore, and stores keep the ones that were cleared.
 *
 * The hold is not a stored flag. A Project with a migration record is held
 * unless the hold was cleared at the record's current generation. A newer
 * record therefore sets the hold again with no second write that could be
 * missed, and anything this module cannot read leaves the Project held.
 */

const TABLE = "project_boundary_migrations";
const RECORD_COLUMNS = [
	"boundary_scope_id",
	"source_scope_id",
	"additional_source_scope_ids_json",
	"state",
	"generation",
];
const HOLD_COLUMNS = ["hold_cleared_generation", "hold_cleared_reason", "hold_cleared_at"];

/** The reason an earlier release stored when it cleared the hold. */
export type MigrationHoldClearReason =
	| "empty_plan"
	| "summary_confirmed"
	| "recipients_changed"
	| "migration_recipients_recorded";

const CLEAR_REASONS: readonly MigrationHoldClearReason[] = [
	"empty_plan",
	"summary_confirmed",
	"recipients_changed",
	"migration_recipients_recorded",
];

export interface ProjectBoundaryMigrationHold {
	boundaryScopeId: string;
	/** The completed record's generation. A request cannot be cleared before confirmation. */
	generation: number | null;
	held: boolean;
	clearedReason: MigrationHoldClearReason | null;
	clearedAt: string | null;
}

interface HoldRow extends ProjectBoundaryMigrationRecordRow {
	hold_cleared_generation: number | null;
	hold_cleared_reason: string | null;
	hold_cleared_at: string | null;
}

/** The additive schema step is fail-open, so a database can hold records without these columns. */
function holdColumnsExist(db: Database): boolean {
	const found = db
		.prepare(
			`SELECT COUNT(*) FROM pragma_table_info(?)
			 WHERE name IN (${HOLD_COLUMNS.map(() => "?").join(", ")})`,
		)
		.pluck()
		.get(TABLE, ...HOLD_COLUMNS);
	return found === HOLD_COLUMNS.length;
}

function readRow(db: Database, boundaryScopeId: string): HoldRow | undefined {
	if (!tableExists(db, TABLE)) return undefined;
	const holdColumns = holdColumnsExist(db)
		? HOLD_COLUMNS
		: HOLD_COLUMNS.map((column) => `NULL AS ${column}`);
	return db
		.prepare(
			`SELECT ${[...RECORD_COLUMNS, ...holdColumns].join(", ")}
			 FROM ${TABLE} WHERE boundary_scope_id = ?`,
		)
		.get(boundaryScopeId) as HoldRow | undefined;
}

function holdFromRow(row: HoldRow): ProjectBoundaryMigrationHold {
	const held = {
		boundaryScopeId: row.boundary_scope_id,
		generation: null,
		held: true,
		clearedReason: null,
		clearedAt: null,
	};
	const record = projectBoundaryMigrationRecordFromRow(row);
	if (!record) return held;
	const current = { ...held, generation: record.generation };
	const clearedReason = CLEAR_REASONS.find((reason) => reason === row.hold_cleared_reason);
	if (row.hold_cleared_generation !== record.generation || !clearedReason) return current;
	return { ...current, held: false, clearedReason, clearedAt: row.hold_cleared_at };
}

/**
 * The hold for one boundary. Null means the Project has no migration record on
 * this device, so the reconciler treats it as it always has.
 */
export function getProjectBoundaryMigrationHold(
	db: Database,
	boundaryScopeId: string,
): ProjectBoundaryMigrationHold | null {
	const row = readRow(db, boundaryScopeId);
	return row ? holdFromRow(row) : null;
}
