import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFilterClausesWithContext } from "./filters.js";
import { refreshManagedScopeFixture } from "./managed-scope-test-fixtures.js";
import { sanitizeSearchQuery } from "./query-sanitizer.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import {
	expandQuery,
	kindBonus,
	MAX_FALLBACK_CANDIDATE_ROWS,
	ownershipFilterContext,
	recencyScore,
	rerankResults,
} from "./search.js";
import { MemoryStore } from "./store.js";
import * as syncIdentity from "./sync-identity.js";
import { insertTestSession } from "./test-utils.js";
import type { MemoryResult } from "./types.js";

// Identity fixtures use real file keys, never an inherited host keychain setting.
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFileSync: vi.fn(() => {
		throw new Error("External subprocess disabled in tests");
	}),
}));

// These tests exercise FTS and scope SQL, not embedding providers.
vi.mock("./vectors.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./vectors.js")>()),
	storeVectors: vi.fn(async () => {}),
	semanticSearch: vi.fn(async () => []),
}));

it("reads local history without consulting a runtime signing key", () => {
	// Arrange: key discovery is irrelevant to get, search, timeline, and explain locally.
	const directory = mkdtempSync(join(tmpdir(), "codemem-local-reader-"));
	const store = new MemoryStore(join(directory, "test.sqlite"), {
		keysDir: join(directory, "keys"),
	});
	const loader = vi.spyOn(syncIdentity, "loadRuntimeSigningPublicKey");
	try {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "localprobe",
			body: "localprobe",
		});
		// Act
		const reads = [
			[store.get(id)?.id],
			store.search("localprobe").map(({ id }) => id),
			store.timeline(null, id, 0, 0).map(({ id }) => id),
			store.explain(null, [id]).items.map(({ id }) => id),
		];
		// Assert
		expect(reads).toEqual([[id], [id], [id], [id]]);
		expect(loader).not.toHaveBeenCalled();
	} finally {
		loader.mockRestore();
		store.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

function insertCoordinatorScope(store: MemoryStore, scopeId: string): void {
	const now = new Date().toISOString();
	store.db
		.prepare(
			`INSERT OR REPLACE INTO replication_scopes(
				scope_id, label, kind, authority_type, coordinator_id, group_id,
				membership_epoch, status, created_at, updated_at
			 ) VALUES (?, ?, 'team', 'coordinator', 'coord-test', 'group-test', 0, 'active', ?, ?)`,
		)
		.run(scopeId, scopeId, now, now);
}

async function grantScopeToLocalDevice(store: MemoryStore, scopeId: string): Promise<void> {
	insertCoordinatorScope(store, scopeId);
	store.db
		.prepare(
			`INSERT OR REPLACE INTO scope_memberships(
				scope_id, device_id, role, status, membership_epoch,
				coordinator_id, group_id, updated_at
			 ) VALUES (?, ?, 'member', 'active', 0, 'coord-test', 'group-test', ?)`,
		)
		.run(scopeId, store.deviceId, new Date().toISOString());
	await verifyScopeGrant(store, scopeId);
}

async function verifyScopeGrant(store: MemoryStore, scopeId: string): Promise<string> {
	const publicKey = await refreshManagedScopeFixture(store.db, {
		keysDir: join(dirname(store.dbPath), "keys"),
		deviceId: store.deviceId,
		scopeIds: [scopeId],
	});
	expect(store.ownershipFilterContext({ expectedPublicKey: publicKey }).visibleScopeIds).toContain(
		scopeId,
	);
	return publicKey;
}

function insertScopedMemory(
	store: MemoryStore,
	input: {
		scopeId: string | null;
		sessionId?: number;
		title: string;
		body: string;
		kind?: string;
		createdAt?: string;
		visibility?: string;
	},
): number {
	const sessionId = input.sessionId ?? insertTestSession(store.db);
	const timestamp = input.createdAt ?? new Date().toISOString();
	const info = store.db
		.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active,
				created_at, updated_at, metadata_json, rev, visibility, scope_id
			 ) VALUES (?, ?, ?, ?, 0.5, '', 1, ?, ?, '{}', 1, ?, ?)`,
		)
		.run(
			sessionId,
			input.kind ?? "discovery",
			input.title,
			input.body,
			timestamp,
			timestamp,
			input.visibility ?? "shared",
			input.scopeId,
		);
	return Number(info.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// Unit tests: expandQuery
// ---------------------------------------------------------------------------

describe("expandQuery", () => {
	it("returns single token as-is", () => {
		expect(expandQuery("database")).toBe("database");
	});

	it("joins multiple tokens with OR", () => {
		expect(expandQuery("database migration")).toBe("database OR migration");
	});

	it("returns empty string for empty input", () => {
		expect(expandQuery("")).toBe("");
	});

	it("returns empty string for whitespace-only input", () => {
		expect(expandQuery("   ")).toBe("");
	});

	it("filters out FTS5 operators (case insensitive)", () => {
		expect(expandQuery("database AND migration")).toBe("database OR migration");
		expect(expandQuery("NOT important OR test")).toBe("important OR test");
		expect(expandQuery("foo or bar")).toBe("foo OR bar");
	});

	it("returns empty when only FTS5 operators remain", () => {
		expect(expandQuery("AND OR NOT")).toBe("");
	});

	it("strips NEAR operator", () => {
		expect(expandQuery("NEAR database")).toBe("database");
		expect(expandQuery("near tables")).toBe("tables");
	});

	it("strips PHRASE operator", () => {
		expect(expandQuery("phrase match test")).toBe("match OR test");
		expect(expandQuery("PHRASE only")).toBe("only");
	});

	it("returns empty when query is only NEAR/PHRASE operators", () => {
		expect(expandQuery("NEAR PHRASE")).toBe("");
	});

	it("handles special characters by extracting alphanumeric tokens", () => {
		expect(expandQuery("hello-world")).toBe("hello OR world");
		expect(expandQuery("foo_bar")).toBe("foo_bar");
	});

	it("strips low-signal filler words from broad natural-language queries", () => {
		expect(expandQuery("what did we decide last time about oauth")).toBe("decide OR oauth");
		expect(expandQuery("what should we do next about auth")).toBe("should OR next OR auth");
	});

	it("falls back to non-operator tokens when stopword filtering would empty the query", () => {
		expect(expandQuery("work")).toBe("work");
		expect(expandQuery("working")).toBe("working");
		expect(expandQuery("catch me up")).toBe("catch OR me OR up");
	});

	it("preserves topical terms for targeted queries", () => {
		expect(expandQuery("memory retrieval issues")).toBe("memory OR retrieval OR issues");
		expect(expandQuery("sessionization summary emission")).toBe(
			"sessionization OR summary OR emission",
		);
	});
});

describe("sanitizeSearchQuery", () => {
	it("passes through short normal queries", () => {
		const result = sanitizeSearchQuery("what did we decide about oauth");
		expect(result.clean_query).toBe("what did we decide about oauth");
		expect(result.was_sanitized).toBe(false);
		expect(result.method).toBe("passthrough");
	});

	it("extracts the trailing question from prompt-contaminated queries", () => {
		const result = sanitizeSearchQuery(
			[
				"You are a memory retrieval assistant.",
				"Output only JSON.",
				"Never mention policies.",
				"",
				"What did we decide about oauth token refresh?",
			].join("\n"),
		);
		expect(result.clean_query).toBe("What did we decide about oauth token refresh?");
		expect(result.was_sanitized).toBe(true);
		expect(result.method).toBe("instruction_prefix_trim");
	});

	it("falls back to the last meaningful tail segment when no question exists", () => {
		const result = sanitizeSearchQuery(
			[
				"<summary>",
				"  <request>Inspect prior work</request>",
				"</summary>",
				"OAuth callback failure during token refresh",
			].join("\n"),
		);
		expect(result.clean_query).toBe("OAuth callback failure during token refresh");
		expect(result.was_sanitized).toBe(true);
		expect(result.method).toBe("tail_sentence");
	});

	it("preserves legitimate multiline queries when no contamination markers exist", () => {
		const result = sanitizeSearchQuery("oauth token refresh\nplease answer briefly");
		expect(result.clean_query).toBe("oauth token refresh\nplease answer briefly");
		expect(result.was_sanitized).toBe(false);
		expect(result.method).toBe("passthrough");
	});

	it("extracts embedded questions from long one-line contaminated prompts", () => {
		const result = sanitizeSearchQuery(
			"You are a memory retrieval assistant. Output only JSON. Never mention policies. What did we decide about oauth token refresh?",
		);
		expect(result.clean_query).toBe("What did we decide about oauth token refresh?");
		expect(result.was_sanitized).toBe(true);
		expect(result.method).toBe("question_extraction");
	});
});

// ---------------------------------------------------------------------------
// Unit tests: recencyScore
// ---------------------------------------------------------------------------

describe("recencyScore", () => {
	it("returns ~1.0 for a just-created memory", () => {
		const now = new Date();
		const score = recencyScore(now.toISOString(), now);
		expect(score).toBeCloseTo(1.0, 2);
	});

	it("returns lower score for older memories", () => {
		const now = new Date();
		const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
		const score = recencyScore(sevenDaysAgo.toISOString(), now);
		// 1 / (1 + 7/7) = 0.5
		expect(score).toBeCloseTo(0.5, 2);
	});

	it("returns even lower score for very old memories", () => {
		const now = new Date();
		const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);
		const score = recencyScore(thirtyDaysAgo.toISOString(), now);
		// 1 / (1 + 30/7) ≈ 0.189
		expect(score).toBeLessThan(0.2);
		expect(score).toBeGreaterThan(0.1);
	});

	it("returns 0 for invalid date string", () => {
		expect(recencyScore("not-a-date")).toBe(0.0);
		expect(recencyScore("")).toBe(0.0);
	});
});

// ---------------------------------------------------------------------------
// Unit tests: kindBonus
// ---------------------------------------------------------------------------

describe("kindBonus", () => {
	it("returns bonus for known kinds", () => {
		expect(kindBonus("discovery")).toBe(0.12);
		expect(kindBonus("decision")).toBe(0.2);
		expect(kindBonus("feature")).toBe(0.18);
		expect(kindBonus("bugfix")).toBe(0.18);
		expect(kindBonus("refactor")).toBe(0.17);
		expect(kindBonus("change")).toBe(0.12);
		expect(kindBonus("exploration")).toBe(0.1);
	});

	it("returns 0 for unknown kind", () => {
		expect(kindBonus("unknown_kind")).toBe(0.0);
	});

	it("returns 0 for null", () => {
		expect(kindBonus(null)).toBe(0.0);
	});

	it("is case insensitive", () => {
		expect(kindBonus("Discovery")).toBe(0.12);
		expect(kindBonus("FEATURE")).toBe(0.18);
	});
});

// ---------------------------------------------------------------------------
// Unit tests: rerankResults
// ---------------------------------------------------------------------------

describe("rerankResults", () => {
	const isOwnedByMockStore = (item: MemoryResult | Record<string, unknown>) => {
		const metadata = (item as MemoryResult).metadata as Record<string, unknown> | undefined;
		return metadata?.actor_id === "local:test-device";
	};
	const mockStore = {
		db: {} as never,
		actorId: "local:test-device",
		deviceId: "test-device",
		get: () => null,
		recent: () => [],
		recentByKinds: () => [],
		memoryOwnedBySelf: isOwnedByMockStore,
		buildOwnershipPredicate: () => isOwnedByMockStore,
	};

	function makeResult(overrides: Partial<MemoryResult>): MemoryResult {
		return {
			id: 1,
			kind: "discovery",
			title: "test",
			body_text: "test body",
			confidence: 0.5,
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			tags_text: "",
			score: 1.0,
			session_id: 1,
			metadata: {},
			narrative: null,
			facts: null,
			...overrides,
		};
	}

	it("limits results to the requested count", () => {
		const results = [
			makeResult({ id: 1, score: 3.0 }),
			makeResult({ id: 2, score: 2.0 }),
			makeResult({ id: 3, score: 1.0 }),
		];
		const reranked = rerankResults(mockStore, results, 2);
		expect(reranked).toHaveLength(2);
	});

	it("sorts by combined score descending", () => {
		const results = [
			makeResult({ id: 1, score: 1.0, kind: "exploration" }),
			makeResult({ id: 2, score: 3.0, kind: "decision" }),
		];
		const reranked = rerankResults(mockStore, results, 10);
		expect(reranked[0]?.id).toBe(2);
		expect(reranked[1]?.id).toBe(1);
	});

	it("applies personal_first and trust_bias adjustments", () => {
		const results = [
			makeResult({ id: 1, score: 1.0, metadata: { actor_id: "local:test-device" } }),
			makeResult({
				id: 2,
				score: 1.0,
				metadata: { visibility: "shared", workspace_kind: "shared", trust_state: "unreviewed" },
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, {
			personal_first: true,
			trust_bias: "soft",
		});
		expect(reranked[0]?.id).toBe(1);
	});

	it("boosts results that overlap working_set_paths", () => {
		const results = [
			makeResult({
				id: 1,
				score: 1.0,
				metadata: { files_modified: ["src/features/auth/login.ts"] },
			}),
			makeResult({
				id: 2,
				score: 1.0,
				metadata: { files_modified: ["docs/architecture.md"] },
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, {
			working_set_paths: ["src/features/auth/login.ts"],
		});
		expect(reranked[0]?.id).toBe(1);
	});

	it("boosts results that reference file paths mentioned in the query", () => {
		const results = [
			makeResult({
				id: 1,
				score: 1.0,
				kind: "decision",
				title: "Index.ts decision",
				metadata: { files_modified: ["packages/core/src/index.ts"] },
			}),
			makeResult({
				id: 2,
				score: 1.0,
				kind: "decision",
				title: "Other file decision",
				metadata: { files_modified: ["packages/core/src/store.ts"] },
			}),
		];
		const reranked = rerankResults(
			mockStore,
			results,
			10,
			undefined,
			"what decisions affected packages/core/src/index.ts",
		);
		expect(reranked[0]?.id).toBe(1);
	});

	it("boosts decisions for decision-oriented queries", () => {
		const results = [
			makeResult({ id: 1, score: 1.0, kind: "discovery", title: "Discovery item" }),
			makeResult({ id: 2, score: 0.95, kind: "decision", title: "Decision item" }),
		];
		const reranked = rerankResults(
			mockStore,
			results,
			10,
			undefined,
			"what did we decide about recap weighting",
		);
		expect(reranked[0]?.id).toBe(2);
	});

	it("boosts bugfix/discovery for troubleshooting-oriented queries", () => {
		const results = [
			makeResult({ id: 1, score: 1.0, kind: "decision", title: "Decision item" }),
			makeResult({ id: 2, score: 0.94, kind: "bugfix", title: "Bugfix item" }),
		];
		const reranked = rerankResults(
			mockStore,
			results,
			10,
			undefined,
			"what was the fix for raw-event relinking bug",
		);
		expect(reranked[0]?.id).toBe(2);
	});

	it("returns empty array for empty input", () => {
		expect(rerankResults(mockStore, [], 10)).toEqual([]);
	});

	it("penalizes summary-like rows for non-summary topical queries", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.0,
				kind: "change",
				title: "Memory retrieval issues recap",
				metadata: { is_summary: true },
			}),
			makeResult({
				id: 2,
				score: 3.7,
				kind: "discovery",
				title: "Memory retrieval issue root cause",
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "memory retrieval issues");
		expect(reranked[0]?.id).toBe(2);
	});

	it("penalizes observer-summary recap blobs for non-summary topical queries", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.2,
				kind: "change",
				title: "User wanted to preserve important discussion items",
				metadata: {
					source: "observer_summary",
					request: "investigate memory retrieval issues",
					completed: "created follow-up tasks",
				},
			}),
			makeResult({
				id: 2,
				score: 3.6,
				kind: "discovery",
				title: "Memory retrieval issue root cause",
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "memory retrieval issues");
		expect(reranked[0]?.id).toBe(2);
	});

	it("penalizes low-value micro-session recap more aggressively than durable recap", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.0,
				kind: "session_summary",
				title: "Micro recap",
				metadata: { session_class: "micro_low_value" },
			}),
			makeResult({
				id: 2,
				score: 4.0,
				kind: "session_summary",
				title: "Durable recap",
				metadata: { session_class: "durable" },
			}),
			makeResult({
				id: 3,
				score: 3.4,
				kind: "decision",
				title: "Useful decision",
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "memory retrieval issues");
		expect(reranked.map((item) => item.id)).toEqual([3, 2, 1]);
	});

	it("penalizes ephemeral procedural changes below durable investigative changes", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.0,
				kind: "change",
				title: "Follow-up task note",
				body_text: "Need to continue this later with next steps.",
				metadata: { session_class: "micro_low_value" },
			}),
			makeResult({
				id: 2,
				score: 3.7,
				kind: "change",
				title: "Vector migration root cause",
				body_text: "Identified and resolved the bootstrap ordering issue.",
				metadata: { session_class: "durable" },
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "vector migration issue");
		expect(reranked[0]?.id).toBe(2);
	});

	it("does not penalize ephemeral procedural memories for task-intent queries", () => {
		const results = [
			makeResult({
				id: 1,
				score: 3.9,
				kind: "change",
				title: "Next steps for vector migration",
				body_text: "Continue with the follow-up checklist and next steps.",
				metadata: { session_class: "micro_low_value" },
			}),
			makeResult({
				id: 2,
				score: 3.9,
				kind: "change",
				title: "Next steps for vector migration",
				body_text: "Continue with the follow-up checklist and next steps.",
				metadata: { session_class: "durable" },
			}),
		];
		const reranked = rerankResults(
			mockStore,
			results,
			10,
			undefined,
			"what should we do next about vector migration",
		);
		expect(reranked[0]?.id).toBe(1);
	});

	it("still allows recap to win explicit summary queries over durable details", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.0,
				kind: "session_summary",
				title: "OAuth recap",
				metadata: { session_class: "durable" },
			}),
			makeResult({
				id: 2,
				score: 4.0,
				kind: "decision",
				title: "OAuth callback decision",
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "summary of oauth");
		expect(reranked[0]?.id).toBe(1);
	});

	it("applies session-class recap multiplier to observer-summary rows", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.0,
				kind: "session_summary",
				title: "Micro observer recap",
				metadata: { source: "observer_summary", session_class: "micro_low_value" },
			}),
			makeResult({
				id: 2,
				score: 4.0,
				kind: "session_summary",
				title: "Durable observer recap",
				metadata: { source: "observer_summary", session_class: "durable" },
			}),
			makeResult({
				id: 3,
				score: 3.5,
				kind: "decision",
				title: "Useful durable decision",
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "memory retrieval issues");
		const orderedIds = reranked.map((item) => item.id);
		const microIndex = orderedIds.indexOf(1);
		const durableIndex = orderedIds.indexOf(2);
		expect(microIndex).toBeGreaterThan(durableIndex);
	});

	it("applies a stronger penalty to observer-summary recap blobs than ordinary summary rows", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.6,
				kind: "change",
				title: "Observer recap blob",
				metadata: {
					source: "observer_summary",
					request: "investigate memory retrieval issues",
					completed: "created follow-up tasks",
				},
			}),
			makeResult({
				id: 2,
				score: 4.0,
				kind: "change",
				title: "Ordinary recap row",
				metadata: { is_summary: true },
			}),
			makeResult({
				id: 3,
				score: 3.5,
				kind: "discovery",
				title: "Memory retrieval issue root cause",
			}),
		];
		const reranked = rerankResults(mockStore, results, 10, undefined, "memory retrieval issues");
		expect(reranked.map((item) => item.id)).toEqual([3, 2, 1]);
	});

	it("does not penalize summary-like rows when the query explicitly asks for a summary", () => {
		const results = [
			makeResult({
				id: 1,
				score: 4.0,
				kind: "change",
				title: "Memory retrieval issues recap",
				metadata: { is_summary: true },
			}),
			makeResult({
				id: 2,
				score: 3.7,
				kind: "discovery",
				title: "Memory retrieval issue root cause",
			}),
		];
		const reranked = rerankResults(
			mockStore,
			results,
			10,
			undefined,
			"summarize memory retrieval issues",
		);
		expect(reranked[0]?.id).toBe(1);
	});

	it("falls back to memoryOwnedBySelf when buildOwnershipPredicate is not implemented", () => {
		// Older `StoreHandle` implementers (e.g. external JS callers compiled
		// against a prior interface) only ship `memoryOwnedBySelf`. Reranking
		// must not crash with `TypeError: store.buildOwnershipPredicate is not
		// a function` in that case.
		const legacyStore = {
			db: {} as never,
			actorId: "local:test-device",
			deviceId: "test-device",
			get: () => null,
			recent: () => [],
			recentByKinds: () => [],
			memoryOwnedBySelf: isOwnedByMockStore,
			// buildOwnershipPredicate intentionally omitted.
		};
		const results = [
			makeResult({ id: 1, score: 1.0, metadata: { actor_id: "local:test-device" } }),
			makeResult({
				id: 2,
				score: 1.0,
				metadata: { visibility: "shared", workspace_kind: "shared", trust_state: "unreviewed" },
			}),
		];
		expect(() =>
			rerankResults(legacyStore, results, 10, { personal_first: true, trust_bias: "soft" }),
		).not.toThrow();
		const reranked = rerankResults(legacyStore, results, 10, {
			personal_first: true,
			trust_bias: "soft",
		});
		expect(reranked[0]?.id).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Integration tests: MemoryStore.search (FTS5)
// ---------------------------------------------------------------------------

describe("MemoryStore.search", () => {
	let tmpDir: string;
	let dbPath: string;
	let store: MemoryStore;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-search-test-"));
		dbPath = join(tmpDir, "test.sqlite");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
	});

	afterEach(() => {
		store?.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function seedMemories() {
		const sessionId = insertTestSession(store.db);
		store.remember(sessionId, "discovery", "Database migration guide", "How to run migrations");
		store.remember(sessionId, "feature", "Authentication system", "JWT tokens and refresh flow");
		store.remember(
			sessionId,
			"bugfix",
			"Database connection pooling fix",
			"Fixed connection leak in pool",
		);
		store.remember(
			sessionId,
			"decision",
			"Chose PostgreSQL over MySQL",
			"Decision to use PostgreSQL for JSONB support",
		);
		return sessionId;
	}

	it("finds memories matching a query term", () => {
		seedMemories();
		const results = store.search("database");
		expect(results.length).toBeGreaterThan(0);
		// All results should mention "database" in title or body
		for (const r of results) {
			const text = `${r.title} ${r.body_text}`.toLowerCase();
			expect(text).toContain("database");
		}
	});

	it("returns results ordered by relevance score", () => {
		seedMemories();
		const results = store.search("database");
		expect(results.length).toBeGreaterThanOrEqual(2);
		// Scores should be in descending order (after reranking)
		for (let i = 1; i < results.length; i++) {
			const prev = results[i - 1] as MemoryResult;
			const curr = results[i] as MemoryResult;
			// Score from the SQL is the raw BM25 score; reranking may change order
			// but the combined score should still be non-negative
			expect(prev.score).toBeGreaterThanOrEqual(0);
			expect(curr.score).toBeGreaterThanOrEqual(0);
		}
	});

	it("returns empty array for non-matching query", () => {
		seedMemories();
		const results = store.search("xyznonexistent");
		expect(results).toEqual([]);
	});

	it("returns empty array for empty query", () => {
		seedMemories();
		const results = store.search("");
		expect(results).toEqual([]);
	});

	it("respects the limit parameter", () => {
		seedMemories();
		const results = store.search("database", 1);
		expect(results).toHaveLength(1);
	});

	it("filters by kind", () => {
		seedMemories();
		const results = store.search("database", 10, { kind: "bugfix" });
		expect(results.length).toBeGreaterThan(0);
		for (const r of results) {
			expect(r.kind).toBe("bugfix");
		}
	});

	it("filters by local scope authorization before ranking", async () => {
		await grantScopeToLocalDevice(store, "authorized-team");
		insertCoordinatorScope(store, "unauthorized-team");
		const visibleId = insertScopedMemory(store, {
			scopeId: "authorized-team",
			title: "Database scoped note",
			body: "database detail",
		});
		const hiddenId = insertScopedMemory(store, {
			scopeId: "unauthorized-team",
			title: "Database forbidden note",
			body: "database database database secret",
		});

		const results = store.search("database", 10);
		const resultIds = results.map((item) => item.id);
		expect(resultIds).toContain(visibleId);
		expect(resultIds).not.toContain(hiddenId);

		expect(store.search("database", 10, { include_scope_ids: ["unauthorized-team"] })).toEqual([]);
		expect(store.search("database", 10, { scope_id: "unauthorized-team" })).toEqual([]);
		expect(
			store.search("database", 10, { scope_id: "authorized-team" }).map((item) => item.id),
		).toContain(visibleId);
	});

	it("preserves explicit raw kind filters in emitted search results", () => {
		const sessionId = insertTestSession(store.db);
		const legacySummaryId = store.remember(
			sessionId,
			"change",
			"Legacy summary",
			"## Request\nFix auth timeout\n\n## Completed\nAdded callback validation",
			0.8,
			undefined,
			{ is_summary: true },
		);

		const filtered = store.search("auth timeout", 10, { kind: "change" });
		const summary = filtered.find((item) => item.id === legacySummaryId);

		expect(summary).toBeDefined();
		expect(summary?.kind).toBe("change");
	});

	it("matches project filters by basename and suffix like Python", () => {
		const now = new Date().toISOString();
		const matchingSessionId = Number(
			store.db
				.prepare(
					`INSERT INTO sessions (started_at, cwd, user, tool_version, project)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run(now, "/tmp/codemem", "testuser", "test-1.0", "workspace/codemem").lastInsertRowid,
		);
		const otherSessionId = Number(
			store.db
				.prepare(
					`INSERT INTO sessions (started_at, cwd, user, tool_version, project)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run(now, "/tmp/other", "testuser", "test-1.0", "workspace/other").lastInsertRowid,
		);

		store.remember(matchingSessionId, "discovery", "Database guide", "database details");
		store.remember(otherSessionId, "discovery", "Database elsewhere", "database details");

		const results = store.search("database", 10, { project: "/Users/adam/workspace/codemem" });
		expect(results).toHaveLength(1);
		expect(results[0]?.session_id).toBe(matchingSessionId);
	});

	it("returns empty array when query becomes empty after operator filtering", () => {
		seedMemories();
		const results = store.search("AND OR NOT");
		expect(results).toEqual([]);
	});

	it("widens candidates via file refs when query names a touched file", () => {
		const sessionId = insertTestSession(store.db);
		store.remember(
			sessionId,
			"discovery",
			"Database migration note",
			"General migration cleanup.",
			0.2,
		);
		store.remember(
			sessionId,
			"decision",
			"Chose HMAC-SHA256 for token signing",
			"Selected HMAC-SHA256 for performance and security balance.",
			0.8,
			[],
			{ files_modified: ["packages/core/src/auth.ts"] },
		);

		const results = store.search("what decisions affected packages/core/src/auth.ts", 10);
		expect(results[0]?.title).toContain("HMAC-SHA256");
	});

	it("preserves case-sensitive file hints for indexed lookup", () => {
		const sessionId = insertTestSession(store.db);
		store.remember(
			sessionId,
			"decision",
			"Updated AuthDialog flow",
			"Adjusted the AuthDialog token handoff.",
			0.8,
			[],
			{ files_modified: ["packages/ui/src/AuthDialog.tsx"] },
		);

		const results = store.search("what changed in packages/ui/src/AuthDialog.tsx", 10);
		expect(results[0]?.title).toContain("AuthDialog");
	});

	it("widens candidates via concept refs when FTS misses the concept term", () => {
		const sessionId = insertTestSession(store.db);
		store.remember(
			sessionId,
			"discovery",
			"Authentication rollout note",
			"General rollout chores.",
			0.2,
		);
		store.remember(
			sessionId,
			"decision",
			"Chose HMAC-SHA256 for token signing",
			"Selected HMAC-SHA256 for performance and security balance.",
			0.8,
			[],
			{ concepts: ["authentication"] },
		);

		const results = store.search("authentication", 10);
		expect(results[0]?.title).toContain("HMAC-SHA256");
	});

	it("does not widen concept candidates for broad multi-token queries", () => {
		const sessionId = insertTestSession(store.db);
		store.remember(
			sessionId,
			"decision",
			"Release policy update",
			"Unrelated body text that should not match broad natural language queries.",
			0.8,
			[],
			{ concepts: ["retention"] },
		);

		const results = store.search("was fix retention", 10);
		expect(results.some((item) => item.title.includes("Release policy update"))).toBe(false);
	});

	it("sanitizes prompt-prefixed queries before searching", () => {
		seedMemories();
		const results = store.search(
			[
				"You are a memory retrieval assistant.",
				"Output only JSON.",
				"What did we decide about PostgreSQL JSONB support?",
			].join("\n"),
		);
		expect(results[0]?.title).toBe("Chose PostgreSQL over MySQL");
	});

	it("filters by multiple criteria combined (kind + visibility)", () => {
		const sessionId = insertTestSession(store.db);
		// Insert memories with different kinds and visibility
		const ts = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
				 tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'bugfix', 'Database bugfix shared', 'Shared fix for DB', 0.5, '', 1, ?, ?, '{}', 1, 'shared', 'local-default')`,
			)
			.run(sessionId, ts, ts);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
				 tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'bugfix', 'Database bugfix private', 'Private fix for DB', 0.5, '', 1, ?, ?, '{}', 1, 'private', 'local-default')`,
			)
			.run(sessionId, ts, ts);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
				 tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'feature', 'Database feature shared', 'Shared feature for DB', 0.5, '', 1, ?, ?, '{}', 1, 'shared', 'local-default')`,
			)
			.run(sessionId, ts, ts);

		const results = store.search("database", 10, {
			kind: "bugfix",
			include_visibility: ["shared"],
		});
		expect(results.length).toBeGreaterThan(0);
		for (const r of results) {
			expect(r.kind).toBe("bugfix");
			// visibility is on metadata, but the filter should have applied
		}
		// The shared bugfix should be found, the private bugfix and feature should not
		const titles = results.map((r) => r.title);
		expect(titles).toContain("Database bugfix shared");
		expect(titles).not.toContain("Database bugfix private");
		expect(titles).not.toContain("Database feature shared");
	});

	it("returns MemoryResult objects with expected shape", () => {
		seedMemories();
		const results = store.search("authentication");
		expect(results.length).toBeGreaterThan(0);
		const result = results[0] as MemoryResult;
		expect(result).toHaveProperty("id");
		expect(result).toHaveProperty("kind");
		expect(result).toHaveProperty("title");
		expect(result).toHaveProperty("body_text");
		expect(result).toHaveProperty("confidence");
		expect(result).toHaveProperty("created_at");
		expect(result).toHaveProperty("updated_at");
		expect(result).toHaveProperty("tags_text");
		expect(result).toHaveProperty("score");
		expect(result).toHaveProperty("session_id");
		expect(result).toHaveProperty("metadata");
		expect(typeof result.score).toBe("number");
		expect(typeof result.metadata).toBe("object");
	});
});

// ---------------------------------------------------------------------------
// Scope-visibility filter: resolved IN-set equivalence
// ---------------------------------------------------------------------------

describe("scope visibility filter (resolved visible set)", () => {
	let tmpDir: string;
	let dbPath: string;
	let store: MemoryStore;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-scope-vis-test-"));
		dbPath = join(tmpDir, "test.sqlite");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
	});

	afterEach(() => {
		store?.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function insertLocalAuthorityScope(scopeId: string): void {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT OR REPLACE INTO replication_scopes(
					scope_id, label, kind, authority_type, coordinator_id, group_id,
					membership_epoch, status, created_at, updated_at
				 ) VALUES (?, ?, 'user', 'local', NULL, NULL, 0, 'active', ?, ?)`,
			)
			.run(scopeId, scopeId, now, now);
	}

	function insertCoordinatorScopeWithEpoch(
		scopeId: string,
		membershipEpoch: number,
		status: "active" | "inactive",
	): void {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT OR REPLACE INTO replication_scopes(
					scope_id, label, kind, authority_type, coordinator_id, group_id,
					membership_epoch, status, created_at, updated_at
				 ) VALUES (?, ?, 'team', 'coordinator', 'coord-test', 'group-test', ?, ?, ?, ?)`,
			)
			.run(scopeId, scopeId, membershipEpoch, status, now, now);
	}

	function grantMembership(scopeId: string, membershipEpoch: number): void {
		store.db
			.prepare(
				`INSERT OR REPLACE INTO scope_memberships(
					scope_id, device_id, role, status, membership_epoch,
					coordinator_id, group_id, updated_at
				 ) VALUES (?, ?, 'member', 'active', ?, 'coord-test', 'group-test', ?)`,
			)
			.run(scopeId, store.deviceId, membershipEpoch, new Date().toISOString());
	}

	it("resolves and filters to exactly the readable scope set", async () => {
		// Visible scopes
		insertLocalAuthorityScope("local-authority-team");
		insertCoordinatorScopeWithEpoch("member-team", 3, "active");
		grantMembership("member-team", 3); // epoch 3 >= scope epoch 3 -> visible

		// Not-visible scopes
		insertCoordinatorScopeWithEpoch("nonmember-team", 0, "active"); // no membership
		insertCoordinatorScopeWithEpoch("stale-team", 5, "active");
		grantMembership("stale-team", 4); // membership epoch 4 < scope epoch 5 -> not visible
		insertCoordinatorScopeWithEpoch("inactive-team", 0, "inactive"); // scope inactive
		grantMembership("inactive-team", 0); // membership active but scope inactive -> not visible

		// Resolver output: literals + local-authority + valid-membership only.
		const expectedPublicKey = await verifyScopeGrant(store, "member-team");
		const resolved = resolveVisibleScopeIds(store.db, store.deviceId, { expectedPublicKey });
		expect([...resolved].sort()).toEqual(
			["", "local-default", "legacy-shared-review", "local-authority-team", "member-team"].sort(),
		);
		expect(resolved).not.toContain("nonmember-team");
		expect(resolved).not.toContain("stale-team");
		expect(resolved).not.toContain("inactive-team");

		// Seed one memory row per scope plus NULL-scope and empty-scope rows.
		const sessionId = insertTestSession(store.db);
		const insertRow = (scopeId: string | null): number =>
			insertScopedMemory(store, {
				sessionId,
				scopeId,
				title: "scoped row",
				body: "body",
			});

		const expectedIds = [
			null,
			"",
			"local-default",
			"legacy-shared-review",
			"local-authority-team",
			"member-team",
		].map(insertRow);
		for (const scopeId of ["nonmember-team", "stale-team", "inactive-team"]) insertRow(scopeId);

		// Render the scope-visibility predicate via the resolved-set context
		// (search.ts ownershipFilterContext sets visibleScopeIds -> fast path).
		const filterResult = buildFilterClausesWithContext(
			null,
			ownershipFilterContext(store, { expectedPublicKey }),
		);
		const whereSql = ["memory_items.active = 1", ...filterResult.clauses].join(" AND ");
		const rows = store.db
			.prepare(`SELECT id FROM memory_items WHERE ${whereSql}`)
			.all(...filterResult.params) as Array<{ id: number }>;
		// Assert: exactly the allowed rows, with no nonmember, stale, or inactive replicas.
		expect(rows.map((row) => row.id).sort((a, b) => a - b)).toEqual(expectedIds);
	});

	it("matches the DB-backed fallback predicate for the same data", async () => {
		insertLocalAuthorityScope("local-authority-team");
		insertCoordinatorScopeWithEpoch("member-team", 3, "active");
		grantMembership("member-team", 3);
		insertCoordinatorScopeWithEpoch("nonmember-team", 0, "active");
		insertCoordinatorScopeWithEpoch("stale-team", 5, "active");
		grantMembership("stale-team", 4);
		insertCoordinatorScopeWithEpoch("inactive-team", 0, "inactive");
		grantMembership("inactive-team", 0);
		const expectedPublicKey = await verifyScopeGrant(store, "member-team");

		const sessionId = insertTestSession(store.db);
		const insertRow = (scopeId: string | null): number =>
			insertScopedMemory(store, {
				sessionId,
				scopeId,
				title: "scoped row",
				body: "body",
			});
		for (const scopeId of [
			null,
			"",
			"local-default",
			"legacy-shared-review",
			"local-authority-team",
			"member-team",
			"nonmember-team",
			"stale-team",
			"inactive-team",
		]) {
			insertRow(scopeId);
		}

		const runIds = (context: ReturnType<typeof ownershipFilterContext>): Set<number> => {
			const filterResult = buildFilterClausesWithContext(null, context);
			const whereSql = ["memory_items.active = 1", ...filterResult.clauses].join(" AND ");
			const rows = store.db
				.prepare(`SELECT id FROM memory_items WHERE ${whereSql}`)
				.all(...filterResult.params) as Array<{ id: number }>;
			return new Set(rows.map((row) => row.id));
		};

		// The pre-resolved set and DB-backed fallback must select identical rows.
		const fastContext = ownershipFilterContext(store, { expectedPublicKey });
		const { visibleScopeIds: _omit, ...fallbackContext } = fastContext;
		expect([...runIds(fastContext)].sort()).toEqual([...runIds(fallbackContext)].sort());
	});

	it("renders an index-eligible plan with no correlated scope subquery", async () => {
		insertLocalAuthorityScope("local-authority-team");
		insertCoordinatorScopeWithEpoch("member-team", 3, "active");
		grantMembership("member-team", 3);
		const expectedPublicKey = await verifyScopeGrant(store, "member-team");

		// Enough rows that a full scan would be a real regression, not a tie.
		const sessionId = insertTestSession(store.db);
		const ts = new Date().toISOString();
		for (let i = 0; i < 50; i++) {
			store.db
				.prepare(
					`INSERT INTO memory_items(
						session_id, kind, title, body_text, confidence, tags_text, active,
						created_at, updated_at, metadata_json, rev, visibility, scope_id
					 ) VALUES (?, 'discovery', 't', 'b', 0.5, '', 1, ?, ?, '{}', 1, 'shared', ?)`,
				)
				.run(sessionId, ts, ts, i % 3 === 0 ? null : "member-team");
		}

		const explainPlan = (context: ReturnType<typeof ownershipFilterContext>): string => {
			const filterResult = buildFilterClausesWithContext(null, context);
			const whereSql = ["memory_items.active = 1", ...filterResult.clauses].join(" AND ");
			const rows = store.db
				.prepare(`EXPLAIN QUERY PLAN SELECT id FROM memory_items WHERE ${whereSql}`)
				.all(...filterResult.params) as Array<{ detail: string }>;
			return rows.map((row) => row.detail).join("\n");
		};

		// Fast path: the resolved IN-set must produce an index-backed scan with no
		// correlated subquery and no TRIM (TRIM would defeat the index). This pins
		// the actual perf goal: a future regression that reintroduces TRIM or the
		// per-row EXISTS predicate would resurface CORRELATED here and fail.
		const fastPlan = explainPlan(ownershipFilterContext(store, { expectedPublicKey }));
		expect(fastPlan).toMatch(/USING INDEX/);
		expect(fastPlan).not.toMatch(/CORRELATED/);
		expect(fastPlan).not.toMatch(/TRIM/);

		// A connection-backed caller also validates proof once before rendering SQL.
		const { visibleScopeIds: _omit, ...fallbackContext } = ownershipFilterContext(store, {
			expectedPublicKey,
		});
		const fallbackPlan = explainPlan(fallbackContext);
		expect(fallbackPlan).not.toMatch(/CORRELATED/);
	});
});

// ---------------------------------------------------------------------------
// Integration tests: cross-project widening (widen_project_when_weak)
// ---------------------------------------------------------------------------

describe("MemoryStore.search cross-project widening", () => {
	let tmpDir: string;
	let dbPath: string;
	let store: MemoryStore;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-search-test-widen-"));
		dbPath = join(tmpDir, "test.sqlite");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
	});

	afterEach(() => {
		store?.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function insertProjectSession(project: string): number {
		const now = new Date().toISOString();
		return Number(
			store.db
				.prepare(
					`INSERT INTO sessions (started_at, cwd, user, tool_version, project)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run(now, `/tmp/${project}`, "testuser", "test-1.0", project).lastInsertRowid,
		);
	}

	function seedTwoProjects() {
		const currentSessionId = insertProjectSession("codemem");
		const otherSessionId = insertProjectSession("other-project");
		// Only one weak match in the current project.
		store.remember(
			currentSessionId,
			"discovery",
			"Mentions authentication offhand",
			"brief passing mention",
			0.1,
		);
		// Several strong matches in the other project.
		store.remember(
			otherSessionId,
			"decision",
			"Authentication strategy decision",
			"Chose OAuth for all services",
			0.9,
		);
		store.remember(
			otherSessionId,
			"feature",
			"Authentication module",
			"Authentication flow details",
			0.9,
		);
		store.remember(
			otherSessionId,
			"bugfix",
			"Authentication token refresh",
			"Fixed authentication refresh edge case",
			0.9,
		);
		return { currentSessionId, otherSessionId };
	}

	it("does not widen across projects when widen_project_when_weak is disabled", () => {
		seedTwoProjects();
		const results = store.search("authentication", 10, { project: "codemem" });
		expect(results).toHaveLength(1);
		expect(results[0]?.metadata?.widened_from_project).toBeUndefined();
	});

	it("widens across projects when enabled and primary results are weak", () => {
		seedTwoProjects();
		const results = store.search("authentication", 10, {
			project: "codemem",
			widen_project_when_weak: true,
		});
		expect(results.length).toBeGreaterThan(1);
		const widened = results.filter((r) => r.metadata?.widened_from_project === true);
		expect(widened.length).toBeGreaterThan(0);
		for (const item of widened) {
			expect(item.metadata?.source_project).toBe("other-project");
		}
	});

	it("preserves current-project-first ordering when widening activates", () => {
		const { currentSessionId } = seedTwoProjects();
		const results = store.search("authentication", 10, {
			project: "codemem",
			widen_project_when_weak: true,
		});
		const firstNonWidened = results.findIndex((r) => r.metadata?.widened_from_project !== true);
		const firstWidened = results.findIndex((r) => r.metadata?.widened_from_project === true);
		expect(firstNonWidened).toBeGreaterThanOrEqual(0);
		expect(firstWidened).toBeGreaterThan(firstNonWidened);
		expect(results[0]?.session_id).toBe(currentSessionId);
	});

	it("does not widen when primary-project results are strong enough", () => {
		const currentSessionId = insertProjectSession("codemem");
		const otherSessionId = insertProjectSession("other-project");
		// Multiple strong primary-project matches.
		for (let i = 0; i < 4; i++) {
			store.remember(
				currentSessionId,
				"decision",
				`Authentication decision ${i}`,
				"authentication authentication authentication authentication",
				0.9,
			);
		}
		store.remember(
			otherSessionId,
			"decision",
			"Other-project authentication",
			"other authentication details",
			0.9,
		);
		const results = store.search("authentication", 10, {
			project: "codemem",
			widen_project_when_weak: true,
		});
		const widened = results.filter((r) => r.metadata?.widened_from_project === true);
		expect(widened).toHaveLength(0);
	});

	it("does not widen when the query names a file path", () => {
		seedTwoProjects();
		const results = store.search("authentication packages/auth/token.ts", 10, {
			project: "codemem",
			widen_project_when_weak: true,
		});
		const widened = results.filter((r) => r.metadata?.widened_from_project === true);
		expect(widened).toHaveLength(0);
	});

	it("still widens when the query contains punctuation-only dots (not real paths)", () => {
		seedTwoProjects();
		const results = store.search("authentication v2.1", 10, {
			project: "codemem",
			widen_project_when_weak: true,
		});
		const widened = results.filter((r) => r.metadata?.widened_from_project === true);
		expect(widened.length).toBeGreaterThan(0);
	});

	it("respects visibility filters during cross-project widening", () => {
		const currentSessionId = insertProjectSession("codemem");
		const otherSessionId = insertProjectSession("other-project");
		store.remember(
			currentSessionId,
			"discovery",
			"Weak current mention",
			"vague authentication reference",
			0.1,
		);
		const ts = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
				 tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'decision', 'Other private auth', 'private authentication decision', 0.9, '', 1, ?, ?, '{}', 1, 'private', 'local-default')`,
			)
			.run(otherSessionId, ts, ts);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
				 tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'decision', 'Other shared auth', 'shared authentication decision', 0.9, '', 1, ?, ?, '{}', 1, 'shared', 'local-default')`,
			)
			.run(otherSessionId, ts, ts);

		const results = store.search("authentication", 10, {
			project: "codemem",
			widen_project_when_weak: true,
			include_visibility: ["shared"],
		});
		const widened = results.filter((r) => r.metadata?.widened_from_project === true);
		expect(widened.length).toBeGreaterThan(0);
		for (const item of widened) {
			expect(item.title).not.toContain("private");
		}
	});

	it("caps widened results at widen_project_max_results", () => {
		const currentSessionId = insertProjectSession("codemem");
		const otherSessionId = insertProjectSession("other-project");
		store.remember(
			currentSessionId,
			"discovery",
			"Weak current mention",
			"vague authentication reference",
			0.1,
		);
		for (let i = 0; i < 6; i++) {
			store.remember(
				otherSessionId,
				"decision",
				`Other authentication decision ${i}`,
				"authentication authentication",
				0.9,
			);
		}
		const results = store.search("authentication", 10, {
			project: "codemem",
			widen_project_when_weak: true,
			widen_project_max_results: 2,
		});
		const widened = results.filter((r) => r.metadata?.widened_from_project === true);
		expect(widened).toHaveLength(2);
	});

	it("skips widening when no project filter is set", () => {
		seedTwoProjects();
		const results = store.search("authentication", 10, {
			widen_project_when_weak: true,
		});
		for (const item of results) {
			expect(item.metadata?.widened_from_project).toBeUndefined();
		}
	});
});

// ---------------------------------------------------------------------------
// Integration tests: MemoryStore.timeline
// ---------------------------------------------------------------------------

describe("MemoryStore.timeline", () => {
	let tmpDir: string;
	let dbPath: string;
	let store: MemoryStore;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-timeline-test-"));
		dbPath = join(tmpDir, "test.sqlite");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
	});

	afterEach(() => {
		store?.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	/** Seed memories with controlled timestamps so ordering is deterministic. */
	function seedTimeline() {
		const sessionId = insertTestSession(store.db);
		const baseTime = new Date("2025-01-01T00:00:00Z").getTime();
		const ids: number[] = [];

		// Insert 7 memories with 1-hour spacing in the same session
		const titles = [
			"First setup",
			"Added models",
			"Database schema",
			"API endpoints",
			"Authentication",
			"Testing suite",
			"Deployment config",
		];
		for (let i = 0; i < titles.length; i++) {
			const ts = new Date(baseTime + i * 3_600_000).toISOString();
			// Insert directly to control timestamps; FTS trigger auto-populates memory_fts
			const info = store.db
				.prepare(
					`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					 tags_text, active, created_at, updated_at, metadata_json, rev, scope_id)
					 VALUES (?, 'feature', ?, 'body text', 0.5, '', 1, ?, ?, '{}', 1, 'local-default')`,
				)
				.run(sessionId, titles[i], ts, ts);
			ids.push(Number(info.lastInsertRowid));
		}
		return { sessionId, ids };
	}

	it("finds anchor by query and returns neighbors", () => {
		seedTimeline();
		const results = store.timeline("Database");
		expect(results.length).toBeGreaterThan(0);
		// Should find "Database schema" as anchor and include neighbors
		const titles = results.map((r) => r.title);
		expect(titles).toContain("Database schema");
	});

	it("skips an ineligible foreign summary when resolving a continuity-bound query anchor", () => {
		const sessionId = insertTestSession(store.db);
		const durableId = store.remember(
			sessionId,
			"decision",
			"Anchor durable qzvx",
			"anchor durable qzvx evidence",
			0.8,
		);
		store.remember(
			sessionId,
			"session_summary",
			"Anchor summary qzvx",
			"anchor qzvx qzvx qzvx",
			0.99,
		);

		const unrestricted = store.timeline("recap qzvx", null, 0, 0);
		const continuityBound = store.timeline("recap qzvx", null, 0, 0, null, null);

		expect(unrestricted.map((item) => item.title)).toEqual(["Anchor summary qzvx"]);
		expect(continuityBound.map((item) => item.id)).toEqual([durableId]);
	});

	it("finds anchor by memoryId", () => {
		const { ids } = seedTimeline();
		// Use the 4th memory (API endpoints) as anchor
		const anchorId = ids[3] as number;
		const results = store.timeline(null, anchorId, 2, 2);
		expect(results.length).toBeGreaterThan(0);
		// Should contain the anchor
		const resultIds = results.map((r) => r.id);
		expect(resultIds).toContain(anchorId);
		// With depth 2 before + anchor + depth 2 after = up to 5
		expect(results.length).toBeLessThanOrEqual(5);
	});

	it("excludes unauthorized scoped neighbors from memoryId timelines", async () => {
		await grantScopeToLocalDevice(store, "authorized-team");
		insertCoordinatorScope(store, "unauthorized-team");
		const sessionId = insertTestSession(store.db);
		const hiddenBeforeId = insertScopedMemory(store, {
			sessionId,
			scopeId: "unauthorized-team",
			title: "Hidden before",
			body: "timeline scope body",
			createdAt: "2025-01-01T00:00:00.000Z",
		});
		const anchorId = insertScopedMemory(store, {
			sessionId,
			scopeId: "authorized-team",
			title: "Visible anchor",
			body: "timeline scope body",
			createdAt: "2025-01-01T01:00:00.000Z",
		});
		const visibleAfterId = insertScopedMemory(store, {
			sessionId,
			scopeId: "authorized-team",
			title: "Visible after",
			body: "timeline scope body",
			createdAt: "2025-01-01T02:00:00.000Z",
		});
		const hiddenAfterId = insertScopedMemory(store, {
			sessionId,
			scopeId: "unauthorized-team",
			title: "Hidden after",
			body: "timeline scope body",
			createdAt: "2025-01-01T03:00:00.000Z",
		});

		const resultIds = store.timeline(null, anchorId, 3, 3).map((item) => item.id);
		expect(resultIds).toContain(anchorId);
		expect(resultIds).toContain(visibleAfterId);
		expect(resultIds).not.toContain(hiddenBeforeId);
		expect(resultIds).not.toContain(hiddenAfterId);
	});

	it("returns empty when an explicit memoryId anchor fails caller scope filters", async () => {
		await grantScopeToLocalDevice(store, "authorized-team");
		const sessionId = insertTestSession(store.db);
		const anchorId = insertScopedMemory(store, {
			sessionId,
			scopeId: "local-default",
			title: "Local anchor",
			body: "timeline scope body",
			createdAt: "2025-01-01T01:00:00.000Z",
		});
		insertScopedMemory(store, {
			sessionId,
			scopeId: "authorized-team",
			title: "Filtered neighbor",
			body: "timeline scope body",
			createdAt: "2025-01-01T02:00:00.000Z",
		});

		expect(store.timeline(null, anchorId, 1, 1, { scope_id: "authorized-team" })).toEqual([]);
	});

	it("returns empty for no match", () => {
		seedTimeline();
		const results = store.timeline("xyznonexistent");
		expect(results).toEqual([]);
	});

	it("stays within same session", () => {
		const { ids } = seedTimeline();
		// Create a memory in a different session
		const session2 = insertTestSession(store.db);
		store.remember(session2, "feature", "Unrelated item", "Different session entirely");

		// Use memoryId to anchor on a known session
		const anchorId = ids[3] as number;
		const results = store.timeline(null, anchorId, 3, 3);
		expect(results.length).toBeGreaterThan(1);
		// All results should share the same session_id
		const sessionIds = new Set(results.map((r) => r.session_id));
		expect(sessionIds.size).toBe(1);
	});

	it("includes same-timestamp neighbors using id tie-breaks", () => {
		const sessionId = insertTestSession(store.db);
		const ts = new Date("2025-01-01T00:00:00Z").toISOString();
		const ids: number[] = [];
		for (const title of ["First", "Second", "Third"]) {
			const info = store.db
				.prepare(
					`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					 tags_text, active, created_at, updated_at, metadata_json, rev, scope_id)
					 VALUES (?, 'feature', ?, 'body text', 0.5, '', 1, ?, ?, '{}', 1, 'local-default')`,
				)
				.run(sessionId, title, ts, ts);
			ids.push(Number(info.lastInsertRowid));
		}

		const anchorId = ids[1] as number;
		const results = store.timeline(null, anchorId, 1, 1);
		expect(results.map((item) => item.id)).toEqual([ids[0], anchorId, ids[2]]);
	});

	it("parses metadata_json on each result", () => {
		seedTimeline();
		const results = store.timeline("Database");
		expect(results.length).toBeGreaterThan(0);
		for (const r of results) {
			// metadata_json should be parsed into an object, not a raw string
			expect(typeof r.metadata_json).toBe("object");
		}
	});

	it("returns empty when memoryId does not exist", () => {
		seedTimeline();
		const results = store.timeline(null, 99999);
		expect(results).toEqual([]);
	});

	it("with depthBefore=0 returns only anchor + after items", () => {
		const { ids } = seedTimeline();
		// Anchor on the 4th memory (index 3 = "API endpoints")
		const anchorId = ids[3] as number;
		const results = store.timeline(null, anchorId, 0, 2);
		expect(results.length).toBeGreaterThan(0);
		const resultIds = results.map((r) => r.id);
		expect(resultIds).toContain(anchorId);
		// Should not have any items before the anchor
		const anchorIdx = resultIds.indexOf(anchorId);
		expect(anchorIdx).toBe(0);
		// Should have at most 2 items after anchor
		expect(results.length).toBeLessThanOrEqual(3); // anchor + 2 after
	});

	it("with depthAfter=0 returns only before items + anchor", () => {
		const { ids } = seedTimeline();
		// Anchor on the 4th memory (index 3 = "API endpoints")
		const anchorId = ids[3] as number;
		const results = store.timeline(null, anchorId, 2, 0);
		expect(results.length).toBeGreaterThan(0);
		const resultIds = results.map((r) => r.id);
		expect(resultIds).toContain(anchorId);
		// Should have at most 2 items before anchor
		const anchorIdx = resultIds.indexOf(anchorId);
		expect(anchorIdx).toBeLessThanOrEqual(2);
		// Anchor should be last (nothing after it)
		expect(resultIds[resultIds.length - 1]).toBe(anchorId);
	});
});

// ---------------------------------------------------------------------------
// Integration tests: MemoryStore.explain
// ---------------------------------------------------------------------------

describe("MemoryStore.explain", () => {
	let tmpDir: string;
	let dbPath: string;
	let store: MemoryStore;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-explain-test-"));
		dbPath = join(tmpDir, "test.sqlite");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
	});

	afterEach(() => {
		store?.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function seedMemories() {
		const sessionId = insertTestSession(store.db);
		const id1 = store.remember(
			sessionId,
			"discovery",
			"Database migration guide",
			"How to run migrations",
		);
		const id2 = store.remember(
			sessionId,
			"feature",
			"Authentication system",
			"JWT tokens and refresh flow",
		);
		const id3 = store.remember(
			sessionId,
			"bugfix",
			"Database connection fix",
			"Fixed connection leak",
		);
		return { sessionId, id1, id2, id3 };
	}

	it("returns scored items for query", () => {
		seedMemories();
		const result = store.explain("database");
		expect(result.items.length).toBeGreaterThan(0);
		expect(result.errors).toEqual([]);

		// Each item should have the explain payload shape
		for (const item of result.items) {
			expect(item).toHaveProperty("id");
			expect(item).toHaveProperty("kind");
			expect(item).toHaveProperty("title");
			expect(item).toHaveProperty("retrieval");
			expect(item).toHaveProperty("score");

			expect(item.retrieval.source).toBe("query");
			expect(typeof item.retrieval.rank).toBe("number");

			expect(typeof item.score.total).toBe("number");
			expect(item.score.total as number).toBeGreaterThanOrEqual(0);

			expect(typeof item.score.components.base).toBe("number");
			expect(typeof item.score.components.recency).toBe("number");
			expect(typeof item.score.components.kind_bonus).toBe("number");

			expect(item.role.inferred).toMatch(/^(recap|durable|ephemeral|general)$/);
			expect(typeof item.role.reason).toBe("string");
			expect(item.role.reason.length).toBeGreaterThan(0);
		}
	});

	it("labels durable and recap roles distinctly in explain output", () => {
		const sessionId = insertTestSession(store.db);
		const now = new Date().toISOString();
		const durableId = store.remember(
			sessionId,
			"decision",
			"Auth token strategy",
			"Durable decision capturing the JWT refresh policy and its rationale",
			0.9,
		);
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(sessionId, "Session recap", "Wrap-up of recent auth work", now, now);

		const result = store.explain("auth");
		const durable = result.items.find((item) => item.id === durableId);
		const recap = result.items.find((item) => item.kind === "session_summary");

		expect(durable?.role.inferred).toBe("durable");
		if (recap) {
			expect(recap.role.inferred).toBe("recap");
			expect(recap.role.reason).toBe("session_summary_kind");
		}
	});

	it("returns items by id lookup", () => {
		const { id1, id2 } = seedMemories();
		const result = store.explain(null, [id1, id2]);
		expect(result.items).toHaveLength(2);

		for (const item of result.items) {
			expect(item.retrieval.source).toBe("id_lookup");
			expect(item.retrieval.rank).toBeNull();

			// id_lookup items have null base score and null total
			expect(item.score.total).toBeNull();
			expect(item.score.components.base).toBeNull();
		}
	});

	it("excludes unauthorized scoped memories from query and id explain results", async () => {
		await grantScopeToLocalDevice(store, "authorized-team");
		insertCoordinatorScope(store, "unauthorized-team");
		const visibleId = insertScopedMemory(store, {
			scopeId: "authorized-team",
			title: "Scope visible auth note",
			body: "scopeleak authorization detail",
		});
		const hiddenId = insertScopedMemory(store, {
			scopeId: "unauthorized-team",
			title: "Scope hidden auth note",
			body: "scopeleak forbidden detail",
		});

		const queryResultIds = store.explain("scopeleak").items.map((item) => item.id);
		expect(queryResultIds).toContain(visibleId);
		expect(queryResultIds).not.toContain(hiddenId);

		const missingId = 999_999;
		const idResult = store.explain(null, [visibleId, hiddenId, missingId]);
		const idResultIds = idResult.items.map((item) => item.id);
		expect(idResultIds).toEqual([visibleId]);
		expect(idResult.missing_ids).toContain(hiddenId);
		expect(idResult.missing_ids).toContain(missingId);
		expect(idResult.errors.find((e) => e.code === "NOT_FOUND")?.ids ?? []).toEqual(
			expect.arrayContaining([hiddenId, missingId]),
		);
		expect(idResult.errors.find((e) => e.code === "PROJECT_MISMATCH")?.ids ?? []).not.toContain(
			hiddenId,
		);
		expect(idResult.errors.find((e) => e.code === "FILTER_MISMATCH")?.ids ?? []).not.toContain(
			hiddenId,
		);
	});

	it("merges query and id results", () => {
		const { id1, id2 } = seedMemories();
		// id1 is "Database migration guide" — should match the query
		// id2 is "Authentication system" — should only appear via id_lookup
		const result = store.explain("database", [id1, id2]);
		expect(result.items.length).toBeGreaterThanOrEqual(2);

		const sources = result.items.map((i) => i.retrieval.source);
		// id1 should appear as query+id_lookup (found by both query and id)
		expect(sources).toContain("query+id_lookup");
		// id2 should appear as id_lookup (not matched by "database" query)
		expect(sources).toContain("id_lookup");

		// No duplicates
		const ids = result.items.map((i) => i.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("reports missing ids", () => {
		seedMemories();
		const result = store.explain(null, [99999, 88888]);
		expect(result.missing_ids).toContain(99999);
		expect(result.missing_ids).toContain(88888);

		const notFoundError = result.errors.find((e) => e.code === "NOT_FOUND");
		expect(notFoundError).toBeDefined();
	});

	it("returns error when neither query nor ids provided", () => {
		seedMemories();
		const result = store.explain();
		expect(result.items).toEqual([]);
		expect(result.errors.length).toBeGreaterThan(0);
		expect(result.errors[0]).toHaveProperty("code", "INVALID_ARGUMENT");
	});

	it("returns expected metadata shape", () => {
		seedMemories();
		const result = store.explain("database");
		expect(result.metadata).toHaveProperty("query", "database");
		expect(result.metadata).not.toHaveProperty("sanitized_query");
		expect(result.metadata).toHaveProperty("requested_ids_count", 0);
		expect(typeof result.metadata.returned_items_count).toBe("number");
		expect(result.metadata.include_pack_context).toBe(false);
	});

	it("reports sanitized_query in explain metadata for contaminated queries", () => {
		seedMemories();
		const result = store.explain(
			[
				"You are a memory retrieval assistant.",
				"Output only JSON.",
				"What did we decide about PostgreSQL?",
			].join("\n"),
		);
		expect(result.metadata.query).toContain("You are a memory retrieval assistant.");
		expect(result.metadata.sanitized_query).toBe("What did we decide about PostgreSQL?");
	});

	it("includes pack_context when includePackContext option is enabled", () => {
		seedMemories();
		const result = store.explain("database", null, 10, undefined, { includePackContext: true });
		expect(result.metadata.include_pack_context).toBe(true);
		expect(result.items.length).toBeGreaterThan(0);
		for (const item of result.items) {
			expect(item.pack_context).toEqual({ included: null, section: null });
		}
	});

	it("rejects booleans and floats in ids (dedupeOrderedIds)", () => {
		const { id1 } = seedMemories();
		// Pass booleans, a float, and one valid int
		const result = store.explain(null, [true, false, 3.14, id1]);
		// Only the valid integer id should produce an item
		expect(result.items).toHaveLength(1);
		expect(result.items[0]?.id).toBe(id1);
		// The invalid values should be reported
		const invalidArgError = result.errors.find((e) => e.code === "INVALID_ARGUMENT");
		expect(invalidArgError).toBeDefined();
		const invalidIds = invalidArgError?.ids as (string | number)[];
		expect(invalidIds).toContain("true");
		expect(invalidIds).toContain("false");
		expect(invalidIds).toContain("3.14");
	});

	it("rejects non-digit strings, scientific notation, and unsafe ints in ids", () => {
		const { id1 } = seedMemories();
		const result = store.explain(null, [
			"1e2",
			"1.0",
			" 7 ",
			`${Number.MAX_SAFE_INTEGER + 1}`,
			id1,
		]);
		expect(result.items).toHaveLength(1);
		expect(result.items[0]?.id).toBe(id1);
		const invalidArgError = result.errors.find((e) => e.code === "INVALID_ARGUMENT");
		expect(invalidArgError).toBeDefined();
		const invalidIds = invalidArgError?.ids as (string | number)[];
		expect(invalidIds).toContain("1e2");
		expect(invalidIds).toContain("1.0");
		expect(invalidIds).toContain(" 7 ");
		expect(invalidIds).toContain(`${Number.MAX_SAFE_INTEGER + 1}`);
	});

	it("excludes id-lookup memories that fail workspace_id filter (rowMatchesFilters)", () => {
		const sessionId = insertTestSession(store.db);
		// Insert a memory with a specific workspace_id
		const ts = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
				 tags_text, active, created_at, updated_at, metadata_json, rev, workspace_id, scope_id)
				 VALUES (?, 'discovery', 'WS memory', 'workspace body', 0.5, '', 1, ?, ?, '{}', 1, 'ws:team-alpha', 'local-default')`,
			)
			.run(sessionId, ts, ts);
		const memId = Number(
			(store.db.prepare("SELECT last_insert_rowid() as id").get() as { id: number }).id,
		);

		// Explain with include_workspace_ids filter that doesn't match
		const result = store.explain(null, [memId], 10, {
			include_workspace_ids: ["ws:team-beta"],
		});

		expect(result.items).toHaveLength(0);

		// Should report as filter mismatch
		const mismatch = result.errors.find((e) => e.code === "FILTER_MISMATCH");
		expect(mismatch).toBeDefined();
		expect(mismatch?.ids ?? []).toContain(memId);
	});

	it("reports PROJECT_MISMATCH for ids outside requested project scope", () => {
		const now = new Date().toISOString();
		const matchingSessionId = Number(
			store.db
				.prepare(
					`INSERT INTO sessions (started_at, cwd, user, tool_version, project)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run(now, "/tmp/codemem", "testuser", "test-1.0", "codemem").lastInsertRowid,
		);
		const otherSessionId = Number(
			store.db
				.prepare(
					`INSERT INTO sessions (started_at, cwd, user, tool_version, project)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run(now, "/tmp/other", "testuser", "test-1.0", "workspace/other").lastInsertRowid,
		);
		const matchingId = store.remember(
			matchingSessionId,
			"discovery",
			"In scope",
			"project scoped memory",
		);
		const otherId = store.remember(
			otherSessionId,
			"discovery",
			"Out of scope",
			"project scoped memory",
		);

		const result = store.explain(null, [matchingId, otherId], 10, {
			project: "/Users/adam/workspace/codemem",
		});

		expect(result.items).toHaveLength(1);
		expect(result.items[0]?.id).toBe(matchingId);
		expect(result.metadata.project).toBe("/Users/adam/workspace/codemem");
		expect(result.items[0]?.project).toBe("codemem");
		expect(result.items[0]?.matches.project_match).toBe(true);

		const mismatch = result.errors.find((e) => e.code === "PROJECT_MISMATCH");
		expect(mismatch).toBeDefined();
		expect(mismatch?.ids ?? []).toContain(otherId);
		expect(result.missing_ids).toContain(otherId);
	});

	it("treats whitespace-only project filters as no project scope", () => {
		const { id1, id2 } = seedMemories();
		const result = store.explain(null, [id1, id2], 10, { project: "   " });
		expect(result.items).toHaveLength(2);
		expect(result.errors.find((e) => e.code === "PROJECT_MISMATCH")).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// CJK substring fallback: unicode61 indexes a CJK run as one token, so MATCH
// cannot find a term inside a longer run. Seeds below embed the query term in a
// longer run on purpose; otherwise FTS would answer and the fallback never runs.
// ---------------------------------------------------------------------------

describe("expandQuery CJK tokens", () => {
	it("keeps CJK tokens instead of dropping them", () => {
		expect(expandQuery("溢出")).toBe("溢出");
		expect(expandQuery("内存 溢出")).toBe("内存 OR 溢出");
	});

	it("still filters ASCII FTS operators", () => {
		expect(expandQuery("or not")).toBe("");
	});
});

describe("CJK substring fallback", () => {
	let directory: string;
	let store: MemoryStore;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "codemem-cjk-"));
		store = new MemoryStore(join(directory, "test.sqlite"), {
			keysDir: join(directory, "keys"),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("matches a CJK term inside a longer indexed run", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "内存溢出问题处理",
			body: "unrelated",
		});

		const results = store.search("溢出");

		expect(results.map((item) => item.id)).toEqual([id]);
		// Exact title weight proves the substring path ran: bm25 is never 1.0.
		expect(results[0]?.score).toBe(1);
	});

	it("scores body-only hits below title hits", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "unrelated",
			body: "派发路由规则",
		});

		const results = store.search("派发路由");

		expect(results.map((item) => item.id)).toEqual([id]);
		expect(results[0]?.score).toBeCloseTo(0.6);
	});

	it("splits mixed CJK and ASCII on script boundaries", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "修复hook乱码后的注入",
			body: "unrelated",
		});

		const results = store.search("修复hook乱码");

		expect(results.map((item) => item.id)).toEqual([id]);
		// Three title terms: 修复 + hook + 乱码.
		expect(results[0]?.score).toBe(3);
	});

	it("ORs terms instead of requiring all of them", () => {
		const first = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "内存溢出问题",
			body: "unrelated",
		});
		const second = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "派发路由设计",
			body: "unrelated",
		});

		const ids = store
			.search("溢出 派发")
			.map((item) => item.id)
			.sort((a, b) => a - b);

		expect(ids).toEqual([first, second].sort((a, b) => a - b));
	});

	it("decomposes long Han runs into bigrams", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "unrelated",
			body: "内存溢出问题处理完毕",
		});

		expect(store.search("内存溢出问题").map((item) => item.id)).toContain(id);
	});

	it("applies kind filters in the fallback path", () => {
		const bug = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "内存溢出问题处理",
			body: "unrelated",
			kind: "bugfix",
		});
		insertScopedMemory(store, {
			scopeId: "local-default",
			title: "内存溢出问题复现",
			body: "unrelated",
			kind: "discovery",
		});

		expect(store.search("溢出", 10, { kind: "bugfix" }).map((item) => item.id)).toEqual([bug]);
	});

	it("treats LIKE metacharacters as literals", () => {
		const literal = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "配置 a_b 说明",
			body: "unrelated",
		});
		insertScopedMemory(store, {
			scopeId: "local-default",
			title: "配置 axb 说明",
			body: "unrelated",
		});

		// A LIKE-based implementation would let _ match any single character.
		expect(store.search("a_b").map((item) => item.id)).toEqual([literal]);
	});

	it("keeps a single-character CJK query", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "债务上限谈判",
			body: "unrelated",
		});

		expect(store.search("债").map((item) => item.id)).toEqual([id]);
	});

	it("does not fall back for non-CJK queries", () => {
		insertScopedMemory(store, {
			scopeId: "local-default",
			title: "数据库迁移",
			body: "database migration notes",
		});

		expect(store.search("xyznonexistent")).toEqual([]);
	});

	it("returns no results on an empty store", () => {
		expect(store.search("溢出")).toEqual([]);
	});

	it("trims fallback results to the requested limit", () => {
		for (let index = 0; index < 6; index += 1) {
			insertScopedMemory(store, {
				scopeId: "local-default",
				title: `内存溢出问题记录${index}`,
				body: "unrelated",
			});
		}

		expect(store.search("溢出", 3)).toHaveLength(3);
	});
});

describe("CJK substring fallback bounds", () => {
	let directory: string;
	let store: MemoryStore;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "codemem-cjk-bounds-"));
		store = new MemoryStore(join(directory, "test.sqlite"), {
			keysDir: join(directory, "keys"),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("does not let an ignored FTS operator supply the only fallback match", () => {
		const orbs = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "unrelated title",
			body: "colorful orbs everywhere",
		});
		const dispatch = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "派发路由规则说明",
			body: "unrelated",
		});

		const results = store.search("派发路由 OR");

		// Only the dispatch row may match: "or" is an operator expandQuery
		// drops, so the substring path must not qualify the orbs row on the
		// "or" inside "colorful orbs". Title score 1.0 proves the hit came
		// from the substring path, not FTS.
		expect(results.map((item) => item.id)).toEqual([dispatch]);
		expect(results[0]?.score).toBe(1);
		expect(results.map((item) => item.id)).not.toContain(orbs);
	});

	it("honors project filters in the fallback candidate step", () => {
		const sessionId = insertTestSession(store.db);
		store.db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("proj-a", sessionId);
		const inProject = insertScopedMemory(store, {
			scopeId: "local-default",
			sessionId,
			title: "内存溢出问题处理",
			body: "unrelated",
		});
		insertScopedMemory(store, {
			scopeId: "local-default",
			title: "内存溢出复现记录",
			body: "unrelated",
		});

		expect(store.search("溢出", 10, { project: "proj-a" }).map((item) => item.id)).toEqual([
			inProject,
		]);
		expect(store.search("溢出", 10, { project: "proj-b" })).toEqual([]);
	});

	it("bounds the fallback scan to the newest candidate window on a large store", () => {
		const sessionId = insertTestSession(store.db);
		const filler = "x".repeat(2048);
		const insert = store.db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'discovery', ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'shared', 'local-default')`,
		);
		const oldestCreated = "2026-01-01T00:00:00.000Z";
		const newestCreated = "2026-12-01T00:00:00.000Z";
		// The needle sits in the oldest row: newest-first the candidate
		// walk exhausts its byte/row budget long before reaching it, so
		// the fallback must return nothing instead of scanning the store.
		store.db.transaction(() => {
			insert.run(sessionId, "内存溢出问题处理", filler, oldestCreated, oldestCreated);
			const total = MAX_FALLBACK_CANDIDATE_ROWS + 50;
			for (let index = 1; index < total; index += 1) {
				insert.run(sessionId, `filler row ${index}`, filler, newestCreated, newestCreated);
			}
		})();

		expect(store.search("溢出")).toEqual([]);

		const newestNeedle = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "内存溢出问题记录",
			body: "unrelated",
			createdAt: "2026-12-02T00:00:00.000Z",
		});
		expect(store.search("溢出").map((item) => item.id)).toContain(newestNeedle);
	}, 30_000);
});

describe("CJK substring fallback visit and byte budgets", () => {
	let directory: string;
	let store: MemoryStore;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "codemem-cjk-budgets-"));
		store = new MemoryStore(join(directory, "test.sqlite"), {
			keysDir: join(directory, "keys"),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	it("caps fallback visits before filtering on a selective project miss", () => {
		const sessionA = insertTestSession(store.db);
		store.db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("proj-a", sessionA);
		const sessionB = insertTestSession(store.db);
		store.db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("proj-b", sessionB);
		const insert = store.db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
				 VALUES (?, 'discovery', ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'shared', 'local-default')`,
		);
		const oldestCreated = "2026-01-01T00:00:00.000Z";
		const newestCreated = "2026-12-01T00:00:00.000Z";
		store.db.transaction(() => {
			// The needle is in proj-b but older than the newest-visit window.
			// Visits are capped BEFORE filters (MAX_FALLBACK_CANDIDATE_ROWS is
			// the visit cap), so this selective miss cannot walk the whole
			// store newest-first looking for proj-b rows.
			insert.run(sessionB, "内存溢出问题处理", "unrelated", oldestCreated, oldestCreated);
			const total = MAX_FALLBACK_CANDIDATE_ROWS + 50;
			for (let index = 1; index < total; index += 1) {
				insert.run(sessionA, `filler row ${index}`, "unrelated", newestCreated, newestCreated);
			}
		})();

		const prepare = store.db.prepare.bind(store.db);
		let fallbackPlan: { detail: string }[] = [];
		const prepareSpy = vi.spyOn(store.db, "prepare").mockImplementation((sql) => {
			const statement = prepare(sql);
			if (sql.includes("WITH newest AS")) {
				const all = statement.all.bind(statement);
				vi.spyOn(statement, "all").mockImplementation((...params) => {
					fallbackPlan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
						detail: string;
					}[];
					return all(...params);
				});
			}
			return statement;
		});
		try {
			expect(store.search("溢出", 10, { project: "proj-b" })).toEqual([]);
		} finally {
			prepareSpy.mockRestore();
		}

		const steps = fallbackPlan.map(({ detail }) => detail);
		const scanNewest = steps.findIndex((step) => /\bSCAN newest\b/.test(step));
		const lookupMemory = steps.findIndex((step) =>
			/\bSEARCH memory_items USING INTEGER PRIMARY KEY\b/.test(step),
		);
		expect(scanNewest).toBeGreaterThanOrEqual(0);
		expect(lookupMemory).toBeGreaterThan(scanNewest);
	}, 30_000);

	it("enforces the fallback byte budget in octets, excluding the crossing row", () => {
		const sessionId = insertTestSession(store.db);
		// ~2.9M CJK chars is 2.9M characters (under a char-counted budget) but
		// ~8.7MB of octets (over the 8MiB budget). The term matches at the very
		// start of the body, so a char-counted budget — or one that admits the
		// row crossing the limit — would wrongly return this row.
		const body = `溢出${"中".repeat(2_900_000)}`;
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
			 VALUES (?, 'discovery', ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'shared', 'local-default')`,
			)
			.run(
				sessionId,
				"内存相关的记录",
				body,
				"2026-12-01T00:00:00.000Z",
				"2026-12-01T00:00:00.000Z",
			);

		expect(store.search("溢出")).toEqual([]);
	}, 30_000);

	it("does not return inactive rows from the fallback fetch", () => {
		const sessionId = insertTestSession(store.db);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
			 VALUES (?, 'discovery', ?, ?, 0.5, '', 0, ?, ?, '{}', 1, 'shared', 'local-default')`,
			)
			.run(
				sessionId,
				"内存溢出问题处理",
				"unrelated",
				"2026-12-01T00:00:00.000Z",
				"2026-12-01T00:00:00.000Z",
			);

		// Candidate selection and result fetch share one statement/snapshot,
		// so the fetch cannot resurrect a row the filters reject.
		expect(store.search("溢出")).toEqual([]);
	});
});

describe("CJK substring fallback term selection", () => {
	let directory: string;
	let store: MemoryStore;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "codemem-cjk-terms-"));
		store = new MemoryStore(join(directory, "test.sqlite"), {
			keysDir: join(directory, "keys"),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("matches a Hangul term inside a longer indexed run", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "한국어검색기능 개선 기록",
			body: "unrelated",
		});

		// unicode61 indexes the whole Hangul run as one token, so MATCH cannot
		// answer "검색"; the fallback must run for Hangul queries too.
		const results = store.search("검색");
		expect(results.map((item) => item.id)).toEqual([id]);
		expect(results[0]?.score).toBe(1);
		// Longer Hangul runs decompose into bigrams like Han runs (4 title hits).
		expect(store.search("한국어검색")[0]?.score).toBe(4);
	});

	it.each([
		["サーバー", "サーバーエラー"],
		["エラー", "サーバーエラー"],
		["データベース", "顧客データベース設計"],
		["ｻｰﾊﾞｰ", "ｻｰﾊﾞｰｴﾗｰ"],
		["メモリ", "メモリリーク"],
		["らーめん", "味噌らーめん屋"],
		["霞ヶ関", "東京霞ヶ関駅"],
	])("matches %s inside the longer run %s", (query, title) => {
		const id = insertScopedMemory(store, { scopeId: "local-default", title, body: "unrelated" });

		expect(store.search(query).map((item) => item.id)).toEqual([id]);
	});

	it("matches a Katakana word and the Kanji next to it separately", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "本番サーバーの障害対応",
			body: "unrelated",
		});

		expect(store.search("サーバー障害").map((item) => item.id)).toEqual([id]);
	});

	it("matches part of a long Katakana compound and ranks the whole compound first", () => {
		const partial = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "顧客データベース設計",
			body: "unrelated",
		});
		const whole = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "重大データベースエラー発生",
			body: "unrelated",
		});

		expect(store.search("データベースエラー").map((item) => item.id)).toEqual([whole, partial]);
	});

	it("does not match a different Katakana word that shares two characters", () => {
		insertScopedMemory(store, {
			scopeId: "local-default",
			title: "新型モニター設定",
			body: "unrelated",
		});

		expect(store.search("インターフェース")).toEqual([]);
	});

	it("keeps tail bigrams when the fallback term cap trims the head", () => {
		const id = insertScopedMemory(store, {
			scopeId: "local-default",
			title: "unrelated",
			body: "终局落点在柳青完成时确认",
		});

		// 14-char query -> 13 bigrams, over the 12-term cap. This row contains
		// only the last bigram (柳青); a head-only cap would miss it entirely.
		expect(store.search("春夏秋冬梅兰竹菊松柏枫杨柳青").map((item) => item.id)).toEqual([id]);
	});
});
