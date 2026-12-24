/**
 * Drizzle ORM schema for the codemem SQLite database.
 */

import { sql } from "drizzle-orm";
import {
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const sessions = sqliteTable(
	"sessions",
	{
		id: integer("id").primaryKey(),
		started_at: text("started_at").notNull(),
		ended_at: text("ended_at"),
		cwd: text("cwd"),
		project: text("project"),
		git_remote: text("git_remote"),
		git_branch: text("git_branch"),
		user: text("user"),
		tool_version: text("tool_version"),
		metadata_json: text("metadata_json"),
		import_key: text("import_key"),
	},
	(table) => [
		// Keyset paging for newest-first candidate scans (listProjectScopeCandidates).
		index("idx_sessions_started_id").on(table.started_at, table.id),
	],
);

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;

export const replicationScopes = sqliteTable(
	"replication_scopes",
	{
		scope_id: text("scope_id").primaryKey(),
		label: text("label").notNull(),
		kind: text("kind").notNull().default("user"),
		authority_type: text("authority_type").notNull().default("local"),
		coordinator_id: text("coordinator_id"),
		group_id: text("group_id"),
		manifest_issuer_device_id: text("manifest_issuer_device_id"),
		membership_epoch: integer("membership_epoch").notNull().default(0),
		manifest_hash: text("manifest_hash"),
		status: text("status").notNull().default("active"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		index("idx_replication_scopes_status").on(table.status),
		index("idx_replication_scopes_authority_group").on(table.coordinator_id, table.group_id),
	],
);

export type ReplicationScope = typeof replicationScopes.$inferSelect;
export type NewReplicationScope = typeof replicationScopes.$inferInsert;

export const projectScopeMappings = sqliteTable(
	"project_scope_mappings",
	{
		id: integer("id").primaryKey(),
		workspace_identity: text("workspace_identity"),
		project_pattern: text("project_pattern").notNull(),
		scope_id: text("scope_id").notNull(),
		priority: integer("priority").notNull().default(0),
		source: text("source").notNull().default("user"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		index("idx_project_scope_mappings_workspace_priority").on(
			table.workspace_identity,
			table.priority,
		),
		index("idx_project_scope_mappings_pattern_priority").on(table.project_pattern, table.priority),
		index("idx_project_scope_mappings_scope").on(table.scope_id),
	],
);

export type ProjectScopeMapping = typeof projectScopeMappings.$inferSelect;
export type NewProjectScopeMapping = typeof projectScopeMappings.$inferInsert;

export const scopeMemberships = sqliteTable(
	"scope_memberships",
	{
		scope_id: text("scope_id").notNull(),
		device_id: text("device_id").notNull(),
		role: text("role").notNull().default("member"),
		status: text("status").notNull().default("active"),
		membership_epoch: integer("membership_epoch").notNull().default(0),
		coordinator_id: text("coordinator_id"),
		group_id: text("group_id"),
		manifest_issuer_device_id: text("manifest_issuer_device_id"),
		manifest_hash: text("manifest_hash"),
		signed_manifest_json: text("signed_manifest_json"),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.scope_id, table.device_id] }),
		index("idx_scope_memberships_device_status").on(table.device_id, table.status),
		index("idx_scope_memberships_scope_status").on(table.scope_id, table.status),
		index("idx_scope_memberships_authority_group").on(table.coordinator_id, table.group_id),
	],
);

export type ScopeMembership = typeof scopeMemberships.$inferSelect;
export type NewScopeMembership = typeof scopeMemberships.$inferInsert;

export const artifacts = sqliteTable(
	"artifacts",
	{
		id: integer("id").primaryKey(),
		session_id: integer("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		kind: text("kind").notNull(),
		path: text("path"),
		content_text: text("content_text"),
		content_hash: text("content_hash"),
		created_at: text("created_at").notNull(),
		metadata_json: text("metadata_json"),
	},
	(table) => [index("idx_artifacts_session_kind").on(table.session_id, table.kind)],
);

export type Artifact = typeof artifacts.$inferSelect;
export type NewArtifact = typeof artifacts.$inferInsert;

/**
 * The number of a new memory: one above every number in use or removed since schema step 36.
 * SQLite alone would reuse the number of the last memory once that is removed. This is evaluated
 * inside the INSERT, under its write lock, so insert memories through this table only.
 */
const nextMemoryId = sql`(SELECT max(memory_id, coalesce((SELECT max(id) FROM memory_items), 0)) + 1
	FROM memory_highest_removed)`;

export const memoryItems = sqliteTable(
	"memory_items",
	{
		id: integer("id")
			.primaryKey()
			.$defaultFn(() => nextMemoryId),
		session_id: integer("session_id")
			.notNull()
			.references(() => sessions.id, { onDelete: "cascade" }),
		kind: text("kind").notNull(),
		title: text("title").notNull(),
		subtitle: text("subtitle"),
		body_text: text("body_text").notNull(),
		confidence: real("confidence").default(0.5),
		tags_text: text("tags_text").default(""),
		active: integer("active").default(1),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
		metadata_json: text("metadata_json"),
		actor_id: text("actor_id"),
		actor_display_name: text("actor_display_name"),
		visibility: text("visibility"),
		workspace_id: text("workspace_id"),
		workspace_kind: text("workspace_kind"),
		origin_device_id: text("origin_device_id"),
		origin_source: text("origin_source"),
		trust_state: text("trust_state"),
		facts: text("facts"),
		narrative: text("narrative"),
		concepts: text("concepts"),
		files_read: text("files_read"),
		files_modified: text("files_modified"),
		user_prompt_id: integer("user_prompt_id"),
		prompt_number: integer("prompt_number"),
		deleted_at: text("deleted_at"),
		rev: integer("rev").default(0),
		dedup_key: text("dedup_key"),
		import_key: text("import_key"),
		scope_id: text("scope_id"),
		// Denormalized project name. Carries the originating session's project
		// across sync boundaries so cross-device memories surface under their
		// real project identity instead of an inferred placeholder. Backfilled
		// from sessions.project for legacy rows during migration. May be null
		// when the originating session had no project.
		project: text("project"),
	},
	(table) => [
		index("idx_memory_items_active_created").on(table.active, table.created_at),
		index("idx_memory_items_created_id").on(table.created_at, table.id),
		index("idx_memory_items_origin_device_active").on(table.origin_device_id, table.active),
		// The sync pass lists a peer's scopes, and its rows in one scope, from this index alone.
		index("idx_memory_items_origin_active_scope").on(
			table.origin_device_id,
			table.active,
			table.scope_id,
		),
		// The replication backfill finds rows changed since its last pass by index range.
		index("idx_memory_items_updated_at").on(table.updated_at),
		index("idx_memory_items_session").on(table.session_id),
		index("idx_memory_items_project").on(table.project),
		index("idx_memory_items_scope_visibility_created").on(
			table.scope_id,
			table.visibility,
			table.created_at,
		),
		index("idx_memory_items_scope_backfill_pending")
			.on(table.id)
			.where(sql`scope_id IS NULL OR scope_id = ''`),
		// Snapshot pages read a scope in import_key order without sorting it.
		index("idx_memory_items_scope_import_key")
			.on(table.scope_id, table.import_key, table.id)
			.where(sql`import_key IS NOT NULL`),
		index("idx_memory_items_dedup_key_active_created").on(
			table.dedup_key,
			table.active,
			table.created_at,
		),
		uniqueIndex("idx_memory_items_same_session_dedup_unique")
			.on(table.session_id, table.kind, table.visibility, table.workspace_id, table.dedup_key)
			.where(sql`active = 1 AND dedup_key IS NOT NULL`),
	],
);

export type MemoryItem = typeof memoryItems.$inferSelect;
export type NewMemoryItem = typeof memoryItems.$inferInsert;

export const memoryFileRefs = sqliteTable(
	"memory_file_refs",
	{
		memory_id: integer("memory_id")
			.notNull()
			.references(() => memoryItems.id, { onDelete: "cascade" }),
		file_path: text("file_path").notNull(),
		relation: text("relation").notNull(), // 'read' | 'modified'
	},
	(table) => [
		primaryKey({ columns: [table.memory_id, table.file_path, table.relation] }),
		index("idx_memory_file_refs_path").on(table.file_path),
	],
);

export type MemoryFileRef = typeof memoryFileRefs.$inferSelect;
export type NewMemoryFileRef = typeof memoryFileRefs.$inferInsert;

export const memoryConceptRefs = sqliteTable(
	"memory_concept_refs",
	{
		memory_id: integer("memory_id")
			.notNull()
			.references(() => memoryItems.id, { onDelete: "cascade" }),
		concept: text("concept").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.memory_id, table.concept] }),
		index("idx_memory_concept_refs_concept").on(table.concept),
	],
);

export type MemoryConceptRef = typeof memoryConceptRefs.$inferSelect;
export type NewMemoryConceptRef = typeof memoryConceptRefs.$inferInsert;

export const usageEvents = sqliteTable(
	"usage_events",
	{
		id: integer("id").primaryKey(),
		session_id: integer("session_id").references(() => sessions.id, {
			onDelete: "set null",
		}),
		event: text("event").notNull(),
		tokens_read: integer("tokens_read").default(0),
		tokens_written: integer("tokens_written").default(0),
		tokens_saved: integer("tokens_saved").default(0),
		created_at: text("created_at").notNull(),
		metadata_json: text("metadata_json"),
	},
	(table) => [
		index("idx_usage_events_event_created").on(table.event, table.created_at),
		index("idx_usage_events_session").on(table.session_id),
	],
);

export type UsageEvent = typeof usageEvents.$inferSelect;
export type NewUsageEvent = typeof usageEvents.$inferInsert;

export const retrievalAttempts = sqliteTable(
	"retrieval_attempts",
	{
		attempt_id: text("attempt_id").primaryKey(),
		contract_version: integer("contract_version").notNull(),
		surface: text("surface").notNull(),
		trigger: text("trigger").notNull(),
		started_at: text("started_at").notNull(),
		completed_at: text("completed_at"),
		retrieval_status: text("retrieval_status").notNull(),
		delivery_status: text("delivery_status").notNull(),
		candidate_count: integer("candidate_count").notNull(),
		selected_count: integer("selected_count").notNull(),
		persisted_candidate_count: integer("persisted_candidate_count").notNull(),
		recorder_version: text("recorder_version").notNull(),
		session_id: integer("session_id").references(() => sessions.id, { onDelete: "cascade" }),
		source: text("source"),
		stream_id: text("stream_id"),
		source_session_id: text("source_session_id"),
		prompt_number: integer("prompt_number"),
		request_id: text("request_id"),
		raw_event_start_seq: integer("raw_event_start_seq"),
		raw_event_end_seq: integer("raw_event_end_seq"),
		experiment_id: text("experiment_id"),
		experiment_cell_id: text("experiment_cell_id"),
		evaluation_checkout_id: text("evaluation_checkout_id"),
		evaluation_fixture_id: text("evaluation_fixture_id"),
		evaluation_seed: integer("evaluation_seed"),
		latency_ms: integer("latency_ms"),
		project: text("project"),
		scope_id: text("scope_id"),
		mode: text("mode"),
		limit_requested: integer("limit_requested"),
		token_budget: integer("token_budget"),
		output_tokens: integer("output_tokens"),
		working_set_file_count: integer("working_set_file_count"),
		working_set_files_json: text("working_set_files_json"),
		query_hash_sha256: text("query_hash_sha256"),
		query_char_count: integer("query_char_count"),
		query_token_estimate: integer("query_token_estimate"),
		filter_summary_json: text("filter_summary_json"),
		failure_code: text("failure_code"),
		failure_stage: text("failure_stage"),
		trace_version: integer("trace_version"),
		automatic_recall_json: text("automatic_recall_json"),
		automatic_recall_key: text("automatic_recall_key"),
		retention_until: text("retention_until"),
		retention_pinned: integer("retention_pinned").notNull().default(0),
		retention_finalized_at: text("retention_finalized_at"),
	},
	(table) => [
		index("idx_retrieval_attempts_session_started").on(table.session_id, table.started_at),
		uniqueIndex("idx_retrieval_attempts_automatic_recall_key").on(table.automatic_recall_key),
		index("idx_retrieval_attempts_source_stream_started").on(
			table.source,
			table.stream_id,
			table.started_at,
		),
		index("idx_retrieval_attempts_retention").on(table.retention_pinned, table.retention_until),
		index("idx_retrieval_attempts_started").on(table.started_at, table.attempt_id),
		index("idx_retrieval_attempts_surface_started").on(table.surface, table.started_at),
		uniqueIndex("idx_retrieval_attempts_request_identity")
			.on(table.source, table.surface, table.request_id)
			.where(sql`request_id IS NOT NULL`),
		index("idx_retrieval_attempts_experiment_cell").on(
			table.experiment_id,
			table.experiment_cell_id,
		),
	],
);

export type RetrievalAttempt = typeof retrievalAttempts.$inferSelect;
export type NewRetrievalAttempt = typeof retrievalAttempts.$inferInsert;

export const retrievalExposures = sqliteTable(
	"retrieval_exposures",
	{
		exposure_id: integer("exposure_id").primaryKey({ autoIncrement: true }),
		attempt_id: text("attempt_id")
			.notNull()
			.references(() => retrievalAttempts.attempt_id, { onDelete: "cascade" }),
		memory_id: integer("memory_id").references(() => memoryItems.id, { onDelete: "set null" }),
		memory_import_key: text("memory_import_key"),
		origin_device_id: text("origin_device_id"),
		rank: integer("rank").notNull(),
		disposition: text("disposition").notNull(),
		section: text("section"),
		handoff_status: text("handoff_status").notNull(),
		memory_rev: integer("memory_rev"),
		memory_updated_at: text("memory_updated_at"),
		memory_scope_id: text("memory_scope_id"),
		memory_kind: text("memory_kind"),
		memory_active: integer("memory_active"),
		memory_deleted_at: text("memory_deleted_at"),
		score_summary_json: text("score_summary_json"),
		reason_codes_json: text("reason_codes_json"),
	},
	(table) => [
		uniqueIndex("idx_retrieval_exposures_attempt_rank").on(table.attempt_id, table.rank),
		index("idx_retrieval_exposures_memory").on(table.memory_id),
		// Non-selected retention reads only these rows.
		index("idx_retrieval_exposures_not_selected")
			.on(table.attempt_id)
			.where(sql`${table.disposition} <> 'selected'`),
	],
);

export type RetrievalExposure = typeof retrievalExposures.$inferSelect;
export type NewRetrievalExposure = typeof retrievalExposures.$inferInsert;

export const outcomeEvidence = sqliteTable(
	"outcome_evidence",
	{
		evidence_id: text("evidence_id").primaryKey(),
		contract_version: integer("contract_version").notNull(),
		dimension: text("dimension").notNull(),
		evidence_type: text("evidence_type").notNull(),
		source_class: text("source_class").notNull(),
		observed_at: text("observed_at").notNull(),
		producer: text("producer").notNull(),
		producer_version: text("producer_version").notNull(),
		status: text("status").notNull(),
		value_type: text("value_type"),
		value_integer: integer("value_integer"),
		value_real: real("value_real"),
		value_unit: text("value_unit"),
		session_id: integer("session_id").references(() => sessions.id, { onDelete: "cascade" }),
		source: text("source"),
		stream_id: text("stream_id"),
		source_session_id: text("source_session_id"),
		prompt_number: integer("prompt_number"),
		raw_event_start_seq: integer("raw_event_start_seq"),
		raw_event_end_seq: integer("raw_event_end_seq"),
		experiment_id: text("experiment_id"),
		experiment_cell_id: text("experiment_cell_id"),
		window_start_at: text("window_start_at"),
		window_end_at: text("window_end_at"),
		references_json: text("references_json"),
		retention_until: text("retention_until"),
		retention_pinned: integer("retention_pinned").notNull().default(0),
		retention_finalized_at: text("retention_finalized_at"),
	},
	(table) => [
		index("idx_outcome_evidence_observed_id").on(table.observed_at, table.evidence_id),
		index("idx_outcome_evidence_session_observed").on(table.session_id, table.observed_at),
		index("idx_outcome_evidence_source_stream_observed").on(
			table.source,
			table.stream_id,
			table.observed_at,
		),
		index("idx_outcome_evidence_type_observed").on(table.evidence_type, table.observed_at),
		index("idx_outcome_evidence_retention").on(table.retention_pinned, table.retention_until),
	],
);

export type OutcomeEvidence = typeof outcomeEvidence.$inferSelect;
export type NewOutcomeEvidence = typeof outcomeEvidence.$inferInsert;

export const attributionAssessments = sqliteTable(
	"attribution_assessments",
	{
		assessment_id: text("assessment_id").primaryKey(),
		contract_version: integer("contract_version").notNull(),
		subject_type: text("subject_type").notNull(),
		attempt_id: text("attempt_id")
			.notNull()
			.references(() => retrievalAttempts.attempt_id, { onDelete: "cascade" }),
		exposure_id: integer("exposure_id").references(() => retrievalExposures.exposure_id, {
			onDelete: "cascade",
		}),
		dimension: text("dimension").notNull(),
		impact_label: text("impact_label").notNull(),
		basis: text("basis").notNull(),
		confidence_level: text("confidence_level").notNull(),
		method: text("method").notNull(),
		method_version: text("method_version").notNull(),
		created_at: text("created_at").notNull(),
		claim_type: text("claim_type").notNull().default("observational"),
	},
	(table) => [
		index("idx_attribution_assessments_attempt_created").on(table.attempt_id, table.created_at),
		index("idx_attribution_assessments_label_created").on(table.impact_label, table.created_at),
		index("idx_attribution_assessments_exposure").on(table.exposure_id),
	],
);

export type AttributionAssessment = typeof attributionAssessments.$inferSelect;
export type NewAttributionAssessment = typeof attributionAssessments.$inferInsert;

export const attributionAssessmentEvidence = sqliteTable(
	"attribution_assessment_evidence",
	{
		assessment_id: text("assessment_id")
			.notNull()
			.references(() => attributionAssessments.assessment_id, { onDelete: "cascade" }),
		evidence_id: text("evidence_id")
			.notNull()
			.references(() => outcomeEvidence.evidence_id, { onDelete: "cascade" }),
	},
	(table) => [
		primaryKey({ columns: [table.assessment_id, table.evidence_id] }),
		index("idx_attribution_assessment_evidence_evidence").on(
			table.evidence_id,
			table.assessment_id,
		),
	],
);

export type AttributionAssessmentEvidence = typeof attributionAssessmentEvidence.$inferSelect;
export type NewAttributionAssessmentEvidence = typeof attributionAssessmentEvidence.$inferInsert;

export const maintenanceJobs = sqliteTable(
	"maintenance_jobs",
	{
		kind: text("kind").primaryKey(),
		title: text("title").notNull(),
		status: text("status").notNull(),
		message: text("message"),
		progress_current: integer("progress_current").notNull().default(0),
		progress_total: integer("progress_total"),
		progress_unit: text("progress_unit").notNull().default("items"),
		metadata_json: text("metadata_json"),
		started_at: text("started_at"),
		updated_at: text("updated_at").notNull(),
		finished_at: text("finished_at"),
		error: text("error"),
	},
	(table) => [index("idx_maintenance_jobs_status_updated").on(table.status, table.updated_at)],
);

export type MaintenanceJob = typeof maintenanceJobs.$inferSelect;
export type NewMaintenanceJob = typeof maintenanceJobs.$inferInsert;

export const rawEvents = sqliteTable(
	"raw_events",
	{
		id: integer("id").primaryKey(),
		source: text("source").notNull().default("opencode"),
		stream_id: text("stream_id").notNull().default(""),
		opencode_session_id: text("opencode_session_id").notNull(),
		event_id: text("event_id"),
		event_seq: integer("event_seq").notNull(),
		event_type: text("event_type").notNull(),
		ts_wall_ms: integer("ts_wall_ms"),
		ts_mono_ms: real("ts_mono_ms"),
		payload_json: text("payload_json").notNull(),
		capture_context_json: text("capture_context_json"),
		created_at: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("idx_raw_events_source_stream_seq").on(
			table.source,
			table.stream_id,
			table.event_seq,
		),
		uniqueIndex("idx_raw_events_source_stream_event_id").on(
			table.source,
			table.stream_id,
			table.event_id,
		),
		index("idx_raw_events_session_seq").on(table.opencode_session_id, table.event_seq),
		index("idx_raw_events_created").on(table.created_at),
		index("idx_raw_events_capture_context")
			.on(table.source, table.stream_id, table.event_seq)
			.where(sql`${table.capture_context_json} IS NOT NULL`),
	],
);

export type RawEvent = typeof rawEvents.$inferSelect;
export type NewRawEvent = typeof rawEvents.$inferInsert;

export const rawEventSessions = sqliteTable(
	"raw_event_sessions",
	{
		source: text("source").notNull().default("opencode"),
		stream_id: text("stream_id").notNull().default(""),
		opencode_session_id: text("opencode_session_id").notNull(),
		cwd: text("cwd"),
		project: text("project"),
		started_at: text("started_at"),
		last_seen_ts_wall_ms: integer("last_seen_ts_wall_ms"),
		last_received_event_seq: integer("last_received_event_seq").notNull().default(-1),
		last_flushed_event_seq: integer("last_flushed_event_seq").notNull().default(-1),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.source, table.stream_id] }),
		index("idx_raw_event_sessions_pending_updated")
			.on(table.updated_at)
			.where(sql`${table.last_received_event_seq} > ${table.last_flushed_event_seq}`),
	],
);

export type RawEventSession = typeof rawEventSessions.$inferSelect;
export type NewRawEventSession = typeof rawEventSessions.$inferInsert;

export const piImportState = sqliteTable("pi_import_state", {
	file_path: text("file_path").primaryKey(),
	size_bytes: integer("size_bytes").notNull(),
	mtime_ms: real("mtime_ms").notNull(),
	updated_at: text("updated_at").notNull(),
});

export type PiImportStateRow = typeof piImportState.$inferSelect;
export type NewPiImportStateRow = typeof piImportState.$inferInsert;

export const opencodeSessions = sqliteTable(
	"opencode_sessions",
	{
		source: text("source").notNull().default("opencode"),
		stream_id: text("stream_id").notNull().default(""),
		opencode_session_id: text("opencode_session_id").notNull(),
		session_id: integer("session_id").references(() => sessions.id, {
			onDelete: "cascade",
		}),
		created_at: text("created_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.source, table.stream_id] }),
		index("idx_opencode_sessions_session").on(table.session_id),
	],
);

export type OpencodeSession = typeof opencodeSessions.$inferSelect;
export type NewOpencodeSession = typeof opencodeSessions.$inferInsert;

export const rawEventFlushBatches = sqliteTable(
	"raw_event_flush_batches",
	{
		id: integer("id").primaryKey(),
		source: text("source").notNull().default("opencode"),
		stream_id: text("stream_id").notNull().default(""),
		opencode_session_id: text("opencode_session_id").notNull(),
		start_event_seq: integer("start_event_seq").notNull(),
		end_event_seq: integer("end_event_seq").notNull(),
		extractor_version: text("extractor_version").notNull(),
		status: text("status").notNull(),
		error_message: text("error_message"),
		error_type: text("error_type"),
		observer_provider: text("observer_provider"),
		observer_model: text("observer_model"),
		observer_runtime: text("observer_runtime"),
		observer_auth_source: text("observer_auth_source"),
		observer_auth_type: text("observer_auth_type"),
		observer_error_code: text("observer_error_code"),
		observer_error_message: text("observer_error_message"),
		attempt_count: integer("attempt_count").notNull().default(0),
		claim_generation: integer("claim_generation").notNull().default(0),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		uniqueIndex("idx_flush_batches_source_stream_seq_ver").on(
			table.source,
			table.stream_id,
			table.start_event_seq,
			table.end_event_seq,
			table.extractor_version,
		),
		index("idx_flush_batches_session_created").on(table.opencode_session_id, table.created_at),
		index("idx_flush_batches_status_updated").on(table.status, table.updated_at),
		index("idx_flush_batches_observer_status_updated")
			.on(table.status, table.updated_at)
			.where(sql`${table.observer_provider} IS NOT NULL`),
		index("idx_flush_batches_capture_status_updated")
			.on(table.status, table.updated_at)
			.where(sql`${table.observer_provider} IS NULL`),
		// The sweeper's history recovery reads these two sets on every tick. Each index holds
		// only its set, so a tick does not read every failed batch or the whole table.
		index("idx_flush_batches_auth_missing")
			.on(table.source, table.stream_id, table.created_at)
			.where(
				sql`${table.observer_error_code} = 'auth_missing' AND ${table.status} IN ('failed', 'gave_up')`,
			),
		index("idx_flush_batches_recovery_attempts")
			.on(table.updated_at, table.attempt_count)
			.where(
				sql`${table.extractor_version} = 'raw_events_auth_recovery_v1' AND ${table.attempt_count} > 0`,
			),
	],
);

export type RawEventFlushBatch = typeof rawEventFlushBatches.$inferSelect;
export type NewRawEventFlushBatch = typeof rawEventFlushBatches.$inferInsert;

export const userPrompts = sqliteTable(
	"user_prompts",
	{
		id: integer("id").primaryKey(),
		session_id: integer("session_id").references(() => sessions.id, {
			onDelete: "cascade",
		}),
		project: text("project"),
		prompt_text: text("prompt_text").notNull(),
		prompt_number: integer("prompt_number"),
		created_at: text("created_at").notNull(),
		created_at_epoch: integer("created_at_epoch").notNull(),
		metadata_json: text("metadata_json"),
		import_key: text("import_key"),
	},
	(table) => [
		index("idx_user_prompts_session").on(table.session_id),
		index("idx_user_prompts_project").on(table.project),
		index("idx_user_prompts_epoch").on(table.created_at_epoch),
	],
);

export type UserPrompt = typeof userPrompts.$inferSelect;
export type NewUserPrompt = typeof userPrompts.$inferInsert;

export const sessionSummaries = sqliteTable(
	"session_summaries",
	{
		id: integer("id").primaryKey(),
		session_id: integer("session_id").references(() => sessions.id, {
			onDelete: "cascade",
		}),
		project: text("project"),
		request: text("request"),
		investigated: text("investigated"),
		learned: text("learned"),
		completed: text("completed"),
		next_steps: text("next_steps"),
		notes: text("notes"),
		files_read: text("files_read"),
		files_edited: text("files_edited"),
		prompt_number: integer("prompt_number"),
		created_at: text("created_at").notNull(),
		created_at_epoch: integer("created_at_epoch").notNull(),
		metadata_json: text("metadata_json"),
		import_key: text("import_key"),
	},
	(table) => [
		index("idx_session_summaries_session").on(table.session_id),
		index("idx_session_summaries_project").on(table.project),
		index("idx_session_summaries_epoch").on(table.created_at_epoch),
	],
);

export type SessionSummary = typeof sessionSummaries.$inferSelect;
export type NewSessionSummary = typeof sessionSummaries.$inferInsert;

export const replicationOps = sqliteTable(
	"replication_ops",
	{
		op_id: text("op_id").primaryKey(),
		entity_type: text("entity_type").notNull(),
		entity_id: text("entity_id").notNull(),
		op_type: text("op_type").notNull(),
		payload_json: text("payload_json"),
		clock_rev: integer("clock_rev").notNull(),
		clock_updated_at: text("clock_updated_at").notNull(),
		clock_device_id: text("clock_device_id").notNull(),
		device_id: text("device_id").notNull(),
		created_at: text("created_at").notNull(),
		scope_id: text("scope_id"),
	},
	(table) => [
		index("idx_replication_ops_created").on(table.created_at, table.op_id),
		index("idx_replication_ops_entity").on(table.entity_type, table.entity_id),
		// The author columns let a read of one device's own ops in a scope skip other devices'
		// ops from the index instead of fetching each op's row.
		index("idx_replication_ops_scope_created").on(
			table.scope_id,
			table.created_at,
			table.op_id,
			table.device_id,
			table.clock_device_id,
		),
	],
);

export type ReplicationOp = typeof replicationOps.$inferSelect;
export type NewReplicationOp = typeof replicationOps.$inferInsert;

export const replicationCursors = sqliteTable("replication_cursors", {
	peer_device_id: text("peer_device_id").primaryKey(),
	last_applied_cursor: text("last_applied_cursor"),
	last_acked_cursor: text("last_acked_cursor"),
	updated_at: text("updated_at").notNull(),
});

export type ReplicationCursor = typeof replicationCursors.$inferSelect;
export type NewReplicationCursor = typeof replicationCursors.$inferInsert;

export const replicationCursorsV2 = sqliteTable(
	"replication_cursors_v2",
	{
		peer_device_id: text("peer_device_id").notNull(),
		scope_id: text("scope_id").notNull(),
		last_applied_cursor: text("last_applied_cursor"),
		last_acked_cursor: text("last_acked_cursor"),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.peer_device_id, table.scope_id] }),
		index("idx_replication_cursors_v2_scope").on(table.scope_id),
	],
);

export type ReplicationCursorV2 = typeof replicationCursorsV2.$inferSelect;
export type NewReplicationCursorV2 = typeof replicationCursorsV2.$inferInsert;

export const syncPeers = sqliteTable("sync_peers", {
	peer_device_id: text("peer_device_id").primaryKey(),
	name: text("name"),
	pinned_fingerprint: text("pinned_fingerprint"),
	public_key: text("public_key"),
	addresses_json: text("addresses_json"),
	manual_addresses_json: text("manual_addresses_json"),
	explicit_pairing_fingerprint: text("explicit_pairing_fingerprint"),
	explicit_pairing_saved_at: text("explicit_pairing_saved_at"),
	last_success_address: text("last_success_address"),
	claimed_local_actor: integer("claimed_local_actor").notNull().default(0),
	actor_id: text("actor_id"),
	projects_include_json: text("projects_include_json"),
	projects_exclude_json: text("projects_exclude_json"),
	created_at: text("created_at").notNull(),
	last_seen_at: text("last_seen_at"),
	last_sync_at: text("last_sync_at"),
	last_error: text("last_error"),
	runtime_version: text("runtime_version"),
	runtime_version_observed_at: text("runtime_version_observed_at"),
	sync_features_json: text("sync_features_json"),
	sync_features_observed_at: text("sync_features_observed_at"),
	relay_retry_after: text("relay_retry_after"),
	relay_rejections: integer("relay_rejections").notNull().default(0),
	highest_observed_direct_signature_version: integer("highest_observed_direct_signature_version"),
	discovered_via_coordinator_id: text("discovered_via_coordinator_id"),
	discovered_via_group_id: text("discovered_via_group_id"),
	trust_provenance: text("trust_provenance"),
	pending_bootstrap_grant_id: text("pending_bootstrap_grant_id"),
});

export type SyncPeer = typeof syncPeers.$inferSelect;
export type NewSyncPeer = typeof syncPeers.$inferInsert;

// No foreign key: these restrictions survive deletion of the pairing.
export const peerProjectFilterRetention = sqliteTable("peer_project_filter_retention", {
	peer_device_id: text("peer_device_id").primaryKey(),
	projects_include_json: text("projects_include_json"),
	projects_exclude_json: text("projects_exclude_json"),
});

export const syncPeerSignatureState = sqliteTable("sync_peer_signature_state", {
	peer_device_id: text("peer_device_id").primaryKey(),
	highest_observed_direct_signature_version: integer(
		"highest_observed_direct_signature_version",
	).notNull(),
});

export type SyncPeerSignatureState = typeof syncPeerSignatureState.$inferSelect;
export type NewSyncPeerSignatureState = typeof syncPeerSignatureState.$inferInsert;

export const syncNonces = sqliteTable("sync_nonces", {
	nonce: text("nonce").primaryKey(),
	device_id: text("device_id").notNull(),
	created_at: text("created_at").notNull(),
});

export type SyncNonce = typeof syncNonces.$inferSelect;
export type NewSyncNonce = typeof syncNonces.$inferInsert;

export const syncDevice = sqliteTable("sync_device", {
	device_id: text("device_id").primaryKey(),
	public_key: text("public_key").notNull(),
	fingerprint: text("fingerprint").notNull(),
	created_at: text("created_at").notNull(),
});

export type SyncDevice = typeof syncDevice.$inferSelect;
export type NewSyncDevice = typeof syncDevice.$inferInsert;

export const syncAttempts = sqliteTable(
	"sync_attempts",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		peer_device_id: text("peer_device_id").notNull(),
		started_at: text("started_at").notNull(),
		finished_at: text("finished_at"),
		ok: integer("ok").notNull(),
		ops_in: integer("ops_in").notNull(),
		ops_out: integer("ops_out").notNull(),
		error: text("error"),
		local_sync_capability: text("local_sync_capability"),
		peer_sync_capability: text("peer_sync_capability"),
		negotiated_sync_capability: text("negotiated_sync_capability"),
		failure_category: text("failure_category"),
		transport: text("transport"),
	},
	(table) => [
		index("idx_sync_attempts_peer_started").on(table.peer_device_id, table.started_at),
		// Sync attempt retention finds each peer's latest attempt of every kind by index seeks.
		index("idx_sync_attempts_peer_kind_started").on(
			table.peer_device_id,
			table.ok,
			table.failure_category,
			table.started_at,
		),
		index("idx_sync_attempts_occurred").on(
			sql`CASE WHEN ${table.finished_at} IS NULL THEN ${table.started_at} ELSE ${table.finished_at} END`,
			table.id,
		),
		index("idx_sync_attempts_error_occurred")
			.on(
				sql`CASE WHEN ${table.finished_at} IS NULL THEN ${table.started_at} ELSE ${table.finished_at} END`,
				table.id,
			)
			.where(sql`${table.ok} = 0`),
		index("idx_sync_attempts_success_occurred")
			.on(
				sql`CASE WHEN ${table.finished_at} IS NULL THEN ${table.started_at} ELSE ${table.finished_at} END`,
				table.id,
			)
			.where(sql`${table.ok} <> 0`),
	],
);

export type SyncAttempt = typeof syncAttempts.$inferSelect;
export type NewSyncAttempt = typeof syncAttempts.$inferInsert;

export const syncScopeRejections = sqliteTable(
	"sync_scope_rejections",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		peer_device_id: text("peer_device_id"),
		op_id: text("op_id").notNull(),
		entity_type: text("entity_type").notNull(),
		entity_id: text("entity_id").notNull(),
		scope_id: text("scope_id"),
		reason: text("reason").notNull(),
		created_at: text("created_at").notNull(),
	},
	(table) => [
		index("idx_sync_scope_rejections_peer_created").on(table.peer_device_id, table.created_at),
		index("idx_sync_scope_rejections_scope_created").on(table.scope_id, table.created_at),
	],
);

export type SyncScopeRejection = typeof syncScopeRejections.$inferSelect;
export type NewSyncScopeRejection = typeof syncScopeRejections.$inferInsert;

export const syncDaemonState = sqliteTable("sync_daemon_state", {
	id: integer("id").primaryKey(),
	last_error: text("last_error"),
	last_traceback: text("last_traceback"),
	last_error_at: text("last_error_at"),
	last_ok_at: text("last_ok_at"),
	phase: text("phase"),
});

export type SyncDaemonState = typeof syncDaemonState.$inferSelect;
export type NewSyncDaemonState = typeof syncDaemonState.$inferInsert;

export const syncResetState = sqliteTable("sync_reset_state", {
	id: integer("id").primaryKey(),
	generation: integer("generation").notNull(),
	snapshot_id: text("snapshot_id").notNull(),
	baseline_cursor: text("baseline_cursor"),
	retained_floor_cursor: text("retained_floor_cursor"),
	updated_at: text("updated_at").notNull(),
});

export type SyncResetState = typeof syncResetState.$inferSelect;
export type NewSyncResetState = typeof syncResetState.$inferInsert;

export const syncResetStateV2 = sqliteTable("sync_reset_state_v2", {
	scope_id: text("scope_id").primaryKey(),
	generation: integer("generation").notNull(),
	snapshot_id: text("snapshot_id").notNull(),
	baseline_cursor: text("baseline_cursor"),
	retained_floor_cursor: text("retained_floor_cursor"),
	updated_at: text("updated_at").notNull(),
});

export type SyncResetStateV2 = typeof syncResetStateV2.$inferSelect;
export type NewSyncResetStateV2 = typeof syncResetStateV2.$inferInsert;

export const syncRetentionState = sqliteTable("sync_retention_state", {
	id: integer("id").primaryKey(),
	last_run_at: text("last_run_at"),
	last_duration_ms: integer("last_duration_ms"),
	last_deleted_ops: integer("last_deleted_ops").notNull().default(0),
	last_estimated_bytes_before: integer("last_estimated_bytes_before"),
	last_estimated_bytes_after: integer("last_estimated_bytes_after"),
	retained_floor_cursor: text("retained_floor_cursor"),
	last_error: text("last_error"),
	last_error_at: text("last_error_at"),
});

export type SyncRetentionState = typeof syncRetentionState.$inferSelect;
export type NewSyncRetentionState = typeof syncRetentionState.$inferInsert;

export const syncRetentionStateV2 = sqliteTable("sync_retention_state_v2", {
	scope_id: text("scope_id").primaryKey(),
	last_run_at: text("last_run_at"),
	last_duration_ms: integer("last_duration_ms"),
	last_deleted_ops: integer("last_deleted_ops").notNull().default(0),
	last_estimated_bytes_before: integer("last_estimated_bytes_before"),
	last_estimated_bytes_after: integer("last_estimated_bytes_after"),
	retained_floor_cursor: text("retained_floor_cursor"),
	last_error: text("last_error"),
	last_error_at: text("last_error_at"),
});

export type SyncRetentionStateV2 = typeof syncRetentionStateV2.$inferSelect;
export type NewSyncRetentionStateV2 = typeof syncRetentionStateV2.$inferInsert;

export const rawEventIngestSamples = sqliteTable("raw_event_ingest_samples", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	created_at: text("created_at").notNull(),
	inserted_events: integer("inserted_events").notNull().default(0),
	skipped_invalid: integer("skipped_invalid").notNull().default(0),
	skipped_duplicate: integer("skipped_duplicate").notNull().default(0),
	skipped_conflict: integer("skipped_conflict").notNull().default(0),
});

export type RawEventIngestSample = typeof rawEventIngestSamples.$inferSelect;
export type NewRawEventIngestSample = typeof rawEventIngestSamples.$inferInsert;

export const rawEventIngestStats = sqliteTable("raw_event_ingest_stats", {
	id: integer("id").primaryKey(),
	inserted_events: integer("inserted_events").notNull().default(0),
	skipped_events: integer("skipped_events").notNull().default(0),
	skipped_invalid: integer("skipped_invalid").notNull().default(0),
	skipped_duplicate: integer("skipped_duplicate").notNull().default(0),
	skipped_conflict: integer("skipped_conflict").notNull().default(0),
	updated_at: text("updated_at").notNull(),
});

export type RawEventIngestStat = typeof rawEventIngestStats.$inferSelect;
export type NewRawEventIngestStat = typeof rawEventIngestStats.$inferInsert;

export const coordinatorGroupPreferences = sqliteTable(
	"coordinator_group_preferences",
	{
		coordinator_id: text("coordinator_id").notNull(),
		group_id: text("group_id").notNull(),
		projects_include_json: text("projects_include_json"),
		projects_exclude_json: text("projects_exclude_json"),
		auto_seed_scope: integer("auto_seed_scope").notNull().default(1),
		default_space_scope_id: text("default_space_scope_id"),
		// Retained for older readers. Join approval no longer uses this preference.
		auto_grant_default_space_on_join: integer("auto_grant_default_space_on_join")
			.notNull()
			.default(0),
		updated_at: text("updated_at").notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.coordinator_id, table.group_id] }),
	}),
);

export type CoordinatorGroupPreferences = typeof coordinatorGroupPreferences.$inferSelect;
export type NewCoordinatorGroupPreferences = typeof coordinatorGroupPreferences.$inferInsert;

export const actors = sqliteTable(
	"actors",
	{
		actor_id: text("actor_id").primaryKey(),
		display_name: text("display_name").notNull(),
		is_local: integer("is_local").notNull().default(0),
		status: text("status").notNull().default("active"),
		merged_into_actor_id: text("merged_into_actor_id"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => ({
		isLocalIdx: index("idx_actors_is_local").on(table.is_local),
		statusIdx: index("idx_actors_status").on(table.status),
	}),
);

export type Actor = typeof actors.$inferSelect;
export type NewActor = typeof actors.$inferInsert;

export const recipientPolicyReviewResolutions = sqliteTable(
	"recipient_policy_review_resolutions",
	{
		review_item_id: text("review_item_id").notNull(),
		source_fingerprint: text("source_fingerprint").notNull(),
		decision: text("decision").notNull(),
		decision_input_json: text("decision_input_json").notNull(),
		preview_json: text("preview_json").notNull(),
		decided_by_identity_id: text("decided_by_identity_id").notNull(),
		decided_by_device_id: text("decided_by_device_id").notNull(),
		resolved_at: text("resolved_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.review_item_id, table.source_fingerprint] })],
);

export type RecipientPolicyReviewResolution = typeof recipientPolicyReviewResolutions.$inferSelect;
export type NewRecipientPolicyReviewResolution =
	typeof recipientPolicyReviewResolutions.$inferInsert;

export const coordinatorEnrollmentReconciliationIssues = sqliteTable(
	"coordinator_enrollment_reconciliation_issues",
	{
		coordinator_id: text("coordinator_id").notNull(),
		group_id: text("group_id").notNull(),
		kind: text("kind").notNull(),
		reference_id: text("reference_id").notNull(),
		code: text("code").notNull(),
		status: text("status").notNull().default("open"),
		first_seen_at: text("first_seen_at").notNull(),
		last_seen_at: text("last_seen_at").notNull(),
		resolved_at: text("resolved_at"),
		occurrence_count: integer("occurrence_count").notNull().default(1),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.coordinator_id, table.group_id, table.kind, table.reference_id, table.code],
		}),
		index("idx_coordinator_enrollment_issues_boundary_status").on(
			table.coordinator_id,
			table.group_id,
			table.status,
		),
		index("idx_coordinator_enrollment_issues_status_recent").on(
			table.status,
			table.last_seen_at,
			table.resolved_at,
		),
	],
);

export type CoordinatorEnrollmentReconciliationIssue =
	typeof coordinatorEnrollmentReconciliationIssues.$inferSelect;
export type NewCoordinatorEnrollmentReconciliationIssue =
	typeof coordinatorEnrollmentReconciliationIssues.$inferInsert;

export const policyTeams = sqliteTable("policy_teams", {
	team_id: text("team_id").primaryKey(),
	display_name: text("display_name").notNull(),
	status: text("status").notNull(),
	device_eligibility_mode: text("device_eligibility_mode").notNull().default("person_all_devices"),
	provenance: text("provenance").notNull(),
	revision: text("revision").notNull(),
	migration_state: text("migration_state").notNull(),
	source_fingerprint: text("source_fingerprint"),
	idempotency_key: text("idempotency_key").notNull().unique(),
	created_at: text("created_at").notNull(),
	updated_at: text("updated_at").notNull(),
});

export type PolicyTeam = typeof policyTeams.$inferSelect;
export type NewPolicyTeam = typeof policyTeams.$inferInsert;

export const policyTeamMemberships = sqliteTable(
	"policy_team_memberships",
	{
		team_id: text("team_id").notNull(),
		identity_id: text("identity_id").notNull(),
		role: text("role").notNull(),
		status: text("status").notNull(),
		provenance: text("provenance").notNull(),
		revision: text("revision").notNull(),
		migration_state: text("migration_state").notNull(),
		source_fingerprint: text("source_fingerprint"),
		idempotency_key: text("idempotency_key").notNull().unique(),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.team_id, table.identity_id] }),
		identityStatusIdx: index("idx_policy_team_memberships_identity_status").on(
			table.identity_id,
			table.status,
		),
	}),
);

export type PolicyTeamMembership = typeof policyTeamMemberships.$inferSelect;
export type NewPolicyTeamMembership = typeof policyTeamMemberships.$inferInsert;

export const policyTeamDeviceDecisions = sqliteTable(
	"policy_team_device_decisions",
	{
		team_id: text("team_id")
			.notNull()
			.references(() => policyTeams.team_id, { onDelete: "cascade" }),
		device_id: text("device_id").notNull(),
		decision: text("decision").notNull(),
		assignment_version: integer("assignment_version").notNull().default(0),
		provenance: text("provenance").notNull(),
		revision: text("revision").notNull(),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.team_id, table.device_id] }),
		index("idx_policy_team_device_decisions_device").on(table.device_id),
	],
);

/**
 * People removed from one Team, as each coordinator group records them. A
 * removal is permanent for that identity: rows are only added, and setups and
 * invitations never restore a removed membership. A row applies only to a Team
 * that its coordinator group set up.
 */
export const policyTeamMemberRemovals = sqliteTable(
	"policy_team_member_removals",
	{
		team_id: text("team_id").notNull(),
		identity_id: text("identity_id").notNull(),
		coordinator_id: text("coordinator_id").notNull(),
		group_id: text("group_id").notNull(),
		removal_seq: integer("removal_seq").notNull(),
		removed_at: text("removed_at").notNull(),
		removed_by_device_id: text("removed_by_device_id"),
		recorded_at: text("recorded_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.coordinator_id, table.group_id, table.team_id, table.identity_id],
		}),
	],
);

/**
 * Evidence of a Team's coordinator group: the group an admin device created it
 * for, the group its coordinator bound it to, or a coordinator report that
 * several groups invited people to it. Disagreeing evidence is a conflict, and
 * no new removal applies to that Team until it is resolved.
 */
export const policyTeamCoordinatorLinks = sqliteTable(
	"policy_team_coordinator_links",
	{
		team_id: text("team_id").notNull(),
		coordinator_id: text("coordinator_id").notNull(),
		group_id: text("group_id").notNull(),
		source: text("source").notNull(),
		recorded_at: text("recorded_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.team_id, table.coordinator_id, table.group_id] })],
);

/**
 * Team member removals this machine enforced: applied while the removal's
 * group was the Team's group. An enforced removal keeps applying when the
 * Team's group later becomes a conflict.
 */
export const policyTeamMemberRemovalEnforcements = sqliteTable(
	"policy_team_member_removal_enforcements",
	{
		team_id: text("team_id").notNull(),
		identity_id: text("identity_id").notNull(),
		enforced_at: text("enforced_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.team_id, table.identity_id] })],
);

/**
 * Devices a Team recovery left out, each with the key it was removed or
 * blocked under. Rows are only added, and nothing that rewrites or deletes a
 * device decision touches them.
 */
export const policyTeamRecoveryExclusions = sqliteTable(
	"policy_team_recovery_exclusions",
	{
		team_id: text("team_id").notNull(),
		device_id: text("device_id").notNull(),
		key_fingerprint: text("key_fingerprint").notNull(),
		reason: text("reason").notNull(),
		excluded_at: text("excluded_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.team_id, table.device_id] })],
);

/**
 * Teams whose last recovery has not been verified against the coordinator,
 * each with the recovery that placed the hold.
 */
export const policyTeamRecoveryHolds = sqliteTable("policy_team_recovery_holds", {
	team_id: text("team_id").primaryKey().notNull(),
	recovery_id: text("recovery_id").notNull(),
	reason: text("reason").notNull(),
	held_at: text("held_at").notNull(),
});

/**
 * Projects the Team's last recovery did not share with it again, each with the
 * recovery that skipped it.
 */
export const policyTeamRecoverySkippedProjects = sqliteTable(
	"policy_team_recovery_skipped_projects",
	{
		team_id: text("team_id").notNull(),
		project_identity: text("project_identity").notNull(),
		recovery_id: text("recovery_id").notNull(),
		reason: text("reason").notNull(),
		skipped_at: text("skipped_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.team_id, table.project_identity] })],
);

export type PolicyTeamDeviceDecisionRow = typeof policyTeamDeviceDecisions.$inferSelect;
export type NewPolicyTeamDeviceDecisionRow = typeof policyTeamDeviceDecisions.$inferInsert;

export const identityDevices = sqliteTable(
	"identity_devices",
	{
		device_id: text("device_id").primaryKey(),
		identity_id: text("identity_id").notNull(),
		display_name: text("display_name").notNull(),
		status: text("status").notNull(),
		provenance: text("provenance").notNull(),
		revision: text("revision").notNull(),
		migration_state: text("migration_state").notNull(),
		assignment_version: integer("assignment_version").notNull().default(0),
		source_fingerprint: text("source_fingerprint"),
		idempotency_key: text("idempotency_key").notNull().unique(),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => ({
		identityStatusIdx: index("idx_identity_devices_identity_status").on(
			table.identity_id,
			table.status,
		),
	}),
);

export type IdentityDevice = typeof identityDevices.$inferSelect;
export type NewIdentityDevice = typeof identityDevices.$inferInsert;

export const deviceIdentityBindingCommits = sqliteTable("device_identity_binding_commits", {
	commit_digest: text("commit_digest").primaryKey(),
	reviewed_inventory_digest: text("reviewed_inventory_digest").notNull(),
	request_json: text("request_json").notNull(),
	outcomes_json: text("outcomes_json").notNull(),
	write_count: integer("write_count").notNull(),
	decided_by_identity_id: text("decided_by_identity_id").notNull(),
	decided_by_device_id: text("decided_by_device_id").notNull(),
	created_at: text("created_at").notNull(),
});

export const deviceIdentityBindingAudit = sqliteTable(
	"device_identity_binding_audit",
	{
		event_id: text("event_id").primaryKey(),
		commit_digest: text("commit_digest")
			.notNull()
			.references(() => deviceIdentityBindingCommits.commit_digest),
		device_id: text("device_id").notNull(),
		previous_identity_id: text("previous_identity_id"),
		target_identity_id: text("target_identity_id").notNull(),
		action: text("action").notNull(),
		previous_assignment_version: integer("previous_assignment_version"),
		resulting_assignment_version: integer("resulting_assignment_version").notNull(),
		decided_by_identity_id: text("decided_by_identity_id").notNull(),
		decided_by_device_id: text("decided_by_device_id").notNull(),
		created_at: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("idx_device_identity_binding_audit_commit_device").on(
			table.commit_digest,
			table.device_id,
		),
		index("idx_device_identity_binding_audit_device_created").on(
			table.device_id,
			table.created_at,
			table.event_id,
		),
	],
);

export const projectRecipients = sqliteTable(
	"project_recipients",
	{
		canonical_project_identity: text("canonical_project_identity").notNull(),
		recipient_kind: text("recipient_kind").notNull(),
		recipient_id: text("recipient_id").notNull(),
		status: text("status").notNull(),
		provenance: text("provenance").notNull(),
		policy_revision: text("policy_revision").notNull(),
		migration_state: text("migration_state").notNull(),
		source_fingerprint: text("source_fingerprint"),
		idempotency_key: text("idempotency_key").notNull().unique(),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => ({
		pk: primaryKey({
			columns: [table.canonical_project_identity, table.recipient_kind, table.recipient_id],
		}),
		projectStatusIdx: index("idx_project_recipients_project_status").on(
			table.canonical_project_identity,
			table.status,
		),
		recipientStatusIdx: index("idx_project_recipients_recipient_status").on(
			table.recipient_kind,
			table.recipient_id,
			table.status,
		),
	}),
);

export type ProjectRecipient = typeof projectRecipients.$inferSelect;
export type NewProjectRecipient = typeof projectRecipients.$inferInsert;

export const legacyTeamSetupDrafts = sqliteTable(
	"legacy_team_setup_drafts",
	{
		attempt_id: text("attempt_id").primaryKey(),
		candidate_id: text("candidate_id").notNull(),
		coordinator_id: text("coordinator_id").notNull(),
		group_id: text("group_id").notNull(),
		state: text("state").notNull().default("needs_setup"),
		display_name: text("display_name").notNull(),
		roster_fingerprint: text("roster_fingerprint").notNull(),
		projection_fingerprint: text("projection_fingerprint").notNull(),
		finish_digest: text("finish_digest"),
		safe_error_code: text("safe_error_code"),
		completed_team_id: text("completed_team_id"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
		completed_at: text("completed_at"),
		superseded_at: text("superseded_at"),
	},
	(table) => [
		index("idx_legacy_team_setup_drafts_candidate_state").on(
			table.candidate_id,
			table.state,
			table.created_at,
		),
		index("idx_legacy_team_setup_drafts_state_updated").on(table.state, table.updated_at),
		index("idx_legacy_team_setup_drafts_finish_digest").on(table.finish_digest),
	],
);

export type LegacyTeamSetupDraft = typeof legacyTeamSetupDrafts.$inferSelect;
export type NewLegacyTeamSetupDraft = typeof legacyTeamSetupDrafts.$inferInsert;

export const legacyTeamSetupCompletions = sqliteTable(
	"legacy_team_setup_completions",
	{
		attempt_id: text("attempt_id").notNull(),
		finish_digest: text("finish_digest").notNull(),
		candidate_ref: text("candidate_ref").notNull(),
		confirmed_access_delta_digest: text("confirmed_access_delta_digest").notNull(),
		completed_team_id: text("completed_team_id").notNull(),
		response_json: text("response_json").notNull(),
		completed_at: text("completed_at").notNull(),
		created_at: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("idx_legacy_team_setup_completions_attempt_finish").on(
			table.attempt_id,
			table.finish_digest,
		),
		index("idx_legacy_team_setup_completions_exact_replay").on(
			table.candidate_ref,
			table.attempt_id,
			table.finish_digest,
			table.confirmed_access_delta_digest,
		),
	],
);

export type LegacyTeamSetupCompletion = typeof legacyTeamSetupCompletions.$inferSelect;
export type NewLegacyTeamSetupCompletion = typeof legacyTeamSetupCompletions.$inferInsert;

export const legacyTeamSetupDraftDevices = sqliteTable(
	"legacy_team_setup_draft_devices",
	{
		attempt_id: text("attempt_id")
			.notNull()
			.references(() => legacyTeamSetupDrafts.attempt_id, { onDelete: "cascade" }),
		device_id: text("device_id").notNull(),
		device_ref: text("device_ref").notNull(),
		key_fingerprint: text("key_fingerprint").notNull(),
		display_name: text("display_name").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull(),
		existing_identity_id: text("existing_identity_id"),
		existing_assignment_version: integer("existing_assignment_version"),
		verified_evidence_kind: text("verified_evidence_kind"),
		identity_evidence: text("identity_evidence"),
		decision: text("decision").notNull().default("unresolved"),
		target_identity_id: text("target_identity_id"),
		expected_assignment_kind: text("expected_assignment_kind"),
		expected_assignment_version: integer("expected_assignment_version"),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.attempt_id, table.device_id] }),
		uniqueIndex("idx_legacy_team_setup_devices_attempt_ref").on(table.attempt_id, table.device_ref),
		index("idx_legacy_team_setup_devices_attempt_decision").on(table.attempt_id, table.decision),
	],
);

export type LegacyTeamSetupDraftDevice = typeof legacyTeamSetupDraftDevices.$inferSelect;
export type NewLegacyTeamSetupDraftDevice = typeof legacyTeamSetupDraftDevices.$inferInsert;

export const legacyTeamSetupDraftProjects = sqliteTable(
	"legacy_team_setup_draft_projects",
	{
		attempt_id: text("attempt_id")
			.notNull()
			.references(() => legacyTeamSetupDrafts.attempt_id, { onDelete: "cascade" }),
		project_ref: text("project_ref").notNull(),
		source_project_identity: text("source_project_identity").notNull(),
		display_name: text("display_name").notNull(),
		source_fingerprint: text("source_fingerprint").notNull(),
		resolution_kind: text("resolution_kind").notNull().default("unresolved"),
		resolved_project_identity: text("resolved_project_identity"),
		target_scope_id: text("target_scope_id"),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.attempt_id, table.project_ref] }),
		index("idx_legacy_team_setup_projects_attempt_resolution").on(
			table.attempt_id,
			table.resolution_kind,
		),
	],
);

export type LegacyTeamSetupDraftProject = typeof legacyTeamSetupDraftProjects.$inferSelect;
export type NewLegacyTeamSetupDraftProject = typeof legacyTeamSetupDraftProjects.$inferInsert;

export const recipientManagedProjectProjections = sqliteTable(
	"recipient_managed_project_projections",
	{
		canonical_project_identity: text("canonical_project_identity").notNull(),
		display_name: text("display_name").notNull(),
		managed_scope_id: text("managed_scope_id").notNull(),
		coordinator_id: text("coordinator_id").notNull(),
		group_id: text("group_id").notNull(),
		recipient_identity_id: text("recipient_identity_id").notNull(),
		accepting_device_id: text("accepting_device_id").notNull(),
		source_operation_id: text("source_operation_id").notNull(),
		reviewed_project_set_digest: text("reviewed_project_set_digest").notNull(),
		status: text("status").notNull().default("active"),
		accepted_at: text("accepted_at").notNull(),
		revoked_at: text("revoked_at"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.source_operation_id, table.canonical_project_identity],
		}),
		index("idx_recipient_managed_projects_identity_status").on(
			table.recipient_identity_id,
			table.status,
		),
		index("idx_recipient_managed_projects_scope_authority").on(
			table.managed_scope_id,
			table.coordinator_id,
			table.group_id,
			table.status,
		),
	],
);

export type RecipientManagedProjectProjection =
	typeof recipientManagedProjectProjections.$inferSelect;
export type NewRecipientManagedProjectProjection =
	typeof recipientManagedProjectProjections.$inferInsert;

export const recipientPolicyAuthorityStates = sqliteTable("recipient_policy_authority_states", {
	canonical_project_identity: text("canonical_project_identity").primaryKey(),
	authority_state: text("authority_state").notNull().default("legacy"),
	generation: integer("generation").notNull().default(0),
	desired_devices_digest: text("desired_devices_digest"),
	current_devices_digest: text("current_devices_digest"),
	stable_parity_evidence_digest: text("stable_parity_evidence_digest"),
	stable_parity_passed_at: text("stable_parity_passed_at"),
	fresh_snapshot_fingerprint: text("fresh_snapshot_fingerprint"),
	fresh_snapshot_observed_at: text("fresh_snapshot_observed_at"),
	safe_error_code: text("safe_error_code"),
	state_changed_at: text("state_changed_at").notNull(),
	last_error_at: text("last_error_at"),
	attempt_count: integer("attempt_count").notNull().default(0),
	last_attempt_at: text("last_attempt_at"),
	wake_epoch: integer("wake_epoch").notNull().default(0),
	last_completed_at: text("last_completed_at"),
	lease_owner: text("lease_owner"),
	lease_acquired_at: text("lease_acquired_at"),
	lease_expires_at: text("lease_expires_at"),
	created_at: text("created_at").notNull(),
	updated_at: text("updated_at").notNull(),
});

export type RecipientPolicyAuthorityStateRow = typeof recipientPolicyAuthorityStates.$inferSelect;
export type NewRecipientPolicyAuthorityStateRow =
	typeof recipientPolicyAuthorityStates.$inferInsert;

export const recipientPolicyReconciliationSteps = sqliteTable(
	"recipient_policy_reconciliation_steps",
	{
		canonical_project_identity: text("canonical_project_identity").notNull(),
		generation: integer("generation").notNull(),
		step_key: text("step_key").notNull(),
		effect_id: text("effect_id").notNull(),
		payload_digest: text("payload_digest").notNull(),
		status: text("status").notNull().default("pending"),
		attempt_count: integer("attempt_count").notNull().default(0),
		started_at: text("started_at"),
		completed_at: text("completed_at"),
		last_attempt_at: text("last_attempt_at"),
		safe_error_code: text("safe_error_code"),
		error_at: text("error_at"),
		lease_owner: text("lease_owner"),
		lease_acquired_at: text("lease_acquired_at"),
		lease_expires_at: text("lease_expires_at"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.canonical_project_identity, table.generation, table.step_key],
		}),
		uniqueIndex("idx_recipient_policy_reconciliation_steps_effect").on(table.effect_id),
		index("idx_recipient_policy_reconciliation_steps_status").on(
			table.canonical_project_identity,
			table.status,
		),
		index("idx_recipient_policy_reconciliation_steps_pending_refresh")
			.on(table.canonical_project_identity, table.generation, table.step_key)
			.where(
				sql`${table.status} IN ('pending', 'running', 'failed') AND ${table.step_key} GLOB 'refresh-after-revocations-v2:*'`,
			),
	],
);

export type RecipientPolicyReconciliationStep =
	typeof recipientPolicyReconciliationSteps.$inferSelect;
export type NewRecipientPolicyReconciliationStep =
	typeof recipientPolicyReconciliationSteps.$inferInsert;

export const recipientPolicyDenyOverlays = sqliteTable(
	"recipient_policy_deny_overlays",
	{
		canonical_project_identity: text("canonical_project_identity").notNull(),
		scope_id: text("scope_id").notNull(),
		device_id: text("device_id").notNull(),
		generation: integer("generation").notNull(),
		reason_code: text("reason_code").notNull(),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.canonical_project_identity, table.scope_id, table.device_id],
		}),
		index("idx_recipient_policy_deny_overlays_scope_device").on(table.scope_id, table.device_id),
	],
);

export type RecipientPolicyDenyOverlay = typeof recipientPolicyDenyOverlays.$inferSelect;
export type NewRecipientPolicyDenyOverlay = typeof recipientPolicyDenyOverlays.$inferInsert;

/**
 * This device's copy of the coordinator's per-Project migration records: the
 * older scope a Project moved out of and the boundary it moved into.
 */
export const projectBoundaryMigrations = sqliteTable("project_boundary_migrations", {
	boundary_scope_id: text("boundary_scope_id").primaryKey(),
	source_scope_id: text("source_scope_id").notNull(),
	additional_source_scope_ids_json: text("additional_source_scope_ids_json")
		.notNull()
		.default("[]"),
	state: text("state").notNull(),
	generation: integer("generation").notNull(),
	// The reconciler hold. A Project is held unless it was cleared at `generation`.
	hold_cleared_generation: integer("hold_cleared_generation"),
	hold_cleared_reason: text("hold_cleared_reason"),
	hold_cleared_at: text("hold_cleared_at"),
	admin_intent_json: text("admin_intent_json"),
	created_at: text("created_at").notNull(),
	updated_at: text("updated_at").notNull(),
});

/** Projects this device withdrew from locally, keyed by the Project's boundary scope ID. */
export const projectScopeWithdrawals = sqliteTable("project_scope_withdrawals", {
	scope_id: text("scope_id").primaryKey(),
	canonical_project_identity: text("canonical_project_identity").notNull(),
	group_id: text("group_id").notNull(),
	withdrawn_at: text("withdrawn_at").notNull(),
});

export const schema = {
	deviceIdentityBindingCommits,
	deviceIdentityBindingAudit,
	sessions,
	replicationScopes,
	projectScopeMappings,
	scopeMemberships,
	artifacts,
	memoryItems,
	memoryFileRefs,
	memoryConceptRefs,
	usageEvents,
	retrievalAttempts,
	retrievalExposures,
	outcomeEvidence,
	attributionAssessments,
	attributionAssessmentEvidence,
	rawEvents,
	rawEventSessions,
	opencodeSessions,
	piImportState,
	rawEventFlushBatches,
	userPrompts,
	sessionSummaries,
	replicationOps,
	replicationCursors,
	replicationCursorsV2,
	syncPeers,
	peerProjectFilterRetention,
	syncNonces,
	syncDevice,
	syncAttempts,
	syncScopeRejections,
	syncDaemonState,
	syncResetState,
	syncResetStateV2,
	syncRetentionStateV2,
	rawEventIngestSamples,
	rawEventIngestStats,
	coordinatorGroupPreferences,
	actors,
	recipientPolicyReviewResolutions,
	coordinatorEnrollmentReconciliationIssues,
	policyTeams,
	policyTeamMemberships,
	policyTeamDeviceDecisions,
	policyTeamMemberRemovals,
	policyTeamCoordinatorLinks,
	policyTeamMemberRemovalEnforcements,
	policyTeamRecoveryExclusions,
	policyTeamRecoveryHolds,
	policyTeamRecoverySkippedProjects,
	identityDevices,
	projectRecipients,
	legacyTeamSetupDrafts,
	legacyTeamSetupCompletions,
	legacyTeamSetupDraftDevices,
	legacyTeamSetupDraftProjects,
	recipientManagedProjectProjections,
	recipientPolicyAuthorityStates,
	recipientPolicyReconciliationSteps,
	recipientPolicyDenyOverlays,
	projectBoundaryMigrations,
	projectScopeWithdrawals,
};
