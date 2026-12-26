/* Pure helper functions for the Feed tab — no rendering, no state mutation.
 */

import { feedProjectionInfo } from "@codemem/core/feed-contract";
import { normalize, parseJsonArray } from "../../../lib/format";
import { humanPresentationLabel } from "../../../lib/identity-presentation";
import { state } from "../../../lib/state";
import type { FeedItem, FeedItemMetadata } from "../types";

/** Whether this person may act on the memory as theirs. For what to show, use `isShownAsOwn`. */
export function isOwnedBySelf(item: FeedItem): boolean {
	if (item.owned_by_self === true) return true;
	const actorId = String(item.actor_id || "").trim();
	return Boolean(actorId && actorId === state.viewerActorId);
}

/** Whether the card says that this person wrote it. A check here counts before the stored owner. */
export function isShownAsOwn(item: FeedItem): boolean {
	return item.author_check ? item.author_is_self === true : isOwnedBySelf(item);
}

/** A title that fits in a sentence, such as in a confirmation. */
export function shortTitle(title: string): string {
	return title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title;
}

export function mergeMetadata(metadata: unknown): FeedItemMetadata {
	if (!metadata || typeof metadata !== "object") return {};
	const meta = metadata as FeedItemMetadata;
	const importMeta = meta.import_metadata;
	if (importMeta && typeof importMeta === "object") {
		return { ...importMeta, ...meta };
	}
	return meta;
}

export function extractFactsFromBody(text: unknown): string[] {
	if (!text) return [];
	const lines = String(text)
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const bullets = lines.filter((l) => /^[-*\u2022]\s+/.test(l) || /^\d+\./.test(l));
	if (!bullets.length) return [];
	return bullets.map((l) => l.replace(/^[-*\u2022]\s+/, "").replace(/^\d+\.\s+/, ""));
}

export function sentenceFacts(text: string, limit = 6): string[] {
	const raw = String(text || "").trim();
	if (!raw) return [];
	const collapsed = raw.replace(/\s+/g, " ").trim();
	const parts = collapsed
		.split(/(?<=[.!?])\s+/)
		.map((p) => p.trim())
		.filter(Boolean);
	const facts: string[] = [];
	for (const part of parts) {
		if (part.length < 18) continue;
		facts.push(part);
		if (facts.length >= limit) break;
	}
	return facts;
}

export function isLowSignalObservation(item: FeedItem): boolean {
	const projection = feedProjectionInfo(item);
	if (projection) return projection.low_signal;
	const title = normalize(item.title);
	const body = normalize(item.body_text);
	if (!title && !body) return true;
	const combined = body || title;
	if (combined.length < 10) return true;
	if (title && body && title === body && combined.length < 40) return true;
	const lead = title.charAt(0);
	if ((lead === "\u2514" || lead === "\u203a") && combined.length < 40) return true;
	if (title.startsWith("list ") && combined.length < 20) return true;
	if (combined === "ls" || combined === "list ls") return true;
	return false;
}

export function itemSignature(item: FeedItem): string {
	return String(
		item.id ??
			item.memory_id ??
			item.observation_id ??
			item.session_id ??
			item.created_at_utc ??
			item.created_at ??
			"",
	);
}

export function itemKey(item: FeedItem): string {
	return `${String(item.kind || "").toLowerCase()}:${itemSignature(item)}`;
}

export function itemTags(item: FeedItem): unknown[] {
	if (item.tags != null) return parseJsonArray(item.tags);
	const parsed = parseJsonArray(item.tags_text);
	if (parsed.length > 0) return parsed;
	if (typeof item.tags_text !== "string") return [];
	return item.tags_text.trim().split(/\s+/).filter(Boolean);
}

export function feedScopeLabel(scope: string): string {
	if (scope === "mine") return " · my memories";
	if (scope === "theirs") return " · other people";
	return "";
}

export function trustStateLabel(trustState: string): string {
	if (trustState === "legacy_unknown") return "legacy provenance";
	if (trustState === "unreviewed") return "unreviewed";
	return trustState.replace(/_/g, " ");
}

const ORIGIN_SOURCE_LABELS: Readonly<Record<string, string>> = {
	claude: "Claude Code",
	codex: "Codex",
	"derive-batch": "Derived memory",
	mcp: "MCP",
	observer: "Observer",
	observer_summary: "Session summary",
	opencode: "OpenCode",
	pi: "Pi",
	plugin: "Plugin",
};

export function originSourceLabel(value: unknown): string {
	const source = String(value || "")
		.trim()
		.toLowerCase();
	if (!source) return "";
	return ORIGIN_SOURCE_LABELS[source] || "Other source";
}

/** What the card says instead of a name, for a memory whose author isn't known here. */
function unknownAuthorLabel(item: FeedItem): string {
	if (item.author_check === "unchecked") return "Author not checked";
	if (item.author_check !== "unconfirmed") return "";
	const deviceName = humanPresentationLabel(item.resolved_device_display_name);
	return `From ${deviceName ? `device ${deviceName}` : "another device"}, not verified`;
}

/** The Feed's line about memories without an author check. Empty when there are none. */
export function uncheckedAuthorsText(count: number): string {
	if (count <= 0) return "";
	if (count === 1) {
		return "1 memory from another device has no author check. It arrived before author checks were added, or it changed on this device later.";
	}
	return `${count.toLocaleString()} memories from other devices have no author check. They arrived before author checks were added, or they changed on this device later.`;
}

/** How the card shows the author. A memory that only claims to be this person's isn't marked as theirs. */
export function authorChipVariant(item: FeedItem): "mine" | "author" | "unchecked" {
	if (item.author_check === "unchecked") return "unchecked";
	return isShownAsOwn(item) ? "mine" : "author";
}

export function authorLabel(item: FeedItem): string {
	const unknown = unknownAuthorLabel(item);
	if (unknown) return unknown;
	if (isShownAsOwn(item)) return "You";
	const actorId = String(item.actor_id || "").trim();
	const actorName = humanPresentationLabel(item.resolved_actor_display_name);
	if (actorName) return actorName;
	return actorId || item.actor_display_name ? "Teammate" : "Unknown author";
}

export function deviceLabel(item: FeedItem, metadata: FeedItemMetadata = {}): string {
	if (isShownAsOwn(item)) return "";
	const deviceId = String(item.origin_device_id || metadata.origin_device_id || "").trim();
	if (!deviceId) return "";
	const deviceName = humanPresentationLabel(item.resolved_device_display_name);
	return deviceName ? `Device ${deviceName}` : "Shared device";
}

export function mergeFeedItems(currentItems: FeedItem[], incomingItems: FeedItem[]): FeedItem[] {
	const byKey = new Map<string, FeedItem>();
	currentItems.forEach((item) => {
		byKey.set(itemKey(item), item);
	});
	incomingItems.forEach((item) => {
		byKey.set(itemKey(item), item);
	});
	return Array.from(byKey.values()).sort((a, b) => {
		return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
	});
}

export function mergeRefreshFeedItems(
	currentItems: FeedItem[],
	firstPageItems: FeedItem[],
): FeedItem[] {
	const firstPageKeys = new Set(firstPageItems.map(itemKey));
	const olderItems = currentItems.filter((item) => !firstPageKeys.has(itemKey(item)));
	return mergeFeedItems(olderItems, firstPageItems);
}
