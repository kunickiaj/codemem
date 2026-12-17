import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { LearningApplicability, LearningClaimRelationship } from "./learning-claim-store.js";
import { type LearningResolverContext, resolveLearningClaims } from "./learning-resolver.js";
import {
	buildLearningShadowPack,
	type LearningShadowPack,
	type LearningShadowPackSnapshot,
} from "./learning-shadow-pack.js";
import type { LearningShadowSource } from "./learning-shadow-spans.js";
import { buildMemoryPackWithTrace, buildMemoryPackWithTraceAsync, estimateTokens } from "./pack.js";
import { packArtifactMemoryIds } from "./pack-memory-ids.js";
import { MemoryStore } from "./store.js";
import type { MemoryItemResponse, PackTraceSection } from "./types.js";

const CONTEXT: LearningResolverContext = {
	projectKey: "test-project",
	taskKey: "validation",
	toolVersion: "2",
	at: "2026-05-04T00:00:00.000Z",
};
const GENERAL: LearningApplicability = {
	version: 1,
	projectKey: null,
	taskKey: null,
	branch: null,
	tool: null,
	toolVersion: null,
	environment: null,
	validFrom: "2026-01-01T00:00:00.000Z",
	validUntil: null,
};
const OLD = "Enable lint manually.";
const CURRENT = "Checks run by default.";
const RATIONALE = "Run checks outside prompt generation.";
const QUERY = "lint checklist";
const AUTOMATIC = { source: "opencode", hostSessionId: "shadow-fixture" } as const;

let store: MemoryStore;
let session: number;
beforeEach(() => {
	store = new MemoryStore(":memory:");
	session = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: AUTOMATIC.hostSessionId,
		project: CONTEXT.projectKey,
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	store.close();
});

function remember(
	kind: string,
	title: string,
	narrative: string,
	confidence = 0.8,
	options: { sessionId?: number; isSummary?: boolean } = {},
) {
	const id = store.remember(
		options.sessionId ?? session,
		kind,
		title,
		"Original unverified body.",
		confidence,
		["fixture-tag"],
		{
			narrative,
			facts: ["Original unverified fact."],
			unverified_metadata: "never copy this",
			...(options.isSummary && { is_summary: true }),
		},
		{ onCreated: () => {} },
	);
	const item = store.get(id);
	if (!item?.import_key) throw new Error("Expected stored fixture");
	return item;
}

function directClaim(
	item: MemoryItemResponse,
	revisionId: string,
	text: string,
	applicability = GENERAL,
): LearningShadowSource["claims"][number] {
	const start = item.narrative?.indexOf(text) ?? -1;
	if (!item.import_key || start < 0) throw new Error("Expected exact fixture excerpt");
	const span = {
		memoryImportKey: item.import_key,
		memoryRev: item.rev,
		field: "narrative" as const,
		start,
		end: start + text.length,
	};
	const eventId = `fixture-${revisionId}`;
	const evidence = { eventId, rootInteractionId: eventId, span };
	return {
		revisionId,
		projectKey: CONTEXT.projectKey,
		applicability,
		source: { ...evidence, origin: "correction", sessionKey: null },
		original: { ...evidence, actor: "user", kind: "correction", excerpt: text },
	};
}

function tracked(
	item: MemoryItemResponse,
	sections: readonly PackTraceSection[],
): LearningShadowPackSnapshot["memories"][number] {
	if (!item.import_key) throw new Error("Expected fixture import key");
	return {
		id: item.id,
		memoryImportKey: item.import_key,
		memoryRev: item.rev,
		sections,
		type: "tracked",
	};
}

function ordinary(item: MemoryItemResponse, sections: readonly PackTraceSection[]) {
	return {
		...tracked(item, sections),
		type: "ordinary" as const,
		current: {
			...item,
			confidence: item.confidence ?? 0,
			facts: null,
			metadata: item.metadata_json,
		},
	};
}

function decisionFixture(
	old: MemoryItemResponse,
	current: MemoryItemResponse,
	context: LearningResolverContext,
	replacementText = CURRENT,
) {
	const previous = directClaim(old, `previous-${old.id}`, OLD);
	const rationale = directClaim(old, `rationale-${old.id}`, RATIONALE);
	const replacement = directClaim(current, `replacement-${current.id}`, replacementText, {
		...GENERAL,
		taskKey: "validation",
		tool: context.tool ?? null,
		toolVersion: "2",
	});
	const relationship = {
		fromRevisionId: replacement.revisionId,
		toRevisionId: previous.revisionId,
		evidenceId: `fixture-proof-source-${current.id}`,
		kind: "supersedes",
		reasonCode: "explicit_revision",
	} as const satisfies LearningClaimRelationship;
	const decisions = resolveLearningClaims({
		context,
		claims: [previous, rationale, replacement].map(({ revisionId, projectKey, applicability }) => ({
			revisionId,
			projectKey,
			applicability,
			evidenceIds: [relationship.evidenceId],
			incidentKey: null,
		})),
		relationships: [relationship],
		verifiedLinks: [
			{
				...relationship,
				fromApplicabilityVersion: 1,
				toApplicabilityVersion: 1,
				basis: "explicit_revision",
				proofId: `fixture-proof-${current.id}`,
			},
		],
	});
	return {
		context,
		decisions,
		sources: [
			{
				observation: old,
				role: "candidate",
				separation: "separable",
				claims: [previous, rationale],
			},
			{ observation: current, role: "candidate", separation: "separable", claims: [replacement] },
		],
	} as const satisfies LearningShadowPackSnapshot["learning"];
}

function snapshot(context: LearningResolverContext = CONTEXT) {
	const old = remember("session_summary", "Lint checklist original summary", `${OLD} ${RATIONALE}`);
	const current = remember("decision", "New validation behavior", CURRENT);
	const frozen: LearningShadowPackSnapshot = {
		learning: decisionFixture(old, current, context),
		memories: [tracked(old, ["summary", "timeline"]), tracked(current, ["observations"])],
		rendering: { compressionMode: "off" },
	};
	return { old, current, frozen };
}

test.each([
	["current", false],
	["current", true],
	["label", false],
	["label", true],
] as const)("renders the complete %s group or preserves omission (compact %s)", (mode, compact) => {
	const { old, current, frozen } = snapshot({ ...CONTEXT, taskKey: null, tool: "lint" });
	const decision = frozen.learning.decisions[0];
	if (!decision) throw new Error("Missing conflict");
	const proof = {
		...decision.relationship,
		fromApplicabilityVersion: 1,
		toApplicabilityVersion: 1,
		basis: "explicit_revision" as const,
		proofId: "pair",
	};
	const other = remember("decision", "Separate advice", "Keep this unrelated instruction.");
	const copy = remember("decision", "Independent copy", `${OLD} ${RATIONALE}`);
	const omitted = {
		...frozen,
		rendering: { ...frozen.rendering, compact, compactDetailCount: 1 },
		memories: [
			tracked(old, ["observations"]),
			tracked(current, ["observations"]),
			ordinary(other, ["timeline"]),
			ordinary(copy, []),
		],
		learning: {
			...frozen.learning,
			sources: frozen.learning.sources.map((source) => ({
				...source,
				claims: source.claims.filter((c) => !c.revisionId.startsWith("rationale-")),
			})),
		},
	};
	const labeled = {
		...omitted,
		alternatives: { mode, proof, retained: new Map([[copy.id, RATIONALE]]) },
	};
	const baseline = buildMemoryPackWithTrace(store, QUERY, 10, 512);
	const full = render(baseline, labeled);
	expect(full.pack_text).toContain(`For validation on lint 2: ${CURRENT}`);
	expect(full.pack_text).toContain(`For validation on lint 2: ${RATIONALE}`);
	expect(full.pack_text.includes(OLD)).toBe(mode === "label");
	expect(full.item_ids.includes(old.id)).toBe(mode === "label");
	expect(full.item_ids).toContain(other.id);
	assertRenderedOffsets(full);
	for (const budget of [full.pack_tokens - 1, Math.floor(full.pack_tokens / 2)]) {
		baseline.response.metrics.token_budget = budget;
		expect(render(baseline, labeled)).toEqual(render(baseline, omitted));
	}
});

function twoReplacements(firstText: string, secondText: string): LearningShadowPackSnapshot {
	const replacements = [firstText, secondText].map((text, index) => {
		const old = remember(
			"change",
			`Lint checklist older recommendation ${index}`,
			`${OLD} ${RATIONALE}`,
		);
		const current = remember("decision", `Current recommendation ${index}`, text);
		return { ...decisionFixture(old, current, CONTEXT, text), old, current };
	});
	return {
		learning: {
			context: CONTEXT,
			sources: replacements.flatMap(({ sources }) => [...sources]),
			decisions: replacements.flatMap(({ decisions }) => decisions),
		},
		memories: replacements.flatMap(({ old, current }) => [
			tracked(old, []),
			tracked(current, ["observations"]),
		]),
		rendering: { compressionMode: "off" },
	};
}

function render(...args: Parameters<typeof buildLearningShadowPack>): LearningShadowPack {
	const result = buildLearningShadowPack(...args);
	if (!result) throw new Error("Expected valid replay mappings");
	return result;
}

function assertRenderedOffsets(shadow: LearningShadowPack) {
	expect(shadow.pack_tokens).toBe(estimateTokens(shadow.pack_text));
	for (const item of shadow.rendered_items) {
		expect(shadow.item_ids).toContain(item.id);
		for (const { start, end } of item.spans) {
			expect(start).toBeGreaterThanOrEqual(0);
			expect(end).toBeLessThanOrEqual(shadow.pack_text.length);
			expect(shadow.pack_text.slice(start, end)).toMatch(new RegExp(`^\\[${item.id}\\]`));
		}
	}
}

test("uses real sync and async packs unchanged and adds a contextual replacement outside top K", async () => {
	const { old, current, frozen } = snapshot();
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const filters = { project: CONTEXT.projectKey, working_set_paths: ["src/validation.ts"] };
	const sync = buildMemoryPackWithTrace(
		store,
		QUERY,
		1,
		null,
		filters,
		undefined,
		undefined,
		AUTOMATIC,
	);
	const asyncBase = await buildMemoryPackWithTraceAsync(
		store,
		QUERY,
		1,
		null,
		filters,
		undefined,
		AUTOMATIC,
	);
	const syncBytes = JSON.stringify(sync);
	const asyncBytes = JSON.stringify(asyncBase);
	const countUsage = () => store.db.prepare("SELECT count(*) AS count FROM usage_events").get();
	const before = countUsage();
	expect(sync.response.pack_text).toBe(asyncBase.response.pack_text);
	expect(sync.response.pack_text).toContain(OLD);
	expect(packArtifactMemoryIds(sync)).not.toContain(current.id);

	const shadow = render(sync, frozen);
	expect(render(asyncBase, frozen)).toStrictEqual(shadow);
	expect(JSON.stringify(sync)).toBe(syncBytes);
	expect(JSON.stringify(asyncBase)).toBe(asyncBytes);
	expect(countUsage()).toStrictEqual(before);
	expect(shadow.sections).toStrictEqual({
		summary: [old.id],
		timeline: [old.id],
		observations: [current.id],
	});
	expect(shadow.pack_text).toContain(CURRENT);
	expect(shadow.pack_text.match(/Run checks outside prompt generation\./g)).toHaveLength(2);
	expect(JSON.stringify(shadow)).not.toMatch(
		/Enable lint manually|Original unverified|original summary|never copy this/,
	);
	expect(
		shadow.items.every(({ tags, metadata }) => tags === "" && Object.keys(metadata).length === 0),
	).toBe(true);
	expect(shadow.rendered_items.find(({ id }) => id === old.id)?.spans).toHaveLength(2);
	assertRenderedOffsets(shadow);
});

test.each([false, true])(
	"prioritizes the replacement at the baseline budget (compact=%s)",
	(compact) => {
		const { old, current, frozen } = snapshot();
		const rendering = { ...frozen.rendering, compact, compactDetailCount: 0 };
		const budget = compact ? 50 : 24;
		const baseline = buildMemoryPackWithTrace(
			store,
			QUERY,
			1,
			budget,
			undefined,
			undefined,
			rendering,
		);
		const shadow = render(baseline, { ...frozen, rendering });
		const summaryAlone = render(baseline, {
			...frozen,
			rendering,
			memories: [tracked(old, ["summary"]), tracked(current, [])],
		});
		expect(summaryAlone.pack_text).toContain(RATIONALE);
		expect(shadow.pack_tokens).toBeLessThanOrEqual(budget);
		expect(shadow.pack_text).toContain(CURRENT);
		expect(shadow.item_ids).toEqual([current.id]);
		expect(shadow.item_ids).not.toContain(old.id);
		assertRenderedOffsets(shadow);
	},
);

test.each([false, true])(
	"reserving a replacement preserves frozen section order when both entries fit (compact=%s)",
	(compact) => {
		const { old, current, frozen } = snapshot();
		const ordered: LearningShadowPackSnapshot = {
			...frozen,
			rendering: { ...frozen.rendering, compact, compactDetailCount: 1 },
			memories: [tracked(current, ["observations"]), tracked(old, ["observations"])],
			sectionOrder: { summary: [], timeline: [], observations: [old.id, current.id] },
		};
		const baseline = (budget: number | null) =>
			buildMemoryPackWithTrace(store, QUERY, 1, budget, undefined, undefined, ordered.rendering);
		const unlimited = render(baseline(null), ordered);
		const budgeted = render(baseline(512), ordered);
		expect(unlimited.item_ids).toEqual([old.id, current.id]);
		expect(budgeted.item_ids).toEqual(unlimited.item_ids);
		expect(budgeted.pack_text).toBe(unlimited.pack_text);
		if (compact) expect(budgeted.pack_text.split("## Detail")[1]).toContain(CURRENT);
		assertRenderedOffsets(budgeted);
	},
);

test.each([false, true])(
	"reserves a verified task match ahead of ordinary context only for the matching task (compact=%s)",
	(compact) => {
		const { old, current, frozen } = snapshot();
		const rendering = { ...frozen.rendering, compact, compactDetailCount: 0 };
		const baseline = buildMemoryPackWithTrace(
			store,
			QUERY,
			1,
			512,
			undefined,
			undefined,
			rendering,
		);
		const ordinaryRow = ordinary(old, ["observations"]);
		const taskRow = tracked(current, ["observations"]);
		const taskSource = frozen.learning.sources.find((s) => s.observation.id === current.id);
		if (!taskSource) throw new Error("Missing task source");
		const request = {
			learning: { context: CONTEXT, decisions: [], sources: [taskSource] },
			memories: [ordinaryRow, taskRow],
			rendering,
		};
		const full = render(baseline, request);
		expect(full.item_ids).toEqual([old.id, current.id]);
		baseline.response.metrics.token_budget = full.pack_tokens - 1;
		const tight = render(baseline, request);
		expect(tight.item_ids).toEqual([current.id]);
		expect(tight.pack_text).toContain(CURRENT);
		expect(tight.pack_tokens).toBeLessThan(full.pack_tokens);
		assertRenderedOffsets(tight);
		const other = render(baseline, {
			...request,
			learning: { ...request.learning, context: { ...CONTEXT, taskKey: "other" } },
		});
		expect(other.item_ids).toEqual([old.id]);
	},
);

test("reserves only the first task match in candidate order unless a replacement takes priority", () => {
	const { old, current, frozen } = snapshot();
	const extra = remember("decision", "Additional validation", "Run checks locally.");
	const extraSource: LearningShadowSource = {
		observation: extra,
		role: "candidate",
		separation: "separable",
		claims: [
			directClaim(extra, "extra", "Run checks locally.", { ...GENERAL, taskKey: "validation" }),
		],
	};
	const request: LearningShadowPackSnapshot = {
		...frozen,
		learning: { ...frozen.learning, sources: [...frozen.learning.sources, extraSource] },
		memories: [
			tracked(extra, ["observations"]),
			tracked(current, ["observations"]),
			tracked(old, []),
		],
	};
	const baseline = buildMemoryPackWithTrace(store, QUERY, 1, 24);
	expect(render(baseline, request).item_ids).toEqual([current.id]);
	// Reverse display order so reserving both rows would admit the second candidate first.
	const matches = render(baseline, {
		...request,
		learning: { ...request.learning, decisions: [] },
		sectionOrder: { summary: [], timeline: [], observations: [current.id, extra.id] },
	});
	expect(matches.item_ids).toEqual([extra.id]);
});

test("a preferred standard entry that cannot fit does not block the next preferred entry", () => {
	const frozen = twoReplacements("Run the complete set of checks. ".repeat(9).trim(), CURRENT);
	const baseline = buildMemoryPackWithTrace(store, QUERY, 1, 24);
	const shadow = render(baseline, frozen);
	expect(shadow.pack_tokens).toBeLessThanOrEqual(24);
	expect(shadow.pack_text).toContain(CURRENT);
	expect(shadow.pack_text).not.toContain("Run the complete set of checks.");
});

test("compact replay reserves both preferred indexes before allocating detail", () => {
	const first = "Run the extended validation checklist before each release.";
	const second = "Check invoices.";
	const frozen = twoReplacements(first, second);
	const rendering = { ...frozen.rendering, compact: true };
	const baseline = buildMemoryPackWithTrace(store, QUERY, 1, 68, undefined, undefined, rendering);
	const shadow = render(baseline, { ...frozen, rendering });
	expect(shadow.pack_tokens).toBeLessThanOrEqual(68);
	expect(shadow.pack_text).toContain(first);
	expect(shadow.pack_text).toContain(second);
	expect(shadow.rendered_items).toHaveLength(2);
	expect(shadow.rendered_items[0]?.spans).toHaveLength(1);
});

test("fresh ordinary summary classification protects a distinct narrative without leaking metadata", () => {
	const otherSession = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: "other-shadow-fixture",
		project: CONTEXT.projectKey,
	});
	const title = "Lint checklist notes";
	const change = remember("change", title, "Keep the ordinary change.");
	const inserted = remember("change", `${title} summary`, "Keep the summary narrative.", 0.8, {
		sessionId: otherSession,
		isSummary: true,
	});
	store.db.prepare("UPDATE memory_items SET title = ? WHERE id = ?").run(title, inserted.id);
	const summary = store.get(inserted.id);
	if (!summary) throw new Error("Expected current summary");
	const rendering = { compressionMode: "off" } as const;
	const baseline = buildMemoryPackWithTrace(
		store,
		QUERY,
		10,
		null,
		undefined,
		undefined,
		rendering,
	);
	expect(baseline.response.item_ids).toEqual(expect.arrayContaining([change.id, summary.id]));
	expect(baseline.response.items.find(({ id }) => id === summary.id)?.metadata.is_summary).toBe(
		true,
	);
	const shadow = render(baseline, {
		learning: { context: CONTEXT, sources: [], decisions: [] },
		memories: [ordinary(change, ["timeline"]), ordinary(summary, ["timeline"])],
		rendering,
	});
	expect(shadow.item_ids).toEqual([change.id, summary.id]);
	expect(shadow.pack_text).toContain("Keep the ordinary change.");
	expect(shadow.pack_text).toContain("Keep the summary narrative.");
	expect(shadow.items.map(({ kind, metadata }) => ({ kind, metadata }))).toStrictEqual([
		{ kind: "change", metadata: {} },
		{ kind: "change", metadata: {} },
	]);
});

test("missing checkout facts omit both alternatives even if the replacement is outside retrieval", () => {
	const { current, frozen } = snapshot({ ...CONTEXT, toolVersion: null });
	const learning = {
		...frozen.learning,
		sources: frozen.learning.sources.map(
			(source): LearningShadowSource =>
				source.observation.import_key === current.import_key
					? { ...source, role: "evidence-only" }
					: source,
		),
	};
	const baseline = buildMemoryPackWithTrace(store, QUERY, 1);
	const shadow = render(baseline, { ...frozen, learning });
	expect(shadow.pack_text).toContain(RATIONALE);
	expect(shadow.pack_text).not.toContain(OLD);
	expect(shadow.pack_text).not.toContain(CURRENT);
	expect(shadow.item_ids).not.toContain(current.id);
});

test("budget below the headings emits no IDs, offsets, or structured items", () => {
	const { frozen } = snapshot();
	const baseline = buildMemoryPackWithTrace(store, QUERY, 1, 1);
	expect(render(baseline, frozen)).toStrictEqual({
		channel: "learning-shadow",
		pack_text: "",
		pack_tokens: 0,
		item_ids: [],
		items: [],
		rendered_items: [],
		sections: { summary: [], timeline: [], observations: [] },
	});
});

test("stale cached baseline text and offsets cannot backfill a changed tracked revision", () => {
	const { old, current, frozen } = snapshot();
	const cached = buildMemoryPackWithTrace(store, QUERY, 1);
	expect(cached.response.pack_text).toContain(RATIONALE);
	const edited = { ...old, rev: old.rev + 1, narrative: "New unverified revision." };
	const learning = {
		...frozen.learning,
		sources: frozen.learning.sources.map((source) =>
			source.observation.import_key === old.import_key
				? { ...source, observation: edited }
				: source,
		),
	};
	const memories = [tracked(edited, ["summary", "timeline"]), tracked(current, ["observations"])];
	const shadow = render(cached, { ...frozen, learning, memories });
	expect(shadow.item_ids).toEqual([current.id]);
	expect(shadow.rendered_items.map(({ id }) => id)).toEqual([current.id]);
	expect(shadow.pack_text).toContain(CURRENT);
	expect(shadow.pack_text).not.toMatch(
		/Enable lint manually|Run checks outside prompt generation|New unverified revision/,
	);
	assertRenderedOffsets(shadow);
});

test.each([false, true])(
	"recomputes related IDs from authorized survivors (compact=%s)",
	(compact) => {
		const representative = remember(
			"decision",
			"Lint checklist workspace conventions A",
			"Keep local validation.",
			0.99,
		);
		const related = remember(
			"feature",
			"Lint checklist workspace conventions B",
			"Run the fast check.",
			0.6,
		);
		const removed = remember(
			"change",
			"Lint checklist workspace conventions C",
			"Withhold this item.",
			0.4,
		);
		const excerpt = "Lint checklist workspace safeguards stay in force.";
		const projected = remember("bugfix", "Lint checklist workspace conventions D", excerpt, 0.3);
		const rendering = { compressionMode: "ids", compact } as const;
		const baseline = buildMemoryPackWithTrace(
			store,
			QUERY,
			10,
			null,
			undefined,
			undefined,
			rendering,
		);
		expect(packArtifactMemoryIds(baseline)).toContain(removed.id);
		expect(
			baseline.trace.assembly.compressed_clusters.flatMap(({ compressed_ids }) => compressed_ids),
		).toContain(removed.id);
		const shadow = render(baseline, {
			rendering,
			learning: {
				context: CONTEXT,
				decisions: [],
				sources: [
					{ observation: removed, role: "candidate", separation: "inseparable", claims: [] },
					{
						observation: projected,
						role: "candidate",
						separation: "separable",
						claims: [directClaim(projected, "protected", excerpt)],
					},
				],
			},
			memories: [
				ordinary(representative, ["timeline"]),
				ordinary(related, ["observations"]),
				tracked(removed, ["observations"]),
				tracked(projected, ["observations"]),
			],
		});
		expect(shadow.item_ids).toEqual([representative.id, related.id, projected.id]);
		expect(shadow.items[0]?.compressed_ids).toEqual([related.id]);
		expect(shadow.pack_text).toContain(`(+1 related: [${related.id}])`);
		expect(shadow.pack_text).not.toContain(`[${removed.id}]`);
		expect(shadow.pack_text).not.toContain("Withhold this item.");
		expect(shadow.pack_text).toContain(excerpt);
		expect(shadow.rendered_items.map(({ id }) => id)).toEqual([representative.id, projected.id]);
		assertRenderedOffsets(shadow);
	},
);

test("rejects incomplete and ambiguous identity mappings without rendering any baseline fallback", () => {
	const { old, current, frozen } = snapshot();
	const baseline = buildMemoryPackWithTrace(store, QUERY, 1);
	expect(
		buildLearningShadowPack(baseline, { ...frozen, memories: [tracked(old, ["summary"])] }),
	).toBeNull();
	expect(
		buildLearningShadowPack(baseline, {
			...frozen,
			memories: [{ ...tracked(current, ["timeline"]), id: old.id }, ordinary(old, ["summary"])],
		}),
	).toBeNull();
	expect(
		buildLearningShadowPack(baseline, {
			...frozen,
			memories: [
				tracked({ ...old, rev: old.rev + 1 }, ["summary"]),
				tracked(current, ["timeline"]),
			],
		}),
	).toBeNull();
});
