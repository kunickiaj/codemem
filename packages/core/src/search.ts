/**
 * FTS5 full-text search, timeline, and explain for memory items.
 *
 * FTS5 MATCH queries and BM25 scoring use raw SQL (Drizzle has no FTS5 support).
 * Dynamic filter queries use raw SQL since the filter builder returns SQL strings.
 */

import { fromJson } from "./db.js";
import {
	buildFilterClausesWithContext,
	type CheckedReadContext,
	LIVE_MEMORY_CLAUSES,
	normalizeFilterStrings,
	normalizeVisibilityValues,
	normalizeWorkspaceKinds,
} from "./filters.js";
import { parsePositiveMemoryId } from "./integers.js";
import { timeLookupPart } from "./lookup-timing.js";
import { inferMemoryRole } from "./memory-quality.js";
import { inOneSnapshot, resolveOwnershipFilterContext, withoutDedupKey } from "./memory-reads.js";
import { projectMatchesFilter } from "./project.js";
import { projectCandidateIds } from "./project-candidates.js";
import { sanitizeSearchQuery } from "./query-sanitizer.js";
import { memoryLooksRecapLike, queryPrefersRecap, recapPenaltyMultiplier } from "./recap-policy.js";
import { findByConcept, findByFile, type RefQueryOptions } from "./ref-queries.js";
import type { ScopeVisibilityOptions } from "./scope-visibility.js";
import type { PackSemanticExecutor } from "./semantic/semantic-executor-seam.js";
import { shownProjects, withWithheldSessions } from "./session-reads.js";
import { canonicalMemoryKind, summaryContinuityFilter } from "./summary-memory.js";
import { rankTextMatches } from "./text-ranking.js";
import type {
	ExplainError,
	ExplainItem,
	ExplainResponse,
	MemoryFilters,
	MemoryItem,
	MemoryItemResponse,
	MemoryResult,
	PackTraceCandidateScores,
	TimelineItemResponse,
} from "./types.js";

export interface ExplainOptions {
	includePackContext?: boolean;
}

/** Structural type for the store parameter (avoids circular import). */
export interface StoreHandle {
	semanticSearchAsync?: PackSemanticExecutor["search"];
	/**
	 * Take a hold on who a pack request is for, before anything is retrieved for it. Null
	 * or absent when the store does not hold requests to an Identity.
	 */
	beginPackDelivery?(): import("./pack-worker/pack-delivery-proof.js").PackDeliveryGuard | null;
	/**
	 * Assemble a pack away from this thread and check that it may be delivered. Resolves to
	 * null when the store does not do that or could not, and the caller assembles it itself.
	 */
	assemblePackOffThread?(
		request: import("./pack.js").PackAssemblyRequest,
		options?: { signal?: AbortSignal },
	): Promise<import("./held-pack.js").HeldPack | null>;
	/** The file this handle's connection opened. Without it, a pack from a file isn't released. */
	databaseFile?(): import("./database-file-identity.js").DatabaseFileIdentity | null;
	readonly db: import("better-sqlite3").Database;
	readonly actorId: string;
	readonly deviceId: string;
	scopeResolutionDeviceContext?(): ScopeVisibilityOptions;
	get(memoryId: number): MemoryItemResponse | null;
	memoryOwnedBySelf(item: MemoryItem | MemoryResult | Record<string, unknown>): boolean;
	sameActorPeerIds?(): string[];
	buildOwnershipPredicate?(): (
		item: MemoryItem | MemoryResult | Record<string, unknown>,
	) => boolean;
	recent(
		limit?: number,
		filters?: MemoryFilters | null,
		offset?: number,
		summarySessionId?: number | null,
	): MemoryItemResponse[];
	recentByKinds(
		kinds: string[],
		limit?: number,
		filters?: MemoryFilters | null,
		offset?: number,
		summarySessionId?: number | null,
	): MemoryItemResponse[];
}

const MEMORY_KIND_BONUS: Record<string, number> = {
	session_summary: 0.25,
	decision: 0.2,
	feature: 0.18,
	bugfix: 0.18,
	refactor: 0.17,
	note: 0.15,
	change: 0.12,
	discovery: 0.12,
	observation: 0.1,
	exploration: 0.1,
	entities: 0.05,
};

export function ownershipFilterContext(
	store: StoreHandle,
	options: ScopeVisibilityOptions = store.scopeResolutionDeviceContext?.() ?? {},
): CheckedReadContext {
	const { db, actorId, deviceId } = store;
	const sameActorPeerIds = () => store.sameActorPeerIds?.() ?? [];
	return resolveOwnershipFilterContext({ db, actorId, deviceId, sameActorPeerIds }, options);
}

const PERSONAL_FIRST_BONUS = 0.45;
const TRUST_BIAS_LEGACY_UNKNOWN_PENALTY = 0.18;
const TRUST_BIAS_UNREVIEWED_PENALTY = 0.12;
const WIDEN_SHARED_DEFAULT_MIN_PERSONAL_RESULTS = 3;
const WIDEN_SHARED_DEFAULT_MIN_PERSONAL_SCORE = 0.0;
const WIDEN_SHARED_MAX_SHARED_RESULTS = 2;
const WIDEN_PROJECT_DEFAULT_MIN_RESULTS = 3;
const WIDEN_PROJECT_DEFAULT_MIN_SCORE = 0.0;
const WIDEN_PROJECT_DEFAULT_MAX_RESULTS = 3;
const NON_SUMMARY_RECAP_PENALTY = 2.5;
const NON_SUMMARY_OBSERVER_RECAP_PENALTY = 6.5;
const NON_TASK_TASKLIKE_PENALTY = 0.35;
const DURABLE_ROLE_BONUS = 0.12;
const GENERAL_ROLE_BONUS = 0.05;
const EPHEMERAL_ROLE_PENALTY = 0.45;
const EXPLICIT_RECAP_ROLE_BONUS = 0.08;
const MAX_TIMELINE_DEPTH = 200;
const PERSONAL_QUERY_PATTERNS = [
	/\bwhat did i\b/i,
	/\bmy notes\b/i,
	/\bmy last session\b/i,
	/\bmy machine\b/i,
];

/** FTS5 operators that must be stripped from user queries. */
const FTS5_OPERATORS = new Set(["or", "and", "not", "near", "phrase"]);

/** Low-signal filler words that should not dominate FTS candidate generation. */
const SEARCH_QUERY_STOP_WORDS = new Set([
	"a",
	"about",
	"an",
	"and",
	"catch",
	"continue",
	"did",
	"do",
	"for",
	"happened",
	"how",
	"i",
	"last",
	"me",
	"on",
	"previous",
	"the",
	"time",
	"up",
	"we",
	"what",
	"where",
	"work",
	"worked",
	"working",
]);

/**
 * Expand a user query string into an FTS5 MATCH expression.
 *
 * Extracts alphanumeric tokens, filters out FTS5 operators,
 * and joins multiple tokens with OR for broader matching.
 */
export function expandQuery(query: string): string {
	const rawTokens = query.match(/[\p{L}\p{N}_]+/gu);
	if (!rawTokens) return "";
	const operatorFiltered = rawTokens.filter((token) => {
		const lowered = token.toLowerCase();
		return !FTS5_OPERATORS.has(lowered);
	});
	const tokens = operatorFiltered.filter((token) => {
		const lowered = token.toLowerCase();
		return !SEARCH_QUERY_STOP_WORDS.has(lowered);
	});
	const effectiveTokens = tokens.length > 0 ? tokens : operatorFiltered;
	if (effectiveTokens.length === 0) return "";
	if (effectiveTokens.length === 1) return effectiveTokens[0] as string;
	return effectiveTokens.join(" OR ");
}

/**
 * Scripts the FTS5 unicode61 tokenizer keeps as one token per run.
 *
 * A CJK run like "内存溢出问题" is indexed as a single token, so a query token
 * such as "溢出" never matches it through MATCH. Hangul runs behave the same
 * way ("검색" inside "한국어검색기능"). Those queries need a substring
 * fallback instead.
 */
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/**
 * Kana marks that Unicode assigns to no single script: the long-vowel mark ー, its
 * halfwidth form ｰ and the halfwidth voicing marks ﾞ and ﾟ. unicode61 indexes them as
 * part of the word, so a query must not split there: "サーバー" would leave only
 * single characters, which are too short to search for.
 */
const KANA_MARKS = "ー\\uFF70\\uFF9E\\uFF9F";
const KATAKANA_WORD = `\\p{Script=Katakana}[\\p{Script=Katakana}${KANA_MARKS}]+`;
const CJK_CHARACTER = `[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}${KANA_MARKS}]`;
/**
 * A Katakana word is its own segment, so "サーバー障害" searches for both words. A lone
 * Katakana character stays with its neighbors, as in "霞ヶ関".
 */
const QUERY_SEGMENT_RE = new RegExp(
	`${KATAKANA_WORD}|(?:(?!${KATAKANA_WORD})${CJK_CHARACTER})+|[A-Za-z0-9_]+`,
	"gu",
);
const KATAKANA_WORD_RE = new RegExp(`^${KATAKANA_WORD}$`, "u");
const LONG_SCRIPT_RUN = 4;
const MAX_FALLBACK_TERMS = 12;
/**
 * Work budget for the substring fallback. The fallback's instr() tests are a
 * linear scan over title/body/tags text, so the work per query is bounded
 * before any term matching, in visits rather than matches:
 *   1. Visits: at most this many newest rows overall are examined
 *      (created_at order, matching the (created_at, id) index). The cap is
 *      applied BEFORE filters, so a selective filtered miss (e.g. a project
 *      with no rows) cannot walk the whole store: visits stay constant no
 *      matter how selective the filters are.
 *   2. Candidates: at most this many newest rows pass the filters — by
 *      construction at most the visit count.
 *   3. Bytes: at most this many bytes of title/body/tags text, counted with
 *      octet_length() (SQLite length() counts characters, which understates
 *      multibyte text) and enforced as a cumulative budget in SQL, so the
 *      row that crosses the limit is excluded before any term matching.
 * Anything outside the window is simply not substring-matched — the indexed
 * FTS path is unaffected. Exports exist for the large-store regression tests.
 */
export const MAX_FALLBACK_VISIT_ROWS = 5000;
export const MAX_FALLBACK_CANDIDATE_ROWS = MAX_FALLBACK_VISIT_ROWS;
export const MAX_FALLBACK_SCAN_BYTES = 8 * 1024 * 1024;

function hasFallbackScriptQuery(query: string): boolean {
	return CJK_SCRIPT_RE.test(query);
}

/**
 * Split a query into substring-fallback terms.
 *
 * Segments on script boundaries so "修复hook乱码" becomes three terms, and
 * decomposes long runs because the whole run would require an exact substring
 * match (see fragmentLength).
 */
/** ASCII parity with expandQuery: FTS operators and stop words must not
 * become substring terms (whole-segment, case-insensitive comparison). */
function isIgnoredAsciiSegment(segment: string): boolean {
	if (!/^[A-Za-z0-9_]+$/u.test(segment)) return false;
	const lowered = segment.toLowerCase();
	return FTS5_OPERATORS.has(lowered) || SEARCH_QUERY_STOP_WORDS.has(lowered);
}

/** Evenly spread `cap` picks across items so head and tail both survive. */
function spreadCap<T>(items: T[], cap: number): T[] {
	if (items.length <= cap) return items;
	const picked: T[] = [];
	for (let slot = 0; slot < cap; slot += 1) {
		const index = Math.round((slot * (items.length - 1)) / (cap - 1));
		const item = items[index];
		if (item !== undefined && !picked.includes(item)) picked.push(item);
	}
	return picked;
}

/**
 * How long the pieces of a long run are, or null when the run is searched whole.
 * Two Katakana characters, such as "ター", occur in many unrelated words, so
 * Katakana uses three where Han and Hangul use two.
 */
function fragmentLength(segment: string): number | null {
	if (segment.length <= LONG_SCRIPT_RUN) return null;
	if (KATAKANA_WORD_RE.test(segment)) return 3;
	return /^[\p{Script=Han}\p{Script=Hangul}]+$/u.test(segment) ? 2 : null;
}

function substringTerms(query: string): string[] {
	const segments = query.match(QUERY_SEGMENT_RE) ?? [];
	const terms: string[] = [];
	for (const segment of segments) {
		const length = fragmentLength(segment);
		if (length !== null) {
			for (let index = 0; index + length <= segment.length; index += 1) {
				terms.push(segment.slice(index, index + length));
			}
			continue;
		}
		if (segment.length >= 2 && !isIgnoredAsciiSegment(segment)) terms.push(segment);
	}
	const unique = [...new Set(terms)];
	if (unique.length === 0) {
		const single = query.trim();
		return single.length === 1 ? [single] : [];
	}
	// Spread the allowance across the whole query instead of keeping only the
	// head: a row matching solely a late fragment must still be reachable.
	return spreadCap(unique, MAX_FALLBACK_TERMS);
}

/**
 * Compute a recency score for a memory based on its creation timestamp.
 *
 * Returns a value in (0, 1] where 1.0 means "just created" and the
 * score decays with a 7-day half-life: score = 1 / (1 + days_ago / 7).
 */
export function recencyScore(createdAt: string, now?: Date): number {
	const parsed = Date.parse(createdAt);
	if (Number.isNaN(parsed)) return 0.0;

	const referenceNow = now ?? new Date();
	const ageDays = Math.max(0, Math.floor((referenceNow.getTime() - parsed) / 86_400_000));
	return 1.0 / (1.0 + ageDays / 7.0);
}

/**
 * Return a scoring bonus for a memory kind.
 *
 * Higher-signal kinds (decisions, features) get a larger bonus.
 * Unknown or null kinds return 0.
 */
export function kindBonus(kind: string | null): number {
	if (!kind) return 0.0;
	return MEMORY_KIND_BONUS[kind.trim().toLowerCase()] ?? 0.0;
}

function personalFirstEnabled(filters: MemoryFilters | undefined): boolean {
	if (!filters || filters.personal_first === undefined) return true;
	const value = filters.personal_first;
	if (typeof value === "string") {
		const lowered = value.trim().toLowerCase();
		if (["0", "false", "no", "off"].includes(lowered)) return false;
		if (["1", "true", "yes", "on"].includes(lowered)) return true;
	}
	return Boolean(value);
}

function trustBiasMode(filters: MemoryFilters | undefined): "off" | "soft" {
	const value = String(filters?.trust_bias ?? "off")
		.trim()
		.toLowerCase();
	return value === "soft" ? "soft" : "off";
}

function clampTimelineDepth(value: number): number {
	if (value === Number.POSITIVE_INFINITY) return MAX_TIMELINE_DEPTH;
	if (!Number.isFinite(value)) return 0;
	return Math.min(Math.max(0, Math.trunc(value)), MAX_TIMELINE_DEPTH);
}

function widenSharedWhenWeakEnabled(filters: MemoryFilters | undefined): boolean {
	if (!filters || filters.widen_shared_when_weak === undefined) return false;
	const value = filters.widen_shared_when_weak;
	if (typeof value === "string") {
		const lowered = value.trim().toLowerCase();
		if (["0", "false", "no", "off"].includes(lowered)) return false;
		if (["1", "true", "yes", "on"].includes(lowered)) return true;
	}
	return Boolean(value);
}

function widenSharedMinPersonalResults(filters: MemoryFilters | undefined): number {
	const value = filters?.widen_shared_min_personal_results;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return WIDEN_SHARED_DEFAULT_MIN_PERSONAL_RESULTS;
	}
	return Math.max(1, Math.trunc(value));
}

function widenSharedMinPersonalScore(filters: MemoryFilters | undefined): number {
	const value = filters?.widen_shared_min_personal_score;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return WIDEN_SHARED_DEFAULT_MIN_PERSONAL_SCORE;
	}
	return Math.max(0, value);
}

function queryBlocksSharedWidening(query: string): boolean {
	return PERSONAL_QUERY_PATTERNS.some((pattern) => pattern.test(query));
}

function filtersBlockSharedWidening(filters: MemoryFilters | undefined): boolean {
	if (!filters) return false;
	const ownershipScope = String(filters.ownership_scope ?? "")
		.trim()
		.toLowerCase();
	if (ownershipScope === "mine" || ownershipScope === "theirs") return true;
	const includeVisibility = normalizeVisibilityValues(
		filters.include_visibility ?? filters.visibility,
	);
	const excludeVisibility = normalizeVisibilityValues(filters.exclude_visibility);
	const includeWorkspaceIds = normalizeFilterStrings(filters.include_workspace_ids);
	const excludeWorkspaceIds = normalizeFilterStrings(filters.exclude_workspace_ids);
	const includeWorkspaceKinds = normalizeWorkspaceKinds(filters.include_workspace_kinds);
	const excludeWorkspaceKinds = normalizeWorkspaceKinds(filters.exclude_workspace_kinds);
	if (includeVisibility.length || includeWorkspaceIds.length || includeWorkspaceKinds.length)
		return true;
	if (excludeVisibility.includes("private") || excludeVisibility.includes("shared")) return true;
	if (excludeWorkspaceKinds.includes("shared") || excludeWorkspaceKinds.includes("personal")) {
		return true;
	}
	return excludeWorkspaceIds.some(
		(value) => value.startsWith("personal:") || value.startsWith("shared:"),
	);
}

function sharedWideningFilters(filters: MemoryFilters | undefined): MemoryFilters {
	return {
		...(filters ?? {}),
		visibility: undefined,
		ownership_scope: undefined,
		include_visibility: ["shared"],
		include_workspace_kinds: ["shared"],
		personal_first: false,
		widen_shared_when_weak: false,
	};
}

function widenProjectWhenWeakEnabled(filters: MemoryFilters | undefined): boolean {
	if (!filters || filters.widen_project_when_weak === undefined) return false;
	const value = filters.widen_project_when_weak;
	if (typeof value === "string") {
		const lowered = value.trim().toLowerCase();
		if (["0", "false", "no", "off"].includes(lowered)) return false;
		if (["1", "true", "yes", "on"].includes(lowered)) return true;
	}
	return Boolean(value);
}

function widenProjectMinResults(filters: MemoryFilters | undefined): number {
	const value = filters?.widen_project_min_results;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return WIDEN_PROJECT_DEFAULT_MIN_RESULTS;
	}
	return Math.max(1, Math.trunc(value));
}

function widenProjectMinScore(filters: MemoryFilters | undefined): number {
	const value = filters?.widen_project_min_score;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return WIDEN_PROJECT_DEFAULT_MIN_SCORE;
	}
	return Math.max(0, value);
}

function widenProjectMaxResults(filters: MemoryFilters | undefined): number {
	const value = filters?.widen_project_max_results;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return WIDEN_PROJECT_DEFAULT_MAX_RESULTS;
	}
	return Math.max(1, Math.trunc(value));
}

function queryBlocksProjectWidening(query: string): boolean {
	// A query that names real paths (contains `/` in a token) is almost always
	// scoped to the current project; cross-project broadening is noise, not help.
	// `queryPathHints` is intentionally loose and also classifies plain-English
	// tokens like "oauth v2.1" as hints via the `.` rule, so we filter down to
	// tokens that actually look like directory paths before short-circuiting.
	return queryPathHints(query).some((token) => token.includes("/"));
}

function projectWideningFilters(filters: MemoryFilters | undefined): MemoryFilters {
	return {
		...(filters ?? {}),
		project: undefined,
		widen_project_when_weak: false,
		widen_shared_when_weak: false,
	};
}

function markProjectWideningMetadata(store: StoreHandle, items: MemoryResult[]): MemoryResult[] {
	if (items.length === 0) return items;
	const projects = loadProjects(store, items);
	return items.map((item) => {
		const sourceProject = projects.get(item.id) ?? null;
		return {
			...item,
			metadata: {
				...(item.metadata ?? {}),
				widened_from_project: true,
				...(sourceProject ? { source_project: sourceProject } : {}),
			},
		};
	});
}

function markWideningMetadata(items: MemoryResult[]): MemoryResult[] {
	return items.map((item) => ({
		...item,
		metadata: { ...(item.metadata ?? {}), widened_from_shared: true },
	}));
}

function personalBias(
	ownedByOwner: (item: MemoryResult) => boolean,
	item: MemoryResult,
	filters: MemoryFilters | undefined,
): number {
	if (!personalFirstEnabled(filters)) return 0.0;
	return ownedByOwner(item) ? PERSONAL_FIRST_BONUS : 0.0;
}

function searchQueryLooksTaskLike(query: string): boolean {
	const lowered = query.toLowerCase();
	for (const phrase of [
		"what should",
		"what do next",
		"next step",
		"next steps",
		"todo",
		"to do",
		"follow up",
		"continue",
	]) {
		if (lowered.includes(phrase)) return true;
	}
	return false;
}

function searchQueryLooksDecisionLike(query: string): boolean {
	const lowered = query.toLowerCase();
	for (const phrase of ["what did we decide", "decision", "why did we", "rationale", "tradeoff"]) {
		if (lowered.includes(phrase)) return true;
	}
	return false;
}

function searchQueryLooksTroubleshootingLike(query: string): boolean {
	const lowered = query.toLowerCase();
	const wordTokens = new Set(lowered.match(/[a-z0-9_]+/g) ?? []);
	for (const phrase of [
		"root cause",
		"what was the fix",
		"fix for",
		"how did we fix",
		"how did we debug",
		"what happened last time",
		"regression",
	]) {
		if (lowered.includes(phrase)) return true;
	}
	if (wordTokens.has("bug") || wordTokens.has("bugs")) return true;
	return false;
}

function searchQueryLooksContinuationLike(query: string): boolean {
	const lowered = query.toLowerCase();
	for (const phrase of [
		"what should we do next",
		"what remains",
		"continue",
		"next step",
		"next steps",
		"follow up",
	]) {
		if (lowered.includes(phrase)) return true;
	}
	return false;
}

function qualityDimensionBoost(
	item: MemoryResult,
	context: Pick<PreparedScoringInputs, "decisionLike" | "troubleshootingLike" | "continuationLike">,
): number {
	const { decisionLike, troubleshootingLike, continuationLike } = context;
	if (!decisionLike && !troubleshootingLike && !continuationLike) return 0.0;
	let boost = 0.0;
	if (decisionLike) {
		if (item.kind === "decision") boost += 0.2;
		if (item.kind === "discovery") boost += 0.08;
	}
	if (troubleshootingLike) {
		if (item.kind === "bugfix") boost += 0.24;
		if (item.kind === "discovery") boost += 0.16;
		if (item.kind === "decision") boost += 0.04;
	}
	if (continuationLike) {
		if (item.kind === "decision") boost += 0.1;
		if (item.kind === "feature") boost += 0.08;
		if (item.kind === "discovery") boost += 0.06;
	}
	return boost;
}

function roleAdjustmentForSearch(
	item: MemoryResult,
	preferSummary: boolean,
	taskLikeQuery: boolean,
): number {
	const inferred = inferMemoryRole({
		kind: item.kind,
		title: item.title,
		body_text: item.body_text,
		metadata: item.metadata,
	});
	if (preferSummary) {
		if (inferred.role === "recap") return EXPLICIT_RECAP_ROLE_BONUS;
		if (inferred.role === "ephemeral") return -0.1;
		return 0.0;
	}
	if (inferred.role === "durable") return DURABLE_ROLE_BONUS;
	if (inferred.role === "general") return GENERAL_ROLE_BONUS;
	if (taskLikeQuery && inferred.role === "ephemeral") return 0.0;
	if (inferred.role === "ephemeral") return -EPHEMERAL_ROLE_PENALTY;
	return 0.0;
}

function recapPenaltyForSearch(item: MemoryResult, preferSummary: boolean): number {
	if (preferSummary || !memoryLooksRecapLike(item)) return 0.0;
	const metadata = item.metadata ?? {};
	const multiplier = recapPenaltyMultiplier(item, preferSummary);
	if (metadata.source === "observer_summary")
		return NON_SUMMARY_OBSERVER_RECAP_PENALTY * multiplier;
	if (typeof metadata.request === "string" && typeof metadata.completed === "string") {
		return NON_SUMMARY_OBSERVER_RECAP_PENALTY * multiplier;
	}
	return NON_SUMMARY_RECAP_PENALTY * multiplier;
}

function itemLooksTaskLikeForSearch(item: MemoryResult): boolean {
	const text = `${item.title} ${item.body_text}`.toLowerCase();
	for (const marker of [
		"next step",
		"next steps",
		"follow-up",
		"follow up",
		"todo",
		"to do",
		"continue",
		"should do",
		"should we",
	]) {
		if (text.includes(marker)) return true;
	}
	return false;
}

function sharedTrustPenalty(
	ownedByOwner: (item: MemoryResult) => boolean,
	item: MemoryResult,
	filters: MemoryFilters | undefined,
): number {
	if (trustBiasMode(filters) !== "soft") return 0.0;
	if (ownedByOwner(item)) return 0.0;
	const metadata = item.metadata ?? {};
	const visibility = String(metadata.visibility ?? "")
		.trim()
		.toLowerCase();
	const workspaceKind = String(metadata.workspace_kind ?? "")
		.trim()
		.toLowerCase();
	if (visibility !== "shared" && workspaceKind !== "shared") return 0.0;
	const trustState = String(metadata.trust_state ?? "trusted")
		.trim()
		.toLowerCase();
	if (trustState === "legacy_unknown") return TRUST_BIAS_LEGACY_UNKNOWN_PENALTY;
	if (trustState === "unreviewed") return TRUST_BIAS_UNREVIEWED_PENALTY;
	return 0.0;
}

function canonicalPath(rawPath: string): string {
	let path = rawPath.trim().replaceAll("\\", "/");
	if (path.startsWith("./")) {
		path = path.slice(2);
	}
	const parts = path.split("/").filter((part) => part && part !== ".");
	if (parts.length === 0) return "";
	return parts.join("/").toLowerCase();
}

function pathSegments(path: string): string[] {
	const canonical = canonicalPath(path);
	if (!canonical) return [];
	return canonical.split("/");
}

function pathBasename(path: string): string {
	const segments = pathSegments(path);
	if (segments.length === 0) return "";
	return segments[segments.length - 1] ?? "";
}

function pathSegmentsOverlap(a: string[], b: string[]): boolean {
	if (a.length === 0 || b.length === 0) return false;
	if (a.length <= b.length) {
		return b.slice(b.length - a.length).join("/") === a.join("/");
	}
	return a.slice(a.length - b.length).join("/") === b.join("/");
}

function normalizeWorkingSetPaths(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const normalized: string[] = [];
	const seen = new Set<string>();
	for (const raw of value) {
		if (typeof raw !== "string") continue;
		const path = canonicalPath(raw);
		if (!path || seen.has(path)) continue;
		seen.add(path);
		normalized.push(path);
	}
	return normalized;
}

function memoryFilesModified(item: MemoryResult): string[] {
	const metadata = item.metadata ?? {};
	const rawPaths = metadata.files_modified;
	if (!Array.isArray(rawPaths)) return [];
	const normalized: string[] = [];
	for (const raw of rawPaths) {
		if (typeof raw !== "string") continue;
		const path = canonicalPath(raw);
		if (path) normalized.push(path);
	}
	return normalized;
}

function memoryFilesTouched(item: MemoryResult): string[] {
	const metadata = item.metadata ?? {};
	const collected: string[] = [];
	for (const key of ["files_modified", "files_read"] as const) {
		const rawPaths = metadata[key];
		if (!Array.isArray(rawPaths)) continue;
		for (const raw of rawPaths) {
			if (typeof raw !== "string") continue;
			const path = canonicalPath(raw);
			if (path) collected.push(path);
		}
	}
	return [...new Set(collected)];
}

function queryPathHints(query: string): string[] {
	const rawTokens = query.match(/[A-Za-z0-9_./-]+/g) ?? [];
	const paths = rawTokens
		.map((token) => token.trim())
		.filter((token) => token.includes("/") || token.includes("."));
	return [...new Set(paths)];
}

function queryConceptHints(query: string): string[] {
	const rawTokens = query.match(/[A-Za-z0-9_./-]+/g) ?? [];
	const contentTokens = rawTokens
		.map((token) => token.trim().toLowerCase())
		.filter(
			(token) =>
				token.length > 2 &&
				!token.includes("/") &&
				!token.includes(".") &&
				!FTS5_OPERATORS.has(token) &&
				!SEARCH_QUERY_STOP_WORDS.has(token),
		);
	const uniqueTokens = [...new Set(contentTokens)];
	return uniqueTokens.length === 1 ? uniqueTokens : [];
}

function queryPathOverlapBoost(item: MemoryResult, context: PreparedScoringInputs): number {
	if (context.queryPathSegments.length === 0) return 0.0;
	const itemPaths = memoryFilesTouched(item);
	if (itemPaths.length === 0) return 0.0;
	const itemSegments = itemPaths.map((path) => pathSegments(path));
	let directHits = 0;
	for (const itemSegment of itemSegments) {
		if (
			context.queryPathSegments.some((hintSegment) => pathSegmentsOverlap(itemSegment, hintSegment))
		) {
			directHits += 1;
		}
	}
	const itemBasenames = new Set(itemPaths.map((path) => pathBasename(path)).filter(Boolean));
	let basenameHits = 0;
	for (const basename of itemBasenames) {
		if (context.queryPathBasenames.has(basename)) basenameHits += 1;
	}
	const boost = directHits * 0.18 + basenameHits * 0.06;
	return Math.min(0.18, boost);
}

export function rowToMemoryResult(
	row: Record<string, unknown>,
	preserveFilteredKind: boolean,
): MemoryResult {
	const metadata: Record<string, unknown> = {
		...fromJson(row.metadata_json as string | null),
	};
	for (const key of [
		"actor_id",
		"actor_display_name",
		"visibility",
		"workspace_id",
		"workspace_kind",
		"origin_device_id",
		"origin_source",
		"trust_state",
	] as const) {
		const value = row[key];
		if (value != null) metadata[key] = value;
	}

	for (const key of ["files_modified", "files_read", "concepts"] as const) {
		const raw = row[key];
		if (typeof raw !== "string") continue;
		try {
			const parsed: unknown = JSON.parse(raw);
			if (Array.isArray(parsed)) metadata[key] ??= parsed;
		} catch {
			// not valid JSON — ignore
		}
	}

	return {
		id: row.id as number,
		kind: preserveFilteredKind
			? (row.kind as string)
			: canonicalMemoryKind(row.kind as string, metadata),
		title: row.title as string,
		body_text: row.body_text as string,
		confidence: row.confidence as number,
		created_at: row.created_at as string,
		updated_at: row.updated_at as string,
		tags_text: (row.tags_text as string) ?? "",
		score: Number(row.score ?? 0),
		session_id: row.session_id as number,
		metadata,
		narrative: (row.narrative as string | null) ?? null,
		facts: (row.facts as string | null) ?? null,
	};
}

function fetchResultsByIds(
	store: StoreHandle,
	ids: number[],
	filters: MemoryFilters | undefined,
	preserveFilteredKind: boolean,
	readContext: CheckedReadContext,
): MemoryResult[] {
	if (ids.length === 0) return [];
	const placeholders = ids.map(() => "?").join(", ");
	const params: unknown[] = [...ids];
	const whereClauses = [`memory_items.id IN (${placeholders})`, ...LIVE_MEMORY_CLAUSES];
	const filterResult = buildFilterClausesWithContext(filters, readContext);
	whereClauses.push(...filterResult.clauses);
	params.push(...filterResult.params);
	const joinClause = filterResult.joinSessions
		? "JOIN sessions ON sessions.id = memory_items.session_id"
		: "";
	const rows = store.db
		.prepare(
			`SELECT memory_items.*, 0 AS score
			 FROM memory_items
			 ${joinClause}
			 WHERE ${whereClauses.join(" AND ")}`,
		)
		.all(...params) as Record<string, unknown>[];
	return rows.map((row) => rowToMemoryResult(row, preserveFilteredKind));
}

/**
 * Boost score for memories whose files_modified overlap the current working set.
 *
 * Operates on in-memory metadata from already-fetched results, NOT the
 * memory_file_refs junction table. The junction table is used at candidate
 * sourcing time (see findCandidatesByFile and pack.ts integration) to pull
 * in memories that FTS/vector search missed. This reranker then scores them
 * alongside all other candidates using the metadata they already carry.
 */
function workingSetOverlapBoost(item: MemoryResult, context: PreparedScoringInputs): number {
	if (context.workingSetPathSegments.length === 0) return 0.0;
	const itemPaths = memoryFilesModified(item);
	if (itemPaths.length === 0) return 0.0;

	const itemPathSegments = [...new Set(itemPaths)].map((path) => pathSegments(path));
	const itemBasenames = new Set(itemPaths.map((path) => pathBasename(path)).filter(Boolean));

	let directHits = 0;
	for (const itemSegment of itemPathSegments) {
		if (
			context.workingSetPathSegments.some((wsSegment) =>
				pathSegmentsOverlap(itemSegment, wsSegment),
			)
		) {
			directHits += 1;
		}
	}

	let basenameHits = 0;
	for (const basename of itemBasenames) {
		if (context.workingSetPathBasenames.has(basename)) basenameHits += 1;
	}

	const boost = directHits * 0.16 + basenameHits * 0.06;
	return Math.min(0.32, boost);
}

/**
 * Build an ownership predicate from `store`, falling back to a closure over
 * `memoryOwnedBySelf` when the optional `buildOwnershipPredicate` method is
 * not implemented. The fallback path preserves correctness for older
 * `StoreHandle` implementers (e.g. external JS callers compiled against a
 * prior version of this interface) at the cost of re-querying sync_peers
 * per item.
 */
function ownershipPredicateFor(
	store: StoreHandle,
): (item: MemoryItem | MemoryResult | Record<string, unknown>) => boolean {
	if (typeof store.buildOwnershipPredicate === "function") {
		return store.buildOwnershipPredicate();
	}
	return (item) => store.memoryOwnedBySelf(item);
}

export interface PreparedScoringInputs {
	readonly continuationLike: boolean;
	readonly decisionLike: boolean;
	readonly preferSummary: boolean;
	readonly queryPathBasenames: ReadonlySet<string>;
	readonly queryPathSegments: readonly string[][];
	readonly taskLikeQuery: boolean;
	readonly troubleshootingLike: boolean;
	readonly workingSetPathBasenames: ReadonlySet<string>;
	readonly workingSetPathSegments: readonly string[][];
}

export function prepareScoringInputs(
	filters: MemoryFilters | undefined,
	query: string,
): PreparedScoringInputs {
	const workingSetPaths = normalizeWorkingSetPaths(filters?.working_set_paths);
	const queryPaths = queryPathHints(query)
		.map((path) => canonicalPath(path))
		.filter(Boolean);
	return {
		continuationLike: searchQueryLooksContinuationLike(query),
		decisionLike: searchQueryLooksDecisionLike(query),
		preferSummary: queryPrefersRecap(query),
		queryPathBasenames: new Set(queryPaths.map((path) => pathBasename(path)).filter(Boolean)),
		queryPathSegments: queryPaths.map((path) => pathSegments(path)),
		taskLikeQuery: searchQueryLooksTaskLike(query),
		troubleshootingLike: searchQueryLooksTroubleshootingLike(query),
		workingSetPathBasenames: new Set(
			workingSetPaths.map((path) => pathBasename(path)).filter(Boolean),
		),
		workingSetPathSegments: [...new Set(workingSetPaths)].map((path) => pathSegments(path)),
	};
}

export function scoreResult(
	store: StoreHandle,
	item: MemoryResult,
	filters?: MemoryFilters,
	query = "",
	referenceNow = new Date(),
	ownedByOwner?: (item: MemoryResult) => boolean,
	preparedInputs?: PreparedScoringInputs,
): PackTraceCandidateScores {
	const ownership = ownedByOwner ?? ownershipPredicateFor(store);
	const context = preparedInputs ?? prepareScoringInputs(filters, query);
	const recency = recencyScore(item.created_at, referenceNow);
	const kind = kindBonus(item.kind);
	const qualityBoost = qualityDimensionBoost(item, context);
	const roleAdjustment = roleAdjustmentForSearch(
		item,
		context.preferSummary,
		context.taskLikeQuery,
	);
	const workingSetOverlap = workingSetOverlapBoost(item, context);
	const queryPathOverlap = queryPathOverlapBoost(item, context);
	const personalBiasValue = personalBias(ownership, item, filters);
	const sharedTrustPenaltyValue = sharedTrustPenalty(ownership, item, filters);
	const recapPenalty = recapPenaltyForSearch(item, context.preferSummary);
	const tasklikePenalty =
		!context.taskLikeQuery && itemLooksTaskLikeForSearch(item) ? NON_TASK_TASKLIKE_PENALTY : 0.0;
	const baseScore = Number.isFinite(item.score) ? item.score : null;
	const combinedScore =
		baseScore == null
			? null
			: baseScore * 1.5 +
				recency +
				kind +
				qualityBoost +
				roleAdjustment +
				workingSetOverlap +
				queryPathOverlap +
				personalBiasValue -
				sharedTrustPenaltyValue -
				recapPenalty -
				tasklikePenalty;

	return {
		base_score: baseScore,
		combined_score: combinedScore,
		recency,
		kind_bonus: kind,
		quality_boost: qualityBoost,
		role_adjustment: roleAdjustment,
		working_set_overlap: workingSetOverlap,
		query_path_overlap: queryPathOverlap,
		personal_bias: personalBiasValue,
		shared_trust_penalty: sharedTrustPenaltyValue,
		recap_penalty: recapPenalty,
		tasklike_penalty: tasklikePenalty,
		text_overlap: 0,
		tag_overlap: 0,
	};
}

/**
 * Re-rank search results by combining BM25 score, recency, kind bonus,
 * personal bias, and shared trust penalty.
 */
export function rerankResults(
	store: StoreHandle,
	results: MemoryResult[],
	limit: number,
	filters?: MemoryFilters,
	query = "",
): MemoryResult[] {
	if (results.length === 0) return [];
	const referenceNow = new Date();
	// Snapshot ownership once per rerank pass so per-item scoring does not
	// re-query sync_peers for every candidate.
	const ownedByOwner = ownershipPredicateFor(store);
	const preparedInputs = prepareScoringInputs(filters, query);

	const scored = results.map((item) => ({
		item,
		combinedScore:
			scoreResult(store, item, filters, query, referenceNow, ownedByOwner, preparedInputs)
				.combined_score ?? Number.NEGATIVE_INFINITY,
	}));

	scored.sort((a, b) => b.combinedScore - a.combinedScore);

	return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Execute an FTS5 full-text search against memory_items.
 *
 * Uses expandQuery to prepare the MATCH expression, applies filters
 * via buildFilterClauses, and re-ranks results. Optionally widens to
 * shared workspaces when personal results are weak.
 */
export function search(
	store: StoreHandle,
	query: string,
	limit = 10,
	filters?: MemoryFilters,
	eligible: (item: MemoryResult) => boolean = () => true,
	summarySessionId?: number | null,
): MemoryResult[] {
	return timeLookupPart("keyword_search", () =>
		searchAndWiden(store, query, limit, filters, eligible, summarySessionId),
	);
}

function searchAndWiden(
	store: StoreHandle,
	query: string,
	limit: number,
	filters: MemoryFilters | undefined,
	eligible: (item: MemoryResult) => boolean,
	summarySessionId: number | null | undefined,
): MemoryResult[] {
	const effectiveQuery = sanitizeSearchQuery(query).clean_query;
	let primary = searchOnce(store, effectiveQuery, limit, filters, eligible, summarySessionId);
	if (primary.length === 0 && hasFallbackScriptQuery(effectiveQuery)) {
		primary = inOneSnapshot(store.db, () =>
			searchFallbackResults(
				store,
				effectiveQuery,
				substringTerms(effectiveQuery),
				limit,
				filters,
				eligible,
				summarySessionId,
			),
		);
	}
	const withShared = applySharedWidening(
		store,
		primary,
		effectiveQuery,
		filters,
		eligible,
		summarySessionId,
	);
	return applyProjectWidening(
		store,
		withShared,
		effectiveQuery,
		filters,
		eligible,
		summarySessionId,
	);
}

function applySharedWidening(
	store: StoreHandle,
	primary: MemoryResult[],
	effectiveQuery: string,
	filters: MemoryFilters | undefined,
	eligible: (item: MemoryResult) => boolean,
	summarySessionId: number | null | undefined,
): MemoryResult[] {
	if (
		!widenSharedWhenWeakEnabled(filters) ||
		!effectiveQuery ||
		queryBlocksSharedWidening(effectiveQuery) ||
		filtersBlockSharedWidening(filters)
	) {
		return primary;
	}

	// Snapshot ownership once for the two filter passes below; the predicate
	// captures the current sync_peers state so per-result checks stay O(1).
	const ownedByOwner = ownershipPredicateFor(store);
	const personalResults = primary.filter((item) => ownedByOwner(item));
	const strongestPersonalScore = personalResults[0]?.score ?? -Infinity;
	const personalStrongEnough =
		personalResults.length >= widenSharedMinPersonalResults(filters) &&
		strongestPersonalScore >= widenSharedMinPersonalScore(filters);
	if (personalStrongEnough) return primary;

	const shared = markWideningMetadata(
		searchOnce(
			store,
			effectiveQuery,
			WIDEN_SHARED_MAX_SHARED_RESULTS,
			sharedWideningFilters(filters),
			eligible,
			summarySessionId,
		).filter((item) => !ownedByOwner(item)),
	);
	const seen = new Set(primary.map((item) => item.id));
	const combined = [...primary];
	let addedShared = 0;
	for (const item of shared) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		combined.push(item);
		addedShared += 1;
		if (addedShared >= WIDEN_SHARED_MAX_SHARED_RESULTS) break;
	}
	return combined;
}

function applyProjectWidening(
	store: StoreHandle,
	primary: MemoryResult[],
	effectiveQuery: string,
	filters: MemoryFilters | undefined,
	eligible: (item: MemoryResult) => boolean,
	summarySessionId: number | null | undefined,
): MemoryResult[] {
	const projectFilter = filters?.project?.trim();
	if (!projectFilter) return primary;
	if (
		!widenProjectWhenWeakEnabled(filters) ||
		!effectiveQuery ||
		queryBlocksProjectWidening(effectiveQuery)
	) {
		return primary;
	}

	const primaryProjectResults = primary.filter(
		(item) => item.metadata?.widened_from_project !== true,
	);
	const strongestPrimaryScore = primaryProjectResults[0]?.score ?? -Infinity;
	const primaryStrongEnough =
		primaryProjectResults.length >= widenProjectMinResults(filters) &&
		strongestPrimaryScore >= widenProjectMinScore(filters);
	if (primaryStrongEnough) return primary;

	const maxToAdd = widenProjectMaxResults(filters);
	const candidates = searchOnce(
		store,
		effectiveQuery,
		maxToAdd * 4,
		projectWideningFilters(filters),
		eligible,
		summarySessionId,
	);
	const seen = new Set(primary.map((item) => item.id));
	const candidateProjects = loadProjects(store, candidates);

	const foreign: MemoryResult[] = [];
	for (const candidate of candidates) {
		if (seen.has(candidate.id)) continue;
		const sourceProject = candidateProjects.get(candidate.id) ?? null;
		if (sourceProject && projectMatchesFilter(projectFilter, sourceProject)) continue;
		foreign.push(candidate);
		seen.add(candidate.id);
		if (foreign.length >= maxToAdd) break;
	}
	if (foreign.length === 0) return primary;

	return [...primary, ...markProjectWideningMetadata(store, foreign)];
}

function fileHintCandidateIds(
	store: StoreHandle,
	query: string,
	scopeContext: CheckedReadContext,
	options: RefQueryOptions,
): number[] {
	return queryPathHints(query).flatMap((path) =>
		findByFile(store.db, path, () => scopeContext, options).map((row) => row.id),
	);
}

/**
 * instr() score expression: one CASE per term and column so hits accumulate.
 *
 * Column weights mirror the bm25 weights of the lexical path (1.0 / 1.0 / 0.25,
 * flattened to 1.0 / 0.6 / 0.4 to keep the title hit ahead of a body-only hit).
 * Terms bind by name (@f0..@fN) so the same placeholder can be reused in the
 * score expression and the match clause without positional drift.
 */
function fallbackScoreExpression(terms: string[]): string {
	const columnScore = (column: string, weight: number): string =>
		terms
			.map(
				(_, index) =>
					`CASE WHEN instr(lower(COALESCE(memory_items.${column}, '')), lower(@f${index})) > 0 THEN ${weight} ELSE 0 END`,
			)
			.join(" + ");
	return `(${columnScore("title", 1.0)}) + (${columnScore("body_text", 0.6)}) + (${columnScore("tags_text", 0.4)})`;
}

/** OR-joined substring test: a row qualifies when any term hits any column. */
function fallbackMatchClause(terms: string[]): string {
	return terms
		.map(
			(_, index) => `(
			instr(lower(COALESCE(memory_items.title, '')), lower(@f${index})) > 0
			 OR instr(lower(COALESCE(memory_items.body_text, '')), lower(@f${index})) > 0
			 OR instr(lower(COALESCE(memory_items.tags_text, '')), lower(@f${index})) > 0
		)`,
		)
		.join(" OR ");
}

/**
 * Substring fallback for queries the FTS5 tokenizer cannot match (CJK runs).
 *
 * Uses instr() instead of LIKE: it is a literal substring test, so %, _ and \
 * in the query need no escaping. Terms are OR-joined for candidate recall and
 * every column hit adds to the score, mirroring the OR semantics of the lexical
 * path. Filters and continuity clauses are the same ones the FTS path binds.
 *
 * Work is bounded before any term matching, in a single statement (one read
 * snapshot): a newest-rows subquery caps rows VISITED at
 * MAX_FALLBACK_VISIT_ROWS before filters run, so a selective filtered miss
 * costs O(visit cap) instead of walking the newest-first stream to
 * exhaustion. Filters then apply inside that window, and a cumulative
 * octet_length() window budget (MAX_FALLBACK_SCAN_BYTES) excludes the row
 * that crosses the byte limit before it reaches term matching. Only rows
 * inside both budgets pay the instr() cost. Matches beyond the window are
 * not returned by this path; the indexed FTS path is unaffected.
 */
function searchFallbackResults(
	store: StoreHandle,
	query: string,
	terms: string[],
	limit: number,
	filters?: MemoryFilters,
	eligible: (item: MemoryResult) => boolean = () => true,
	summarySessionId?: number | null,
): MemoryResult[] {
	if (terms.length === 0) return [];
	const effectiveLimit = Math.max(1, Math.trunc(limit));
	const queryLimit = Math.min(Math.max(effectiveLimit * 4, effectiveLimit + 8), 200);

	const scopeContext = ownershipFilterContext(store);
	const filterResult = buildFilterClausesWithContext(filters, scopeContext);
	const continuityFilter = summaryContinuityFilter(summarySessionId);
	const joinClause = filterResult.joinSessions
		? "JOIN sessions ON sessions.id = memory_items.session_id"
		: "";

	// Single statement, single read snapshot: candidate selection (visit cap,
	// filters, cumulative byte budget) and the result fetch read the same row
	// versions, so a row another connection deactivates or rescopes mid-query
	// can never be returned in a version that no longer passes the filters.
	// Filter clauses bind positionally (?); this statement binds by name so
	// the term placeholders (@fN) can be reused across score/match clauses.
	const allFilterClauses = [...filterResult.clauses, ...continuityFilter.clauses];
	const allFilterParams: unknown[] = [...filterResult.params, ...continuityFilter.params];
	const params: Record<string, unknown> = {
		visitCap: MAX_FALLBACK_VISIT_ROWS,
		maxBytes: MAX_FALLBACK_SCAN_BYTES,
		lim: queryLimit,
	};
	let filterParamIndex = 0;
	const namedFilterClauses = allFilterClauses.map((clause) =>
		clause.replace(/\?/g, () => {
			const name = `w${filterParamIndex}`;
			params[name] = allFilterParams[filterParamIndex];
			filterParamIndex += 1;
			return `@${name}`;
		}),
	);
	terms.forEach((term, index) => {
		params[`f${index}`] = term;
	});
	const byteExpr = `(octet_length(COALESCE(memory_items.title, ''))
		+ octet_length(COALESCE(memory_items.body_text, ''))
		+ octet_length(COALESCE(memory_items.tags_text, '')))`;
	const whereFilters = [...LIVE_MEMORY_CLAUSES, ...namedFilterClauses].join(" AND ");

	const sql = `
		WITH newest AS (
			SELECT memory_items.id AS id
			FROM memory_items
			ORDER BY memory_items.created_at DESC, memory_items.id DESC
			LIMIT @visitCap
		),
		candidates AS (
			SELECT memory_items.*,
				SUM(${byteExpr}) OVER (
					ORDER BY memory_items.created_at DESC, memory_items.id DESC
					ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
				) AS cum_bytes
			FROM newest
			-- Keep newest as the outer loop so a selective filter cannot scan the active index.
			CROSS JOIN memory_items ON memory_items.id = newest.id
			${joinClause}
			WHERE ${whereFilters}
		)
		SELECT memory_items.*,
			${fallbackScoreExpression(terms)} AS score,
			(1.0 / (1.0 + ((julianday('now') - julianday(memory_items.created_at)) / 7.0))) AS recency
		FROM candidates AS memory_items
		WHERE cum_bytes <= @maxBytes AND (${fallbackMatchClause(terms)})
		ORDER BY (score * 1.5 + recency) DESC, memory_items.created_at DESC, memory_items.id DESC
		LIMIT @lim
	`;

	const rows = store.db.prepare(sql).all(params) as Record<string, unknown>[];
	const preserveFilteredKind = typeof filters?.kind === "string" && filters.kind.trim().length > 0;
	const results = rows.map((row) => rowToMemoryResult(row, preserveFilteredKind)).filter(eligible);
	return rerankResults(store, results, effectiveLimit, filters, query);
}

type SearchPass = [
	store: StoreHandle,
	query: string,
	limit: number,
	filters?: MemoryFilters,
	eligible?: (item: MemoryResult) => boolean,
	summarySessionId?: number | null,
];

/** One pass of the search. Access that ends meanwhile hides later text, because one snapshot decides. */
function searchOnce(...pass: SearchPass): MemoryResult[] {
	return inOneSnapshot(pass[0].db, () => searchSnapshot(...pass));
}

/** What one pass of the search may read. All its queries share it, so they agree. */
function searchReadContext(
	store: StoreHandle,
	filters: MemoryFilters | undefined,
): CheckedReadContext {
	const context = ownershipFilterContext(store);
	return filters?.project ? withWithheldSessions(store.db, context) : context;
}

function searchSnapshot(
	...[store, query, limit, filters, eligible = () => true, summarySessionId]: SearchPass
): MemoryResult[] {
	const effectiveLimit = Math.max(1, Math.trunc(limit));
	const expanded = expandQuery(query);
	if (!expanded) return [];

	// Widen the SQL candidate set before reranking — kindBonus can promote items
	// that SQL ordering missed, so we fetch more than the final limit.
	const queryLimit = Math.min(Math.max(effectiveLimit * 4, effectiveLimit + 8), 200);

	const scopeContext = searchReadContext(store, filters);
	const filterResult = buildFilterClausesWithContext(filters, scopeContext);
	const continuityFilter = summaryContinuityFilter(summarySessionId);
	const rows = rankTextMatches(store.db, {
		match: expanded,
		join: filterResult.joinSessions ? "JOIN sessions ON sessions.id = memory_items.session_id" : "",
		clauses: [...filterResult.clauses, ...continuityFilter.clauses],
		params: [...filterResult.params, ...continuityFilter.params],
		limit: queryLimit,
		candidates: projectCandidateIds(store.db, filters),
	});
	const preserveFilteredKind = typeof filters?.kind === "string" && filters.kind.trim().length > 0;
	const results = rows.map((row) => rowToMemoryResult(row, preserveFilteredKind)).filter(eligible);
	const indexedCandidateIds = [
		...fileHintCandidateIds(store, query, scopeContext, {
			limit: queryLimit,
			project: filters?.project,
			relation: "modified",
			summarySessionId,
		}),
		...queryConceptHints(query).flatMap((concept) =>
			findByConcept(store.db, concept, () => scopeContext, {
				limit: queryLimit,
				project: filters?.project,
				since: filters?.since,
				kind: filters?.kind,
				summarySessionId,
			}).map((row) => row.id),
		),
	];
	const seenIds = new Set(results.map((item) => item.id));
	const newIds = indexedCandidateIds.filter((id) => {
		if (seenIds.has(id)) return false;
		seenIds.add(id);
		return true;
	});
	const widened =
		newIds.length > 0
			? [
					...results,
					...fetchResultsByIds(store, newIds, filters, preserveFilteredKind, scopeContext).filter(
						eligible,
					),
				]
			: results;

	return rerankResults(store, widened, effectiveLimit, filters, query);
}

/**
 * Return a chronological window of memories around an anchor.
 *
 * Finds an anchor by memoryId or query, then fetches neighbors in the
 * same session ordered by created_at.
 */
export function timeline(
	store: StoreHandle,
	query?: string | null,
	memoryId?: number | null,
	depthBefore = 3,
	depthAfter = 3,
	filters?: MemoryFilters | null,
	summarySessionId?: number | null,
): TimelineItemResponse[] {
	// Find anchor: prefer explicit memoryId, fall back to search
	let anchorRef: { id: number; session_id: number; created_at: string } | null = null;
	if (memoryId != null) {
		const row = store.get(memoryId);
		if (row) {
			anchorRef = { id: row.id, session_id: row.session_id, created_at: row.created_at };
		}
	}
	if (anchorRef == null && query) {
		// Continuity applies to anchor ranking too, so an ineligible foreign summary
		// cannot win the anchor slot and empty the timeline for eligible matches.
		const matches = search(store, query, 1, filters ?? undefined, undefined, summarySessionId);
		if (matches.length > 0) {
			const m = matches[0] as MemoryResult;
			anchorRef = {
				id: m.id,
				session_id: m.session_id,
				created_at: m.created_at,
			};
		}
	}
	if (anchorRef == null) {
		return [];
	}

	const anchor = anchorRef;
	return inOneSnapshot(store.db, () =>
		timelineAround(store, anchor, depthBefore, depthAfter, filters, summarySessionId),
	);
}

/**
 * Whether an active memory this device may read matches a Forget's filters. Forget asks this and
 * not timeline(), which leaves out an active memory that has a deletion time. A person has to be
 * able to forget that one too.
 */
export function activeMemoryMatches(
	store: StoreHandle,
	memoryId: number,
	filters?: MemoryFilters | null,
): boolean {
	const filter = buildFilterClausesWithContext(filters, ownershipFilterContext(store));
	const join = filter.joinSessions ? "JOIN sessions ON sessions.id = memory_items.session_id" : "";
	// A row without a creation date has no place in a timeline, and filters never matched one.
	const own = ["memory_items.id = ?", "memory_items.active = 1", "memory_items.created_at <> ''"];
	const where = [...own, ...filter.clauses];
	const row = store.db
		.prepare(`SELECT 1 FROM memory_items ${join} WHERE ${where.join(" AND ")}`)
		.get(memoryId, ...filter.params);
	return row !== undefined;
}

/** Fetch memories before/after an anchor within the same session. */
function timelineAround(
	store: StoreHandle,
	anchor: { id: number; session_id: number; created_at: string },
	depthBefore: number,
	depthAfter: number,
	filters?: MemoryFilters | null,
	summarySessionId?: number | null,
): TimelineItemResponse[] {
	const anchorId = anchor.id;
	const anchorCreatedAt = anchor.created_at;
	const anchorSessionId = anchor.session_id;
	const effectiveDepthBefore = clampTimelineDepth(depthBefore);
	const effectiveDepthAfter = clampTimelineDepth(depthAfter);

	if (!anchorId || !anchorCreatedAt) {
		return [];
	}

	const filterResult = buildFilterClausesWithContext(filters, ownershipFilterContext(store));
	// Automatic continuity is applied here so each depth LIMIT counts eligible rows only.
	const continuity = summaryContinuityFilter(summarySessionId);
	const whereParts = [...LIVE_MEMORY_CLAUSES, ...filterResult.clauses, ...continuity.clauses];
	const baseParams = [...filterResult.params, ...continuity.params];

	if (anchorSessionId) {
		whereParts.push("memory_items.session_id = ?");
		baseParams.push(anchorSessionId);
	}

	const whereClause = whereParts.join(" AND ");
	const joinClause = filterResult.joinSessions
		? "JOIN sessions ON sessions.id = memory_items.session_id"
		: "";

	// Re-fetch anchor row to get full columns (anchor from search may be partial),
	// but keep it behind the same scope/filter gate as the surrounding window.
	const anchorRow = store.db
		.prepare(
			`SELECT memory_items.*
			 FROM memory_items
			 ${joinClause}
			 WHERE ${whereClause}
			   AND memory_items.id = ?
			 LIMIT 1`,
		)
		.get(...baseParams, anchorId) as MemoryItem | undefined;

	if (!anchorRow) return [];

	// Before: older memories, descending (we'll reverse later)
	const beforeRows = store.db
		.prepare(
			`SELECT memory_items.*
			 FROM memory_items
			 ${joinClause}
			 WHERE ${whereClause}
			   AND (
					memory_items.created_at < ?
					OR (memory_items.created_at = ? AND memory_items.id < ?)
			   )
			 ORDER BY memory_items.created_at DESC, memory_items.id DESC
			 LIMIT ?`,
		)
		.all(
			...baseParams,
			anchorCreatedAt,
			anchorCreatedAt,
			anchorId,
			effectiveDepthBefore,
		) as MemoryItem[];

	// After: newer memories, ascending
	const afterRows = store.db
		.prepare(
			`SELECT memory_items.*
			 FROM memory_items
			 ${joinClause}
			 WHERE ${whereClause}
			   AND (
					memory_items.created_at > ?
					OR (memory_items.created_at = ? AND memory_items.id > ?)
			   )
			 ORDER BY memory_items.created_at ASC, memory_items.id ASC
			 LIMIT ?`,
		)
		.all(
			...baseParams,
			anchorCreatedAt,
			anchorCreatedAt,
			anchorId,
			effectiveDepthAfter,
		) as MemoryItem[];

	// Combine: reversed(before) + anchor + after
	const rows: MemoryItem[] = [...beforeRows.reverse()];
	rows.push(anchorRow);
	rows.push(...afterRows);

	return rows.map((row) => {
		const { metadata_json, ...rest } = withoutDedupKey(row);
		return { ...rest, metadata_json: fromJson(metadata_json), linked_prompt: null };
	});
}

/**
 * Deduplicate an array of IDs, preserving order. Returns valid int IDs
 * and a list of values that could not be parsed as integers.
 */
export function dedupeOrderedIds(ids: unknown[]): { ordered: number[]; invalid: string[] } {
	const seen = new Set<number>();
	const ordered: number[] = [];
	const invalid: string[] = [];

	for (const rawId of ids) {
		const parsed = parsePositiveMemoryId(rawId);
		if (parsed == null) {
			invalid.push(String(rawId));
			continue;
		}
		if (seen.has(parsed)) continue;
		seen.add(parsed);
		ordered.push(parsed);
	}

	return { ordered, invalid };
}

/** Build an explain payload for a single memory item. */
function explainItem(
	item: MemoryResult,
	source: string,
	rank: number | null,
	queryTokens: string[],
	projectFilter: string | null | undefined,
	projectValue: string | null | undefined,
	includePackContext: boolean,
	referenceNow: Date,
): ExplainItem {
	const text = `${item.title} ${item.body_text} ${item.tags_text}`.toLowerCase();
	const matchedTerms = queryTokens.filter((token) => text.includes(token));

	const baseScore: number | null =
		source === "query" || source === "query+id_lookup" ? item.score : null;
	const recencyComponent = recencyScore(item.created_at, referenceNow);
	const kindComponent = kindBonus(item.kind);

	let totalScore: number | null = null;
	if (baseScore != null) {
		totalScore = baseScore * 1.5 + recencyComponent + kindComponent;
	}

	// Match the roleAdjustmentForSearch() call shape so explain output reports
	// the same inferred role that retrieval actually scored against. See
	// roleAdjustmentForSearch above — it intentionally omits project.
	const roleInference = inferMemoryRole({
		kind: item.kind,
		title: item.title,
		body_text: item.body_text,
		metadata: item.metadata ?? null,
	});

	return {
		id: item.id,
		kind: item.kind,
		title: item.title,
		created_at: item.created_at,
		project: projectValue ?? null,
		retrieval: {
			source,
			rank,
		},
		score: {
			total: totalScore,
			components: {
				base: baseScore,
				recency: recencyComponent,
				kind_bonus: kindComponent,
				personal_bias: 0.0,
				semantic_boost: null,
			},
		},
		role: {
			inferred: roleInference.role,
			reason: roleInference.reason,
		},
		matches: {
			query_terms: matchedTerms,
			project_match: projectMatchesFilter(projectFilter, projectValue),
		},
		pack_context: includePackContext ? { included: null, section: null } : null,
	};
}

function loadExplainRows(store: StoreHandle, ids: number[], filters: MemoryFilters | null) {
	const placeholders = ids.map(() => "?").join(", ");
	const result = buildFilterClausesWithContext(filters, ownershipFilterContext(store));
	const join = result.joinSessions ? "JOIN sessions ON sessions.id = memory_items.session_id" : "";
	return store.db
		.prepare(
			`SELECT memory_items.* FROM memory_items ${join}
			 WHERE ${[...LIVE_MEMORY_CLAUSES, `memory_items.id IN (${placeholders})`, ...result.clauses].join(" AND ")}`,
		)
		.all(...ids, ...result.params) as MemoryItem[];
}

function loadItemsByIdsForExplain(
	store: StoreHandle,
	ids: number[],
	filters: MemoryFilters,
): {
	items: MemoryResult[];
	missingNotFound: number[];
	missingProjectMismatch: number[];
	missingFilterMismatch: number[];
} {
	if (ids.length === 0) {
		return {
			items: [],
			missingNotFound: [],
			missingProjectMismatch: [],
			missingFilterMismatch: [],
		};
	}

	const visibleRows = loadExplainRows(store, ids, null);
	const visibleFoundIds = new Set(visibleRows.map((item) => item.id));
	const projectScopedRows = filters.project
		? loadExplainRows(store, ids, {
				project: filters.project,
				projectRecallAlias: filters.projectRecallAlias,
			})
		: visibleRows;
	const projectScopedIds = new Set(projectScopedRows.map((item) => item.id));
	const scopedRows = loadExplainRows(store, ids, filters);
	const scopedIds = new Set(scopedRows.map((item) => item.id));

	const missingNotFound = ids.filter((memoryId) => !visibleFoundIds.has(memoryId));
	const missingProjectMismatch = ids.filter(
		(memoryId) => visibleFoundIds.has(memoryId) && !projectScopedIds.has(memoryId),
	);
	const missingFilterMismatch = ids.filter(
		(memoryId) => projectScopedIds.has(memoryId) && !scopedIds.has(memoryId),
	);

	const items = scopedRows.map((row) => ({
		id: row.id,
		kind: canonicalMemoryKind(row.kind, row.metadata_json),
		title: row.title,
		body_text: row.body_text,
		confidence: row.confidence ?? 0,
		created_at: row.created_at,
		updated_at: row.updated_at,
		tags_text: row.tags_text ?? "",
		score: 0,
		session_id: row.session_id,
		metadata: fromJson(row.metadata_json),
		narrative: row.narrative ?? null,
		facts: row.facts ?? null,
	}));

	return { items, missingNotFound, missingProjectMismatch, missingFilterMismatch };
}

function loadProjects(store: StoreHandle, items: MemoryResult[]): Map<number, string | null> {
	return shownProjects(
		store.db,
		() => ownershipFilterContext(store),
		items.map(({ id }) => id),
	);
}

/**
 * Explain search results with scoring breakdown.
 *
 * Accepts a query and/or explicit IDs, merges results, and returns a
 * detailed scoring payload for each item including retrieval source,
 * score components, and term matches.
 */
export function explain(
	store: StoreHandle,
	query?: string | null,
	ids?: unknown[] | null,
	limit = 10,
	filters?: MemoryFilters | null,
	options?: ExplainOptions,
): ExplainResponse {
	const includePackContext = options?.includePackContext ?? false;
	const normalizedQuery = (query ?? "").trim();
	const sanitized = normalizedQuery ? sanitizeSearchQuery(normalizedQuery) : null;
	const sanitizedQuery = sanitized?.clean_query ?? "";
	const { ordered: orderedIds, invalid: invalidIds } = dedupeOrderedIds(ids ?? []);

	const errors: ExplainError[] = [];
	if (invalidIds.length > 0) {
		errors.push({
			code: "INVALID_ARGUMENT",
			field: "ids",
			message: "some ids are not valid integers",
			ids: invalidIds,
		});
	}

	// Require at least one of query or ids
	if (!normalizedQuery && orderedIds.length === 0) {
		errors.push({
			code: "INVALID_ARGUMENT",
			field: "query",
			message: "at least one of query or ids is required",
		});
		return {
			items: [],
			missing_ids: [],
			errors,
			metadata: {
				query: null,
				project: null,
				requested_ids_count: orderedIds.length,
				returned_items_count: 0,
				include_pack_context: includePackContext,
			},
		};
	}

	// Query-based results
	let queryResults: MemoryResult[] = [];
	if (normalizedQuery) {
		queryResults = search(
			store,
			normalizedQuery,
			Math.max(1, Math.trunc(limit)),
			filters ?? undefined,
		);
	}

	// Build rank map for query results
	const queryRank = new Map<number, number>();
	for (let i = 0; i < queryResults.length; i++) {
		queryRank.set((queryResults[i] as MemoryResult).id, i + 1);
	}

	const {
		items: idRows,
		missingNotFound,
		missingProjectMismatch,
		missingFilterMismatch,
	} = loadItemsByIdsForExplain(store, orderedIds, filters ?? {});
	const idLookup = new Map(idRows.map((item) => [item.id, item]));

	// Merge: query results first, then id-lookup results not already seen
	const explicitIdSet = new Set(orderedIds);
	const selectedIds = new Set<number>();
	const orderedItems: Array<{ item: MemoryResult; source: string; rank: number | null }> = [];

	for (const item of queryResults) {
		selectedIds.add(item.id);
		const source = explicitIdSet.has(item.id) ? "query+id_lookup" : "query";
		orderedItems.push({ item, source, rank: queryRank.get(item.id) ?? null });
	}

	for (const memId of orderedIds) {
		if (selectedIds.has(memId)) continue;
		const item = idLookup.get(memId);
		if (!item) continue;
		orderedItems.push({ item, source: "id_lookup", rank: null });
		selectedIds.add(memId);
	}

	// Tokenize query for term matching
	const queryTokens = sanitizedQuery
		? (sanitizedQuery.match(/[A-Za-z0-9_]+/g) ?? []).map((t) => t.toLowerCase())
		: [];

	const projects = loadProjects(
		store,
		orderedItems.map(({ item }) => item),
	);
	const referenceNow = new Date();
	const itemsPayload = orderedItems.map(({ item, source, rank }) =>
		explainItem(
			item,
			source,
			rank,
			queryTokens,
			filters?.project ?? null,
			projects.get(item.id) ?? null,
			includePackContext,
			referenceNow,
		),
	);

	// Collect all missing IDs (requested but not returned)
	const missingIds = orderedIds.filter((id) => !selectedIds.has(id));

	if (missingNotFound.length > 0) {
		errors.push({
			code: "NOT_FOUND",
			field: "ids",
			message: "some requested ids were not found",
			ids: missingNotFound,
		});
	}
	if (missingProjectMismatch.length > 0) {
		errors.push({
			code: "PROJECT_MISMATCH",
			field: "project",
			message: "some requested ids are outside the requested project scope",
			ids: missingProjectMismatch,
		});
	}
	if (missingFilterMismatch.length > 0) {
		errors.push({
			code: "FILTER_MISMATCH",
			field: "filters",
			message: "some requested ids do not match the provided filters",
			ids: missingFilterMismatch,
		});
	}

	return {
		items: itemsPayload,
		missing_ids: missingIds,
		errors,
		metadata: {
			query: normalizedQuery || null,
			...(sanitized?.was_sanitized ? { sanitized_query: sanitized.clean_query } : {}),
			project: filters?.project ?? null,
			requested_ids_count: orderedIds.length,
			returned_items_count: itemsPayload.length,
			include_pack_context: includePackContext,
		},
	};
}

/**
 * Find memory IDs that touch any of the given file paths, using the
 * memory_file_refs junction table index. Returns up to `limit` distinct
 * memory IDs ordered by creation date (newest first).
 *
 * This is used by the pack builder to source working-set candidates
 * that FTS/vector search would miss.
 */
