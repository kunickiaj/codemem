import type { Database } from "better-sqlite3";
import { ensureCoordinatorHistorySchema } from "./coordinator-history.js";
import {
	getSchemaVersion,
	IDENTITY_DEVICE_ASSIGNMENT_TRIGGERS_DDL,
	isEmbeddingDisabled,
	loadSqliteVec,
	REQUIRED_BOOTSTRAPPED_TABLES,
	SCHEMA_VERSION,
} from "./database-runtime-primitives.js";
import { ensureMemoryOwnershipSchemas } from "./memory-ownership-recovery-schema.js";
import { ensurePairingInstanceSchema } from "./pairing-instance.js";
import { ensurePeerProjectFilterManagementSchema } from "./peer-project-filter-management.js";
import { ensurePeerProjectFilterRetentionSchema } from "./peer-project-filter-retention.js";
import { ensurePeerRemovalCheckState } from "./peer-removal-check-state.js";
import { ensureProjectInventoryIndex } from "./project-inventory-index.js";
import { ensureRawEventFlushClaimSchema } from "./raw-event-flush-claim-schema.js";
import { applySchemaMigrations } from "./schema-migrations.js";
import { summaryLikeSqlPredicate } from "./summary-memory.js";
import { ensureSyncStatusIndexes } from "./sync-status-indexes.js";
import { ensureSyncPeerTransportPolicySchema } from "./sync-transport-policy.js";
import { teamMemberRemovalLinkKey } from "./team-member-removal-lookup.js";
import { TEST_SCHEMA_BASE_DDL } from "./test-schema.generated.js";
import { ensureUnpairedPeerPinSchema } from "./unpaired-peer-pin.js";
import { ensureUsageEventsAggregateIndex } from "./usage-aggregate-index.js";
import { ensureVectorCorpusEpoch } from "./vector-corpus-epoch.js";

/** Additive derived index; the existence check keeps later opens read-only here. */
export function ensureMemoryAggregateIndex(db: Database): void {
	if (db.readonly || !tableExists(db, "memory_items")) return;
	if (
		db
			.prepare(
				"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_items_scope_aggregates'",
			)
			.get()
	)
		return;
	// Partial legacy schemas may not have gained these additive columns yet.
	if (!columnExists(db, "memory_items", "scope_id") || !columnExists(db, "memory_items", "project"))
		return;
	// SQLite matches expression indexes syntactically. Use the same safe JSON
	// classifier as reads, without table qualifiers (not allowed in index DDL).
	try {
		db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_items_scope_aggregates
			ON memory_items(scope_id, active, session_id, TRIM(tags_text) != '',
				${summaryLikeSqlPredicate("")}, project)`);
	} catch {
		// Optional derived index: a locked/partial legacy DB retains ordinary reads
		// and retries on its next writable open, like the other paging indexes.
	}
}

const RETRIEVAL_EXPOSURE_DETACH_UNAVAILABLE_MEMORY_DDL = `
CREATE TRIGGER IF NOT EXISTS trg_retrieval_exposures_detach_unavailable_memory
AFTER INSERT ON retrieval_exposures
WHEN NEW.memory_id IS NOT NULL AND NOT EXISTS (
	SELECT 1 FROM memory_items
	WHERE memory_items.id = NEW.memory_id
	  AND memory_items.active != 0
	  AND memory_items.deleted_at IS NULL
	  AND (
		(
			NEW.memory_import_key IS NOT NULL
			AND TRIM(NEW.memory_import_key) != ''
			AND import_key IS NOT NULL
			AND TRIM(import_key) != ''
			AND NEW.memory_import_key = import_key
			AND (
				NEW.origin_device_id IS NULL
				OR TRIM(NEW.origin_device_id) = ''
				OR (
					origin_device_id IS NOT NULL
					AND TRIM(origin_device_id) != ''
					AND NEW.origin_device_id = origin_device_id
				)
			)
		)
		OR (
			(NEW.memory_import_key IS NULL OR TRIM(NEW.memory_import_key) = '')
			AND NEW.memory_rev = rev
			AND julianday(NEW.memory_updated_at) IS NOT NULL
			AND julianday(updated_at) IS NOT NULL
			AND julianday(NEW.memory_updated_at) = julianday(updated_at)
			AND NEW.memory_scope_id IS scope_id
			AND NEW.memory_kind = kind
			AND NEW.memory_active = active
			AND NEW.memory_deleted_at IS deleted_at
		)
	  )
)
BEGIN
	UPDATE retrieval_exposures SET memory_id = NULL WHERE exposure_id = NEW.exposure_id;
END;
`;

const RETRIEVAL_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS retrieval_attempts (
	attempt_id TEXT PRIMARY KEY NOT NULL,
	contract_version INTEGER NOT NULL,
	surface TEXT NOT NULL,
	trigger TEXT NOT NULL,
	started_at TEXT NOT NULL,
	completed_at TEXT,
	retrieval_status TEXT NOT NULL,
	delivery_status TEXT NOT NULL,
	candidate_count INTEGER NOT NULL,
	selected_count INTEGER NOT NULL,
	persisted_candidate_count INTEGER NOT NULL,
	recorder_version TEXT NOT NULL,
	session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
	source TEXT,
	stream_id TEXT,
	source_session_id TEXT,
	prompt_number INTEGER,
	request_id TEXT,
	raw_event_start_seq INTEGER,
	raw_event_end_seq INTEGER,
	experiment_id TEXT,
	experiment_cell_id TEXT,
	evaluation_checkout_id TEXT,
	evaluation_fixture_id TEXT,
	evaluation_seed INTEGER,
	latency_ms INTEGER,
	project TEXT,
	scope_id TEXT,
	mode TEXT,
	limit_requested INTEGER,
	token_budget INTEGER,
	output_tokens INTEGER,
	working_set_file_count INTEGER,
	working_set_files_json TEXT,
	query_hash_sha256 TEXT,
	query_char_count INTEGER,
	query_token_estimate INTEGER,
	filter_summary_json TEXT,
	failure_code TEXT,
	failure_stage TEXT,
	trace_version INTEGER,
	automatic_recall_json TEXT,
	automatic_recall_key TEXT,
	retention_until TEXT,
	retention_pinned INTEGER NOT NULL DEFAULT 0,
	retention_finalized_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_retrieval_attempts_session_started
	ON retrieval_attempts(session_id, started_at);
CREATE INDEX IF NOT EXISTS idx_retrieval_attempts_source_stream_started
	ON retrieval_attempts(source, stream_id, started_at);
CREATE INDEX IF NOT EXISTS idx_retrieval_attempts_retention
	ON retrieval_attempts(retention_pinned, retention_until);
CREATE INDEX IF NOT EXISTS idx_retrieval_attempts_started
	ON retrieval_attempts(started_at, attempt_id);
CREATE INDEX IF NOT EXISTS idx_retrieval_attempts_surface_started
	ON retrieval_attempts(surface, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_retrieval_attempts_request_identity
	ON retrieval_attempts(source, surface, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_retrieval_attempts_experiment_cell
	ON retrieval_attempts(experiment_id, experiment_cell_id);

CREATE TABLE IF NOT EXISTS retrieval_exposures (
	exposure_id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
	attempt_id TEXT NOT NULL REFERENCES retrieval_attempts(attempt_id) ON DELETE CASCADE,
	memory_id INTEGER REFERENCES memory_items(id) ON DELETE SET NULL,
	memory_import_key TEXT,
	origin_device_id TEXT,
	rank INTEGER NOT NULL,
	disposition TEXT NOT NULL,
	section TEXT,
	handoff_status TEXT NOT NULL,
	memory_rev INTEGER,
	memory_updated_at TEXT,
	memory_scope_id TEXT,
	memory_kind TEXT,
	memory_active INTEGER,
	memory_deleted_at TEXT,
	score_summary_json TEXT,
	reason_codes_json TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_retrieval_exposures_attempt_rank
	ON retrieval_exposures(attempt_id, rank);
CREATE INDEX IF NOT EXISTS idx_retrieval_exposures_memory
	ON retrieval_exposures(memory_id);
CREATE INDEX IF NOT EXISTS idx_retrieval_exposures_not_selected
	ON retrieval_exposures(attempt_id) WHERE disposition <> 'selected';

CREATE TABLE IF NOT EXISTS outcome_evidence (
	evidence_id TEXT PRIMARY KEY NOT NULL,
	contract_version INTEGER NOT NULL,
	dimension TEXT NOT NULL,
	evidence_type TEXT NOT NULL,
	source_class TEXT NOT NULL,
	observed_at TEXT NOT NULL,
	producer TEXT NOT NULL,
	producer_version TEXT NOT NULL,
	status TEXT NOT NULL,
	value_type TEXT,
	value_integer INTEGER,
	value_real REAL,
	value_unit TEXT,
	session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
	source TEXT,
	stream_id TEXT,
	source_session_id TEXT,
	prompt_number INTEGER,
	raw_event_start_seq INTEGER,
	raw_event_end_seq INTEGER,
	experiment_id TEXT,
	experiment_cell_id TEXT,
	window_start_at TEXT,
	window_end_at TEXT,
	references_json TEXT,
	retention_until TEXT,
	retention_pinned INTEGER NOT NULL DEFAULT 0,
	retention_finalized_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outcome_evidence_observed_id
	ON outcome_evidence(observed_at, evidence_id);
CREATE INDEX IF NOT EXISTS idx_outcome_evidence_session_observed
	ON outcome_evidence(session_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_outcome_evidence_source_stream_observed
	ON outcome_evidence(source, stream_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_outcome_evidence_type_observed
	ON outcome_evidence(evidence_type, observed_at);
CREATE INDEX IF NOT EXISTS idx_outcome_evidence_retention
	ON outcome_evidence(retention_pinned, retention_until);

CREATE TABLE IF NOT EXISTS attribution_assessments (
	assessment_id TEXT PRIMARY KEY NOT NULL,
	contract_version INTEGER NOT NULL,
	subject_type TEXT NOT NULL,
	attempt_id TEXT NOT NULL REFERENCES retrieval_attempts(attempt_id) ON DELETE CASCADE,
	exposure_id INTEGER REFERENCES retrieval_exposures(exposure_id) ON DELETE CASCADE,
	dimension TEXT NOT NULL,
	impact_label TEXT NOT NULL,
	basis TEXT NOT NULL,
	confidence_level TEXT NOT NULL,
	method TEXT NOT NULL,
	method_version TEXT NOT NULL,
	created_at TEXT NOT NULL,
	claim_type TEXT NOT NULL DEFAULT 'observational'
);

CREATE INDEX IF NOT EXISTS idx_attribution_assessments_attempt_created
	ON attribution_assessments(attempt_id, created_at);
CREATE INDEX IF NOT EXISTS idx_attribution_assessments_label_created
	ON attribution_assessments(impact_label, created_at);
CREATE INDEX IF NOT EXISTS idx_attribution_assessments_exposure
	ON attribution_assessments(exposure_id);

CREATE TABLE IF NOT EXISTS attribution_assessment_evidence (
	assessment_id TEXT NOT NULL REFERENCES attribution_assessments(assessment_id) ON DELETE CASCADE,
	evidence_id TEXT NOT NULL REFERENCES outcome_evidence(evidence_id) ON DELETE CASCADE,
	PRIMARY KEY (assessment_id, evidence_id)
);

CREATE INDEX IF NOT EXISTS idx_attribution_assessment_evidence_evidence
	ON attribution_assessment_evidence(evidence_id, assessment_id);

-- Intentionally handwritten: Drizzle models tables/indexes but not SQLite triggers.
-- This keeps soft deletion aligned with the FK's physical-delete SET NULL behavior.
CREATE TRIGGER IF NOT EXISTS trg_retrieval_exposures_detach_deleted_memory
AFTER UPDATE OF active, deleted_at ON memory_items
WHEN NEW.active = 0 OR NEW.deleted_at IS NOT NULL
BEGIN
	UPDATE retrieval_exposures SET memory_id = NULL WHERE memory_id = NEW.id;
END;

-- Foreign keys are checked when the INSERT statement finishes, after AFTER
-- triggers run, so unavailable or identity-mismatched references can be detached
-- without losing the immutable exposure snapshot.
-- Keyless/privacy-redacted linkage requires every memory snapshot field to match.
-- This narrows, but cannot eliminate, the risk of linking a reused numeric ID.
${RETRIEVAL_EXPOSURE_DETACH_UNAVAILABLE_MEMORY_DDL}

-- Defensive identity check for callers that disable foreign-key enforcement
-- while replacing memory rows. Normal writable connections keep foreign keys on,
-- so ON DELETE SET NULL detaches the link before an ID can be reused.
-- There is intentionally no keyless fallback here: replacement cannot prove
-- continuity with a previously linked memory.
CREATE TRIGGER IF NOT EXISTS trg_retrieval_exposures_detach_reused_memory_id
AFTER INSERT ON memory_items
WHEN EXISTS (SELECT 1 FROM retrieval_exposures WHERE memory_id = NEW.id)
BEGIN
	UPDATE retrieval_exposures
	SET memory_id = NULL
	WHERE memory_id = NEW.id
	  AND (
		COALESCE(NEW.active, 0) = 0
		OR NEW.deleted_at IS NOT NULL
		OR memory_import_key IS NULL
		OR TRIM(memory_import_key) = ''
		OR NEW.import_key IS NULL
		OR TRIM(NEW.import_key) = ''
		OR memory_import_key != NEW.import_key
		OR (
			origin_device_id IS NOT NULL
			AND TRIM(origin_device_id) != ''
			AND (
				NEW.origin_device_id IS NULL
				OR TRIM(NEW.origin_device_id) = ''
				OR origin_device_id != NEW.origin_device_id
			)
		)
	  );
END;
`;

const RETRIEVAL_LEDGER_SCHEMA_OBJECTS = [
	"retrieval_attempts",
	"retrieval_exposures",
	"outcome_evidence",
	"attribution_assessments",
	"attribution_assessment_evidence",
	"idx_retrieval_attempts_session_started",
	"idx_retrieval_attempts_source_stream_started",
	"idx_retrieval_attempts_retention",
	"idx_retrieval_attempts_started",
	"idx_retrieval_attempts_surface_started",
	"idx_retrieval_attempts_request_identity",
	"idx_retrieval_attempts_experiment_cell",
	"idx_retrieval_exposures_attempt_rank",
	"idx_retrieval_exposures_memory",
	"idx_retrieval_exposures_not_selected",
	"idx_outcome_evidence_observed_id",
	"idx_outcome_evidence_session_observed",
	"idx_outcome_evidence_source_stream_observed",
	"idx_outcome_evidence_type_observed",
	"idx_outcome_evidence_retention",
	"idx_attribution_assessments_attempt_created",
	"idx_attribution_assessments_label_created",
	"idx_attribution_assessments_exposure",
	"idx_attribution_assessment_evidence_evidence",
	"trg_retrieval_exposures_detach_deleted_memory",
	"trg_retrieval_exposures_detach_unavailable_memory",
	"trg_retrieval_exposures_detach_reused_memory_id",
] as const;

const LEGACY_TEAM_SETUP_DRAFT_DDL = `
CREATE TABLE IF NOT EXISTS legacy_team_setup_drafts (
	attempt_id TEXT PRIMARY KEY NOT NULL,
	candidate_id TEXT NOT NULL,
	coordinator_id TEXT NOT NULL,
	group_id TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'needs_setup',
	display_name TEXT NOT NULL,
	roster_fingerprint TEXT NOT NULL,
	projection_fingerprint TEXT NOT NULL,
	finish_digest TEXT,
	safe_error_code TEXT,
	completed_team_id TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	completed_at TEXT,
	superseded_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_legacy_team_setup_drafts_candidate_state
	ON legacy_team_setup_drafts(candidate_id, state, created_at);
CREATE INDEX IF NOT EXISTS idx_legacy_team_setup_drafts_state_updated
	ON legacy_team_setup_drafts(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_legacy_team_setup_drafts_finish_digest
	ON legacy_team_setup_drafts(finish_digest);

CREATE TABLE IF NOT EXISTS legacy_team_setup_completions (
	attempt_id TEXT NOT NULL,
	finish_digest TEXT NOT NULL,
	candidate_ref TEXT NOT NULL,
	confirmed_access_delta_digest TEXT NOT NULL,
	completed_team_id TEXT NOT NULL,
	response_json TEXT NOT NULL,
	completed_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_legacy_team_setup_completions_attempt_finish
	ON legacy_team_setup_completions(attempt_id, finish_digest);
CREATE INDEX IF NOT EXISTS idx_legacy_team_setup_completions_exact_replay
	ON legacy_team_setup_completions(
		candidate_ref,
		attempt_id,
		finish_digest,
		confirmed_access_delta_digest
	);

CREATE TABLE IF NOT EXISTS legacy_team_setup_draft_devices (
	attempt_id TEXT NOT NULL REFERENCES legacy_team_setup_drafts(attempt_id) ON DELETE CASCADE,
	device_id TEXT NOT NULL,
	device_ref TEXT NOT NULL,
	key_fingerprint TEXT NOT NULL,
	display_name TEXT NOT NULL,
	enabled INTEGER NOT NULL,
	existing_identity_id TEXT,
	existing_assignment_version INTEGER,
	verified_evidence_kind TEXT,
	identity_evidence TEXT,
	decision TEXT NOT NULL DEFAULT 'unresolved',
	target_identity_id TEXT,
	expected_assignment_kind TEXT,
	expected_assignment_version INTEGER,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (attempt_id, device_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_legacy_team_setup_devices_attempt_ref
	ON legacy_team_setup_draft_devices(attempt_id, device_ref);
CREATE INDEX IF NOT EXISTS idx_legacy_team_setup_devices_attempt_decision
	ON legacy_team_setup_draft_devices(attempt_id, decision);

CREATE TABLE IF NOT EXISTS legacy_team_setup_draft_projects (
	attempt_id TEXT NOT NULL REFERENCES legacy_team_setup_drafts(attempt_id) ON DELETE CASCADE,
	project_ref TEXT NOT NULL,
	source_project_identity TEXT NOT NULL,
	display_name TEXT NOT NULL,
	source_fingerprint TEXT NOT NULL,
	resolution_kind TEXT NOT NULL DEFAULT 'unresolved',
	resolved_project_identity TEXT,
	target_scope_id TEXT,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (attempt_id, project_ref)
);
CREATE INDEX IF NOT EXISTS idx_legacy_team_setup_projects_attempt_resolution
	ON legacy_team_setup_draft_projects(attempt_id, resolution_kind);
`;

export function ensureLegacyTeamSetupDraftSchema(db: Database): void {
	db.exec(LEGACY_TEAM_SETUP_DRAFT_DDL);
	const finishDigestIndex = db
		.prepare(
			`SELECT "unique" AS is_unique
			 FROM pragma_index_list('legacy_team_setup_drafts')
			 WHERE name = 'idx_legacy_team_setup_drafts_finish_digest'
			 LIMIT 1`,
		)
		.get() as { is_unique?: number } | undefined;
	if (finishDigestIndex?.is_unique === 1) {
		db.exec(`
			DROP INDEX idx_legacy_team_setup_drafts_finish_digest;
			CREATE INDEX idx_legacy_team_setup_drafts_finish_digest
				ON legacy_team_setup_drafts(finish_digest);
		`);
	}
	for (const [table, column, definition] of [
		["legacy_team_setup_drafts", "safe_error_code", "TEXT"],
		["legacy_team_setup_drafts", "completed_team_id", "TEXT"],
		["legacy_team_setup_draft_devices", "verified_evidence_kind", "TEXT"],
		["legacy_team_setup_draft_devices", "identity_evidence", "TEXT"],
		["legacy_team_setup_draft_projects", "target_scope_id", "TEXT"],
	] as const) {
		if (!columnExists(db, table, column)) {
			db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
		}
	}
	// Every open, not just when the column is added: an older process may still
	// write unmarked drafts, and a crash could split the ALTER from the backfill.
	backfillOpenDraftIdentityEvidence(db);
}

const OPEN_DRAFT_DEVICES = `identity_evidence IS NULL AND attempt_id IN (
	SELECT attempt_id FROM legacy_team_setup_drafts WHERE state IN ('needs_setup', 'in_progress'))`;

/**
 * Drafts still open at upgrade would otherwise upload other devices' local
 * records as ownership. Mark them now. Completed drafts stay unmarked so
 * republishing reproduces the bytes the coordinator already stored. Without
 * exactly one known running device, every row is a label (fail closed).
 */
function backfillOpenDraftIdentityEvidence(db: Database): void {
	// Read first: opening an up-to-date database must not need the write lock.
	const pending = db
		.prepare(`SELECT 1 FROM legacy_team_setup_draft_devices WHERE ${OPEN_DRAFT_DEVICES} LIMIT 1`)
		.get();
	if (!pending) return;
	try {
		db.exec(`UPDATE legacy_team_setup_draft_devices
			SET identity_evidence = CASE WHEN device_id IS (
				SELECT CASE WHEN COUNT(*) = 1 THEN MAX(device_id) END FROM sync_device
			) THEN 'self' ELSE 'label' END
			WHERE ${OPEN_DRAFT_DEVICES}`);
	} catch {
		db.exec(`UPDATE legacy_team_setup_draft_devices SET identity_evidence = 'label'
			WHERE ${OPEN_DRAFT_DEVICES}`);
	}
}

const SCHEMA_AUX_DDL = `
${RETRIEVAL_LEDGER_DDL}

${LEGACY_TEAM_SETUP_DRAFT_DDL}

CREATE TABLE IF NOT EXISTS policy_team_device_decisions (
	team_id TEXT NOT NULL REFERENCES policy_teams(team_id) ON DELETE CASCADE,
	device_id TEXT NOT NULL,
	decision TEXT NOT NULL,
	assignment_version INTEGER NOT NULL DEFAULT 0,
	provenance TEXT NOT NULL,
	revision TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (team_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_policy_team_device_decisions_device
	ON policy_team_device_decisions(device_id);

CREATE INDEX IF NOT EXISTS idx_sync_peers_actor_id ON sync_peers(actor_id);

CREATE TABLE IF NOT EXISTS sync_peer_signature_state (
	peer_device_id TEXT PRIMARY KEY NOT NULL,
	highest_observed_direct_signature_version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coordinator_enrollment_reconciliation_issues (
	coordinator_id TEXT NOT NULL,
	group_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	reference_id TEXT NOT NULL,
	code TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open',
	first_seen_at TEXT NOT NULL,
	last_seen_at TEXT NOT NULL,
	resolved_at TEXT,
	occurrence_count INTEGER NOT NULL DEFAULT 1,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (coordinator_id, group_id, kind, reference_id, code)
);

CREATE INDEX IF NOT EXISTS idx_coordinator_enrollment_issues_boundary_status
	ON coordinator_enrollment_reconciliation_issues(coordinator_id, group_id, status);

CREATE INDEX IF NOT EXISTS idx_coordinator_enrollment_issues_status_recent
	ON coordinator_enrollment_reconciliation_issues(status, last_seen_at, resolved_at);

CREATE TABLE IF NOT EXISTS recipient_policy_review_resolutions (
	review_item_id TEXT NOT NULL,
	source_fingerprint TEXT NOT NULL,
	decision TEXT NOT NULL,
	decision_input_json TEXT NOT NULL,
	preview_json TEXT NOT NULL,
	decided_by_identity_id TEXT NOT NULL,
	decided_by_device_id TEXT NOT NULL,
	resolved_at TEXT NOT NULL,
	PRIMARY KEY (review_item_id, source_fingerprint)
);

CREATE TABLE IF NOT EXISTS device_identity_binding_commits (
	commit_digest TEXT PRIMARY KEY NOT NULL,
	reviewed_inventory_digest TEXT NOT NULL,
	request_json TEXT NOT NULL,
	outcomes_json TEXT NOT NULL,
	write_count INTEGER NOT NULL,
	decided_by_identity_id TEXT NOT NULL,
	decided_by_device_id TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_identity_binding_audit (
	event_id TEXT PRIMARY KEY NOT NULL,
	commit_digest TEXT NOT NULL REFERENCES device_identity_binding_commits(commit_digest),
	device_id TEXT NOT NULL,
	previous_identity_id TEXT,
	target_identity_id TEXT NOT NULL,
	action TEXT NOT NULL,
	previous_assignment_version INTEGER,
	resulting_assignment_version INTEGER NOT NULL,
	decided_by_identity_id TEXT NOT NULL,
	decided_by_device_id TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_identity_binding_audit_commit_device
	ON device_identity_binding_audit(commit_digest, device_id);
CREATE INDEX IF NOT EXISTS idx_device_identity_binding_audit_device_created
	ON device_identity_binding_audit(device_id, created_at, event_id);

CREATE TABLE IF NOT EXISTS recipient_policy_authority_states (
	canonical_project_identity TEXT PRIMARY KEY NOT NULL,
	authority_state TEXT NOT NULL DEFAULT 'legacy',
	generation INTEGER NOT NULL DEFAULT 0,
	desired_devices_digest TEXT,
	current_devices_digest TEXT,
	stable_parity_evidence_digest TEXT,
	stable_parity_passed_at TEXT,
	fresh_snapshot_fingerprint TEXT,
	fresh_snapshot_observed_at TEXT,
	safe_error_code TEXT,
	state_changed_at TEXT NOT NULL,
	last_error_at TEXT,
	attempt_count INTEGER NOT NULL DEFAULT 0,
	last_attempt_at TEXT,
	wake_epoch INTEGER NOT NULL DEFAULT 0,
	last_completed_at TEXT,
	lease_owner TEXT,
	lease_acquired_at TEXT,
	lease_expires_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recipient_policy_reconciliation_steps (
	canonical_project_identity TEXT NOT NULL,
	generation INTEGER NOT NULL,
	step_key TEXT NOT NULL,
	effect_id TEXT NOT NULL,
	payload_digest TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending',
	attempt_count INTEGER NOT NULL DEFAULT 0,
	started_at TEXT,
	completed_at TEXT,
	last_attempt_at TEXT,
	safe_error_code TEXT,
	error_at TEXT,
	lease_owner TEXT,
	lease_acquired_at TEXT,
	lease_expires_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (canonical_project_identity, generation, step_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recipient_policy_reconciliation_steps_effect
	ON recipient_policy_reconciliation_steps(effect_id);
CREATE INDEX IF NOT EXISTS idx_recipient_policy_reconciliation_steps_status
	ON recipient_policy_reconciliation_steps(canonical_project_identity, status);
CREATE INDEX IF NOT EXISTS idx_recipient_policy_reconciliation_steps_pending_refresh
	ON recipient_policy_reconciliation_steps(canonical_project_identity, generation, step_key)
	WHERE status IN ('pending', 'running', 'failed')
	AND step_key GLOB 'refresh-after-revocations-v2:*';
CREATE TABLE IF NOT EXISTS recipient_policy_deny_overlays (
	canonical_project_identity TEXT NOT NULL,
	scope_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	generation INTEGER NOT NULL,
	reason_code TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (canonical_project_identity, scope_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_recipient_policy_deny_overlays_scope_device
	ON recipient_policy_deny_overlays(scope_id, device_id);

CREATE TABLE IF NOT EXISTS recipient_managed_project_projections (
	canonical_project_identity TEXT NOT NULL,
	display_name TEXT NOT NULL,
	managed_scope_id TEXT NOT NULL,
	coordinator_id TEXT NOT NULL,
	group_id TEXT NOT NULL,
	recipient_identity_id TEXT NOT NULL,
	accepting_device_id TEXT NOT NULL,
	source_operation_id TEXT NOT NULL,
	reviewed_project_set_digest TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'active',
	accepted_at TEXT NOT NULL,
	revoked_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source_operation_id, canonical_project_identity)
);
CREATE INDEX IF NOT EXISTS idx_recipient_managed_projects_identity_status
	ON recipient_managed_project_projections(recipient_identity_id, status);
CREATE INDEX IF NOT EXISTS idx_recipient_managed_projects_scope_authority
	ON recipient_managed_project_projections(managed_scope_id, coordinator_id, group_id, status);

CREATE TABLE IF NOT EXISTS project_boundary_migrations (
	boundary_scope_id TEXT PRIMARY KEY NOT NULL,
	source_scope_id TEXT NOT NULL,
	additional_source_scope_ids_json TEXT NOT NULL DEFAULT '[]',
	state TEXT NOT NULL,
	generation INTEGER NOT NULL,
	hold_cleared_generation INTEGER,
	hold_cleared_reason TEXT,
	hold_cleared_at TEXT,
	admin_intent_json TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_scope_withdrawals (
	scope_id TEXT PRIMARY KEY NOT NULL,
	canonical_project_identity TEXT NOT NULL,
	group_id TEXT NOT NULL,
	withdrawn_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS share_operations (
	operation_id TEXT PRIMARY KEY NOT NULL,
	state TEXT NOT NULL,
	inviter_actor_id TEXT NOT NULL,
	inviter_device_ids_json TEXT NOT NULL,
	person_id TEXT NOT NULL,
	person_kind TEXT NOT NULL,
	pending_person_operation_id TEXT,
	teammate_name TEXT NOT NULL,
	history_policy TEXT NOT NULL,
	reviewed_project_set_digest TEXT NOT NULL,
	coordinator_group_id TEXT NOT NULL,
	coordinator_invite_id TEXT,
	invite_token_digest TEXT NOT NULL,
	invite_expires_at TEXT NOT NULL,
	recipient_actor_id TEXT,
	recipient_display_name TEXT,
	recipient_device_id TEXT,
	recipient_device_display_name TEXT,
	recipient_public_key TEXT,
	recipient_fingerprint TEXT,
	acceptance_consumed_at TEXT,
	trust_state TEXT,
	bootstrap_grant_id TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_operations_state_updated
	ON share_operations(state, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_operations_invite_digest
	ON share_operations(invite_token_digest);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_operations_pending_person_operation
	ON share_operations(pending_person_operation_id)
	WHERE pending_person_operation_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS share_operation_projects (
	operation_id TEXT NOT NULL,
	canonical_project_identity TEXT NOT NULL,
	display_name TEXT NOT NULL,
	identity_source TEXT NOT NULL,
	existing_memory_count INTEGER NOT NULL,
	ordinal INTEGER NOT NULL,
	PRIMARY KEY (operation_id, canonical_project_identity)
);
CREATE TABLE IF NOT EXISTS share_operation_steps (
	operation_id TEXT NOT NULL,
	step_key TEXT NOT NULL,
	effect_id TEXT NOT NULL,
	status TEXT NOT NULL,
	attempt_count INTEGER NOT NULL DEFAULT 0,
	started_at TEXT,
	completed_at TEXT,
	last_attempt_at TEXT,
	safe_error_code TEXT,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (operation_id, step_key)
);

CREATE TABLE IF NOT EXISTS sync_retention_state (
	id INTEGER PRIMARY KEY,
	last_run_at TEXT,
	last_duration_ms INTEGER,
	last_deleted_ops INTEGER NOT NULL DEFAULT 0,
	last_estimated_bytes_before INTEGER,
	last_estimated_bytes_after INTEGER,
	retained_floor_cursor TEXT,
	last_error TEXT,
	last_error_at TEXT
);

CREATE TABLE IF NOT EXISTS maintenance_jobs (
	kind TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	status TEXT NOT NULL,
	message TEXT,
	progress_current INTEGER NOT NULL DEFAULT 0,
	progress_total INTEGER,
	progress_unit TEXT NOT NULL DEFAULT 'items',
	metadata_json TEXT,
	started_at TEXT,
	updated_at TEXT NOT NULL,
	finished_at TEXT,
	error TEXT
);

CREATE INDEX IF NOT EXISTS idx_maintenance_jobs_status_updated
	ON maintenance_jobs(status, updated_at);

CREATE TABLE IF NOT EXISTS sync_scope_rejections (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	peer_device_id TEXT,
	op_id TEXT NOT NULL,
	entity_type TEXT NOT NULL,
	entity_id TEXT NOT NULL,
	scope_id TEXT,
	reason TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_scope_rejections_peer_created
	ON sync_scope_rejections(peer_device_id, created_at);

CREATE INDEX IF NOT EXISTS idx_sync_scope_rejections_scope_created
	ON sync_scope_rejections(scope_id, created_at);

-- import_key is the primary lookup key from replication_ops.entity_id back to
-- the source memory. The scope-backfill runner's selectReplicationOpScopeCandidates
-- query joins on it for every unstamped op; without this index a Pi 4 with
-- ~17k memories and ~35k ops scans the full memory_items table on every batch
-- tick. The partial WHERE clause keeps the index small (most rows have
-- import_key set; the few that don't aren't searchable anyway).
CREATE INDEX IF NOT EXISTS idx_memory_items_import_key
	ON memory_items(import_key)
	WHERE import_key IS NOT NULL;

-- Snapshot pages read one scope in (import_key, id) order. Without this index
-- each page sorts the whole scope.
CREATE INDEX IF NOT EXISTS idx_memory_items_scope_import_key
	ON memory_items(scope_id, import_key, id)
	WHERE import_key IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
	title, body_text, tags_text,
	content='memory_items',
	content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS memory_items_ai AFTER INSERT ON memory_items BEGIN
	INSERT INTO memory_fts(rowid, title, body_text, tags_text)
	VALUES (new.id, new.title, new.body_text, new.tags_text);
END;

-- Repeated bootstrap must preserve the trigger installed by migration 8.
CREATE TRIGGER IF NOT EXISTS memory_items_au AFTER UPDATE ON memory_items BEGIN
	INSERT INTO memory_fts(memory_fts, rowid, title, body_text, tags_text)
	VALUES('delete', old.id, old.title, old.body_text, old.tags_text);
	INSERT INTO memory_fts(rowid, title, body_text, tags_text)
	VALUES (new.id, new.title, new.body_text, new.tags_text);
END;

DROP TRIGGER IF EXISTS memory_items_ad;
CREATE TRIGGER memory_items_ad AFTER DELETE ON memory_items BEGIN
	INSERT INTO memory_fts(memory_fts, rowid, title, body_text, tags_text)
	VALUES('delete', old.id, old.title, old.body_text, old.tags_text);
END;

CREATE TABLE IF NOT EXISTS memory_file_refs (
	memory_id INTEGER NOT NULL,
	file_path TEXT NOT NULL,
	relation TEXT NOT NULL CHECK(relation IN ('read', 'modified')),
	PRIMARY KEY (memory_id, file_path, relation),
	FOREIGN KEY (memory_id) REFERENCES memory_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_file_refs_path
	ON memory_file_refs(file_path);

CREATE TABLE IF NOT EXISTS memory_concept_refs (
	memory_id INTEGER NOT NULL,
	concept TEXT NOT NULL,
	PRIMARY KEY (memory_id, concept),
	FOREIGN KEY (memory_id) REFERENCES memory_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_concept_refs_concept
	ON memory_concept_refs(concept);

CREATE TABLE IF NOT EXISTS coordinator_group_preferences (
	coordinator_id TEXT NOT NULL,
	group_id TEXT NOT NULL,
	projects_include_json TEXT,
	projects_exclude_json TEXT,
	auto_seed_scope INTEGER NOT NULL DEFAULT 1,
	default_space_scope_id TEXT,
	auto_grant_default_space_on_join INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (coordinator_id, group_id)
);

CREATE TABLE IF NOT EXISTS scope_membership_cache_state (
	coordinator_id TEXT NOT NULL,
	group_id TEXT NOT NULL,
	last_refresh_at TEXT NOT NULL,
	last_success_at TEXT,
	last_error TEXT,
	updated_at TEXT NOT NULL,
	refresh_revision INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (coordinator_id, group_id)
);
`;

/**
 * DDL for the sqlite-vec `memory_vectors` virtual table. Drizzle cannot model
 * virtual tables driven by a loadable extension, so this lives alongside the
 * other aux DDL and is executed through `ensureVectorSchema` (which first
 * makes sure the `vec0` module is actually loaded on the connection).
 *
 * Columns mirror the Python `_ensure_vector_schema` helper in `codemem/db.py`.
 * The embedding width (384) matches the default BAAI/bge-small-en-v1.5 model
 * and the existing vectors tests; changing it requires rebuilding existing
 * vector rows via the migration helper.
 */
const MEMORY_VECTORS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_vectors USING vec0(
	embedding float[384],
	memory_id INTEGER,
	chunk_index INTEGER,
	content_hash TEXT,
	model TEXT
);
`;

/**
 * Create the `memory_vectors` sqlite-vec virtual table on `db` if it does not
 * already exist. No-op when embeddings are disabled via
 * `CODEMEM_EMBEDDING_DISABLED`, matching the Python backend's behavior.
 *
 * This function is safe to call from any bootstrap path — it probes for
 * `vec_version()` first and only attempts to load the sqlite-vec extension if
 * it is not already present on the connection. That avoids double-loading when
 * callers (like `MemoryStore`) have already called `loadSqliteVec` directly.
 */
export function ensureVectorSchema(db: Database): void {
	if (isEmbeddingDisabled()) return;
	try {
		if (!isSqliteVecLoaded(db)) {
			loadSqliteVec(db);
		}
		db.exec(MEMORY_VECTORS_DDL);
	} catch {
		return;
	}
}

function isSqliteVecLoaded(db: Database): boolean {
	try {
		const row = db.prepare("SELECT vec_version() AS v").get() as { v?: string } | undefined;
		return typeof row?.v === "string" && row.v.length > 0;
	} catch {
		return false;
	}
}

/** With `onlyIfEmpty`, changes nothing when the store already has something in it. */
export function bootstrapSchema(db: Database, options: { onlyIfEmpty?: boolean } = {}): void {
	const create = db.transaction(() => {
		// The caller's own check held no lock, so another process can have created the store since.
		if (options.onlyIfEmpty && !canAutoBootstrapSchema(db)) return false;
		db.exec(TEST_SCHEMA_BASE_DDL);
		db.exec(SCHEMA_AUX_DDL);
		ensureLegacyTeamSetupDraftSchema(db);
		ensureRawEventCaptureContextSchema(db);
		ensureRawEventFlushClaimSchema(db);
		ensurePolicyTeamDeviceEligibilityColumns(db);
		ensureSyncPeerSignatureStateSchema(db);
		ensurePeerRemovalCheckState(db);
		ensurePeerProjectFilterRetentionSchema(db);
		ensurePeerProjectFilterManagementSchema(db);
		ensureSyncPeerTransportPolicySchema(db);
		ensureSyncPeerManualAddressesColumn(db);
		ensureSyncPeerExplicitPairingColumns(db);
		ensurePairingInstanceSchema(db);
		ensureUnpairedPeerPinSchema(db);
		ensurePolicyTeamMemberRemovalsTable(db);
		ensurePolicyTeamRecoveryExclusionsTable(db);
		ensurePolicyTeamRecoveryHoldsTable(db);
		ensurePolicyTeamRecoverySkippedProjectsTable(db);
		ensureSyncPeerLastSuccessAddressColumn(db);
		ensureRetrievalAttemptColumns(db);
		ensureOutcomeEvidenceColumns(db);
		ensureMemoryOwnershipSchemas(db);
		ensureMemoryAggregateIndex(db);
		ensureUsageEventsAggregateIndex(db);
		ensureSyncStatusIndexes(db);
		ensureProjectInventoryIndex(db);
		ensureVectorCorpusEpoch(db);
		// Last, so its triggers attach to every table created above.
		ensureCoordinatorHistorySchema(db);
		assertBootstrapTablesCreated(db);
		db.pragma(`user_version = ${SCHEMA_VERSION}`);
		return true;
	});
	if (!create.immediate()) return;

	// sqlite-vec support is optional/best-effort. Keep it outside the core
	// bootstrap transaction so an unavailable extension cannot produce a
	// half-successful core schema, and cannot prevent first-run stats/setup.
	ensureVectorSchema(db);
	// Last, as on an upgraded store, where the steps follow the whole baseline repair.
	applySchemaMigrations(db);
}

function ensureSyncPeerManualAddressesColumn(db: Database): void {
	if (!columnExists(db, "sync_peers", "manual_addresses_json")) {
		db.exec("ALTER TABLE sync_peers ADD COLUMN manual_addresses_json TEXT");
	}
}

export function ensureSyncPeerExplicitPairingColumns(db: Database): void {
	if (db.readonly || !tableExists(db, "sync_peers")) return;
	for (const name of ["explicit_pairing_fingerprint", "explicit_pairing_saved_at"]) {
		if (columnExists(db, "sync_peers", name)) continue;
		try {
			db.exec(`ALTER TABLE sync_peers ADD COLUMN ${name} TEXT`);
		} catch (error) {
			if (!columnExists(db, "sync_peers", name)) throw error;
		}
	}
}

/** Per-Team member removals and Team coordinator groups, for databases created before them. */
/**
 * Before enforcements were recorded, a removal applied when its group set the
 * Team up. Each such removal counts as enforced. Coordinator IDs are compared
 * the way the removal lookup compares them, so two spellings of one
 * coordinator match.
 */
function backfillRemovalEnforcements(db: Database): void {
	if (!tableExists(db, "legacy_team_setup_drafts")) return;
	const setups = db
		.prepare(
			`SELECT completed_team_id AS team_id, coordinator_id, group_id FROM legacy_team_setup_drafts
			 WHERE state = 'completed' AND completed_team_id IS NOT NULL`,
		)
		.all() as Array<{ team_id: string; coordinator_id: string; group_id: string }>;
	const setupGroups = new Set(
		setups.map((row) =>
			JSON.stringify([row.team_id, teamMemberRemovalLinkKey(row.coordinator_id, row.group_id)]),
		),
	);
	const removals = db
		.prepare(
			"SELECT team_id, identity_id, coordinator_id, group_id, recorded_at FROM policy_team_member_removals",
		)
		.all() as Array<{
		team_id: string;
		identity_id: string;
		coordinator_id: string;
		group_id: string;
		recorded_at: string;
	}>;
	const insert = db.prepare(
		`INSERT OR IGNORE INTO policy_team_member_removal_enforcements(team_id, identity_id, enforced_at)
		 VALUES (?, ?, ?)`,
	);
	for (const removal of removals) {
		const key = teamMemberRemovalLinkKey(removal.coordinator_id, removal.group_id);
		if (key !== null && setupGroups.has(JSON.stringify([removal.team_id, key])))
			insert.run(removal.team_id, removal.identity_id, removal.recorded_at);
	}
}

/**
 * Devices a Team recovery left out, each with the key it was removed or
 * blocked under. Rows are only added. They live apart from device decisions so
 * that nothing that rewrites or deletes a decision can bring the device back.
 */
export function ensurePolicyTeamRecoveryExclusionsTable(db: Database): void {
	if (db.readonly) return;
	db.exec(`CREATE TABLE IF NOT EXISTS policy_team_recovery_exclusions (
		team_id TEXT NOT NULL,
		device_id TEXT NOT NULL,
		key_fingerprint TEXT NOT NULL,
		reason TEXT NOT NULL,
		excluded_at TEXT NOT NULL,
		PRIMARY KEY(team_id, device_id)
	)`);
}

/**
 * Teams whose last recovery has not been verified against the coordinator. A
 * held Team serves no device and nothing but a recovery makes it active. Each
 * row names the recovery that placed it.
 */
export function ensurePolicyTeamRecoveryHoldsTable(db: Database): void {
	if (db.readonly) return;
	db.exec(`CREATE TABLE IF NOT EXISTS policy_team_recovery_holds (
		team_id TEXT PRIMARY KEY NOT NULL,
		recovery_id TEXT NOT NULL,
		reason TEXT NOT NULL,
		held_at TEXT NOT NULL
	)`);
}

/**
 * Projects the Team's last recovery did not share with it again, each with the
 * recovery that skipped it. Admission asks for current authorization for every
 * one of them, whatever state its Team recipient is in.
 */
export function ensurePolicyTeamRecoverySkippedProjectsTable(db: Database): void {
	if (db.readonly) return;
	db.exec(`CREATE TABLE IF NOT EXISTS policy_team_recovery_skipped_projects (
		team_id TEXT NOT NULL,
		project_identity TEXT NOT NULL,
		recovery_id TEXT NOT NULL,
		reason TEXT NOT NULL,
		skipped_at TEXT NOT NULL,
		PRIMARY KEY(team_id, project_identity)
	)`);
}

export function ensurePolicyTeamMemberRemovalsTable(db: Database): void {
	if (db.readonly) return;
	db.exec(`CREATE TABLE IF NOT EXISTS policy_team_coordinator_links (
		team_id TEXT NOT NULL,
		coordinator_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		source TEXT NOT NULL,
		recorded_at TEXT NOT NULL,
		PRIMARY KEY(team_id, coordinator_id, group_id)
	)`);
	db.exec(`CREATE TABLE IF NOT EXISTS policy_team_member_removals (
		team_id TEXT NOT NULL,
		identity_id TEXT NOT NULL,
		coordinator_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		removal_seq INTEGER NOT NULL,
		removed_at TEXT NOT NULL,
		removed_by_device_id TEXT,
		recorded_at TEXT NOT NULL,
		PRIMARY KEY(coordinator_id, group_id, team_id, identity_id)
	)`);
	if (tableExists(db, "policy_team_member_removal_enforcements")) return;
	db.exec(`CREATE TABLE policy_team_member_removal_enforcements (
		team_id TEXT NOT NULL,
		identity_id TEXT NOT NULL,
		enforced_at TEXT NOT NULL,
		PRIMARY KEY(team_id, identity_id)
	)`);
	backfillRemovalEnforcements(db);
}

function ensureSyncPeerLastSuccessAddressColumn(db: Database): void {
	if (!columnExists(db, "sync_peers", "last_success_address")) {
		db.exec("ALTER TABLE sync_peers ADD COLUMN last_success_address TEXT");
	}
}

function ensurePolicyTeamDeviceEligibilityColumns(db: Database): void {
	if (!columnExists(db, "policy_teams", "device_eligibility_mode")) {
		db.exec(
			"ALTER TABLE policy_teams ADD COLUMN device_eligibility_mode TEXT NOT NULL DEFAULT 'person_all_devices'",
		);
	}
	if (!columnExists(db, "identity_devices", "assignment_version")) {
		db.exec(
			"ALTER TABLE identity_devices ADD COLUMN assignment_version INTEGER NOT NULL DEFAULT 0",
		);
	}
	if (!columnExists(db, "policy_team_device_decisions", "assignment_version")) {
		db.exec(
			"ALTER TABLE policy_team_device_decisions ADD COLUMN assignment_version INTEGER NOT NULL DEFAULT 0",
		);
	}
	ensureIdentityDeviceAssignmentVersionTriggers(db);
}

/** Add sticky direct-peer signature state without requiring a schema-version bump. */
export function ensureSyncPeerDirectSignatureVersionColumn(db: Database): void {
	if (!tableExists(db, "sync_peers")) return;
	if (columnExists(db, "sync_peers", "highest_observed_direct_signature_version")) return;
	try {
		db.exec("ALTER TABLE sync_peers ADD COLUMN highest_observed_direct_signature_version INTEGER");
	} catch (error) {
		const message = error instanceof Error ? error.message.toLowerCase() : "";
		if (
			message.includes("duplicate column name") &&
			columnExists(db, "sync_peers", "highest_observed_direct_signature_version")
		) {
			return;
		}
		throw error;
	}
}

/**
 * Keep signature downgrade protection outside deletable peer trust rows.
 *
 * The copy is advancing-only so this repair can run on every open, including
 * databases whose compatibility marker was written before this table existed.
 */
export function ensureSyncPeerSignatureStateSchema(db: Database): void {
	if (!tableExists(db, "sync_peers")) return;
	ensureSyncPeerDirectSignatureVersionColumn(db);
	if (!tableExists(db, "sync_peer_signature_state")) {
		db.exec(`
			CREATE TABLE IF NOT EXISTS sync_peer_signature_state (
				peer_device_id TEXT PRIMARY KEY NOT NULL,
				highest_observed_direct_signature_version INTEGER NOT NULL
			);
		`);
	}
	// Every CLI command opens the store, so only take the write lock when a
	// peer's recorded version is actually ahead of the preserved state.
	const pending = db
		.prepare(
			`SELECT 1 FROM sync_peers AS peer
			 LEFT JOIN sync_peer_signature_state AS state USING (peer_device_id)
			 WHERE peer.highest_observed_direct_signature_version IS NOT NULL
			   AND (state.peer_device_id IS NULL
			     OR state.highest_observed_direct_signature_version
			       < peer.highest_observed_direct_signature_version)
			 LIMIT 1`,
		)
		.get();
	if (!pending) return;
	db.exec(`
		INSERT INTO sync_peer_signature_state(
			peer_device_id, highest_observed_direct_signature_version
		)
		SELECT peer_device_id, highest_observed_direct_signature_version
		FROM sync_peers
		WHERE highest_observed_direct_signature_version IS NOT NULL
		ON CONFLICT(peer_device_id) DO UPDATE SET
			highest_observed_direct_signature_version = excluded.highest_observed_direct_signature_version
		WHERE sync_peer_signature_state.highest_observed_direct_signature_version
			< excluded.highest_observed_direct_signature_version;
	`);
}

function ensureIdentityDeviceAssignmentVersionTriggers(db: Database): void {
	db.exec(IDENTITY_DEVICE_ASSIGNMENT_TRIGGERS_DDL);
}

/** Add the local-only retrieval ledger to an already initialized database. */
export function ensureRetrievalLedgerSchema(db: Database): void {
	if (!tableExists(db, "sessions") || !tableExists(db, "memory_items")) return;
	ensureMemoryItemsDeletedAtColumn(db);
	// Contract-v1 cleanup is explicit and bounded by retention/privacy selectors.
	// Remove the earlier global orphan trigger even when every table/index already exists.
	db.exec("DROP TRIGGER IF EXISTS trg_attribution_evidence_delete_orphan");
	if (
		!columnExists(db, "memory_items", "import_key") ||
		!columnExists(db, "memory_items", "origin_device_id")
	) {
		return;
	}
	const placeholders = RETRIEVAL_LEDGER_SCHEMA_OBJECTS.map(() => "?").join(", ");
	const row = db
		.prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN (${placeholders})`)
		.get(...RETRIEVAL_LEDGER_SCHEMA_OBJECTS) as { count?: number } | undefined;
	if (row?.count !== RETRIEVAL_LEDGER_SCHEMA_OBJECTS.length) {
		// Replay the idempotent DDL only after detecting an interrupted migration.
		db.exec(RETRIEVAL_LEDGER_DDL);
	}
	ensureRetrievalExposureDetachUnavailableMemoryTrigger(db);
	ensureRetrievalAttemptColumns(db);
	ensureOutcomeEvidenceColumns(db);
}

function ensureRetrievalExposureDetachUnavailableMemoryTrigger(db: Database): void {
	const sql = db
		.prepare(
			"SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_retrieval_exposures_detach_unavailable_memory'",
		)
		.pluck()
		.get() as string | undefined;
	if (
		sql?.includes("NEW.memory_import_key IS NOT NULL") &&
		sql.includes("NEW.memory_import_key = import_key") &&
		sql.includes("NEW.origin_device_id = origin_device_id") &&
		sql.includes("NEW.memory_rev = rev") &&
		sql.includes("julianday(NEW.memory_updated_at) = julianday(updated_at)")
	) {
		return;
	}
	db.transaction(() => {
		db.exec(`
			DROP TRIGGER IF EXISTS trg_retrieval_exposures_detach_unavailable_memory;
			${RETRIEVAL_EXPOSURE_DETACH_UNAVAILABLE_MEMORY_DDL}
		`);
	}).immediate();
}

function ensureMemoryItemsDeletedAtColumn(db: Database): void {
	if (columnExists(db, "memory_items", "deleted_at")) return;
	try {
		// Existing rows become NULL, preserving active rows while leaving legacy
		// active=0 rows unavailable without inventing a deletion timestamp.
		db.exec("ALTER TABLE memory_items ADD COLUMN deleted_at TEXT");
	} catch (error) {
		const message = error instanceof Error ? error.message.toLowerCase() : "";
		if (
			message.includes("duplicate column name") &&
			columnExists(db, "memory_items", "deleted_at")
		) {
			return;
		}
		throw error;
	}
}

function ensureRetrievalAttemptColumns(db: Database): void {
	for (const [name, definition] of [
		["evaluation_checkout_id", "TEXT"],
		["evaluation_fixture_id", "TEXT"],
		["evaluation_seed", "INTEGER"],
		["retention_finalized_at", "TEXT"],
		["automatic_recall_json", "TEXT"],
		["automatic_recall_key", "TEXT"],
	] as const) {
		const exists = db
			.prepare("SELECT 1 FROM pragma_table_info('retrieval_attempts') WHERE name = ? LIMIT 1")
			.get(name);
		if (exists === undefined) {
			db.exec(`ALTER TABLE retrieval_attempts ADD COLUMN ${name} ${definition}`);
		}
	}
	db.exec(
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_retrieval_attempts_automatic_recall_key ON retrieval_attempts(automatic_recall_key)",
	);
}

function ensureOutcomeEvidenceColumns(db: Database): void {
	if (columnExists(db, "outcome_evidence", "retention_finalized_at")) return;
	try {
		db.exec("ALTER TABLE outcome_evidence ADD COLUMN retention_finalized_at TEXT");
	} catch (error) {
		const message = error instanceof Error ? error.message.toLowerCase() : "";
		if (
			message.includes("duplicate column name") &&
			columnExists(db, "outcome_evidence", "retention_finalized_at")
		) {
			return;
		}
		throw error;
	}
}

function assertBootstrapTablesCreated(db: Database): void {
	const missing = REQUIRED_BOOTSTRAPPED_TABLES.filter((table) => !tableExists(db, table));
	if (missing.length > 0) {
		throw new Error(`Schema bootstrap failed; missing required tables: ${missing.join(", ")}`);
	}
}

function isSafeEmptyDatabase(db: Database): boolean {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS count
			 FROM sqlite_master
			 WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
		)
		.get() as { count?: number } | undefined;
	return (row?.count ?? 0) === 0;
}

function tableExists(db: Database, table: string): boolean {
	const row = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
		.get(table);
	return row !== undefined;
}

function columnExists(db: Database, table: string, column: string): boolean {
	const row = db
		.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ? LIMIT 1")
		.get(table, column);
	return row !== undefined;
}

/** Additive only: old event IDs, payloads and provenance remain untouched. */
export function ensureRawEventCaptureContextSchema(db: Database): void {
	if (isReadonlyDatabase(db) || !tableExists(db, "raw_events")) return;
	const indexExists = db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_events_capture_context'",
		)
		.get();
	if (columnExists(db, "raw_events", "capture_context_json") && indexExists) return;
	db.transaction(() => {
		if (!columnExists(db, "raw_events", "capture_context_json")) {
			db.exec("ALTER TABLE raw_events ADD COLUMN capture_context_json TEXT");
		}
		if (
			["source", "stream_id", "event_seq"].every((column) => columnExists(db, "raw_events", column))
		) {
			db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_events_capture_context
				ON raw_events(source, stream_id, event_seq) WHERE capture_context_json IS NOT NULL`);
		}
	}).immediate();
}

/**
 * Run `bootstrapSchema` on a database only if it's still at the unbootstrapped
 * state (`user_version === 0`). `connect()` now calls this by default for
 * writable handles, but explicit callers may still use it directly. Idempotent:
 * already-initialized databases are left untouched.
 */
export function ensureSchemaBootstrapped(db: Database): void {
	if (!isReadonlyDatabase(db) && canAutoBootstrapSchema(db)) {
		bootstrapSchema(db, { onlyIfEmpty: true });
	}
}

export function canAutoBootstrapSchema(db: Database): boolean {
	return getSchemaVersion(db) === 0 && isSafeEmptyDatabase(db);
}

function isReadonlyDatabase(db: Database): boolean {
	return (db as { readonly?: boolean }).readonly === true;
}
