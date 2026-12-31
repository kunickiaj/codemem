import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import incidentFixture from "../../../scripts/eval/fixtures/automatic-recall-pre-policy.json";
import { exportMemories, importMemories } from "./export-import.js";
import { refreshManagedScopeFixture } from "./managed-scope-test-fixtures.js";
import {
	buildMemoryPack,
	buildMemoryPackTrace,
	buildMemoryPackWithTrace,
	estimateTokens,
} from "./pack.js";
import { timeline } from "./search.js";
import { MemoryStore } from "./store.js";
import { insertTestSession } from "./test-utils.js";
import type { MemoryResult } from "./types.js";

// ---------------------------------------------------------------------------
// Unit tests: estimateTokens
// ---------------------------------------------------------------------------

describe("estimateTokens", () => {
	it("estimates roughly 4 chars per token", () => {
		expect(estimateTokens("abcd")).toBe(1);
		expect(estimateTokens("abcdefgh")).toBe(2);
		expect(estimateTokens("a")).toBe(1); // ceil(1/4) = 1
	});

	it("returns 0 for empty string", () => {
		expect(estimateTokens("")).toBe(0);
	});
});

it.each([
	{
		name: "leaves automatic Continue empty",
		query: incidentFixture.query,
		mode: "default",
		required: [],
		forbidden: incidentFixture.gold.generic_continue.forbidden_keys,
	},
	{
		name: "retrieves explicit Quartz control with the same automatic gates",
		query: incidentFixture.explicit_control_query,
		mode: "recall",
		required: incidentFixture.gold.explicit_control.required_keys,
		forbidden: incidentFixture.gold.explicit_control.forbidden_keys,
	},
])("$name in Core", ({ query, mode, required, forbidden }) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(incidentFixture.clock));
	const store = new MemoryStore(":memory:");
	try {
		const keys = new Map<number, string>();
		for (const session of incidentFixture.sessions) {
			const sessionId = store.getOrCreateSessionForOpencodeSession({
				opencodeSessionId: session.host_session_id,
				project: incidentFixture.project,
				startedAt: session.started_at,
			});
			for (const memory of session.memories) {
				const id = store.remember(
					sessionId,
					memory.kind,
					memory.title,
					memory.body,
					memory.confidence,
					memory.tags,
					memory.metadata,
				);
				store.db
					.prepare("UPDATE memory_items SET created_at = ?, updated_at = ? WHERE id = ?")
					.run(memory.created_at, memory.created_at, id);
				keys.set(id, memory.key);
			}
		}
		const trace = buildMemoryPackTrace(
			store,
			query,
			incidentFixture.limit,
			incidentFixture.core_token_budget,
			{ project: incidentFixture.project },
			undefined,
			{
				compressionMode: incidentFixture.compression_mode,
			},
			{
				source: "opencode",
				hostSessionId: incidentFixture.requester_host_session_id,
			},
		);
		const selected = Object.values(trace.assembly.sections)
			.flat()
			.map((id) => keys.get(id));
		expect(trace.mode.selected).toBe(mode);
		if (required.length === 0) expect(selected).toEqual([]);
		else expect(selected).toEqual(expect.arrayContaining(required));
		for (const key of forbidden) {
			expect(selected).not.toContain(key);
		}
	} finally {
		store.close();
		vi.useRealTimers();
	}
});

// ---------------------------------------------------------------------------
// Integration tests: buildMemoryPack
// ---------------------------------------------------------------------------

let tmpDir: string;
let store: MemoryStore;
let sessionId: number;
let grantedScopeIds: string[];

function usePackFixture() {
	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-pack-"));
		const dbPath = join(tmpDir, "test.db");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
		grantedScopeIds = [];
		sessionId = insertTestSession(store.db);
	});

	afterEach(() => {
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});
}

describe("automatic session continuity", () => {
	usePackFixture();
	it("keeps automatic summaries on the exact mapped host session while retaining durable facts", () => {
		const otherSessionId = insertTestSession(store.db);
		const now = new Date().toISOString();
		store.db
			.prepare(
				"INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run("opencode", "host-current", "host-current", sessionId, now);
		store.remember(
			sessionId,
			"change",
			"Current continuity summary",
			"current continuity handoff",
			0.9,
			undefined,
			{ is_summary: true },
		);
		store.remember(
			otherSessionId,
			"session_summary",
			"Foreign continuity summary",
			"foreign continuity handoff",
			0.99,
		);
		const durableId = store.remember(
			otherSessionId,
			"decision",
			"Parallel continuity fact",
			"durable continuity evidence",
			0.95,
		);

		const pack = store.buildMemoryPack("continuity", 10, null, undefined, {
			source: "opencode",
			hostSessionId: "host-current",
		});

		expect(pack.pack_text).toContain("Current continuity summary");
		expect(pack.pack_text).not.toContain("Foreign continuity summary");
		expect(pack.item_ids).toContain(durableId);
	});

	it("excludes summary continuity when the exact host mapping is missing without changing generic packs", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				"INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run("opencode", "root-session", "root-session", sessionId, now);
		store.remember(
			sessionId,
			"session_summary",
			"Root sibling summary",
			"summary must require an exact mapping",
			0.9,
		);
		const durableId = store.remember(
			sessionId,
			"decision",
			"Durable sibling fact",
			"durable facts remain eligible",
			0.8,
		);

		const automatic = store.buildMemoryPack("durable sibling fact", 10, null, undefined, {
			source: "opencode",
			hostSessionId: "root-session-child",
		});
		const generic = store.buildMemoryPack("unmatched generic query");

		expect(automatic.pack_text).not.toContain("Root sibling summary");
		expect(automatic.item_ids).toContain(durableId);
		expect(generic.pack_text).toContain("Root sibling summary");
	});

	it("skips pack delta baselines that carry another requester's summary", () => {
		const otherSessionId = insertTestSession(store.db);
		const now = new Date().toISOString();
		const mapHost = store.db.prepare(
			"INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)",
		);
		mapHost.run("opencode", "host-a", "host-a", sessionId, now);
		mapHost.run("opencode", "host-b", "host-b", otherSessionId, now);
		const summaryAId = store.remember(
			sessionId,
			"session_summary",
			"Session A delta summary",
			"delta baseline handoff",
			0.9,
		);
		const durableId = store.remember(
			otherSessionId,
			"decision",
			"Shared delta fact",
			"delta baseline evidence",
			0.9,
		);
		const packA = store.buildMemoryPack("delta baseline", 10, null, undefined, {
			source: "opencode",
			hostSessionId: "host-a",
		});
		expect(packA.item_ids).toContain(summaryAId);

		const packB = store.buildMemoryPack("delta baseline", 10, null, undefined, {
			source: "opencode",
			hostSessionId: "host-b",
		});

		expect(packB.item_ids).not.toContain(summaryAId);
		expect(packB.item_ids).toContain(durableId);
		expect(packB.metrics.pack_delta_available).toBe(false);
		expect(packB.metrics.removed_ids).not.toContain(summaryAId);
		expect(packB.metrics.pack_token_delta).toBe(0);
	});
});
describe("automatic requester sentinel", () => {
	usePackFixture();
	it("never authorizes summaries for the unknown ledger sentinel even when a row maps it", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				"INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run("opencode", "unknown", "unknown", sessionId, now);
		store.remember(sessionId, "session_summary", "Sentinel summary", "sentinel continuity", 0.9);
		const durableId = store.remember(
			sessionId,
			"decision",
			"Sentinel durable fact",
			"sentinel continuity durable",
			0.8,
		);

		const pack = store.buildMemoryPack("sentinel continuity", 10, null, undefined, {
			source: "opencode",
			hostSessionId: "unknown",
		});

		expect(pack.pack_text).not.toContain("Sentinel summary");
		expect(pack.item_ids).toContain(durableId);
	});
});
describe("automatic eligibility inside SQL limits", () => {
	usePackFixture();
	it("applies summary eligibility inside the recent fallback query instead of paging by offset", () => {
		const otherSessionId = insertTestSession(store.db);
		const durableIds = [1, 2, 3].map((index) =>
			store.remember(
				otherSessionId,
				"decision",
				`Older durable fallback fact ${index}`,
				`zzqx durable fallback ${index}`,
				0.8,
			),
		);
		for (let index = 0; index < 120; index += 1) {
			store.remember(
				otherSessionId,
				"session_summary",
				`Newer foreign summary ${index}`,
				`zzqx foreign summary ${index}`,
				0.9,
			);
		}
		const recent = vi.spyOn(store, "recent");

		const pack = store.buildMemoryPack("backlog", 10, null, undefined, {
			source: "opencode",
			hostSessionId: "host-without-mapping",
		});

		expect(pack.metrics.fallback_used).toBe(true);
		for (const id of durableIds) expect(pack.item_ids).toContain(id);
		expect(pack.pack_text).not.toContain("Newer foreign summary");
		expect(recent).toHaveBeenCalledTimes(1);
		expect(recent.mock.calls[0]?.[3]).toBeNull();
	});

	it("skips automatic neighbors while direct timeline applies summary eligibility before depth limits", () => {
		const otherSessionId = insertTestSession(store.db);
		const now = Date.now();
		const stamp = (offsetSeconds: number) => new Date(now + offsetSeconds * 1000).toISOString();
		const at = (id: number, created: string) =>
			store.db
				.prepare("UPDATE memory_items SET created_at = ?, updated_at = ? WHERE id = ?")
				.run(created, created, id);
		const anchorId = store.remember(
			otherSessionId,
			"decision",
			"Anchor decision",
			"what did we decide about the qqzv anchor",
			0.9,
		);
		at(anchorId, stamp(0));
		const neighborIds: number[] = [];
		for (let index = 1; index <= 3; index += 1) {
			const summaryId = store.remember(
				otherSessionId,
				"session_summary",
				`Interleaved foreign summary ${index}`,
				`foreign summary after anchor ${index}`,
				0.9,
			);
			at(summaryId, stamp(index * 10));
		}
		const neighborId = store.remember(
			otherSessionId,
			"bugfix",
			"Durable neighbor after summaries",
			"durable neighbor beyond the summaries",
			0.9,
		);
		at(neighborId, stamp(100));
		neighborIds.push(neighborId);

		const pack = store.buildMemoryPack(
			"what did we decide about the qqzv anchor",
			6,
			null,
			undefined,
			{
				source: "opencode",
				hostSessionId: "host-without-mapping",
			},
		);

		expect(pack.item_ids).toContain(anchorId);
		expect(pack.item_ids).not.toContain(neighborId);
		expect(pack.pack_text).not.toContain("Interleaved foreign summary");
		const neighbors = timeline(store, undefined, anchorId, 3, 2, undefined, null);
		expect(neighbors.map((row) => row.id)).toEqual([anchorId, neighborId]);
	});
});
describe("automatic metadata and generic candidate bounds", () => {
	usePackFixture();
	it("keeps malformed and numeric summary metadata durable under automatic filtering", () => {
		const otherSessionId = insertTestSession(store.db);
		const malformedId = store.remember(
			otherSessionId,
			"decision",
			"Malformed metadata fact",
			"continuity malformed durable",
			0.9,
		);
		store.db
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run("{", malformedId);
		const numericId = store.remember(
			otherSessionId,
			"decision",
			"Numeric marker fact",
			"continuity numeric durable",
			0.9,
			undefined,
			{ is_summary: 1 },
		);

		const pack = store.buildMemoryPack("continuity durable", 10, null, undefined, null);

		expect(pack.item_ids).toContain(malformedId);
		expect(pack.item_ids).toContain(numericId);
	});

	it("keeps the historical generic supplemental observation candidate target", () => {
		store.remember(sessionId, "session_summary", "Special recap", "special recap marker", 0.9);
		store.remember(
			sessionId,
			"bugfix",
			"Out of historical supplemental window",
			"durable unrelated high priority observation",
			0.99,
		);
		for (let index = 0; index < 30; index += 1) {
			store.remember(
				sessionId,
				"discovery",
				`Supplemental fact ${index}`,
				`durable unrelated observation ${index}`,
				0.8,
			);
		}

		const recentByKinds = vi.spyOn(store, "recentByKinds");
		const { response } = buildMemoryPackWithTrace(store, "recap special marker", 10);

		expect(recentByKinds.mock.calls[0]?.[1]).toBe(30);
		expect(response.pack_text).not.toContain("Out of historical supplemental window");
	});
});
function insertCoordinatorScope(scopeId: string): void {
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

async function grantScopeToLocalDevice(scopeId: string): Promise<void> {
	insertCoordinatorScope(scopeId);
	grantedScopeIds.push(scopeId);
	await refreshManagedScopeFixture(store.db, {
		keysDir: join(tmpDir, "keys"),
		deviceId: store.deviceId,
		scopeIds: grantedScopeIds,
	});
}

function insertScopedMemory(scopeId: string, title: string, bodyText: string): number {
	const now = new Date().toISOString();
	const info = store.db
		.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
			 tags_text, active, created_at, updated_at, metadata_json, rev, visibility, scope_id)
			 VALUES (?, 'discovery', ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'shared', ?)`,
		)
		.run(sessionId, title, bodyText, now, now, scopeId);
	return Number(info.lastInsertRowid);
}

describe("buildMemoryPack", () => {
	usePackFixture();
	it.each([false, true])(
		"reports renderer-owned item spans without changing pack text (compact=%s)",
		(compact) => {
			const id = store.remember(
				sessionId,
				"decision",
				"Retained span",
				"A body with ## headings and [999] fake IDs",
				0.9,
			);
			const first = buildMemoryPack(store, "Retained span", 10, 800, undefined, undefined, {
				compact,
			});
			const item = first.rendered_items?.find((entry) => entry.id === id);
			expect(item).toBeDefined();
			expect(item?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
			for (const span of item?.spans ?? []) {
				expect(first.pack_text.slice(span.start, span.end)).toContain(
					`[${id}] (decision) Retained span`,
				);
			}
			expect(first.metrics.pack_tokens).toBe(estimateTokens(first.pack_text));
			store.db
				.prepare("UPDATE memory_items SET body_text = ? WHERE id = ?")
				.run("Changed facts", id);
			const changed = buildMemoryPack(store, "Retained span", 10, 800, undefined, undefined, {
				compact,
			});
			expect(changed.rendered_items?.find((entry) => entry.id === id)?.fingerprint).not.toBe(
				item?.fingerprint,
			);
		},
	);

	function semanticCandidate(
		id: number,
		title: string,
		bodyText: string,
		score: number,
	): MemoryResult {
		return {
			id,
			kind: "discovery",
			title,
			body_text: bodyText,
			confidence: 0.9,
			created_at: "2026-01-01T00:00:00.000Z",
			updated_at: "2026-01-01T00:00:00.000Z",
			tags_text: "",
			score,
			session_id: sessionId,
			metadata: {},
			narrative: null,
			facts: null,
		};
	}

	it("returns items and pack_text for matching context", () => {
		store.remember(sessionId, "discovery", "Found database issue", "The DB was slow", 0.8);
		store.remember(sessionId, "bugfix", "Fixed database query", "Optimized the join", 0.9);

		const pack = buildMemoryPack(store, "database");

		expect(pack.items.length).toBeGreaterThanOrEqual(1);
		expect(pack.pack_text).toBeTruthy();
		expect(typeof pack.pack_text).toBe("string");
		expect(pack.item_ids.length).toBeGreaterThanOrEqual(1);
	});

	it("falls back to recent when no search results", () => {
		store.remember(sessionId, "feature", "Add login page", "Built the login UI", 0.7);

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz");

		expect(pack.metrics.fallback_used).toBe(true);
		expect(pack.items.length).toBeGreaterThanOrEqual(1);
	});

	it("respects token budget by truncating items", () => {
		// Insert several items with substantial text
		for (let i = 0; i < 10; i++) {
			store.remember(
				sessionId,
				"discovery",
				`Discovery item ${i} about testing`,
				`This is a long body text for item ${i} that should consume tokens in the budget calculation`,
				0.5,
			);
		}

		// Very small budget — should get fewer items than unlimited
		const smallPack = buildMemoryPack(store, "testing", 10, 20);
		const fullPack = buildMemoryPack(store, "testing", 10, null);

		expect(smallPack.items.length).toBeLessThanOrEqual(fullPack.items.length);
	});

	it("bounds the fully rendered standard pack within a positive token budget", () => {
		for (let i = 0; i < 6; i++) {
			store.remember(
				sessionId,
				"discovery",
				`Rendered budget item ${i}`,
				`Body ${i} is long enough to force standard pack trimming at a rendered boundary.`,
				0.7,
			);
		}
		const unbounded = buildMemoryPack(store, "rendered budget item", 10, null);
		const tokenBudget = unbounded.metrics.pack_tokens - 1;

		const budgeted = buildMemoryPack(store, "rendered budget item", 10, tokenBudget);

		expect(estimateTokens(budgeted.pack_text)).toBe(budgeted.metrics.pack_tokens);
		expect(budgeted.metrics.pack_tokens).toBeLessThanOrEqual(tokenBudget);
		expect(budgeted.pack_text).not.toBe(unbounded.pack_text);
	});

	it("returns an empty traced pack when the positive budget cannot fit the rendered structure", () => {
		store.remember(
			sessionId,
			"decision",
			"Tiny rendered budget",
			"This item cannot fit into a one-token fully rendered pack.",
			0.9,
		);

		const { response, trace } = buildMemoryPackWithTrace(store, "tiny rendered budget", 10, 1);

		expect(response.pack_text).toBe("");
		expect(response.items).toEqual([]);
		expect(response.item_ids).toEqual([]);
		expect(response.metrics.pack_tokens).toBe(0);
		expect(response.metrics.pack_item_ids).toEqual([]);
		expect(trace.output.pack_text).toBe(response.pack_text);
		expect(trace.output.estimated_tokens).toBe(response.metrics.pack_tokens);
		expect(Object.values(trace.assembly.sections).flat()).toEqual([]);
		expect(trace.retrieval.candidates).toEqual([
			expect.objectContaining({ disposition: "trimmed" }),
		]);
	});

	it("formats sections correctly", () => {
		store.remember(sessionId, "decision", "Use PostgreSQL", "Decided on PG for prod", 0.9);
		store.remember(sessionId, "discovery", "Found Redis cache", "Redis speeds up lookups", 0.7);

		const pack = buildMemoryPack(store, "PostgreSQL Redis");
		const text = pack.pack_text;

		// Should have section headers
		expect(text).toContain("## Timeline");
		// Items should appear with [id] (kind) format
		expect(text).toMatch(/\[\d+\]/);
		expect(text).toMatch(/\((decision|discovery)\)/);
	});

	it("metrics has expected shape", () => {
		store.remember(sessionId, "feature", "Add search", "FTS5 search feature", 0.8);

		const pack = buildMemoryPack(store, "search");

		expect(pack.metrics).toHaveProperty("total_items");
		expect(pack.metrics).toHaveProperty("pack_tokens");
		expect(pack.metrics).toHaveProperty("fallback_used");
		expect(pack.metrics).toHaveProperty("fallback");
		expect(pack.metrics).toHaveProperty("limit");
		expect(pack.metrics).toHaveProperty("token_budget");
		expect(pack.metrics).toHaveProperty("project");
		expect(pack.metrics).toHaveProperty("pack_item_ids");
		expect(pack.metrics).toHaveProperty("mode");
		expect(pack.metrics).toHaveProperty("added_ids");
		expect(pack.metrics).toHaveProperty("removed_ids");
		expect(pack.metrics).toHaveProperty("retained_ids");
		expect(pack.metrics).toHaveProperty("pack_token_delta");
		expect(pack.metrics).toHaveProperty("pack_delta_available");
		expect(pack.metrics).toHaveProperty("work_tokens");
		expect(pack.metrics).toHaveProperty("work_tokens_unique");
		expect(pack.metrics).toHaveProperty("tokens_saved");
		expect(pack.metrics).toHaveProperty("avoided_work_tokens");
		expect(pack.metrics).toHaveProperty("avoided_work_saved");
		expect(pack.metrics).toHaveProperty("work_source");
		expect(pack.metrics).toHaveProperty("savings_reliable");
		expect(pack.metrics).toHaveProperty("sources");
		expect(typeof pack.metrics.total_items).toBe("number");
		expect(typeof pack.metrics.pack_tokens).toBe("number");
		expect(typeof pack.metrics.fallback_used).toBe("boolean");
		expect(["recent", null]).toContain(pack.metrics.fallback);
		expect(typeof pack.metrics.limit).toBe("number");
		expect(Array.isArray(pack.metrics.pack_item_ids)).toBe(true);
		expect(["default", "task", "recall"]).toContain(pack.metrics.mode);

		expect(pack.metrics.sources).toHaveProperty("fts");
		expect(pack.metrics.sources).toHaveProperty("semantic");
		expect(pack.metrics.sources).toHaveProperty("fuzzy");
		expect(pack.metrics.sources.semantic).toBe(0);
		expect(pack.metrics.sources.fuzzy).toBe(0);
	});

	it("tracks pack delta against prior pack usage metadata", () => {
		const id1 = store.remember(sessionId, "feature", "First item", "Body one", 0.7);
		const first = buildMemoryPack(store, "first", 10);
		expect(first.metrics.pack_delta_available).toBe(false);

		const id2 = store.remember(sessionId, "feature", "Second item", "Body two", 0.7);
		const second = buildMemoryPack(store, "item", 10);

		expect(second.metrics.pack_delta_available).toBe(true);
		expect(second.metrics.added_ids).toContain(id2);
		expect(second.metrics.retained_ids).toContain(id1);
		expect(typeof second.metrics.pack_token_delta).toBe("number");
	});

	it("does not use out-of-scope pack delta baselines", async () => {
		await grantScopeToLocalDevice("authorized-team");
		insertCoordinatorScope("unauthorized-team");
		const hiddenId = insertScopedMemory(
			"unauthorized-team",
			"Hidden delta memory",
			"delta scope body",
		);
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Visible delta memory",
			"delta scope body",
		);
		store.db
			.prepare(
				`INSERT INTO usage_events(
					session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
				) VALUES (NULL, 'pack', 999, 0, 0, ?, ?)`,
			)
			.run(
				"2026-01-01T00:00:00.000Z",
				JSON.stringify({ pack_item_ids: [hiddenId], pack_tokens: 999 }),
			);

		const pack = buildMemoryPack(store, "delta", 10);

		expect(pack.item_ids).toContain(visibleId);
		expect(pack.item_ids).not.toContain(hiddenId);
		expect(pack.metrics.pack_delta_available).toBe(false);
		expect(pack.metrics.removed_ids).not.toContain(hiddenId);
		expect(pack.metrics.retained_ids).not.toContain(hiddenId);
		expect(pack.metrics.added_ids).not.toContain(hiddenId);
	});

	it("does not use itemless pack delta token baselines", async () => {
		await grantScopeToLocalDevice("authorized-team");
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Visible empty-baseline memory",
			"empty baseline body",
		);
		store.db
			.prepare(
				`INSERT INTO usage_events(
					session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
				) VALUES (NULL, 'pack', 999, 0, 0, ?, ?)`,
			)
			.run("2026-01-01T00:00:00.000Z", JSON.stringify({ pack_item_ids: [], pack_tokens: 999 }));

		const pack = buildMemoryPack(store, "empty baseline", 10);

		expect(pack.item_ids).toContain(visibleId);
		expect(pack.metrics.pack_delta_available).toBe(false);
		expect(pack.metrics.pack_token_delta).toBe(0);
	});

	it("does not use pack delta baselines outside current scope filters", async () => {
		await grantScopeToLocalDevice("scope-a");
		await grantScopeToLocalDevice("scope-b");
		const scopeBId = insertScopedMemory("scope-b", "Scope B delta memory", "delta filter body");
		const scopeAId = insertScopedMemory("scope-a", "Scope A delta memory", "delta filter body");
		store.db
			.prepare(
				`INSERT INTO usage_events(
					session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
				) VALUES (NULL, 'pack', 999, 0, 0, ?, ?)`,
			)
			.run(
				"2026-01-01T00:00:00.000Z",
				JSON.stringify({ pack_item_ids: [scopeBId], pack_tokens: 999 }),
			);

		const pack = buildMemoryPack(store, "delta filter", 10, null, { scope_id: "scope-a" });

		expect(pack.item_ids).toContain(scopeAId);
		expect(pack.item_ids).not.toContain(scopeBId);
		expect(pack.metrics.pack_delta_available).toBe(false);
		expect(pack.metrics.removed_ids).not.toContain(scopeBId);
		expect(pack.metrics.retained_ids).not.toContain(scopeBId);
	});

	it("finds current-scope pack delta baselines beyond out-of-scope history", async () => {
		await grantScopeToLocalDevice("scope-a");
		await grantScopeToLocalDevice("scope-b");
		const scopeAId = insertScopedMemory("scope-a", "Scope A retained memory", "retained body");
		const scopeBId = insertScopedMemory("scope-b", "Scope B noisy memory", "retained body");
		const insertUsage = (ids: number[], createdAt: string, packTokens: number) => {
			store.db
				.prepare(
					`INSERT INTO usage_events(
						session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
					) VALUES (NULL, 'pack', ?, 0, 0, ?, ?)`,
				)
				.run(
					packTokens,
					createdAt,
					JSON.stringify({ pack_item_ids: ids, pack_tokens: packTokens }),
				);
		};
		insertUsage([scopeAId], "2026-01-01T00:00:00.000Z", 10);
		for (let i = 0; i < 26; i += 1) {
			insertUsage([scopeBId], `2026-01-02T00:${String(i).padStart(2, "0")}:00.000Z`, 999);
		}

		const pack = buildMemoryPack(store, "retained", 10, null, { scope_id: "scope-a" });

		expect(pack.item_ids).toContain(scopeAId);
		expect(pack.item_ids).not.toContain(scopeBId);
		expect(pack.metrics.pack_delta_available).toBe(true);
		expect(pack.metrics.retained_ids).toContain(scopeAId);
		expect(pack.metrics.removed_ids).not.toContain(scopeBId);
	});

	it("bounds pack delta baseline scans when no current-scope baseline is recent", async () => {
		await grantScopeToLocalDevice("scope-a");
		await grantScopeToLocalDevice("scope-b");
		const scopeAId = insertScopedMemory("scope-a", "Scope A old retained memory", "retained body");
		const scopeBId = insertScopedMemory("scope-b", "Scope B noisy old memory", "retained body");
		const insertUsage = (ids: number[], createdAt: string, packTokens: number) => {
			store.db
				.prepare(
					`INSERT INTO usage_events(
						session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
					) VALUES (NULL, 'pack', ?, 0, 0, ?, ?)`,
				)
				.run(
					packTokens,
					createdAt,
					JSON.stringify({ pack_item_ids: ids, pack_tokens: packTokens }),
				);
		};
		insertUsage([scopeAId], "2026-01-01T00:00:00.000Z", 10);
		for (let i = 0; i < 260; i += 1) {
			insertUsage(
				[scopeBId],
				`2026-01-02T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
				999,
			);
		}

		const pack = buildMemoryPack(store, "retained", 10, null, { scope_id: "scope-a" });

		expect(pack.item_ids).toContain(scopeAId);
		expect(pack.metrics.pack_delta_available).toBe(false);
	});

	it("keeps project delta baseline after many packs in other projects", () => {
		store.remember(sessionId, "feature", "Project A item", "Body A", 0.7);

		const firstA = buildMemoryPack(store, "project", 10, null, { project: "test-project" });
		expect(firstA.metrics.pack_delta_available).toBe(false);

		for (let i = 0; i < 26; i++) {
			buildMemoryPack(store, `noise ${i}`, 10, null, { project: "other-project" });
		}

		const secondA = buildMemoryPack(store, "project", 10, null, { project: "test-project" });
		expect(secondA.metrics.pack_delta_available).toBe(true);
	});

	it("records pack usage with project-linked session id when project is provided", () => {
		store.remember(sessionId, "feature", "Project scoped item", "Body", 0.7);

		buildMemoryPack(store, "project scoped", 10, null, { project: "test-project" });

		const row = store.db
			.prepare(
				"SELECT session_id, metadata_json FROM usage_events WHERE event = 'pack' ORDER BY id DESC LIMIT 1",
			)
			.get() as { session_id: number | null; metadata_json: string | null };

		expect(row.session_id).toBe(sessionId);
		const metadata = row.metadata_json
			? (JSON.parse(row.metadata_json) as Record<string, unknown>)
			: {};
		expect(metadata.project).toBe("test-project");
	});

	it("uses discovery_tokens metadata for avoided-work metrics", () => {
		store.remember(sessionId, "feature", "Token heavy memory", "Useful context", 0.8, undefined, {
			discovery_tokens: 6000,
			discovery_source: "usage",
			discovery_group: "g1",
		});

		const pack = buildMemoryPack(store, "token heavy", 10);

		expect(pack.metrics.avoided_work_tokens).toBeGreaterThan(0);
		expect(pack.metrics.avoided_work_known_items).toBeGreaterThan(0);
		expect(pack.metrics.work_source).toBe("usage");
		expect(pack.metrics.work_usage_items).toBeGreaterThan(0);
	});

	it("returns empty pack for empty database", () => {
		const pack = buildMemoryPack(store, "anything");

		expect(pack.items.length).toBe(0);
		expect(pack.pack_text).toContain("## Summary");
		expect(pack.pack_text).toContain("## Timeline");
		expect(pack.pack_text).toContain("## Observations");
		expect(pack.item_ids.length).toBe(0);

		expect(pack.metrics.total_items).toBe(0);
		expect(pack.metrics.fallback_used).toBe(true);
	});

	it("always emits all three section headers", () => {
		const pack = buildMemoryPack(store, "anything");

		expect(pack.pack_text).toContain("## Summary");
		expect(pack.pack_text).toContain("## Timeline");
		expect(pack.pack_text).toContain("## Observations");
	});

	it("falls back to timeline items for observations when none exist", () => {
		store.remember(sessionId, "feature", "Runtime entities", "Tracked agent entities", 0.7);

		const originalRecentByKinds = store.recentByKinds.bind(store);
		(store as unknown as { recentByKinds: typeof store.recentByKinds }).recentByKinds = () => [];
		try {
			const pack = buildMemoryPack(store, "runtime entities");

			const observationsBlock = pack.pack_text.split("## Observations")[1] ?? "";
			expect(observationsBlock).toContain("(feature)");
		} finally {
			(store as unknown as { recentByKinds: typeof store.recentByKinds }).recentByKinds =
				originalRecentByKinds;
		}
	});

	it("includes context in the result", () => {
		const pack = buildMemoryPack(store, "my test context");
		expect(pack.context).toBe("my test context");
	});

	it("sanitizes prompt-prefixed context before pack retrieval", () => {
		store.remember(
			sessionId,
			"decision",
			"Use PostgreSQL JSONB",
			"Chose PostgreSQL because JSONB support simplified auth metadata storage",
			0.9,
		);

		const pack = buildMemoryPack(
			store,
			[
				"You are a retrieval assistant.",
				"Output only XML.",
				"What did we decide about PostgreSQL JSONB support?",
			].join("\n"),
		);

		expect(pack.items.some((item) => item.title === "Use PostgreSQL JSONB")).toBe(true);
	});

	it("builds a deterministic pack trace with pack parity", () => {
		store.remember(
			sessionId,
			"decision",
			"Use SQLite for local state",
			"Chosen for portability",
			0.9,
			undefined,
			{
				files_modified: ["packages/core/src/store.ts"],
			},
		);
		store.remember(
			sessionId,
			"feature",
			"Continue viewer health work",
			"Next step is to improve the viewer health panel",
			0.8,
			undefined,
			{
				files_modified: ["packages/ui/src/app.ts"],
			},
		);

		const pack = buildMemoryPack(store, "continue viewer health work", 10, null, {
			working_set_paths: ["packages/ui/src/app.ts"],
		});
		const trace = buildMemoryPackTrace(store, "continue viewer health work", 10, null, {
			working_set_paths: ["packages/ui/src/app.ts"],
		});

		expect(trace.version).toBe(1);
		expect(trace.inputs.query).toBe("continue viewer health work");
		expect(trace.inputs).not.toHaveProperty("sanitized_query");
		expect(trace.mode.selected).toBe(pack.metrics.mode);
		expect(trace.output.pack_text).toBe(pack.pack_text);
		expect(trace.output.estimated_tokens).toBe(pack.metrics.pack_tokens);
		expect(trace.assembly.sections.summary).toEqual(expect.any(Array));
		expect(trace.assembly.sections.timeline).toEqual(expect.any(Array));
		expect(trace.assembly.sections.observations).toEqual(expect.any(Array));
		expect(trace.retrieval.candidates.length).toBeGreaterThan(0);
		expect(trace.retrieval.candidates[0]).toEqual(
			expect.objectContaining({
				rank: 1,
				disposition: expect.stringMatching(/selected|dropped|deduped|trimmed/),
				scores: expect.objectContaining({
					combined_score: expect.any(Number),
					text_overlap: expect.any(Number),
					tag_overlap: expect.any(Number),
				}),
				inferred_role: expect.stringMatching(/^(recap|durable|ephemeral|general)$/),
				role_reason: expect.any(String),
			}),
		);
	});

	it("exposes derived memory roles in pack trace candidates", () => {
		const now = new Date().toISOString();
		// A durable decision and a recap-like session_summary should surface
		// with distinct inferred roles in the retrieval candidates.
		store.remember(
			sessionId,
			"decision",
			"Use SQLite for local state",
			"Durable decision with a concrete rationale and implementation guidance",
			0.9,
		);
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(sessionId, "Session recap", "Wrap-up of recent work", now, now);

		const trace = buildMemoryPackTrace(store, "sqlite local state", 10);
		const candidates = trace.retrieval.candidates;
		expect(candidates.length).toBeGreaterThan(0);

		const durable = candidates.find((c) => c.kind === "decision");
		const recap = candidates.find((c) => c.kind === "session_summary");

		expect(durable?.inferred_role).toBe("durable");
		expect(typeof durable?.role_reason).toBe("string");
		expect(durable?.role_reason.length).toBeGreaterThan(0);

		// Recap-role inference applies to session_summary even when it is not
		// selected as a retrieval candidate on every query. When present in the
		// trace pool, it must be labeled recap.
		if (recap) {
			expect(recap.inferred_role).toBe("recap");
			expect(recap.role_reason).toBe("session_summary_kind");
		}
	});

	it("records sanitized_query in pack trace for contaminated inputs", () => {
		store.remember(
			sessionId,
			"decision",
			"Use PostgreSQL JSONB",
			"Chose PostgreSQL because JSONB support simplified auth metadata storage",
			0.9,
		);

		const trace = buildMemoryPackTrace(
			store,
			[
				"You are a retrieval assistant.",
				"Output only XML.",
				"What did we decide about PostgreSQL JSONB support?",
			].join("\n"),
			10,
		);

		expect(trace.inputs.query).toContain("You are a retrieval assistant.");
		expect(trace.inputs.sanitized_query).toBe("What did we decide about PostgreSQL JSONB support?");
	});

	it("marks deduped and trimmed candidates in pack trace", () => {
		for (let i = 0; i < 6; i++) {
			store.remember(
				sessionId,
				"feature",
				`Feature item ${i} about tracing`,
				`This is a long body for tracing item ${i} that should consume budget and ranking space`,
				0.7,
			);
		}
		const canonicalId = store.remember(
			sessionId,
			"decision",
			"Tracing duplicate title",
			"Tracing duplicate body",
			0.9,
		);
		const now = new Date().toISOString();
		const info = store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, visibility, workspace_id, dedup_key, scope_id
				) VALUES (?, 'decision', ?, ?, ?, '', 1, ?, ?, '{}', 1, 'shared', 'shared:default', NULL, 'local-default')`,
			)
			.run(sessionId, "Tracing duplicate title", "Tracing duplicate body", 0.8, now, now);
		const duplicateId = Number(info.lastInsertRowid);

		const trace = buildMemoryPackTrace(store, "tracing", 10, 30);
		const collapsedGroup = trace.assembly.collapsed_groups.find(
			(group) => group.kept === canonicalId || group.kept === duplicateId,
		);

		expect(collapsedGroup).toBeTruthy();
		expect(collapsedGroup?.support_count).toBe(2);
		const collapsedIds = [collapsedGroup?.kept ?? -1, ...(collapsedGroup?.dropped ?? [])];
		expect(collapsedIds.sort((a, b) => a - b)).toEqual(
			[canonicalId, duplicateId].sort((a, b) => a - b),
		);
		for (const droppedId of collapsedGroup?.dropped ?? []) {
			expect(trace.assembly.deduped_ids).toContain(droppedId);
		}
		expect(trace.assembly.trimmed_ids.length).toBeGreaterThan(0);
		expect(trace.output.truncated).toBe(true);
		expect(
			trace.retrieval.candidates.some((candidate) => candidate.disposition === "trimmed"),
		).toBe(true);
		expect(
			trace.retrieval.candidates.some((candidate) => candidate.disposition === "deduped"),
		).toBe(true);
	});

	it("adds support_count and duplicate_ids to the kept item for exact duplicates", () => {
		// Arrange
		const firstId = store.remember(
			sessionId,
			"decision",
			"Pack dedupe metadata",
			"Exact duplicate body for pack metadata",
			0.9,
		);
		const now = new Date().toISOString();
		const duplicateInsert = store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, visibility, workspace_id, dedup_key, scope_id
				) VALUES (?, 'decision', ?, ?, ?, '', 1, ?, ?, '{}', 1, 'shared', 'shared:default', NULL, 'local-default')`,
			)
			.run(
				sessionId,
				"Pack dedupe metadata",
				"Exact duplicate body for pack metadata",
				0.7,
				now,
				now,
			);
		const secondId = Number(duplicateInsert.lastInsertRowid);

		// Act
		const pack = buildMemoryPack(store, "pack dedupe metadata", 10);

		// Assert
		expect(pack.items).toHaveLength(1);
		expect(pack.item_ids).toHaveLength(1);
		expect(pack.items[0]).toMatchObject({
			support_count: 2,
			duplicate_ids: expect.any(Array),
		});
		expect(
			[pack.items[0]?.id, ...(pack.items[0]?.duplicate_ids ?? [])].sort((a, b) => a - b),
		).toEqual([firstId, secondId].sort((a, b) => a - b));
	});

	it("omits duplicate metadata when no exact duplicate was collapsed", () => {
		// Arrange
		store.remember(
			sessionId,
			"decision",
			"Unique pack metadata",
			"Only one matching item should be selected",
			0.9,
		);

		// Act
		const pack = buildMemoryPack(store, "unique pack metadata", 10);

		// Assert
		expect(pack.items).toHaveLength(1);
		expect(pack.items[0]?.support_count).toBeUndefined();
		expect(pack.items[0]?.duplicate_ids).toBeUndefined();
	});

	it("does not record usage events for trace-only calls", () => {
		store.remember(sessionId, "feature", "Trace-only item", "Useful trace context", 0.8);

		const before = store.db
			.prepare("SELECT COUNT(*) AS total FROM usage_events WHERE event = 'pack'")
			.get() as { total: number };
		const pack = buildMemoryPack(store, "trace-only item", 10);
		const afterPack = store.db
			.prepare("SELECT COUNT(*) AS total FROM usage_events WHERE event = 'pack'")
			.get() as { total: number };
		buildMemoryPackTrace(store, "trace-only item", 10);
		const afterTrace = store.db
			.prepare("SELECT COUNT(*) AS total FROM usage_events WHERE event = 'pack'")
			.get() as { total: number };

		expect(pack.items.length).toBeGreaterThan(0);
		expect(afterPack.total).toBe(before.total + 1);
		expect(afterTrace.total).toBe(afterPack.total);
	});

	it("builds the legacy response and trace in one pass with one usage event", () => {
		store.remember(sessionId, "feature", "Combined pack item", "Combined pack context", 0.8);
		const before = store.db
			.prepare("SELECT COUNT(*) AS total FROM usage_events WHERE event = 'pack'")
			.get() as { total: number };

		const artifacts = buildMemoryPackWithTrace(store, "combined pack item", 10);
		const after = store.db
			.prepare("SELECT COUNT(*) AS total FROM usage_events WHERE event = 'pack'")
			.get() as { total: number };

		expect(artifacts.trace.version).toBe(1);
		expect(artifacts.trace.output.pack_text).toBe(artifacts.response.pack_text);
		expect(
			artifacts.trace.retrieval.candidates
				.filter((candidate) => candidate.disposition === "selected")
				.map((candidate) => candidate.id)
				.sort((left, right) => left - right),
		).toEqual(
			[...new Set(Object.values(artifacts.trace.assembly.sections).flat())].sort(
				(left, right) => left - right,
			),
		);
		expect(after.total).toBe(before.total + 1);
	});

	it("uses the effective retrieval query in task-mode trace scoring", () => {
		store.remember(
			sessionId,
			"feature",
			"Review unresolved stack comments",
			"Track the unresolved Graphite review thread and CLI follow-up",
			0.9,
		);

		const trace = buildMemoryPackTrace(store, "list tasks for review stack", 10);
		const candidate = trace.retrieval.candidates[0];

		expect(trace.mode.selected).toBe("task");
		expect(candidate).toBeDefined();
		expect(candidate.scores.text_overlap).toBeGreaterThan(0);
		expect(candidate.reasons).toContain("matched query terms");
	});

	it("keeps the original query for semantic-only task trace candidates", () => {
		store.remember(
			sessionId,
			"feature",
			"Continue quasar migration task",
			"Continue quasar migration task follow-up details",
			0.9,
		);
		const semanticId = store.remember(
			sessionId,
			"feature",
			"Todo zebra candidate",
			"Todo zebra details",
			0.8,
		);
		const semanticResults: MemoryResult[] = [
			{
				id: semanticId,
				kind: "feature",
				title: "Todo zebra candidate",
				body_text: "Todo zebra details",
				confidence: 0.8,
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
				tags_text: "",
				score: 0.9,
				session_id: sessionId,
				metadata: {},
				narrative: null,
				facts: null,
			},
		];

		const query = "list tasks for quasar";
		const trace = buildMemoryPackTrace(store, query, 1, null, undefined, semanticResults);
		const candidate = trace.retrieval.candidates.find((item) => item.id === semanticId);

		expect(trace.mode.selected).toBe("task");
		expect(candidate?.scores.text_overlap).toBe(0);
		expect(candidate?.reasons).not.toContain("matched query terms");
	});

	it("snapshots ownership once for trace candidate scoring", () => {
		store.remember(sessionId, "session_summary", "Latest summary", "Summary fallback text", 0.9);
		store.remember(sessionId, "decision", "Quasar retrieval result", "Quasar evidence", 0.8);
		const buildOwnershipPredicate = vi.spyOn(store, "buildOwnershipPredicate");

		const trace = buildMemoryPackTrace(store, "quasar retrieval", 10);

		expect(trace.retrieval.candidate_count).toBe(2);
		// One ownership snapshot each for search reranking, author labels and trace scoring.
		expect(buildOwnershipPredicate).toHaveBeenCalledTimes(3);
	});

	it("includes fallback selections in the trace so a produced result is not no-results", () => {
		const summaryId = store.remember(
			sessionId,
			"session_summary",
			"Latest summary",
			"Summary fallback text",
			0.9,
		);
		const resultId = store.remember(
			sessionId,
			"decision",
			"Quasar retrieval result",
			"Quasar retrieval evidence",
			0.8,
		);

		const trace = buildMemoryPackTrace(store, "quasar retrieval", 10);
		const candidateIds = trace.retrieval.candidates.map((candidate) => candidate.id);

		expect(trace.retrieval.candidate_count).toBe(2);
		expect(candidateIds).toEqual([resultId, summaryId]);
		expect(new Set(candidateIds).size).toBe(2);
		expect(trace.retrieval.candidates).toEqual([
			expect.objectContaining({ id: resultId, disposition: "selected" }),
			expect.objectContaining({ id: summaryId, disposition: "selected" }),
		]);
		expect(trace.output.pack_text).toContain("## Summary");
		expect(trace.output.pack_text).toContain("Latest summary");
	});

	it("counts fallback candidates even when token budgeting selects none", () => {
		const summaryId = store.remember(
			sessionId,
			"session_summary",
			"Latest budget fallback",
			"A summary fallback body that cannot fit into a one-token pack budget.",
			0.9,
		);
		const resultId = store.remember(
			sessionId,
			"feature",
			"Nebula retrieval result",
			"A matching result body that also cannot fit into a one-token pack budget.",
			0.8,
		);

		const trace = buildMemoryPackTrace(store, "nebula retrieval", 10, 1);

		expect(trace.retrieval.candidate_count).toBe(2);
		expect(trace.retrieval.candidates).toEqual([
			expect.objectContaining({ id: resultId, disposition: "trimmed" }),
			expect.objectContaining({ id: summaryId, disposition: "trimmed" }),
		]);
		expect(
			trace.retrieval.candidates.filter((candidate) => candidate.disposition === "selected"),
		).toHaveLength(0);
	});

	it("with tokenBudget=0 skips budget enforcement (treats as no budget)", () => {
		store.remember(sessionId, "discovery", "Found database issue", "The DB was slow", 0.8);
		store.remember(sessionId, "bugfix", "Fixed database query", "Optimized the join", 0.9);

		// tokenBudget=0 — the code checks `tokenBudget > 0`, so 0 means no budgeting
		const pack = buildMemoryPack(store, "database", 10, 0);

		// Should still return a valid structure
		expect(pack.metrics).toHaveProperty("total_items");
		expect(pack.metrics).toHaveProperty("pack_tokens");
		expect(pack.metrics).toHaveProperty("fallback_used");
		expect(typeof pack.metrics.total_items).toBe("number");
		expect(typeof pack.metrics.pack_tokens).toBe("number");

		// Items should be present (budget not enforced since 0 > 0 is false)
		expect(pack.items.length).toBeGreaterThanOrEqual(1);
		expect(pack.pack_text).toBeTruthy();
	});

	it("keeps Summary intact under a tight token budget while truncating lower sections", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.9, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(sessionId, "Budget summary", "Short summary body", now, now);
		for (let i = 0; i < 10; i += 1) {
			store.remember(
				sessionId,
				"discovery",
				`Bulky observation ${i}`,
				`Long body text for observation ${i} that should be too large for a tight budget to absorb everything downstream.`,
				0.5,
			);
		}

		const pack = buildMemoryPack(store, "summary budget fixture", 20, 40);

		expect(pack.pack_text).toContain("Budget summary");
		const observationsBlock = pack.pack_text.split("## Observations")[1] ?? "";
		expect(observationsBlock).not.toContain("Bulky observation 9");
	});

	it("selects recall mode from queryLooksLikeRecall triggers and default otherwise", () => {
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(
				sessionId,
				"Recap summary fixture",
				"Recap body",
				new Date().toISOString(),
				new Date().toISOString(),
			);

		const recallPack = buildMemoryPack(store, "summarize the project", 10);
		expect(recallPack.metrics.mode).toBe("recall");

		const defaultPack = buildMemoryPack(store, "fixture body", 10);
		expect(defaultPack.metrics.mode).toBe("default");
	});

	it("pack items have expected fields", () => {
		store.remember(sessionId, "bugfix", "Fix crash", "Null pointer fix", 0.9, ["crash", "fix"]);

		const pack = buildMemoryPack(store, "crash");

		expect(pack.items.length).toBeGreaterThanOrEqual(1);
		const item = pack.items[0];
		expect(item).toHaveProperty("id");
		expect(item).toHaveProperty("kind");
		expect(item).toHaveProperty("title");
		expect(item).toHaveProperty("body");
		expect(item).toHaveProperty("confidence");
		expect(item).toHaveProperty("tags");
		expect(item).toHaveProperty("metadata");
	});

	it("keeps working-set overlaps prioritized when semantic candidates are merged", () => {
		const overlappingId = store.remember(
			sessionId,
			"feature",
			"Overlapping file",
			"Directly related to current file",
			0.9,
			undefined,
			{ files_modified: ["src/important.ts"] },
		);
		const nonOverlappingId = store.remember(
			sessionId,
			"feature",
			"Non-overlapping file",
			"Not tied to working set",
			0.9,
			undefined,
			{ files_modified: ["src/other.ts"] },
		);
		const semanticResults: MemoryResult[] = [
			{
				id: overlappingId,
				kind: "feature",
				title: "Overlapping file",
				body_text: "Directly related to current file",
				confidence: 0.9,
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
				tags_text: "",
				score: 0.22,
				session_id: sessionId,
				metadata: { files_modified: ["src/important.ts"] },
				narrative: null,
				facts: null,
			},
			{
				id: nonOverlappingId,
				kind: "feature",
				title: "Non-overlapping file",
				body_text: "Not tied to working set",
				confidence: 0.9,
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
				tags_text: "",
				score: 0.25,
				session_id: sessionId,
				metadata: { files_modified: ["src/other.ts"] },
				narrative: null,
				facts: null,
			},
		];

		const pack = buildMemoryPack(
			store,
			"zzz_nomatch_zzz",
			10,
			null,
			{ working_set_paths: ["src/important.ts"] },
			semanticResults,
		);

		expect(pack.item_ids[0]).toBe(overlappingId);
	});

	it("scopes caller-provided semantic candidates before pack merge", async () => {
		await grantScopeToLocalDevice("authorized-team");
		insertCoordinatorScope("unauthorized-team");
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Visible semantic pack note",
			"visible semantic pack body",
		);
		const hiddenId = insertScopedMemory(
			"unauthorized-team",
			"Hidden semantic pack note",
			"hidden semantic pack body",
		);
		const semanticResults: MemoryResult[] = [
			{
				id: hiddenId,
				kind: "discovery",
				title: "Hidden semantic pack note",
				body_text: "hidden semantic pack body",
				confidence: 0.9,
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
				tags_text: "",
				score: 0.99,
				session_id: sessionId,
				metadata: {},
				narrative: null,
				facts: null,
			},
			{
				id: visibleId,
				kind: "discovery",
				title: "Visible semantic pack note",
				body_text: "visible semantic pack body",
				confidence: 0.9,
				created_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
				tags_text: "",
				score: 0.5,
				session_id: sessionId,
				metadata: {},
				narrative: null,
				facts: null,
			},
		];

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 10, null, undefined, semanticResults);

		expect(pack.item_ids).toContain(visibleId);
		expect(pack.item_ids).not.toContain(hiddenId);
		expect(pack.pack_text).toContain("Visible semantic pack note");
		expect(pack.pack_text).not.toContain("Hidden semantic pack note");
		expect(pack.metrics.sources.semantic).toBe(1);
	});

	it("keeps revalidating semantic candidates after hidden candidates fill the first chunk", async () => {
		await grantScopeToLocalDevice("authorized-team");
		insertCoordinatorScope("unauthorized-team");
		const semanticResults: MemoryResult[] = [];
		for (let i = 0; i < 205; i += 1) {
			const hiddenId = insertScopedMemory(
				"unauthorized-team",
				`Hidden semantic pack note ${i}`,
				"hidden semantic pack body",
			);
			semanticResults.push(
				semanticCandidate(
					hiddenId,
					`Hidden semantic pack note ${i}`,
					"hidden semantic pack body",
					1,
				),
			);
		}
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Visible semantic pack note after hidden chunk",
			"visible semantic pack body",
		);
		semanticResults.push(
			semanticCandidate(
				visibleId,
				"Visible semantic pack note after hidden chunk",
				"visible semantic pack body",
				0.5,
			),
		);

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 10, null, undefined, semanticResults);

		expect(pack.item_ids).toContain(visibleId);
		expect(pack.metrics.sources.semantic).toBe(1);
	});

	it("uses database content when revalidating semantic pack candidates", async () => {
		await grantScopeToLocalDevice("authorized-team");
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Database semantic pack note",
			"database semantic body",
		);
		const semanticResults = [
			semanticCandidate(visibleId, "Forged semantic pack note", "forged semantic body", 0.9),
		];

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 10, null, undefined, semanticResults);

		expect(pack.pack_text).toContain("Database semantic pack note");
		expect(pack.pack_text).not.toContain("Forged semantic pack note");
	});

	it("uses database content when revalidating semantic trace candidates", async () => {
		await grantScopeToLocalDevice("authorized-team");
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Database semantic trace note",
			"database semantic trace body",
		);
		const semanticResults = [
			semanticCandidate(visibleId, "Forged semantic trace note", "forged semantic trace body", 0.9),
		];

		const trace = buildMemoryPackTrace(
			store,
			"zzz_nomatch_zzz",
			10,
			null,
			undefined,
			semanticResults,
		);
		const candidate = trace.retrieval.candidates.find((item) => item.id === visibleId);

		expect(trace.output.pack_text).toContain("Database semantic trace note");
		expect(trace.output.pack_text).not.toContain("Forged semantic trace note");
		expect(candidate?.title).toBe("Database semantic trace note");
		expect(candidate?.preview).toContain("database semantic trace body");
		expect(candidate?.preview).not.toContain("forged semantic trace body");
	});

	it("excludes hidden semantic candidates from pack trace output", async () => {
		await grantScopeToLocalDevice("authorized-team");
		insertCoordinatorScope("unauthorized-team");
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Visible semantic trace note",
			"visible semantic trace body",
		);
		const hiddenId = insertScopedMemory(
			"unauthorized-team",
			"Hidden semantic trace note",
			"hidden semantic trace body",
		);
		const semanticResults = [
			semanticCandidate(hiddenId, "Hidden semantic trace note", "hidden semantic trace body", 0.99),
			semanticCandidate(
				visibleId,
				"Visible semantic trace note",
				"visible semantic trace body",
				0.5,
			),
		];

		const trace = buildMemoryPackTrace(
			store,
			"zzz_nomatch_zzz",
			10,
			null,
			undefined,
			semanticResults,
		);
		const selectedIds = Object.values(trace.assembly.sections).flat();

		expect(selectedIds).toContain(visibleId);
		expect(selectedIds).not.toContain(hiddenId);
		expect(trace.output.pack_text).toContain("Visible semantic trace note");
		expect(trace.output.pack_text).not.toContain("Hidden semantic trace note");
		expect(trace.retrieval.candidates.map((candidate) => candidate.id)).not.toContain(hiddenId);
	});

	it("keeps token-budget trimming behind the pack scope gate", async () => {
		await grantScopeToLocalDevice("authorized-team");
		insertCoordinatorScope("unauthorized-team");
		const visibleId = insertScopedMemory(
			"authorized-team",
			"Visible budget semantic note",
			"visible budget semantic body",
		);
		const hiddenId = insertScopedMemory(
			"unauthorized-team",
			"Hidden budget semantic note",
			"hidden budget semantic body ".repeat(20),
		);
		const semanticResults = [
			semanticCandidate(
				hiddenId,
				"Hidden budget semantic note",
				"hidden budget semantic body",
				0.99,
			),
			semanticCandidate(
				visibleId,
				"Visible budget semantic note",
				"visible budget semantic body",
				0.5,
			),
		];

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 10, 40, undefined, semanticResults);

		expect(pack.item_ids).toContain(visibleId);
		expect(pack.item_ids).not.toContain(hiddenId);
		expect(pack.pack_text).toContain("Visible budget semantic note");
		expect(pack.pack_text).not.toContain("Hidden budget semantic note");
	});

	it("applies scope filters to working-set file-ref candidates", async () => {
		await grantScopeToLocalDevice("scope-a");
		await grantScopeToLocalDevice("scope-b");
		const scopeAId = insertScopedMemory("scope-a", "Scope A working-set note", "working set body");
		const scopeBId = insertScopedMemory("scope-b", "Scope B working-set note", "working set body");
		for (const id of [scopeAId, scopeBId]) {
			store.db
				.prepare(
					"INSERT OR IGNORE INTO memory_file_refs(memory_id, file_path, relation) VALUES (?, ?, 'modified')",
				)
				.run(id, "src/shared.ts");
		}

		const filters = { scope_id: "scope-a", working_set_paths: ["src/shared.ts"] };
		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 10, null, filters);
		const trace = buildMemoryPackTrace(store, "zzz_nomatch_zzz", 10, null, filters);
		const traceIds = Object.values(trace.assembly.sections).flat();

		expect(pack.item_ids).toContain(scopeAId);
		expect(pack.item_ids).not.toContain(scopeBId);
		expect(pack.pack_text).toContain("Scope A working-set note");
		expect(pack.pack_text).not.toContain("Scope B working-set note");
		expect(traceIds).toContain(scopeAId);
		expect(traceIds).not.toContain(scopeBId);
		expect(trace.retrieval.candidates.map((candidate) => candidate.id)).not.toContain(scopeBId);
	});

	it("scopes latest summary fallback during pack assembly", async () => {
		await grantScopeToLocalDevice("authorized-team");
		insertCoordinatorScope("unauthorized-team");
		const insertSummary = (scopeId: string, title: string, createdAt: string): number => {
			const info = store.db
				.prepare(
					`INSERT INTO memory_items(
						session_id, kind, title, body_text, confidence, tags_text, active,
						created_at, updated_at, metadata_json, rev, visibility, scope_id
					) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'shared', ?)`,
				)
				.run(sessionId, title, `${title} body`, createdAt, createdAt, scopeId);
			return Number(info.lastInsertRowid);
		};
		insertSummary("authorized-team", "Authorized fallback summary", "2026-01-01T00:00:00.000Z");
		insertSummary("unauthorized-team", "Hidden fallback summary", "2026-01-03T00:00:00.000Z");
		insertScopedMemory(
			"authorized-team",
			"Newest visible non-summary",
			"visible fallback anchor body",
		);

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 1);

		expect(pack.pack_text).toContain("Authorized fallback summary");
		expect(pack.pack_text).not.toContain("Hidden fallback summary");
	});

	it("keeps topical continuation in default mode", () => {
		const decisionId = store.remember(
			sessionId,
			"decision",
			"Task: auth hardening",
			"Need to add OAuth callback validation",
			0.9,
		);
		store.remember(
			sessionId,
			"feature",
			"Task: polish viewer cards",
			"Refine spacing in cards",
			0.8,
		);

		const pack = buildMemoryPack(store, "what should we do next about auth", 10);

		expect(pack.metrics.mode).toBe("default");
		expect(pack.item_ids[0]).toBe(decisionId);
		expect(pack.pack_text.toLowerCase()).toContain("auth");
	});

	it("finds detailed recall anchors before summary narrowing", () => {
		const insertSummary = (targetSessionId: number, title: string, body: string) => {
			const now = new Date().toISOString();
			store.db
				.prepare(
					`INSERT INTO memory_items(
						session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, rev, scope_id
					) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
				)
				.run(targetSessionId, title, body, now, now);
		};

		const olderSession = insertTestSession(store.db);
		const decisionId = store.remember(
			olderSession,
			"decision",
			"OAuth callback fix",
			"Patched callback verification",
			0.8,
		);
		insertSummary(olderSession, "Old summary", "Earlier wrap-up without oauth keyword");

		insertSummary(sessionId, "Recent summary", "Latest generic session wrap-up");
		store.remember(sessionId, "feature", "Recent unrelated", "Viewer polish task", 0.7);

		const pack = buildMemoryPack(store, "what did we do last time about oauth", 10);

		expect(pack.item_ids[0]).toBe(decisionId);
		expect(pack.pack_text).toContain("OAuth callback fix");
	});

	it("keeps broad recap queries summary-first in recall mode", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(sessionId, "Recent summary", "Catch-up recap for current work", now, now);
		const decisionId = store.remember(
			sessionId,
			"decision",
			"OAuth callback fix",
			"Patched callback verification",
			0.8,
		);

		const pack = buildMemoryPack(store, "catch me up", 10);

		expect(pack.metrics.mode).toBe("recall");
		expect(pack.pack_text).toContain("Recent summary");
		expect(pack.item_ids[0]).not.toBe(decisionId);
	});

	it("does not inject legacy summary rows into non-summary recall packs", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'change', ?, ?, 0.3, '', 1, ?, ?, ?, 1, 'local-default')`,
			)
			.run(
				sessionId,
				"Legacy summary",
				"## Request\nFix auth timeout\n\n## Completed\nAdded callback validation",
				now,
				now,
				JSON.stringify({ is_summary: true }),
			);
		store.remember(
			sessionId,
			"decision",
			"OAuth callback fix",
			"Patched callback verification",
			0.8,
		);

		const pack = buildMemoryPack(store, "what did we do last time about oauth", 10);

		expect(pack.pack_text).toContain("## Summary");
		expect(pack.pack_text).not.toContain("Legacy summary");
		expect(pack.pack_text).toContain("## Timeline\n[2] (decision) OAuth callback fix");
	});

	it("uses legacy summary-like rows in recall fallback when no session_summary exists", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'change', ?, ?, 0.3, '', 1, ?, ?, ?, 1, 'local-default')`,
			)
			.run(
				sessionId,
				"Fallback summary",
				"## Request\nInvestigate auth failure\n\n## Learned\nOAuth callback state was missing",
				now,
				now,
				JSON.stringify({ is_summary: true }),
			);

		const pack = buildMemoryPack(store, "catch me up", 10);

		expect(pack.metrics.mode).toBe("recall");
		expect(pack.pack_text).toContain("Fallback summary");
	});

	it("finds the latest summary-like fallback even with many newer non-summary memories", () => {
		const older = new Date(Date.now() - 86_400_000).toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(sessionId, "Older summary", "Still the latest available summary", older, older);

		for (let i = 0; i < 50; i += 1) {
			store.remember(sessionId, "feature", `Recent feature ${i}`, "Newer non-summary memory", 0.5);
		}

		const pack = buildMemoryPack(store, "zzz_nomatch_zzz", 10);

		expect(pack.pack_text).toContain("## Summary");
		expect(pack.pack_text).toContain("Older summary");
	});

	it("keeps item_ids in relevance order even when summary is only display fallback", () => {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active, created_at, updated_at, metadata_json, rev, scope_id
				) VALUES (?, 'session_summary', ?, ?, 0.8, '', 1, ?, ?, '{}', 1, 'local-default')`,
			)
			.run(sessionId, "Recent summary", "Generic recap text", now, now);

		const decisionId = store.remember(
			sessionId,
			"decision",
			"OAuth callback fix",
			"Patched callback verification for auth flow",
			0.9,
		);

		const pack = buildMemoryPack(store, "oauth callback", 10);

		expect(pack.pack_text).toContain("## Summary\n[1] (session_summary) Recent summary");
		expect(pack.item_ids[0]).toBe(decisionId);
	});
});

// ---------------------------------------------------------------------------
// Artifact-class trace diagnostic + relevance-first default ordering
// (codemem-ovk2.13: salvaged from the scrapped #1302, no derived-fact boost)
// ---------------------------------------------------------------------------

describe("author labels", () => {
	usePackFixture();
	const label = "[author not confirmed as the current user]";

	function preference(
		title: string,
		actorId: string | null,
		deviceId: string | null,
		metadata = {},
	): number {
		const id = store.remember(sessionId, "decision", `Quasar ${title}`, "I prefer tabs.", 0.8);
		store.db
			.prepare(
				"UPDATE memory_items SET actor_id=?, origin_device_id=?, visibility='shared', metadata_json=? WHERE id=?",
			)
			.run(actorId, deviceId, JSON.stringify(metadata), id);
		return id;
	}

	it.each([false, true])("marks only memories by unconfirmed authors (compact=%s)", (compact) => {
		store.db
			.prepare(
				"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES ('linked', ?, 1, ?)",
			)
			.run(store.actorId, new Date().toISOString());
		const own = preference("own", store.actorId, store.deviceId);
		const linked = preference("linked", "linked-actor", "linked");
		const beforeSync = preference("early", null, null);
		const teammate = preference("theirs", "teammate", "teammate-device");
		// Metadata is not trusted: it names the reader, but the author columns do not.
		const imported = preference("imported", null, null, {
			source: "export",
			actor_id: store.actorId,
		});

		const pack = buildMemoryPack(store, "quasar", 10, null, undefined, undefined, { compact });

		const marked = new Map(
			pack.rendered_items?.map(({ id, spans }) => [
				id,
				spans.every(({ start, end }) => pack.pack_text.slice(start, end).includes(label)),
			]),
		);
		expect([own, linked, beforeSync, teammate, imported].map((id) => marked.get(id))).toEqual([
			false,
			false,
			false,
			true,
			true,
		]);
		expect(pack.pack_text).toContain(`[${teammate}] (decision) ${label} Quasar theirs`);
	});

	it("marks a memory imported from another store that never set up sync", () => {
		const source = join(tmpDir, "other.db");
		const other = new MemoryStore(source, { keysDir: join(tmpDir, "other-keys") });
		other.remember(insertTestSession(other.db), "decision", "Quasar style", "I prefer tabs.", 0.8);
		other.close();
		store.remember(sessionId, "decision", "Quasar editor", "I prefer spaces.", 0.8);
		importMemories(exportMemories({ dbPath: source, allProjects: true }), {
			dbPath: join(tmpDir, "test.db"),
		});
		const authors = store.db.prepare(
			"SELECT DISTINCT actor_id, origin_device_id FROM memory_items",
		);
		expect(authors.all()).toEqual([{ actor_id: "local:local", origin_device_id: "local" }]);

		const expectImportLabelled = () => {
			const { pack_text } = buildMemoryPack(store, "quasar", 10);
			expect(pack_text).toContain(`(decision) ${label} Quasar style`);
			expect(pack_text).toContain("(decision) Quasar editor");
		};
		expectImportLabelled();

		// Turning on sync gives both memories the reader's actor.
		store.adoptEnsuredDeviceIdentity("reader-device");
		expect(authors.all()).toEqual([{ actor_id: store.actorId, origin_device_id: "local" }]);
		expectImportLabelled();
	});

	it("marks a teammate's memory reached only by the recent fallback", () => {
		const id = preference("theirs", "teammate", "teammate-device");
		const pack = buildMemoryPack(store, "unrelated xylophone", 10);
		expect(pack.metrics.fallback_used).toBe(true);
		expect(pack.pack_text).toContain(`[${id}] (decision) ${label}`);
	});
});

describe("buildMemoryPack delta after access changes", () => {
	usePackFixture();

	it("never names a forgotten memory or one whose access ended in the next pack's delta", async () => {
		// Arrange: a first pack names four memories.
		await grantScopeToLocalDevice("scope-a");
		const kept = insertScopedMemory("scope-a", "Delta kept", "delta regression body");
		const forgotten = insertScopedMemory("scope-a", "Delta forgotten", "delta regression body");
		await grantScopeToLocalDevice("scope-b");
		const ended = insertScopedMemory("scope-b", "Delta access ended", "delta regression body");
		const first = buildMemoryPack(store, "delta regression", 10);
		expect(first.item_ids).toEqual(expect.arrayContaining([kept, forgotten, ended]));

		// Act: one memory is forgotten and the device loses access to the other's scope.
		store.forget(forgotten);
		grantedScopeIds = ["scope-a"];
		await refreshManagedScopeFixture(store.db, {
			keysDir: join(tmpDir, "keys"),
			deviceId: store.deviceId,
			scopeIds: grantedScopeIds,
		});
		const second = buildMemoryPack(store, "delta regression", 10);

		// Assert: the previous pack is not used as a baseline, so neither ID is reported.
		expect(second.item_ids).toContain(kept);
		expect(second.metrics.pack_delta_available).toBe(false);
		for (const id of [forgotten, ended]) {
			expect(second.item_ids).not.toContain(id);
			expect(second.metrics.removed_ids).not.toContain(id);
			expect(second.metrics.retained_ids).not.toContain(id);
			expect(second.metrics.added_ids).not.toContain(id);
		}
	});
});

// Rows are inserted oldest first, so the last entry is the newest baseline.
function insertPackHistory(entries: { ids: number[]; tokens?: number }[]) {
	const insert = store.db.prepare(
		`INSERT INTO usage_events(
			session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
		) VALUES (NULL, 'pack', NULL, 0, 0, ?, ?)`,
	);
	entries.forEach((entry, index) => {
		insert.run(
			new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
			JSON.stringify({ pack_item_ids: entry.ids, pack_tokens: entry.tokens }),
		);
	});
}

function rememberFact(title: string): number {
	return store.remember(sessionId, "feature", title, "page baseline body", 0.7);
}

// The baseline check only, in either shape, so the plan assertion judges the plan.
const validationSql =
	/^SELECT memory_items\.id\s+FROM json_each\(\?\) AS requested|memory_items\.active = 1 AND memory_items\.id IN \(SELECT value FROM json_each/;

function buildRecordingValidations(filters?: { project: string }) {
	const validations: { sql: string; params: unknown[]; ids: number[] }[] = [];
	const prepare = store.db.prepare.bind(store.db);
	const spy = vi.spyOn(store.db, "prepare").mockImplementation((sql: string) => {
		const statement = prepare(sql);
		if (!validationSql.test(sql)) return statement;
		const all = statement.all.bind(statement);
		statement.all = (...params: unknown[]) => {
			const idsParam = params.find((param) => /^\[\d/.test(String(param)));
			validations.push({ sql, params, ids: JSON.parse(String(idsParam)) });
			return all(...params);
		};
		return statement;
	});
	const pack = buildMemoryPack(store, "page baseline", 10, null, filters);
	spy.mockRestore();
	return { pack, validations };
}

describe("buildMemoryPack delta baseline page validation", () => {
	usePackFixture();

	it.each([
		{ invisibleRows: 0, validations: 1, available: true },
		{ invisibleRows: 24, validations: 2, available: true },
		{ invisibleRows: 249, validations: 11, available: true },
		{ invisibleRows: 250, validations: 11, available: false },
	])(
		"runs $validations access checks with $invisibleRows newer invalid baselines",
		({ invisibleRows, validations, available }) => {
			const visible = rememberFact("Visible baseline");
			insertPackHistory([
				{ ids: [visible], tokens: 5 },
				...Array.from({ length: invisibleRows }, (_, i) => ({ ids: [900_000 + i], tokens: 9 })),
			]);

			const result = buildRecordingValidations();

			expect(result.validations).toHaveLength(validations);
			expect(result.pack.metrics.pack_delta_available).toBe(available);
		},
	);

	it.each([
		{ history: 1, reads: 1 },
		{ history: 260, reads: 2 },
	])("reads the pack history $reads times for $history invisible packs", ({ history, reads }) => {
		insertPackHistory(Array.from({ length: history }, (_, i) => ({ ids: [900_000 + i] })));
		const prepare = vi.spyOn(store.db, "prepare");

		buildMemoryPack(store, "page baseline", 10);

		const queries = prepare.mock.calls.filter(([sql]) => /FROM usage_events\s+WHERE/.test(sql));
		prepare.mockRestore();
		expect(queries).toHaveLength(reads);
	});

	it.each([
		{ newer: 19_999, available: true },
		{ newer: 20_000, available: false },
	])(
		"compares with a Project's last pack before $newer others: $available",
		({ newer, available }) => {
			const visible = rememberFact("Visible baseline");
			store.db.prepare("UPDATE sessions SET project = 'quiet'").run();
			const insert = store.db.prepare(`INSERT INTO usage_events(event, tokens_read, tokens_written,
			tokens_saved, created_at, metadata_json) VALUES ('pack', 5, 0, 0, ?, ?)`);
			const own = { project: "quiet", pack_item_ids: [visible], pack_tokens: 5 };
			insert.run("2025-01-01T00:00:00.000Z", JSON.stringify(own));
			store.db.exec(`INSERT INTO usage_events(event, tokens_read, tokens_written, tokens_saved,
				created_at, metadata_json)
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${newer})
			SELECT 'pack', 5, 0, 0, printf('2025-02-01T00:00:00.%05dZ', i), '{"project":"busy"}' FROM n`);

			const { metrics } = buildMemoryPack(store, "baseline", 10, null, { project: "quiet" });

			expect(metrics.pack_delta_available).toBe(available);
		},
	);

	it("checks only the newest baseline's IDs when it is fully visible", () => {
		const older = rememberFact("Older baseline");
		const newest = rememberFact("Newest baseline");
		insertPackHistory([
			{ ids: [older], tokens: 1 },
			{ ids: [newest], tokens: 2 },
		]);

		const { validations } = buildRecordingValidations();

		expect(validations.map((validation) => validation.ids)).toEqual([[newest]]);
	});

	it("checks the rest of the first page together after the newest baseline fails", () => {
		const first = rememberFact("First baseline");
		const second = rememberFact("Second baseline");
		insertPackHistory([
			{ ids: [first], tokens: 1 },
			{ ids: [second], tokens: 2 },
			{ ids: [900_000], tokens: 3 },
		]);

		const { pack, validations } = buildRecordingValidations();

		expect(validations.map((validation) => validation.ids)).toEqual([[900_000], [second, first]]);
		expect(pack.metrics.pack_token_delta).toBe(pack.metrics.pack_tokens - 2);
	});

	it.each([
		{ name: "without filters", filters: undefined },
		{ name: "with a project filter", filters: { project: "test-project" } },
	])("looks memories up by primary key on an unanalyzed database $name", ({ filters }) => {
		const visible = rememberFact("Planned baseline");
		store.db
			.prepare(
				`INSERT INTO usage_events(event, tokens_read, created_at, metadata_json)
				 VALUES ('pack', 1, '2026-01-01T00:00:00.000Z', ?)`,
			)
			.run(JSON.stringify({ pack_item_ids: [visible], project: "test-project" }));

		const [validation] = buildRecordingValidations(filters).validations;
		const plan = store.db
			.prepare(`EXPLAIN QUERY PLAN ${validation?.sql}`)
			.all(...(validation?.params ?? [])) as { detail: string }[];

		expect(plan.map((step) => step.detail)).toContain(
			"SEARCH memory_items USING INTEGER PRIMARY KEY (rowid=?)",
		);
	});
});

describe("buildMemoryPack delta baseline selection", () => {
	usePackFixture();

	it("picks the newest fully visible baseline with tokens from a mixed page", () => {
		const older = rememberFact("Older baseline");
		const newer = rememberFact("Newer baseline");
		const forgotten = rememberFact("Forgotten baseline");
		store.forget(forgotten);
		insertPackHistory([
			{ ids: [older], tokens: 1 },
			{ ids: [newer, newer], tokens: 2 },
			{ ids: [older] },
			{ ids: [older, forgotten], tokens: 3 },
			{ ids: [], tokens: 4 },
		]);

		const { pack } = buildRecordingValidations();

		expect(pack.metrics.retained_ids).toEqual([newer]);
		expect(pack.metrics.added_ids).toEqual([older]);
		expect(pack.metrics.removed_ids).toEqual([]);
		expect(pack.metrics.pack_token_delta).toBe(pack.metrics.pack_tokens - 2);
	});

	it("skips a baseline naming a summary outside automatic continuity", () => {
		const fact = rememberFact("Durable baseline fact");
		const summary = store.remember(
			sessionId,
			"session_summary",
			"Foreign baseline summary",
			"page baseline body",
			0.7,
		);
		insertPackHistory([
			{ ids: [fact], tokens: 1 },
			{ ids: [fact, summary], tokens: 2 },
		]);

		const pack = store.buildMemoryPack("page baseline", 10, null, undefined, null);

		expect(pack.metrics.pack_delta_available).toBe(true);
		expect(pack.metrics.removed_ids).not.toContain(summary);
		expect(pack.metrics.pack_token_delta).toBe(pack.metrics.pack_tokens - 1);
	});

	it("rejects a baseline with more IDs than SQLite can bind as parameters", () => {
		const visible = rememberFact("Oversized baseline");
		insertPackHistory([
			{ ids: [visible], tokens: 1 },
			{ ids: Array.from({ length: 40_000 }, (_, i) => i + 1), tokens: 2 },
		]);

		const { pack } = buildRecordingValidations();

		expect(pack.metrics.pack_token_delta).toBe(pack.metrics.pack_tokens - 1);
	});
});

describe("buildMemoryPack artifact_class trace + relevance ordering", () => {
	let tmpDir: string;
	let store: MemoryStore;
	let sessionId: number;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-pack-artifact-"));
		const dbPath = join(tmpDir, "test.db");
		store = new MemoryStore(dbPath);
		sessionId = insertTestSession(store.db);
	});

	afterEach(() => {
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("surfaces the in-place artifact_class marker in pack trace candidates", () => {
		store.remember(
			sessionId,
			"discovery",
			"Widget pagination cursor rule",
			"Widget pagination must page items in stable sorted order so cursors stay valid.",
			0.92,
			undefined,
			{ derivation: { artifact_class: "derived_fact" } },
		);
		store.remember(
			sessionId,
			"change",
			"Widget pagination validation passed",
			"pnpm run lint passed and CI is green for widget pagination work.",
			0.5,
			undefined,
			{ derivation: { artifact_class: "telemetry" } },
		);

		const trace = buildMemoryPackTrace(store, "widget pagination cursor", 10);
		const candidates = trace.retrieval.candidates;
		expect(candidates.length).toBeGreaterThan(0);

		const derived = candidates.find((c) => c.title === "Widget pagination cursor rule");
		const telemetry = candidates.find((c) => c.title === "Widget pagination validation passed");
		expect(derived?.artifact_class).toBe("derived_fact");
		if (telemetry) {
			expect(telemetry.artifact_class).toBe("telemetry");
		}
	});

	it("labels unmarked legacy rows as unknown artifact_class", () => {
		store.remember(
			sessionId,
			"decision",
			"Plain durable decision",
			"Chose to cap freshness diagnostics at 24h for the settings tab.",
			0.9,
		);

		const trace = buildMemoryPackTrace(store, "freshness diagnostics settings", 10);
		const candidate = trace.retrieval.candidates.find((c) => c.title === "Plain durable decision");
		expect(candidate?.artifact_class).toBe("unknown");
	});

	it("does not let a less-relevant higher-priority kind displace a direct match", () => {
		// A `decision` (top kind-rank) that barely matches the query must NOT
		// outrank a `feature` that directly matches it. Relevance wins before kind.
		store.remember(
			sessionId,
			"decision",
			"General architecture decision",
			"Chose a modular package layout for the workspace.",
			0.9,
		);
		const featureId = store.remember(
			sessionId,
			"feature",
			"Sparkline widget rendering",
			"Implemented sparkline widget rendering with incremental canvas draws for the sparkline widget.",
			0.85,
		);

		const pack = buildMemoryPack(store, "sparkline widget rendering", 10);
		expect(pack.metrics.mode).toBe("default");
		expect(pack.item_ids[0]).toBe(featureId);
	});
});

// ---------------------------------------------------------------------------
// Structured content tests: narrative and facts rendering
// ---------------------------------------------------------------------------

describe("buildMemoryPack structured content", () => {
	let tmpDir: string;
	let store: MemoryStore;
	let sessionId: number;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-pack-structured-"));
		const dbPath = join(tmpDir, "test.db");
		store = new MemoryStore(dbPath);
		sessionId = insertTestSession(store.db);
	});

	afterEach(() => {
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("renders narrative instead of body_text when available", () => {
		store.remember(
			sessionId,
			"discovery",
			"Found stale branches",
			"Raw body text blob",
			0.8,
			undefined,
			{ narrative: "The branch audit clarified which branches were real work" },
		);

		const pack = buildMemoryPack(store, "stale branches");

		expect(pack.pack_text).toContain("Found stale branches");
		expect(pack.pack_text).toContain("The branch audit clarified");
		expect(pack.pack_text).not.toContain("Raw body text blob");
	});

	it("renders facts as bullet points after narrative", () => {
		store.remember(
			sessionId,
			"discovery",
			"Branch cleanup analysis",
			"Raw body fallback",
			0.8,
			undefined,
			{
				narrative: "Audit identified several stale branches",
				facts: ["Branch A was already merged", "Branch B had no unique commits"],
			},
		);

		const pack = buildMemoryPack(store, "branch cleanup");

		expect(pack.pack_text).toContain("Audit identified several stale branches");
		expect(pack.pack_text).toContain("- Branch A was already merged");
		expect(pack.pack_text).toContain("- Branch B had no unique commits");
		expect(pack.pack_text).not.toContain("Raw body fallback");
	});

	it("renders facts without narrative when only facts exist", () => {
		store.remember(sessionId, "decision", "Migration rules", "Raw body fallback", 0.9, undefined, {
			facts: ["Always run migrations in a transaction", "Never drop columns in-place"],
		});

		const pack = buildMemoryPack(store, "migration rules");

		expect(pack.pack_text).toContain("- Always run migrations in a transaction");
		expect(pack.pack_text).toContain("- Never drop columns in-place");
		expect(pack.pack_text).not.toContain("Raw body fallback");
	});

	it("falls back to body_text when neither narrative nor facts exist", () => {
		store.remember(
			sessionId,
			"bugfix",
			"Fixed null pointer",
			"Checked for null before access",
			0.9,
		);

		const pack = buildMemoryPack(store, "null pointer");

		expect(pack.pack_text).toContain("Fixed null pointer - Checked for null before access");
	});

	it("falls back to body_text when narrative is an empty string", () => {
		store.remember(
			sessionId,
			"discovery",
			"Empty narrative test",
			"Body text should win here",
			0.8,
			undefined,
			{ narrative: "" },
		);

		const pack = buildMemoryPack(store, "empty narrative");

		expect(pack.pack_text).toContain("Empty narrative test - Body text should win here");

		const item = pack.items.find((i) => i.title === "Empty narrative test");
		expect(item).toBeDefined();
		expect(item?.body).toBe("Body text should win here");
	});

	it("prefers narrative for PackItem.body in response items", () => {
		store.remember(sessionId, "feature", "Add search feature", "Raw body text", 0.8, undefined, {
			narrative: "Implemented FTS5 full-text search with BM25 scoring",
		});

		const pack = buildMemoryPack(store, "search feature");

		expect(pack.items.length).toBeGreaterThanOrEqual(1);
		const item = pack.items.find((i) => i.title === "Add search feature");
		expect(item).toBeDefined();
		expect(item?.body).toBe("Implemented FTS5 full-text search with BM25 scoring");
	});

	it("uses body_text for PackItem.body when no narrative exists", () => {
		store.remember(sessionId, "feature", "Add login page", "Built the login UI", 0.7);

		const pack = buildMemoryPack(store, "login page");

		expect(pack.items.length).toBeGreaterThanOrEqual(1);
		const item = pack.items.find((i) => i.title === "Add login page");
		expect(item).toBeDefined();
		expect(item?.body).toBe("Built the login UI");
	});

	it("prefers narrative in pack trace preview", () => {
		store.remember(sessionId, "discovery", "Trace preview test", "Short raw body", 0.8, undefined, {
			narrative: "Detailed narrative for trace preview rendering",
		});

		const trace = buildMemoryPackTrace(store, "trace preview test");

		expect(trace.retrieval.candidates.length).toBeGreaterThan(0);
		const candidate = trace.retrieval.candidates[0];
		expect(candidate?.preview).toContain("Detailed narrative for trace preview");
		expect(candidate?.preview).not.toContain("Short raw body");
	});

	it("still trims correctly under token budget with longer structured content", () => {
		for (let i = 0; i < 8; i++) {
			store.remember(
				sessionId,
				"discovery",
				`Structured item ${i} about budgeting`,
				"Short fallback",
				0.5,
				undefined,
				{
					narrative: `This is a detailed narrative for item ${i} that provides context about the budgeting work and should consume tokens in the budget calculation`,
					facts: [
						`Fact A for item ${i}: something important`,
						`Fact B for item ${i}: another detail`,
					],
				},
			);
		}

		const smallPack = buildMemoryPack(store, "budgeting", 10, 40);
		const fullPack = buildMemoryPack(store, "budgeting", 10, null);

		expect(smallPack.items.length).toBeLessThanOrEqual(fullPack.items.length);
	});

	it("pack text and trace pack text agree on structured content", () => {
		store.remember(
			sessionId,
			"decision",
			"Use SQLite for structured test",
			"Fallback body",
			0.9,
			undefined,
			{
				narrative: "Chose SQLite for its zero-config embedded nature",
				facts: ["No server process needed", "Single-file database"],
			},
		);

		const pack = buildMemoryPack(store, "SQLite structured test", 10);
		const trace = buildMemoryPackTrace(store, "SQLite structured test", 10);

		expect(trace.output.pack_text).toBe(pack.pack_text);
	});
});

// ---------------------------------------------------------------------------
// Compact mode tests
// ---------------------------------------------------------------------------

describe("buildMemoryPack compact mode", () => {
	let tmpDir: string;
	let store: MemoryStore;
	let sessionId: number;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-pack-compact-"));
		const dbPath = join(tmpDir, "test.db");
		store = new MemoryStore(dbPath);
		sessionId = insertTestSession(store.db);
	});

	afterEach(() => {
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("renders Index and Detail sections with footer", () => {
		store.remember(sessionId, "discovery", "Found issue A", "Details about A", 0.8);
		store.remember(sessionId, "bugfix", "Fixed issue B", "Details about B", 0.9);

		const pack = buildMemoryPack(store, "issue", 10, null, undefined, undefined, {
			compact: true,
		});

		expect(pack.pack_text).toContain("## Index");
		expect(pack.pack_text).toContain("## Detail");
		expect(pack.pack_text).toContain("memory_get");
		expect(pack.pack_text).toContain("memory_get_observations");
	});

	it("shows index lines for all items", () => {
		const ids: number[] = [];
		for (let i = 0; i < 5; i++) {
			ids.push(store.remember(sessionId, "feature", `Feature item ${i}`, `Body for ${i}`, 0.7));
		}

		const pack = buildMemoryPack(store, "feature item", 10, null, undefined, undefined, {
			compact: true,
			compactDetailCount: 2,
		});

		// Every item should appear in the index section
		const indexSection = pack.pack_text.split("## Detail")[0] ?? "";
		for (const id of ids) {
			expect(indexSection).toContain(`[${id}]`);
		}
	});

	it("shows full content only for top N items", () => {
		store.remember(sessionId, "discovery", "Top item alpha", "Alpha body content", 0.9);
		store.remember(sessionId, "discovery", "Top item beta", "Beta body content", 0.8);
		store.remember(sessionId, "discovery", "Index only gamma", "Gamma body content", 0.7);

		const pack = buildMemoryPack(store, "item", 10, null, undefined, undefined, {
			compact: true,
			compactDetailCount: 2,
		});

		const detailSection = pack.pack_text.split("## Detail")[1] ?? "";

		// Top 2 items should have full content in detail
		const detailedTitles = ["Top item alpha", "Top item beta"].filter((title) =>
			detailSection.includes(title),
		);
		expect(detailedTitles.length).toBe(2);

		// Third item body should NOT appear in detail (only in index)
		expect(detailSection).not.toContain("Gamma body content");
	});

	it("returns the same item_ids regardless of compact mode", () => {
		for (let i = 0; i < 4; i++) {
			store.remember(sessionId, "feature", `Parity item ${i}`, `Body ${i}`, 0.7);
		}

		const full = buildMemoryPack(store, "parity item", 10);
		const compact = buildMemoryPack(store, "parity item", 10, null, undefined, undefined, {
			compact: true,
		});

		// Same items selected, same relevance order
		expect(compact.item_ids).toEqual(full.item_ids);
		expect(compact.items.length).toBe(full.items.length);
	});

	it("compact pack uses fewer tokens than full pack for the same items", () => {
		const titles = [
			"Redis coordinator lease handoff",
			"SQLite migration verification report",
			"Viewer static asset cache busting",
			"MCP auth token rotation notes",
			"Raw-event flush pipeline audit",
			"OpenCode provider routing experiment",
		];
		for (let i = 0; i < 6; i++) {
			const title = titles[i];
			if (!title) throw new Error(`missing compact token-savings title at ${i}`);
			store.remember(
				sessionId,
				"discovery",
				title,
				`This is a detailed body for item ${i} that should consume tokens`,
				0.7,
			);
		}

		const full = buildMemoryPack(store, "verbose item token", 10);
		const compact = buildMemoryPack(store, "verbose item token", 10, null, undefined, undefined, {
			compact: true,
			compactDetailCount: 2,
		});

		expect(compact.metrics.pack_tokens).toBeLessThan(full.metrics.pack_tokens);
	});

	it("respects token budget with compact sizing", () => {
		for (let i = 0; i < 8; i++) {
			store.remember(
				sessionId,
				"feature",
				`Budget item ${i} for compact test`,
				`Substantial body text for budget item ${i} to consume token space`,
				0.5,
			);
		}

		const budgeted = buildMemoryPack(store, "budget item compact", 10, 30, undefined, undefined, {
			compact: true,
			compactDetailCount: 2,
		});
		const unbounded = buildMemoryPack(
			store,
			"budget item compact",
			10,
			null,
			undefined,
			undefined,
			{ compact: true, compactDetailCount: 2 },
		);

		expect(budgeted.items.length).toBeLessThanOrEqual(unbounded.items.length);
	});

	it("includes compact headings, separators, detail, and footer in the token budget", () => {
		for (let i = 0; i < 6; i++) {
			store.remember(
				sessionId,
				"feature",
				`Compact rendered boundary ${i}`,
				`Detailed compact body ${i} that consumes enough space to exercise demotion.`,
				0.8,
			);
		}
		const options = {
			compact: true,
			compactDetailCount: 2,
			compressionMode: "off",
		} as const;
		const unbounded = buildMemoryPack(
			store,
			"compact rendered boundary",
			10,
			null,
			undefined,
			undefined,
			options,
		);
		const tokenBudget = unbounded.metrics.pack_tokens - 1;

		const budgeted = buildMemoryPack(
			store,
			"compact rendered boundary",
			10,
			tokenBudget,
			undefined,
			undefined,
			options,
		);

		expect(budgeted.metrics.pack_tokens).toBeLessThanOrEqual(tokenBudget);
		expect(budgeted.pack_text).toContain("## Index");
		expect(budgeted.pack_text).toContain("## Detail");
		expect(budgeted.pack_text).toContain("memory_get_observations");
		const indexSection = budgeted.pack_text.split("## Detail")[0] ?? "";
		for (const id of budgeted.item_ids) {
			expect(indexSection).toContain(`[${id}]`);
		}
		const detailSection = budgeted.pack_text.split("## Detail")[1] ?? "";
		expect(detailSection.match(/\[\d+\] \(/g)?.length ?? 0).toBeLessThanOrEqual(2);
	});

	it("compact trace and pack agree on pack_text", () => {
		store.remember(sessionId, "decision", "Trace compact test", "Decision body", 0.9);

		const pack = buildMemoryPack(store, "trace compact", 10, null, undefined, undefined, {
			compact: true,
		});
		const trace = buildMemoryPackTrace(store, "trace compact", 10, null, undefined, undefined, {
			compact: true,
		});

		expect(trace.output.pack_text).toBe(pack.pack_text);
	});

	it("defaults to 3 detail items when compactDetailCount is omitted", () => {
		const titles = [
			"Cloudflare tunnel bootstrap",
			"Viewer auth health indicator",
			"D1 schema drift report",
			"OpenAI prompt transform notes",
			"Beads dependency graph cleanup",
		];
		for (let i = 0; i < titles.length; i++) {
			const title = titles[i];
			if (!title) throw new Error(`missing default-detail title at ${i}`);
			store.remember(sessionId, "discovery", title, `Body for default detail ${i}`, 0.9 - i * 0.1);
		}

		const pack = buildMemoryPack(store, "default detail item", 10, null, undefined, undefined, {
			compact: true,
		});

		const detailSection = pack.pack_text.split("## Detail")[1] ?? "";
		// Count how many items appear with body content in detail
		const detailMatches = detailSection.match(/\[\d+\] \(/g) ?? [];
		expect(detailMatches.length).toBe(3);
	});

	it("handles empty database in compact mode", () => {
		const pack = buildMemoryPack(store, "anything", 10, null, undefined, undefined, {
			compact: true,
		});

		expect(pack.pack_text).toContain("## Index");
		expect(pack.pack_text).toContain("## Detail");
		expect(pack.pack_text).toContain("memory_get");
		expect(pack.items.length).toBe(0);
	});

	it("does not keep compressed IDs when the representative is dropped by token budget", () => {
		store.remember(
			sessionId,
			"feature",
			"Thread local memory store pooling for MCP server",
			"A very long body that will consume the tiny budget and force the representative out of the pack.".repeat(
				8,
			),
			0.9,
		);
		store.remember(
			sessionId,
			"feature",
			"Thread local memory store pooling added for MCP server",
			"A second very long related body that should also disappear when the representative is budgeted out.".repeat(
				8,
			),
			0.7,
		);

		const unbudgeted = buildMemoryPack(
			store,
			"thread local memory store pooling mcp server",
			10,
			null,
			undefined,
			undefined,
			{ compressionMode: "ids" },
		);
		expect(unbudgeted.items.some((item) => (item.compressed_ids?.length ?? 0) > 0)).toBe(true);

		const pack = buildMemoryPack(
			store,
			"thread local memory store pooling mcp server",
			10,
			5,
			undefined,
			undefined,
			{ compressionMode: "ids" },
		);

		expect(pack.items).toHaveLength(0);
		expect(pack.item_ids).toHaveLength(0);
	});

	it("keeps compressed IDs for fallback-only representative clusters", () => {
		const summaryId = store.remember(
			sessionId,
			"session_summary",
			"Latest summary",
			"Summary body",
			0.9,
			undefined,
			{ is_summary: true },
		);
		const idA = store.remember(
			sessionId,
			"feature",
			"Observer structured output support for legacy memories",
			"Added structured output support for legacy memories.",
			0.8,
		);
		const idB = store.remember(
			sessionId,
			"change",
			"Observer structured output support added for legacy memories",
			"Structured output support now covers legacy memories too.",
			0.9,
		);

		const pack = buildMemoryPack(
			store,
			"remember what happened previously",
			10,
			null,
			undefined,
			undefined,
			{
				compressionMode: "ids",
			},
		);

		expect(pack.item_ids).toEqual(expect.arrayContaining([summaryId, idA, idB]));
		expect(pack.items.find((item) => item.id === idB)?.compressed_ids).toEqual([idA]);
	});
});

// ---------------------------------------------------------------------------
// Phase B Layer 2: near-duplicate cluster compression
// ---------------------------------------------------------------------------

describe("buildMemoryPack cluster compression", () => {
	let tmpDir: string;
	let store: MemoryStore;
	let sessionId: number;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-pack-cluster-"));
		const dbPath = join(tmpDir, "test.db");
		store = new MemoryStore(dbPath);
		sessionId = insertTestSession(store.db);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("keeps related items self-contained in default mode", () => {
		const idA = store.remember(
			sessionId,
			"discovery",
			"Sync pass orchestrator ported to TypeScript",
			"Moved the sync pass orchestrator from Python to TypeScript.",
			0.6,
		);
		const idB = store.remember(
			sessionId,
			"feature",
			"Sync pass orchestrator moved from Python to TypeScript",
			"The orchestrator now coordinates sync in TypeScript.",
			0.9,
		);

		const pack = buildMemoryPack(store, "sync pass orchestrator typescript", 10);

		expect(pack.pack_text).not.toContain("(+1 related)");
		expect(pack.pack_text).toContain("Sync pass orchestrator moved from Python to TypeScript");
		expect(pack.pack_text).toContain("Sync pass orchestrator ported to TypeScript");
		expect(pack.item_ids).toEqual(expect.arrayContaining([idA, idB]));
		expect(pack.items.map((item) => item.id)).toEqual(expect.arrayContaining([idA, idB]));
	});

	it("compresses related items into one representative when ids mode is requested", () => {
		const idA = store.remember(
			sessionId,
			"discovery",
			"Sync pass orchestrator ported to TypeScript",
			"Moved the sync pass orchestrator from Python to TypeScript.",
			0.6,
		);
		const idB = store.remember(
			sessionId,
			"feature",
			"Sync pass orchestrator moved from Python to TypeScript",
			"The orchestrator now coordinates sync in TypeScript.",
			0.9,
		);

		const pack = buildMemoryPack(
			store,
			"sync pass orchestrator typescript",
			10,
			null,
			undefined,
			undefined,
			{
				compressionMode: "ids",
			},
		);

		expect(pack.pack_text).toContain(`(+1 related: [${idA}])`);
		expect(pack.pack_text).toContain("Sync pass orchestrator moved from Python to TypeScript");
		expect(pack.pack_text).not.toContain("Sync pass orchestrator ported to TypeScript -");
		expect(pack.item_ids).toEqual(expect.arrayContaining([idA, idB]));
		expect(pack.items).toHaveLength(1);
		expect(pack.items[0]).toMatchObject({
			id: idB,
			support_count: 2,
			compressed_ids: [idA],
		});
	});

	it("uses CODEMEM_PACK_COMPRESSION to select ids compression mode", () => {
		const idA = store.remember(
			sessionId,
			"change",
			"Replication retention plan updated for bounded history",
			"Updated the retention plan.",
			0.4,
		);
		store.remember(
			sessionId,
			"decision",
			"Replication retention plan revised for bounded history",
			"Revised retention plan and documented bounds.",
			0.95,
		);

		vi.stubEnv("CODEMEM_PACK_COMPRESSION", "ids");
		const pack = buildMemoryPack(store, "replication retention bounded history", 10);

		expect(pack.pack_text).toContain(`(+1 related: [${idA}])`);
		expect(pack.items[0]?.compressed_ids).toEqual([idA]);
	});

	it("chooses highest-confidence representative on clustered items", () => {
		const idLow = store.remember(
			sessionId,
			"change",
			"Replication retention plan updated for bounded history",
			"Updated the retention plan.",
			0.4,
		);
		const idHigh = store.remember(
			sessionId,
			"decision",
			"Replication retention plan revised for bounded history",
			"Revised retention plan and documented bounds.",
			0.95,
		);

		const pack = buildMemoryPack(
			store,
			"replication retention bounded history",
			10,
			null,
			undefined,
			undefined,
			{
				compressionMode: "ids",
			},
		);
		expect(pack.items[0]?.id).toBe(idHigh);
		expect(pack.items[0]?.compressed_ids).toEqual([idLow]);
	});

	it("skips cluster compression in task mode", () => {
		store.remember(
			sessionId,
			"discovery",
			"Sync pass orchestrator ported to TypeScript",
			"Moved the sync pass orchestrator from Python to TypeScript.",
			0.6,
		);
		store.remember(
			sessionId,
			"feature",
			"Sync pass orchestrator moved from Python to TypeScript",
			"The orchestrator now coordinates sync in TypeScript.",
			0.9,
		);

		const pack = buildMemoryPack(store, "continue sync pass orchestrator work", 10);

		expect(pack.pack_text).not.toContain("(+1 related)");
		expect(pack.items.length).toBeGreaterThanOrEqual(2);
	});

	it("shows related suffix in compact mode and still preserves all item_ids", () => {
		const idA = store.remember(
			sessionId,
			"discovery",
			"Viewer context inspector stale error state investigation",
			"Investigated stale error state in context inspector.",
			0.7,
		);
		const idB = store.remember(
			sessionId,
			"bugfix",
			"Viewer context inspector stale error state fixed",
			"Fixed stale error state in context inspector.",
			0.9,
		);

		const pack = buildMemoryPack(
			store,
			"viewer context inspector stale error",
			10,
			null,
			undefined,
			undefined,
			{
				compact: true,
				compactDetailCount: 1,
			},
		);

		expect(pack.pack_text).toContain(`(+1 related: [${idA}])`);
		expect(pack.pack_text).toContain("memory_get_observations");
		expect(pack.item_ids).toEqual(expect.arrayContaining([idA, idB]));
		expect(pack.items).toHaveLength(1);
	});

	it("surfaces memories via file ref index when FTS misses them", () => {
		// Create a memory whose title/body have NO overlap with the query
		// but whose files_modified match the working_set_paths
		store.remember(
			sessionId,
			"decision",
			"Chose HMAC-SHA256 for token signing",
			"After evaluating options, selected HMAC-SHA256 for performance and security balance.",
			0.8,
			["crypto", "tokens"],
			{
				files_modified: ["packages/core/src/auth.ts"],
				concepts: ["authentication"],
			},
		);

		// Query something completely unrelated to the memory text
		const pack = buildMemoryPack(store, "continue database migration work", 10, null, {
			working_set_paths: ["packages/core/src/auth.ts"],
		});

		// The memory should appear because it modified a working-set file
		expect(pack.item_ids.length).toBeGreaterThan(0);
		// The decision about HMAC should be in the results
		const found = pack.items.some((item) => item.title.includes("HMAC-SHA256"));
		expect(found).toBe(true);
	});

	it("surfaces memories via concept ref widening when FTS misses them", () => {
		store.remember(
			sessionId,
			"decision",
			"Chose HMAC-SHA256 for token signing",
			"Selected HMAC-SHA256 for performance and security balance.",
			0.8,
			["crypto", "tokens"],
			{ concepts: ["authentication"] },
		);

		const pack = buildMemoryPack(store, "authentication", 10);
		const found = pack.items.some((item) => item.title.includes("HMAC-SHA256"));
		expect(found).toBe(true);
	});

	it("reports compressed clusters in pack trace and marks compressed candidates", () => {
		const idA = store.remember(
			sessionId,
			"bugfix",
			"Peer deletion cursor leak fixed in sync worker",
			"Fixed cursor leak in sync worker.",
			0.7,
		);
		const idB = store.remember(
			sessionId,
			"bugfix",
			"Peer deletion cursor leak resolved in sync worker",
			"Resolved cursor leak in sync worker and added guardrails.",
			0.9,
		);

		const trace = buildMemoryPackTrace(
			store,
			"peer deletion cursor leak sync worker",
			10,
			null,
			undefined,
			undefined,
			{ compressionMode: "ids" },
		);

		expect(trace.assembly.compressed_clusters).toHaveLength(1);
		expect(trace.assembly.compressed_clusters[0]).toMatchObject({
			representative_id: idB,
			compressed_ids: [idA],
			pattern: "recurring_failure",
		});
		const compressedCandidate = trace.retrieval.candidates.find(
			(candidate) => candidate.id === idA,
		);
		expect(compressedCandidate?.disposition).toBe("compressed");
	});
});

// ---------------------------------------------------------------------------
// File-ref candidate sourcing across retrieval modes
// ---------------------------------------------------------------------------

describe("buildMemoryPack file-ref candidates in task and recall modes", () => {
	let tmpDir: string;
	let store: MemoryStore;
	let sessionId: number;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-pack-fileref-"));
		const dbPath = join(tmpDir, "test.db");
		store = new MemoryStore(dbPath);
		sessionId = insertTestSession(store.db);
	});

	afterEach(() => {
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("surfaces file-ref candidates in task mode", () => {
		// Memory whose text has NO overlap with the task query
		// but whose files_modified match the working_set_paths
		store.remember(
			sessionId,
			"decision",
			"Chose HMAC-SHA256 for token signing",
			"Selected HMAC-SHA256 for performance and security balance.",
			0.8,
			["crypto", "tokens"],
			{
				files_modified: ["packages/core/src/auth.ts"],
				concepts: ["authentication"],
			},
		);

		// Task-like query that will trigger task mode
		const pack = buildMemoryPack(store, "show pending tasks", 10, null, {
			working_set_paths: ["packages/core/src/auth.ts"],
		});

		expect(pack.metrics.mode).toBe("task");
		const found = pack.items.some((item) => item.title.includes("HMAC-SHA256"));
		expect(found).toBe(true);
	});

	it("surfaces file-ref candidates in recall mode", () => {
		// Memory whose text has NO overlap with the recall query
		// but whose files_modified match the working_set_paths
		store.remember(
			sessionId,
			"decision",
			"Chose HMAC-SHA256 for token signing",
			"Selected HMAC-SHA256 for performance and security balance.",
			0.8,
			["crypto", "tokens"],
			{
				files_modified: ["packages/core/src/auth.ts"],
				concepts: ["authentication"],
			},
		);

		// Recall-like query that will trigger recall mode
		const pack = buildMemoryPack(store, "what did I work on last time", 10, null, {
			working_set_paths: ["packages/core/src/auth.ts"],
		});

		expect(pack.metrics.mode).toBe("recall");
		const found = pack.items.some((item) => item.title.includes("HMAC-SHA256"));
		expect(found).toBe(true);
	});
});
