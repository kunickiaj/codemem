export const SOURCE_ATTACHMENT_MIGRATION_NAME = "0060_add_source_attachments.sql";

const receiptAndAssignment = ["receipt", "assignment"] as const;
const immutableVerbs = ["UPDATE", "DELETE"] as const;

/** Each object is needed by the adapter or protects its durable identity. */
export const SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL = `SELECT COUNT(*) = 9 FROM sqlite_master WHERE
	(type = 'table' AND name IN (
		'coordinator_source_attachment_assignments', 'coordinator_source_attachment_attempts',
		'coordinator_source_attachment_acks', 'coordinator_source_attachments'
	)) OR (type = 'index' AND name = 'coordinator_source_attachment_pending')
	OR (type = 'trigger' AND name IN (${receiptAndAssignment
		.flatMap((kind) =>
			immutableVerbs.map(
				(verb) => `'coordinator_source_attachment_${kind}_no_${verb.toLowerCase()}'`,
			),
		)
		.join(", ")}))`;

export const SOURCE_ATTACHMENT_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS coordinator_source_attachment_assignments (
		assignment_id TEXT PRIMARY KEY NOT NULL,
		group_id TEXT NOT NULL,
		source_scope_id TEXT NOT NULL,
		destination_scope_id TEXT NOT NULL,
		UNIQUE(assignment_id, group_id, source_scope_id, destination_scope_id),
		CHECK(source_scope_id <> destination_scope_id)
	)`,
	`CREATE TABLE IF NOT EXISTS coordinator_source_attachment_attempts (
		attempt_id TEXT PRIMARY KEY NOT NULL,
		assignment_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		source_scope_id TEXT NOT NULL,
		destination_scope_id TEXT NOT NULL,
		initiator_device_id TEXT NOT NULL,
		approval_json TEXT NOT NULL CHECK(json_valid(approval_json)),
		expires_at_ms INTEGER NOT NULL,
		source_generation INTEGER NOT NULL CHECK(source_generation > 0),
		state TEXT NOT NULL CHECK(state IN ('prepared', 'committed', 'cancelled')),
		UNIQUE(source_scope_id, source_generation),
		FOREIGN KEY(assignment_id, group_id, source_scope_id, destination_scope_id)
			REFERENCES coordinator_source_attachment_assignments(assignment_id, group_id, source_scope_id, destination_scope_id)
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS coordinator_source_attachment_pending
		ON coordinator_source_attachment_attempts(source_scope_id) WHERE state = 'prepared'`,
	`CREATE TABLE IF NOT EXISTS coordinator_source_attachment_acks (
		attempt_id TEXT NOT NULL REFERENCES coordinator_source_attachment_attempts(attempt_id),
		device_id TEXT NOT NULL,
		key_id TEXT NOT NULL,
		PRIMARY KEY(attempt_id, device_id)
	)`,
	`CREATE TABLE IF NOT EXISTS coordinator_source_attachments (
		attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES coordinator_source_attachment_attempts(attempt_id),
		assignment_id TEXT NOT NULL UNIQUE REFERENCES coordinator_source_attachment_assignments(assignment_id),
		source_scope_id TEXT NOT NULL,
		destination_scope_id TEXT NOT NULL,
		committed_at_ms INTEGER NOT NULL,
		UNIQUE(source_scope_id, destination_scope_id)
	)`,
	...immutableVerbs.map(
		(
			verb,
		) => `CREATE TRIGGER IF NOT EXISTS coordinator_source_attachment_receipt_no_${verb.toLowerCase()}
			BEFORE ${verb} ON coordinator_source_attachments
			BEGIN SELECT RAISE(ABORT, 'source_attachment_receipt_immutable'); END`,
	),
	...immutableVerbs.map(
		(
			verb,
		) => `CREATE TRIGGER IF NOT EXISTS coordinator_source_attachment_assignment_no_${verb.toLowerCase()}
			BEFORE ${verb} ON coordinator_source_attachment_assignments
			BEGIN SELECT RAISE(ABORT, 'source_attachment_assignment_immutable'); END`,
	),
] as const;
