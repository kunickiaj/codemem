/* Shared types for the Feed tab. */
import type { AuthorCheck, FeedProjectionInfo } from "@codemem/core/feed-contract";

/**
 * A feed item — observations and session summaries are pulled from different
 * viewer endpoints but render through the same card component. This shape
 * covers every field we read; the server adds more fields that we ignore,
 * so shapes are open and all fields optional.
 */
export interface FeedItemMetadata {
	import_metadata?: FeedItemMetadata;
	subtitle?: string;
	narrative?: string;
	facts?: unknown;
	is_summary?: boolean;
	source?: string;
	request?: string;
	visibility?: string;
	workspace_kind?: string;
	origin_source?: string;
	origin_device_id?: string;
	trust_state?: string;
	summary?: unknown;
}

export interface FeedItem {
	feed?: FeedProjectionInfo;
	id?: number;
	memory_id?: number | string;
	observation_id?: number | string;
	session_id?: number | string;
	created_at?: string;
	created_at_utc?: string;
	kind?: string;
	title?: string;
	subtitle?: string;
	body_text?: string;
	narrative?: string;
	facts?: unknown;
	tags?: unknown;
	tags_text?: unknown;
	files?: unknown;
	project?: string;
	actor_id?: string;
	actor_display_name?: string;
	resolved_actor_display_name?: string;
	owned_by_self?: boolean;
	visibility?: string;
	workspace_kind?: string;
	origin_source?: string;
	origin_device_id?: string;
	resolved_device_display_name?: string;
	author_check?: AuthorCheck;
	author_is_self?: boolean;
	trust_state?: string;
	metadata_json?: FeedItemMetadata;
	summary?: unknown;
}

/** Summary payload attached to observations / session summaries. Open shape. */
export type FeedSummary = Record<string, unknown>;

/** State mutators + view-refresh callbacks passed down from feed.ts to
 * the view components so they can drive updates without importing
 * feed.ts's module state (which would be circular). */
export interface FeedViewOps {
	replaceFeedItem: (item: FeedItem) => void;
	removeFeedItem: (memoryId: number) => void;
	updateFeedView: (force?: boolean) => void;
	loadFeedData: (options?: { restart?: boolean }) => Promise<void>;
	updateFeedQuery: (query: string) => void;
	hasMorePages: () => boolean;
}
