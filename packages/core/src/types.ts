/**
 * TypeScript type definitions for the codemem database schema.
 *
 * These match the Python schema defined in codemem/db.py and the
 * data structures in codemem/store/types.py.
 */

import type { SyncCapability } from "./sync-capability.js";

// ---------------------------------------------------------------------------
// Core entities
// ---------------------------------------------------------------------------

export interface Session {
	id: number;
	started_at: string;
	ended_at: string | null;
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	git_branch: string | null;
	user: string | null;
	tool_version: string | null;
	metadata_json: string | null;
	import_key: string | null;
}

export interface MemoryItem {
	id: number;
	session_id: number;
	kind: string;
	title: string;
	subtitle: string | null;
	body_text: string;
	confidence: number;
	tags_text: string;
	active: number; // 0 or 1
	created_at: string;
	updated_at: string;
	metadata_json: string | null;
	// Identity / multi-actor fields
	actor_id: string | null;
	actor_display_name: string | null;
	visibility: string | null;
	workspace_id: string | null;
	workspace_kind: string | null;
	origin_device_id: string | null;
	origin_source: string | null;
	trust_state: string | null;
	// Structured content fields
	facts: string | null;
	narrative: string | null;
	concepts: string | null;
	files_read: string | null;
	files_modified: string | null;
	// Linkage
	user_prompt_id: number | null;
	prompt_number: number | null;
	import_key: string | null;
	// Soft delete + replication
	deleted_at: string | null;
	rev: number;
	scope_id: string | null;
	project: string | null;
}

export interface Artifact {
	id: number;
	session_id: number;
	kind: string;
	path: string | null;
	content_text: string | null;
	content_hash: string | null;
	content_encoding: string | null;
	content_blob: Buffer | null;
	created_at: string;
	metadata_json: string | null;
}

export type PackTraceMode = "default" | "task" | "recall";

export type PackTraceDisposition = "selected" | "dropped" | "deduped" | "trimmed" | "compressed";

export type PackTraceSection = "summary" | "timeline" | "observations";

export type PackFusionEvidence = {
	fts_score: number | null;
	fts_rank: number | null;
	semantic_score: number | null;
	semantic_rank: number | null;
	fused_score: number;
	rank_constant: number;
	fusion_rank: number;
	secondary_score: number;
};

export type PackTraceCandidateScores = {
	fusion?: PackFusionEvidence;
	base_score: number | null;
	combined_score: number | null;
	recency: number;
	kind_bonus: number;
	quality_boost: number;
	role_adjustment: number;
	working_set_overlap: number;
	query_path_overlap: number;
	personal_bias: number;
	shared_trust_penalty: number;
	recap_penalty: number;
	tasklike_penalty: number;
	text_overlap: number;
	tag_overlap: number;
};

export type PackTraceCandidate = {
	id: number;
	rank: number;
	kind: string;
	title: string;
	preview: string;
	scores: PackTraceCandidateScores;
	reasons: string[];
	disposition: PackTraceDisposition;
	section: PackTraceSection | null;
	/**
	 * In-place artifact marker for this row, if capture-time routing recorded one
	 * (`session_summary` | `derived_fact` | `telemetry` | `unknown`). Diagnostic
	 * only: it does NOT affect ranking and no row is materialized from it.
	 */
	artifact_class: "session_summary" | "derived_fact" | "telemetry" | "unknown";
	inferred_role: "recap" | "durable" | "ephemeral" | "general";
	role_reason: string;
};

export type PackTrace = {
	version: 1;
	inputs: {
		query: string;
		sanitized_query?: string;
		project: string | null;
		working_set_files: string[];
		token_budget: number | null;
		limit: number;
	};
	mode: {
		selected: PackTraceMode;
		reasons: string[];
	};
	retrieval: {
		candidate_count: number;
		candidates: PackTraceCandidate[];
	};
	assembly: {
		deduped_ids: number[];
		collapsed_groups: Array<{
			kept: number;
			dropped: number[];
			support_count: number;
		}>;
		compressed_clusters: Array<{
			representative_id: number;
			compressed_ids: number[];
			overlap_words: string[];
			pattern:
				| "related_work"
				| "session_echo"
				| "operational_rule"
				| "recurring_failure"
				| "thematic_overlap";
		}>;
		trimmed_ids: number[];
		trim_reasons: string[];
		sections: Record<PackTraceSection, number[]>;
	};
	output: {
		estimated_tokens: number;
		truncated: boolean;
		section_counts: Record<PackTraceSection, number>;
		pack_text: string;
	};
};

// ---------------------------------------------------------------------------
// Usage tracking
// ---------------------------------------------------------------------------

export interface UsageEvent {
	id: number;
	session_id: number | null;
	event: string;
	tokens_read: number | null;
	tokens_written: number | null;
	tokens_saved: number | null;
	created_at: string;
	metadata_json: string | null;
}

// ---------------------------------------------------------------------------
// Raw event pipeline
// ---------------------------------------------------------------------------

export interface RawEvent {
	id: number;
	source: string;
	stream_id: string;
	opencode_session_id: string;
	event_id: string | null;
	event_seq: number;
	event_type: string;
	/** Wall-clock timestamp in ms. SQLite INTEGER. */
	ts_wall_ms: number | null;
	/** Monotonic timestamp in ms. SQLite REAL (may have fractional part). */
	ts_mono_ms: number | null;
	payload_json: string;
	created_at: string;
}

export interface RawEventSession {
	source: string;
	stream_id: string;
	opencode_session_id: string;
	cwd: string | null;
	project: string | null;
	started_at: string | null;
	last_seen_ts_wall_ms: number | null;
	last_received_event_seq: number;
	last_flushed_event_seq: number;
	updated_at: string;
}

export interface RawEventFlushBatch {
	id: number;
	source: string;
	stream_id: string;
	opencode_session_id: string;
	start_event_seq: number;
	end_event_seq: number;
	extractor_version: string;
	status: string;
	error_message: string | null;
	error_type: string | null;
	observer_provider: string | null;
	observer_model: string | null;
	observer_runtime: string | null;
	observer_auth_source: string | null;
	observer_auth_type: string | null;
	observer_error_code: string | null;
	observer_error_message: string | null;
	attempt_count: number;
	created_at: string;
	updated_at: string;
}

export interface UserPrompt {
	id: number;
	session_id: number | null;
	project: string | null;
	prompt_text: string;
	prompt_number: number | null;
	created_at: string;
	created_at_epoch: number;
	metadata_json: string | null;
	import_key: string | null;
}

export interface SessionSummary {
	id: number;
	session_id: number | null;
	project: string | null;
	request: string | null;
	investigated: string | null;
	learned: string | null;
	completed: string | null;
	next_steps: string | null;
	notes: string | null;
	files_read: string | null;
	files_edited: string | null;
	prompt_number: number | null;
	created_at: string;
	created_at_epoch: number;
	metadata_json: string | null;
	import_key: string | null;
}

export interface OpenCodeSession {
	source: string;
	stream_id: string;
	opencode_session_id: string;
	session_id: number | null;
	created_at: string;
}

export interface RawEventIngestStats {
	id: number; // always 1 (single-row table)
	inserted_events: number;
	skipped_events: number;
	skipped_invalid: number;
	skipped_duplicate: number;
	skipped_conflict: number;
	updated_at: string;
}

export interface RawEventIngestSample {
	id: number;
	created_at: string;
	inserted_events: number;
	skipped_invalid: number;
	skipped_duplicate: number;
	skipped_conflict: number;
}

// ---------------------------------------------------------------------------
// Sync / replication
// ---------------------------------------------------------------------------

export interface ReplicationOp {
	op_id: string;
	entity_type: string;
	entity_id: string;
	op_type: string;
	payload_json: string | null;
	clock_rev: number;
	clock_updated_at: string;
	clock_device_id: string;
	device_id: string;
	created_at: string;
	scope_id: string | null;
	/** The writer's signed statement about this version, as received. Unchecked until verified. */
	author_statement?: unknown;
}

export interface ReplicationScope {
	scope_id: string;
	label: string;
	kind: string;
	authority_type: string;
	coordinator_id: string | null;
	group_id: string | null;
	manifest_issuer_device_id: string | null;
	membership_epoch: number;
	manifest_hash: string | null;
	status: string;
	created_at: string;
	updated_at: string;
}

export interface ProjectScopeMapping {
	id: number;
	workspace_identity: string | null;
	project_pattern: string;
	scope_id: string;
	priority: number;
	source: string;
	created_at: string;
	updated_at: string;
}

export interface ScopeMembership {
	scope_id: string;
	device_id: string;
	role: string;
	status: string;
	membership_epoch: number;
	coordinator_id: string | null;
	group_id: string | null;
	manifest_issuer_device_id: string | null;
	manifest_hash: string | null;
	signed_manifest_json: string | null;
	updated_at: string;
}

export interface ReplicationClock {
	rev: number;
	updated_at: string;
	device_id: string;
}

export interface ReplicationCursor {
	peer_device_id: string;
	last_applied_cursor: string | null;
	last_acked_cursor: string | null;
	updated_at: string;
}

export interface SyncPeer {
	peer_device_id: string;
	name: string | null;
	pinned_fingerprint: string | null;
	public_key: string | null;
	addresses_json: string | null;
	claimed_local_actor: number;
	actor_id: string | null;
	projects_include_json: string | null;
	projects_exclude_json: string | null;
	created_at: string;
	last_seen_at: string | null;
	last_sync_at: string | null;
	last_error: string | null;
}

export interface SyncNonce {
	nonce: string;
	device_id: string;
	created_at: string;
}

export interface SyncDevice {
	device_id: string;
	public_key: string;
	fingerprint: string;
	created_at: string;
}

export interface SyncDaemonState {
	id: number; // always 1 (single-row table)
	last_error: string | null;
	last_traceback: string | null;
	last_error_at: string | null;
	last_ok_at: string | null;
}

export interface SyncResetState {
	id: number;
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
	retained_floor_cursor: string | null;
	updated_at: string;
}

export interface SyncResetBoundary {
	scope_id?: string | null;
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
	retained_floor_cursor: string | null;
}

export interface SyncResetRequired extends SyncResetBoundary {
	reset_required: true;
	reason:
		| "stale_cursor"
		| "generation_mismatch"
		| "boundary_mismatch"
		| "initial_bootstrap"
		| "missing_scope"
		| "scope_inactive"
		| "stale_epoch"
		| "unsupported_scope";
}

export interface SyncDirtyLocalState {
	dirty: boolean;
	count: number;
}

export interface SyncMemorySnapshotItem {
	entity_id: string;
	op_type: "upsert" | "delete";
	payload_json: string;
	clock_rev: number;
	clock_updated_at: string;
	clock_device_id: string;
	/** The writer's signed statement about this version, as received. Unchecked until verified. */
	author_statement?: unknown;
}

export interface ReplicationOpsPruneResult {
	deleted: number;
	retained_floor_cursor: string | null;
	estimated_bytes_before?: number;
	estimated_bytes_after?: number;
	stopped_by_budget?: boolean;
}

export interface ReplicationOpsAgePrunePlan {
	candidate_ops: number;
	estimated_candidate_bytes: number;
	cutoff_cursor: string | null;
	estimated_batches: number;
	/** Entries this device wrote that take a memory away from other devices. */
	own_removals: {
		deletions: number;
		access_cleanups: number;
		/** Moves to another Space, counted once by the entry that takes the copy out of the old one. */
		moves: number;
	};
}

export interface SyncAttempt {
	id: number;
	peer_device_id: string;
	started_at: string;
	finished_at: string | null;
	ok: number;
	ops_in: number;
	ops_out: number;
	error: string | null;
	local_sync_capability: SyncCapability | null;
	peer_sync_capability: SyncCapability | null;
	negotiated_sync_capability: SyncCapability | null;
}

export interface Actor {
	actor_id: string;
	display_name: string;
	is_local: number;
	status: string;
	merged_into_actor_id: string | null;
	created_at: string;
	updated_at: string;
}

// ---------------------------------------------------------------------------
// Response types (parsed from DB rows)
// ---------------------------------------------------------------------------

/**
 * MemoryItem with metadata_json parsed to an object.
 * Returned by store.get(), store.recent(), updateMemoryVisibility(), etc.
 */
export interface MemoryItemResponse extends Omit<MemoryItem, "metadata_json"> {
	metadata_json: Record<string, unknown>;
}

/**
 * MemoryItemResponse with linked_prompt for timeline results.
 * linked_prompt will be populated once _attach_prompt_links is ported.
 */
export interface TimelineItemResponse extends MemoryItemResponse {
	linked_prompt: null;
}

/** Stats response from store.stats() */
export interface UsageEventRow {
	event: string;
	count: number;
	tokens_read: number;
	tokens_written: number;
	tokens_saved: number;
}

export interface TokenUsageProvenance {
	token_unit: "tokens";
	measured_count: number;
	estimated_count: number;
	unavailable_count: number;
	legacy_text_length_count: number;
	legacy_unclassified_count: number;
}

export interface ClassifiedUsageEventRow extends UsageEventRow, TokenUsageProvenance {}

export interface StoreStats {
	identity: {
		device_id: string;
		actor_id: string;
		actor_display_name: string;
	};
	database: {
		path: string;
		size_bytes: number;
		sessions: number;
		memory_items: number;
		active_memory_items: number;
		artifacts: number;
		vector_rows: number;
		vector_coverage: number;
		tags_filled: number;
		tags_coverage: number;
		raw_events: number;
	};
	usage: {
		events: UsageEventRow[];
		totals: {
			events: number;
			tokens_read: number;
			tokens_written: number;
			tokens_saved: number;
		};
		provenance: {
			events: Array<Pick<ClassifiedUsageEventRow, "event" | keyof TokenUsageProvenance>>;
			totals: TokenUsageProvenance;
		};
	};
}

/** Score breakdown in explain results */
export interface ExplainScoreComponents {
	base: number | null;
	recency: number;
	kind_bonus: number;
	personal_bias: number;
	semantic_boost: number | null;
}

/** Single item in explain results */
export interface ExplainItem {
	id: number;
	kind: string;
	title: string;
	created_at: string;
	project: string | null;
	retrieval: {
		source: string;
		rank: number | null;
	};
	score: {
		total: number | null;
		components: ExplainScoreComponents;
	};
	role: {
		inferred: "recap" | "durable" | "ephemeral" | "general";
		reason: string;
	};
	matches: {
		query_terms: string[];
		project_match: boolean | null;
	};
	pack_context: {
		included: boolean | null;
		section: string | null;
	} | null;
}

/** Explain response */
export interface ExplainResponse {
	items: ExplainItem[];
	missing_ids: number[];
	errors: ExplainError[];
	metadata: {
		query: string | null;
		sanitized_query?: string;
		project: string | null;
		requested_ids_count: number;
		returned_items_count: number;
		include_pack_context: boolean;
	};
}

export interface ExplainError {
	code: string;
	field: string;
	message: string;
	ids?: (string | number)[];
}

/** Single item in pack results */
export interface PackItem {
	id: number;
	kind: string;
	title: string;
	body: string;
	confidence: number;
	tags: string;
	metadata: Record<string, unknown>;
	/** Number of exact duplicates collapsed into this item. Only present when > 1. */
	support_count?: number;
	/** IDs of duplicates that were collapsed into this canonical item. Only present when non-empty. */
	duplicate_ids?: number[];
	/** IDs of near-duplicate items compressed into this representative item. */
	compressed_ids?: number[];
}

/** Renderer-owned identity and offsets for one emitted item. */
export interface RenderedPackItem {
	id: number;
	fingerprint: string;
	spans: { start: number; end: number }[];
}

/** Pack response from buildMemoryPack() */
export interface PackResponse {
	context: string;
	items: PackItem[];
	item_ids: number[];
	pack_text: string;
	/** Renderer-owned offsets for incremental automatic recall; pack_text is unchanged. */
	rendered_items?: RenderedPackItem[];
	metrics: {
		total_items: number;
		pack_tokens: number;
		fallback_used: boolean;
		fallback: "recent" | null;
		limit: number;
		token_budget: number | null;
		project: string | null;
		pack_item_ids: number[];
		mode: "default" | "task" | "recall";
		added_ids: number[];
		removed_ids: number[];
		retained_ids: number[];
		pack_token_delta: number;
		pack_delta_available: boolean;
		work_tokens: number;
		work_tokens_unique: number;
		tokens_saved: number;
		compression_ratio: number | null;
		overhead_tokens: number | null;
		avoided_work_tokens: number;
		avoided_work_saved: number;
		avoided_work_ratio: number | null;
		avoided_work_known_items: number;
		avoided_work_unknown_items: number;
		avoided_work_sources: Record<string, number>;
		work_source: "estimate" | "usage" | "mixed";
		work_usage_items: number;
		work_estimate_items: number;
		savings_reliable: boolean;
		sources: { fts: number; semantic: number; fuzzy: number };
	};
}

// ---------------------------------------------------------------------------
// Search result (returned by store.search())
// ---------------------------------------------------------------------------

export interface MemoryResult {
	id: number;
	kind: string;
	title: string;
	body_text: string;
	confidence: number;
	created_at: string;
	updated_at: string;
	tags_text: string;
	score: number;
	session_id: number;
	metadata: Record<string, unknown>;
	/** Structured narrative from observation (preferred over body_text for display). */
	narrative: string | null;
	/** JSON-encoded string array of extracted facts. */
	facts: string | null;
	/** Set only when the current author columns do not identify the reader or a linked device. */
	author_unverified?: true | "not_verified";
}

// ---------------------------------------------------------------------------
// Filter types (used by search, recent, etc.)
// ---------------------------------------------------------------------------

export interface MemoryFilters {
	checkout?: import("./pack-checkout.js").PackCheckout;
	kind?: string;
	session_id?: number;
	since?: string;
	working_set_paths?: string[];
	/** Project scope — matches sessions.project. Triggers session JOIN. */
	project?: string;
	/** Internal default-recall compatibility. Never accepted through public filter schemas. */
	projectRecallAlias?: { label: string; repositoryIdentity: string };
	/** Replication scope / Sharing domain filters. These narrow authorization; they never widen it. */
	scope_id?: string | string[];
	include_scope_ids?: string[];
	exclude_scope_ids?: string[];
	visibility?: string | string[];
	include_visibility?: string[];
	exclude_visibility?: string[];
	include_workspace_ids?: string[];
	exclude_workspace_ids?: string[];
	include_workspace_kinds?: string[];
	exclude_workspace_kinds?: string[];
	include_actor_ids?: string[];
	exclude_actor_ids?: string[];
	include_trust_states?: string[];
	exclude_trust_states?: string[];
	ownership_scope?: "mine" | "theirs" | string;
	personal_first?: boolean | string;
	trust_bias?: "off" | "soft" | string;
	widen_shared_when_weak?: boolean | string;
	widen_shared_min_personal_results?: number;
	widen_shared_min_personal_score?: number;
	widen_project_when_weak?: boolean | string;
	widen_project_min_results?: number;
	widen_project_min_score?: number;
	widen_project_max_results?: number;
}

/** Request identity used only to constrain summaries in automatic context assembly. */
export interface AutomaticContext {
	source: string;
	hostSessionId: string;
}

// ---------------------------------------------------------------------------
// Pack rendering options
// ---------------------------------------------------------------------------

/** Cancellation stops waiting; it cannot cancel embedding work or native SQL. */
export interface SemanticExecutionOptions {
	signal?: AbortSignal;
}

export interface PackExecutionOptions extends SemanticExecutionOptions {
	usageLockWait?: "short";
	/** Gets the source tokens of the pack, for a caller that waits before it hands the pack over. */
	onSources?: (tokens: readonly string[]) => void;
}

/** Controls how pack text is rendered. Passed separately from retrieval filters. */
export interface PackRenderOptions {
	/**
	 * When true, render a scannable index of all items with full
	 * narrative/facts detail only for the top N items. Default: false.
	 */
	compact?: boolean;
	/**
	 * Number of items to show in full detail in compact mode.
	 * Ignored when compact is false. Default: 3.
	 */
	compactDetailCount?: number;
	/**
	 * Controls near-related pack compression. Default: "compact".
	 * - "off": never compress related items
	 * - "compact": compress related items only in compact rendering mode
	 * - "ids": compress related items in all modes and render related IDs as a retrieval hint
	 */
	compressionMode?: "off" | "compact" | "ids";
}
