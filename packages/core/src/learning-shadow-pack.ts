import type { VerifiedLearningLink } from "./learning-resolver.js";
import {
	type LearningShadowInput,
	type LearningShadowSpan,
	projectLearningShadow,
	projectLearningShadowSpans,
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
	| "kind"
	| "title"
	| "body_text"
	| "narrative"
	| "facts"
	| "confidence"
	| "created_at"
	| "author_unverified"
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
	/** A single revalidated edge and independently confirmed suffixes from this read. */
	readonly alternatives?: {
		mode: "label" | "current";
		proof: VerifiedLearningLink | undefined;
		retained: ReadonlyMap<number, string>;
	};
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
		...(content.author_unverified && { author_unverified: content.author_unverified }),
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

function admissionPriority(
	{ learning, memories }: LearningShadowPackSnapshot,
	preferredRevisions: ReadonlySet<string>,
	byKey: ReturnType<typeof groupSpans>,
) {
	const task = learning.context.taskKey;
	if (preferredRevisions.size || !task?.trim()) return preferredRevisions;

	// Reserve at most one verified task match in frozen candidate order. File hits alone
	// do not justify displacing ordinary context, and replacements always take precedence.
	const matches = new Set(
		learning.sources.flatMap(({ claims }) =>
			claims
				.filter((claim) => claim.applicability.taskKey === task)
				.map((claim) => claim.revisionId),
		),
	);
	for (const row of memories) {
		if (row.type !== "tracked" || !row.sections.length) continue;
		const match = byKey.get(row.memoryImportKey)?.find((span) => matches.has(span.revisionId));
		if (match) return new Set([match.revisionId]);
	}
	return preferredRevisions;
}

function shadowSections(snapshot: LearningShadowPackSnapshot) {
	const projection = projectLearningShadow(snapshot.learning);
	const groups = groupSpans(projection.spans);
	const preferred = admissionPriority(snapshot, projection.preferredRevisions, groups);
	const sections: Record<PackTraceSection, MemoryResult[]> = {
		summary: [],
		timeline: [],
		observations: [],
	};
	const preserveIds = new Set<number>();
	const preferredIds = new Set<number>();
	for (const memory of snapshot.memories) {
		const spans = groups.get(memory.memoryImportKey) ?? [];
		const content = memory.type === "tracked" ? trackedContent(spans, preferred) : memory.current;
		if (!content || !memory.sections.length) continue;
		const row = freezeRow(memory.id, content);
		if (memory.type === "tracked") preserveIds.add(row.id);
		if (spans.some(({ revisionId }) => preferred.has(revisionId))) {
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

function conditionalSpans({ learning, alternatives }: LearningShadowPackSnapshot) {
	const { context, decisions, sources } = learning;
	const decision = decisions[0];
	const proof = alternatives?.proof;
	if (
		!proof ||
		decisions.length !== 1 ||
		decision?.reason !== "unknown_context" ||
		context.taskKey !== null
	)
		return;
	const { scope, relationship } = decision;
	if (
		relationship.kind !== "supersedes" ||
		proof.kind !== relationship.kind ||
		proof.evidenceId !== relationship.evidenceId ||
		proof.fromRevisionId !== relationship.fromRevisionId ||
		proof.toRevisionId !== relationship.toRevisionId
	)
		return;
	const { taskKey, tool, toolVersion } = scope;
	if (
		!taskKey ||
		!tool ||
		!toolVersion ||
		scope.environment ||
		scope.branch ||
		tool !== context.tool ||
		toolVersion !== context.toolVersion
	)
		return;
	if (![taskKey, tool, toolVersion].every((value) => /^[\w.-]{1,64}$/.test(value))) return;
	// Verify quotability under the displayed condition only. The actual task
	// remains unknown and neither revision wins the live resolver decision.
	const spans = projectLearningShadowSpans({
		sources,
		context: { ...context, taskKey },
		decisions: [],
	});
	const newer = spans.find((span) => span.revisionId === proof.fromRevisionId);
	const older = spans.find((span) => span.revisionId === proof.toRevisionId);
	if (!newer || !older) return;
	return { newer, older, condition: `${taskKey} on ${tool} ${toolVersion}` };
}

function validLabels(rows: MemoryResult[], excluded: string | null) {
	return rows.every(
		({ title }) =>
			!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title) &&
			(excluded === null || !title.includes(excluded)),
	);
}

function labeledRows(snapshot: LearningShadowPackSnapshot) {
	const pair = conditionalSpans(snapshot);
	if (!pair || !snapshot.alternatives) return [];
	const { newer, older, condition } = pair;
	const currentOnly = snapshot.alternatives.mode === "current";
	if (currentOnly && !snapshot.alternatives.retained.size) return [];
	const rows: MemoryResult[] = [];
	const add = (id: number, title: string) =>
		rows.push(
			freezeRow(id, {
				kind: "note",
				title,
				body_text: "",
				narrative: null,
				facts: null,
				confidence: 0,
				created_at: "",
			}),
		);
	for (const span of [newer, older]) {
		const memory = snapshot.memories.find(
			(item) => item.memoryImportKey === span.span.memoryImportKey,
		);
		if (!memory?.sections.length || memory.type !== "tracked") return [];
		if (span === newer) add(memory.id, `For ${condition}: ${span.text}`);
		else if (!currentOnly)
			add(memory.id, `Earlier guidance, superseded for ${condition}: ${span.text}`);
	}
	for (const [id, text] of snapshot.alternatives.retained) {
		add(id, `For ${condition}: ${text}`);
	}
	const excluded = currentOnly ? older.text : null;
	return validLabels(rows, excluded) ? rows : [];
}

function includesLabels(pack: LearningShadowPack, rows: MemoryResult[]) {
	return rows.every((row) =>
		pack.rendered_items.some(
			(item) =>
				item.id === row.id &&
				item.spans.some(({ start, end }) => pack.pack_text.slice(start, end).includes(row.title)),
		),
	);
}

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
	function render(labels: MemoryResult[]): LearningShadowPack {
		const { sections, preserveIds, preferredIds } = shadowSections(snapshot);
		for (const row of labels) {
			sections.observations.push(row);
			preserveIds.add(row.id);
		}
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
	const omitted = render([]);
	if (!snapshot.alternatives) return omitted;
	const labels = labeledRows(snapshot);
	if (!labels.length || labels.some((row) => omitted.item_ids.includes(row.id))) return omitted;
	const labeled = render(labels);
	if (!includesLabels(labeled, labels)) return omitted;
	const retained = new Set(labeled.rendered_items.map((item) => item.fingerprint));
	return omitted.rendered_items.every((item) => retained.has(item.fingerprint)) ? labeled : omitted;
}
