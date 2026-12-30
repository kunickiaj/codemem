/* Shared shapes for the viewer API wrappers. The pack-trace types in
 * particular are long and shared between the pack-trace fetch and the
 * renderers in the Inspector, so keeping them colocated in a dedicated
 * module avoids cluttering the per-domain request files. */

export interface PaginatedResponse<T = unknown> {
	items: T[];
	pagination?: {
		paging?: "cursor" | "offset";
		limit?: number;
		offset?: number | null;
		has_more?: boolean;
		next_offset?: number | null;
		next_cursor?: string | null;
	};
	/** Memories from other devices without an author check, on a first page. */
	unchecked_authors?: number;
}

export interface CoordinatorInviteResult {
	encoded?: string;
	warnings?: string[];
	[key: string]: unknown;
}

export interface ImportInviteResult {
	status?: string;
	[key: string]: unknown;
}

export interface AcceptDiscoveredPeerResult {
	name?: string;
	[key: string]: unknown;
}

export interface SyncRunItem {
	peer_device_id: string;
	ok: boolean;
	error?: string;
	address?: string;
	opsIn: number;
	opsOut: number;
	opsSkipped?: number;
	skipped_out?: SyncSkippedOutDetail | null;
	addressErrors: Array<{ address: string; error: string }>;
}

export interface SyncSkippedOutDetail {
	reason?: "scope_filter" | "visibility_filter" | "project_filter" | string;
	skipped_count?: number;
	project?: string | null;
	scope_id?: string | null;
	visibility?: string | null;
}

export interface SyncRunResponse {
	items: SyncRunItem[];
}

export interface RuntimeInfo {
	version: string;
	/** True when this Viewer listens on a network address and refuses changes. */
	network_admin_disabled?: boolean;
}

export interface ViewerStatus {
	identity: { actor_id: string };
}

/** Browser-side mirror of the additive /api/update-status wire contract. */
export interface UpdateStatus {
	/** Browser-only marker for a failed request fallback; absent in wire responses. */
	unavailable?: boolean;
	current_version: string;
	channel: "alpha" | "beta" | "rc" | "latest" | null;
	latest_version: string | null;
	update_available: boolean;
	first_seen_at: string | null;
	checked_at: string | null;
	stale: boolean;
	install_kind:
		| "npm-global"
		| "pnpm-global"
		| "mise"
		| "npx"
		| "docker"
		| "repo-dev"
		| "pinned"
		| "unknown";
	auto_update_eligible: boolean;
	recommended_action: string;
	newer_stable_version: string | null;
	newer_stable_action: string | null;
	error: string | null;
}

export interface PackTraceCandidate {
	id: number;
	rank: number;
	kind: string;
	title: string;
	preview: string;
	reasons: string[];
	disposition: "selected" | "dropped" | "deduped" | "trimmed";
	section: "summary" | "timeline" | "observations" | null;
	scores: {
		base_score: number | null;
		combined_score: number | null;
		recency: number;
		kind_bonus: number;
		quality_boost: number;
		working_set_overlap: number;
		query_path_overlap: number;
		personal_bias: number;
		shared_trust_penalty: number;
		recap_penalty: number;
		tasklike_penalty: number;
		text_overlap: number;
		tag_overlap: number;
	};
}

export interface PackTrace {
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
		selected: "default" | "task" | "recall";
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
		trimmed_ids: number[];
		trim_reasons: string[];
		sections: Record<"summary" | "timeline" | "observations", number[]>;
	};
	output: {
		estimated_tokens: number;
		truncated: boolean;
		section_counts: Record<"summary" | "timeline" | "observations", number>;
		pack_text: string;
	};
}
