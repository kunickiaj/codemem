import {
	type LearningShadowInput,
	type LearningShadowSpan,
	projectLearningShadow,
} from "./learning-shadow-spans.js";
import {
	type PackArtifacts,
	type PackCompressionMode,
	renderFrozenShadowSections,
} from "./pack.js";
import { isSummaryLikeMemory } from "./summary-memory.js";
import type { MemoryResult, PackRenderOptions, PackTraceSection } from "./types.js";

type OrdinaryContent = Pick<
	MemoryResult,
	"kind" | "title" | "body_text" | "narrative" | "facts" | "confidence" | "created_at"
>;

type ShadowMemory = Readonly<{
	id: number;
	memoryImportKey: string;
	memoryRev: number;
	sections: readonly PackTraceSection[];
}> &
	(
		| { readonly type: "tracked" }
		| {
				readonly type: "ordinary";
				/** Fresh authorized content, independently classified as having no tracked claims. */
				readonly current: Readonly<OrdinaryContent & Pick<MemoryResult, "metadata">>;
		  }
	);

export interface LearningShadowPackSnapshot {
	readonly learning: LearningShadowInput;
	/** Ordered by the caller's frozen retrieval and contextual matching. Map evidence-only rows too. */
	readonly memories: readonly ShadowMemory[];
	/** Optional per-section ID ordering. Other eligible rows append in snapshot order. */
	readonly sectionOrder?: Readonly<Record<PackTraceSection, readonly number[]>>;
	/** Match the baseline request; compression is explicit so replay never reads environment defaults. */
	readonly rendering: Readonly<PackRenderOptions & { compressionMode: PackCompressionMode }>;
}

function validMappings({ learning, memories }: LearningShadowPackSnapshot): boolean {
	const sources = new Map(
		learning.sources.map(({ observation }) => [observation.import_key, observation.rev]),
	);
	if (sources.size !== learning.sources.length) return false;
	const ids = new Set<number>();
	const keys = new Set<string>();
	for (const memory of memories) {
		const { id, memoryImportKey, memoryRev, type, sections } = memory;
		if (
			!Number.isSafeInteger(id) ||
			id <= 0 ||
			!memoryImportKey?.trim() ||
			!Number.isSafeInteger(memoryRev) ||
			memoryRev < 0 ||
			ids.has(id) ||
			keys.has(memoryImportKey) ||
			new Set(sections).size !== sections.length ||
			sections.some((section) => !["summary", "timeline", "observations"].includes(section))
		) {
			return false;
		}
		ids.add(id);
		keys.add(memoryImportKey);
		if (type === "tracked" && sources.get(memoryImportKey) !== memoryRev) return false;
		if (type === "ordinary" && sources.has(memoryImportKey)) return false;
	}
	return [...sources.keys()].every((key) => key != null && keys.has(key));
}

function groupSpans(spans: readonly LearningShadowSpan[]): Map<string, LearningShadowSpan[]> {
	const byKey = new Map<string, LearningShadowSpan[]>();
	for (const span of spans) {
		const key = span.span.memoryImportKey;
		const group = byKey.get(key);
		if (group) group.push(span);
		else byKey.set(key, [span]);
	}
	return byKey;
}

function trackedContent(
	spans: readonly LearningShadowSpan[],
	preferred: ReadonlySet<string>,
): OrdinaryContent | null {
	// Compact packs can use the index alone. Put an exact replacement excerpt there first.
	const ordered = [...spans].sort(
		(a, b) => Number(preferred.has(b.revisionId)) - Number(preferred.has(a.revisionId)),
	);
	const [first, ...rest] = ordered;
	if (!first) return null;
	const body = rest.map(({ text }) => text).join("\n\n");
	return {
		kind: "note",
		title: first.text,
		body_text: body,
		narrative: body || null,
		facts: null,
		confidence: 0,
		created_at: "",
	};
}

function freezeRow(
	id: number,
	content: OrdinaryContent & Partial<Pick<MemoryResult, "metadata">>,
): MemoryResult {
	const { kind, title, body_text, narrative, facts, confidence, created_at } = content;
	return {
		id,
		kind,
		title,
		body_text,
		narrative,
		facts,
		confidence,
		created_at,
		updated_at: created_at,
		tags_text: "",
		// Keep the current summary classification for dedupe and compression, without copying metadata.
		metadata: isSummaryLikeMemory(content) ? { is_summary: true } : {},
		score: 0,
		session_id: 0,
	};
}

function orderSections(
	sections: Record<PackTraceSection, MemoryResult[]>,
	ordering: NonNullable<LearningShadowPackSnapshot["sectionOrder"]>,
) {
	for (const section of ["summary", "timeline", "observations"] as const) {
		const ranks = new Map(ordering[section].map((id, index) => [id, index]));
		const rank = ({ id }: MemoryResult) => ranks.get(id) ?? Number.MAX_SAFE_INTEGER;
		sections[section].sort((left, right) => rank(left) - rank(right));
	}
}

function shadowSections(snapshot: LearningShadowPackSnapshot) {
	const projection = projectLearningShadow(snapshot.learning);
	const groups = groupSpans(projection.spans);
	const sections: Record<PackTraceSection, MemoryResult[]> = {
		summary: [],
		timeline: [],
		observations: [],
	};
	const preserveIds = new Set<number>();
	const preferredIds = new Set<number>();
	for (const memory of snapshot.memories) {
		const spans = groups.get(memory.memoryImportKey) ?? [];
		const content =
			memory.type === "tracked"
				? trackedContent(spans, projection.preferredRevisions)
				: memory.current;
		if (!content || !memory.sections.length) continue;
		const row = freezeRow(memory.id, content);
		if (memory.type === "tracked") preserveIds.add(row.id);
		if (spans.some(({ revisionId }) => projection.preferredRevisions.has(revisionId))) {
			preferredIds.add(row.id);
		}
		for (const section of memory.sections) sections[section].push(row);
	}
	if (snapshot.sectionOrder) orderSections(sections, snapshot.sectionOrder);
	return { sections, preserveIds, preferredIds };
}

export type LearningShadowPack = Readonly<
	{ channel: "learning-shadow" } & ReturnType<typeof renderFrozenShadowSections>
>;

/**
 * Compare against an actual baseline at the same budget. Only its mode and budget enter replay.
 * The caller must authorize and freeze all rows, verify the ID/revision mapping, and match the
 * task and working set before invoking this function. No baseline text or IDs are replay inputs.
 */
export function buildLearningShadowPack(
	baseline: Readonly<PackArtifacts>,
	snapshot: LearningShadowPackSnapshot,
): LearningShadowPack | null {
	if (!validMappings(snapshot)) return null;
	const { token_budget: tokenBudget, mode } = baseline.response.metrics;
	const { sections, preserveIds, preferredIds } = shadowSections(snapshot);
	return {
		channel: "learning-shadow",
		...renderFrozenShadowSections(sections, {
			...snapshot.rendering,
			tokenBudget,
			mode,
			preserveIds,
			preferredIds,
		}),
	};
}
