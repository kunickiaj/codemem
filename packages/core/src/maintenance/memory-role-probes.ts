/* The probes of the memory-role report: which roles a pack returns for a query. */

import { getInjectionEvalScenarioByPrompt } from "../eval-scenarios.js";
import { inferMemoryRole } from "../memory-quality.js";
import { buildMemoryPack } from "../pack.js";
import { MemoryStore } from "../store.js";
import { canonicalMemoryKind } from "../summary-memory.js";
import type { PackResponse } from "../types.js";
import {
	classifyProbeArtifactBucket,
	type InferredMemoryRole,
	safeParseMetadata,
	scoreProbeScenario,
	stableProbeItemKey,
} from "./memory-role-helpers.js";
import type { MemoryRole, MemoryRoleProbeItem, MemoryRoleProbeResult } from "./types.js";

/** What a probe needs of a memory in the report. */
export interface ProbeSourceRow {
	id: number;
	import_key: string | null;
	kind: string;
	title: string;
	body_text: string;
	project: string | null;
	metadata_json: string | null;
	facts: string | null;
	session_metadata_json: string | null;
	session_minutes: number | null;
	has_opencode_mapping: number;
}

export const emptyRoleCounts = (): Record<MemoryRole, number> => ({
	recap: 0,
	durable: 0,
	ephemeral: 0,
	general: 0,
});

export function mappingOf(
	row: Pick<ProbeSourceRow, "has_opencode_mapping"> | undefined,
): "mapped" | "unmapped" {
	return row?.has_opencode_mapping ? "mapped" : "unmapped";
}

export function inferMemoryRoleForReport(row: {
	kind: string;
	title: string;
	body_text: string;
	project: string | null;
	metadata_json: string | null;
	facts?: string | null;
	session_minutes: number | null;
	has_opencode_mapping: number;
}): InferredMemoryRole {
	return inferMemoryRole({
		kind: row.kind,
		title: row.title,
		body_text: row.body_text,
		metadata: safeParseMetadata(row.metadata_json),
		project: row.project,
		session_minutes: row.session_minutes,
	});
}

/** What extraction noted about a session, or nothing. */
export function sessionPostMetadata(metadataJson: string | null): Record<string, unknown> {
	const { post } = safeParseMetadata(metadataJson);
	if (!post || typeof post !== "object" || Array.isArray(post)) return {};
	return post as Record<string, unknown>;
}

function inferProbeRole(
	item: PackResponse["items"][number],
	source: ProbeSourceRow | undefined,
): InferredMemoryRole {
	if (source) return inferMemoryRoleForReport(source);
	return canonicalMemoryKind(item.kind, item.metadata) === "session_summary"
		? { role: "recap", reason: "session_summary_kind" }
		: { role: "ephemeral", reason: "missing_source_row" };
}

function probeItem(
	item: PackResponse["items"][number],
	source: ProbeSourceRow | undefined,
): MemoryRoleProbeItem {
	const inferred = inferProbeRole(item, source);
	const post = sessionPostMetadata(source?.session_metadata_json ?? null);
	return {
		id: item.id,
		stable_key: stableProbeItemKey({
			import_key: source?.import_key ?? null,
			kind: source?.kind ?? item.kind,
			title: source?.title ?? item.title,
			body_text: source?.body_text ?? "",
		}),
		kind: canonicalMemoryKind(item.kind, item.metadata),
		title: item.title,
		body_text: source?.body_text ?? "",
		facts: source?.facts ?? null,
		role: inferred.role,
		role_reason: inferred.reason,
		mapping: mappingOf(source),
		session_class: String(post.session_class ?? "unknown"),
		summary_disposition: String(post.summary_disposition ?? "unknown"),
	};
}

/** The roles and mappings among the first five items. */
function topOf(items: readonly MemoryRoleProbeItem[]) {
	const roles = emptyRoleCounts();
	const mappings = { mapped: 0, unmapped: 0 };
	let unmappedRecaps = 0;
	for (const item of items.slice(0, 5)) {
		roles[item.role] += 1;
		mappings[item.mapping] += 1;
		if (item.role === "recap" && item.mapping === "unmapped") unmappedRecaps += 1;
	}
	const count = topCount(items);
	return {
		top_role_counts: roles,
		top_mapping_counts: mappings,
		top_burden: {
			recap_share: roles.recap / count,
			unmapped_share: mappings.unmapped / count,
			recap_unmapped_share: unmappedRecaps / count,
		},
	};
}

const topCount = (items: readonly unknown[]): number => Math.max(1, Math.min(5, items.length));

/** The order if unmapped items came last, the ones with the highest penalty at the very end. */
function demoted(
	items: readonly MemoryRoleProbeItem[],
	penalties: Partial<Record<MemoryRole, number>>,
) {
	const penalty = (item: MemoryRoleProbeItem) =>
		item.mapping === "unmapped" ? (penalties[item.role] ?? 1) : 0;
	const order = [...items].sort((a, b) => penalty(a) - penalty(b));
	return { item_ids: order.map((item) => item.id), ...topOf(order) };
}

function topArtifacts(
	items: readonly MemoryRoleProbeItem[],
	sources: ReadonlyMap<number, ProbeSourceRow>,
) {
	const counts = {
		session_summary: 0,
		telemetry: 0,
		derived_fact_like: 0,
		durable_memory: 0,
		ephemeral: 0,
	};
	for (const item of items.slice(0, 5)) {
		const source = sources.get(item.id);
		const bucket = classifyProbeArtifactBucket({
			kind: source?.kind ?? item.kind,
			title: source?.title ?? item.title,
			body_text: source?.body_text ?? null,
			role: item.role,
			metadata: safeParseMetadata(source?.metadata_json ?? null),
			facts: source?.facts ?? null,
		});
		counts[bucket] += 1;
	}
	const count = topCount(items);
	return {
		top_artifact_counts: counts,
		top_artifact_share: {
			session_summary_share: counts.session_summary / count,
			telemetry_share: counts.telemetry / count,
			derived_fact_like_share: counts.derived_fact_like / count,
			durable_memory_share: counts.durable_memory / count,
			ephemeral_share: counts.ephemeral / count,
		},
	};
}

function probe(
	store: MemoryStore,
	query: string,
	project: string | null,
	sources: ReadonlyMap<number, ProbeSourceRow>,
): MemoryRoleProbeResult {
	const scenario = getInjectionEvalScenarioByPrompt(query);
	const pack = buildMemoryPack(store, query, 10, null, project ? { project } : undefined);
	const items = pack.items.map((item) => probeItem(item, sources.get(item.id)));
	const mode = String(pack.metrics.mode ?? "default");
	return {
		query,
		scenario_id: scenario?.id,
		scenario_title: scenario?.title,
		scenario_category: scenario?.category,
		mode,
		item_ids: pack.item_ids,
		items,
		...topOf(items),
		...topArtifacts(items, sources),
		simulated_demoted_unmapped_recap: demoted(items, { recap: 2 }),
		simulated_demoted_unmapped_recap_and_ephemeral: demoted(items, { recap: 3, ephemeral: 2 }),
		scenario_score: scoreProbeScenario(items, query, mode),
	};
}

export function runRoleProbes(
	dbPath: string,
	queries: readonly string[],
	project: string | null,
	rows: readonly ProbeSourceRow[],
): MemoryRoleProbeResult[] {
	if (queries.length === 0) return [];
	const sources = new Map(rows.map((row) => [row.id, row]));
	const store = new MemoryStore(dbPath);
	try {
		return queries.map((query) => probe(store, query, project, sources));
	} finally {
		store.close();
	}
}
