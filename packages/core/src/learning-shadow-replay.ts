import type { Database } from "./db.js";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningClaimEvidence, LearningClaimRelationship } from "./learning-claim-store.js";
import {
	type LearningResolverClaim,
	type LearningResolverContext,
	resolveLearningClaims,
	type VerifiedLearningLink,
} from "./learning-resolver.js";
import {
	buildLearningShadowPack,
	type LearningShadowPack,
	type LearningShadowPackSnapshot,
} from "./learning-shadow-pack.js";
import { type LearningShadowSource, projectLearningShadowSpans } from "./learning-shadow-spans.js";
import type { LearningEventLink } from "./learning-signals.js";
import type { PackArtifacts } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { repositoryIdentitySql } from "./project.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { getSummaryMetadata, isSummaryLikeMemory } from "./summary-memory.js";
import type { PackTraceSection } from "./types.js";

const MAX_MEMORIES = 128;
const MAX_HINTS = 512;
const MAX_REVISIONS = 128;
const MAX_EDGES = 256;
const MAX_ROWS_PER_REVISION = 32;
const MAX_WORKING_SET = 32;

type Access = ReturnType<typeof beginLearningAccess>;
type Reads = Parameters<Parameters<Access["useShadowReads"]>[0]>[0];
type Memory = NonNullable<ReturnType<Reads["memory"]>>;
type Revision = NonNullable<ReturnType<Reads["revision"]>>;
type Locator = Readonly<Pick<Memory, "id" | "import_key" | "rev">>;

/** Synchronous, read-only attestations current in the replay transaction. Never use baseline bytes. */
export interface LearningShadowAuthority {
	/** Null means subject and excerpt are both unverified. A null incident key means verified general guidance. */
	claim(
		source: Readonly<Revision["source"]>,
		revisionId: string,
	): Readonly<{
		incidentKey: string | null;
		original: Readonly<LearningEventLink> | null;
	}> | null;
	/** Check the exact edge, its evidence, both applicability versions and proof expiry or withdrawal. */
	link(
		input: Readonly<{
			relationship: LearningClaimRelationship;
			evidence: LearningClaimEvidence;
			fromVersion: number;
			toVersion: number;
			at: string;
		}>,
	): Readonly<{ proof: VerifiedLearningLink; validUntil: string | null }> | null;
	/** Attest that all independently verified excerpts can stand alone at this source revision. */
	separable(source: Locator): boolean;
}

export interface LearningShadowReplayRequest {
	/** Exact recorded repository identity from trusted local context, never from search text. */
	readonly repositoryIdentity: string;
	readonly conditions: Omit<LearningResolverContext, "projectKey" | "at">;
	/** Exact recorded file references from the current working set. No path expansion. */
	readonly workingSetPaths: readonly string[];
	readonly rendering: LearningShadowPackSnapshot["rendering"];
}

function contextualMatches(
	store: PackDeliveryStore,
	context: LearningResolverContext,
	paths: readonly string[],
) {
	const fileMatch = `EXISTS (
		SELECT 1 FROM memory_file_refs f
		WHERE f.memory_id = mi.id AND f.file_path IN (SELECT value FROM json_each(@paths))
	)`;
	const matches = store.db
		.prepare<Record<string, unknown>, { id: number; file_match: number }>(`
		SELECT mi.id, ${fileMatch} AS file_match
		FROM memory_items mi JOIN sessions ON sessions.id = mi.session_id
		WHERE mi.actor_id = @actor AND mi.origin_device_id = @device AND mi.scope_id = @scope
			AND mi.active = 1 AND mi.deleted_at IS NULL AND ${repositoryIdentitySql("sessions.metadata_json")} = @repo
			AND EXISTS (
				SELECT 1 FROM learning_claim_revisions r
				JOIN learning_claim_applicability a USING (revision_id)
				WHERE r.memory_import_key = mi.import_key AND r.memory_rev = mi.rev
					AND a.valid_from <= @at AND (a.valid_until IS NULL OR @at < a.valid_until)
					AND (a.project_key IS NULL OR a.project_key = @repo)
					AND (a.task_key = @task OR ${fileMatch})
			)
		ORDER BY mi.id LIMIT @limit
	`)
		.all({
			actor: store.actorId,
			device: store.deviceId,
			scope: LOCAL_DEFAULT_SCOPE_ID,
			repo: context.projectKey,
			at: context.at,
			task: context.taskKey ?? null,
			paths: JSON.stringify(paths),
			limit: MAX_HINTS + 1,
		});
	return new Map(matches.map(({ id, file_match }) => [id, file_match === 1]));
}

function graphQueries(db: Database) {
	return {
		siblings: db
			.prepare<[string, number], string>(`
			SELECT revision_id FROM learning_claim_revisions WHERE memory_import_key = ? LIMIT ?
		`)
			.pluck(),
		neighbors: db.prepare<[string, string, number], LearningClaimRelationship>(`
			SELECT from_revision_id AS fromRevisionId, to_revision_id AS toRevisionId,
				kind, evidence_id AS evidenceId, reason_code AS reasonCode
			FROM learning_claim_relationships WHERE from_revision_id = ? OR to_revision_id = ? LIMIT ?
		`),
	};
}

function edgeKey({
	fromRevisionId,
	toRevisionId,
	kind,
	evidenceId,
}: Pick<LearningClaimRelationship, "fromRevisionId" | "toRevisionId" | "kind" | "evidenceId">) {
	return JSON.stringify([fromRevisionId, toRevisionId, kind, evidenceId]);
}

function readGraphNode(
	id: string,
	read: Reads,
	memories: ReadonlyMap<number, Memory>,
	query: ReturnType<typeof graphQueries>,
) {
	const revision = read.revision(id, MAX_ROWS_PER_REVISION);
	if (!revision) return null;
	const memory = memories.get(revision.memoryId) ?? read.memory(revision.memoryId);
	if (!memory) return null;
	const neighbors = query.neighbors.all(id, id, MAX_EDGES + 1);
	// A worker may record an act before its conditions are known. Leave that
	// memory tracked but unquotable only if no sibling or edge depends on it.
	if (!revision.applicability.length) {
		if (neighbors.length || query.siblings.all(memory.import_key, 2).length > 1) return null;
		return { memory, revision: null, neighbors };
	}
	return { memory, revision, neighbors };
}

/**
 * Grow from the authorized seeds through both edge directions and through every
 * claim on each source memory. A partial component cannot justify a decision.
 */
function readGraph(db: Database, read: Reads, seedIds: ReadonlySet<number>) {
	const query = graphQueries(db);
	const memories = new Map<number, Memory>();
	const revisions = new Map<string, Revision>();
	const relationships = new Map<string, LearningClaimRelationship>();
	const pending = new Set<string>();
	const tooLarge = () =>
		relationships.size > MAX_EDGES || pending.size > MAX_REVISIONS || memories.size > MAX_MEMORIES;
	const addMemory = (memory: Memory) => {
		if (memories.has(memory.id)) return;
		memories.set(memory.id, memory);
		for (const id of query.siblings.all(memory.import_key, MAX_REVISIONS + 1)) pending.add(id);
	};
	for (const id of seedIds) {
		const memory = read.memory(id);
		if (memory) addMemory(memory);
		if (tooLarge()) return null;
	}
	for (const id of pending) {
		const node = readGraphNode(id, read, memories, query);
		if (!node) return null;
		addMemory(node.memory);
		if (node.revision) revisions.set(id, node.revision);
		for (const edge of node.neighbors) {
			pending.add(edge.fromRevisionId);
			pending.add(edge.toRevisionId);
			relationships.set(edgeKey(edge), edge);
		}
		if (tooLarge()) return null;
	}
	return { memories, revisions, relationships: [...relationships.values()] };
}

type Graph = NonNullable<ReturnType<typeof readGraph>>;
type ProjectionClaim = LearningShadowSource["claims"][number];

function currentClaims(
	revisions: Iterable<Revision>,
	context: LearningResolverContext,
	authority: LearningShadowAuthority,
) {
	const claims: LearningResolverClaim[] = [];
	const byMemory = new Map<number, ProjectionClaim[]>();
	for (const { revisionId, source, memoryId, applicability, evidence } of revisions) {
		const active = applicability.filter(
			({ validFrom, validUntil }) =>
				validFrom <= context.at && (validUntil === null || context.at < validUntil),
		);
		const condition = active[0] ?? applicability[0];
		if (!condition || active.length > 1) return null;
		const authorityForClaim = active.length ? authority.claim(source, revisionId) : null;
		const claim = { revisionId, source, projectKey: context.projectKey, applicability: condition };
		const siblings = byMemory.get(memoryId) ?? [];
		siblings.push({ ...claim, original: authorityForClaim?.original ?? null });
		byMemory.set(memoryId, siblings);
		// Unattested claims still contribute ranges so an overlap can block quoting.
		if (!authorityForClaim) continue;
		claims.push({
			...claim,
			incidentKey: authorityForClaim.incidentKey,
			evidenceIds: evidence.map(({ evidenceId }) => evidenceId),
		});
	}
	return { claims, byMemory };
}

function validLink(
	input: Parameters<LearningShadowAuthority["link"]>[0],
	verified: NonNullable<ReturnType<LearningShadowAuthority["link"]>>,
): boolean {
	const { proof, validUntil } = verified;
	if (
		edgeKey(proof) !== edgeKey(input.relationship) ||
		!proof.proofId.trim() ||
		proof.fromApplicabilityVersion !== input.fromVersion ||
		proof.toApplicabilityVersion !== input.toVersion
	)
		return false;
	if (validUntil === null) return true;
	const expiry = new Date(validUntil);
	return (
		Number.isFinite(expiry.getTime()) &&
		expiry.toISOString() === validUntil &&
		input.at < validUntil
	);
}

function activeProofs(
	graph: Graph,
	current: NonNullable<ReturnType<typeof currentClaims>>,
	at: string,
	authority: LearningShadowAuthority,
) {
	const versions = new Map(
		current.claims.map((claim) => [claim.revisionId, claim.applicability.version]),
	);
	return graph.relationships.flatMap((relationship) => {
		const { fromRevisionId, toRevisionId, kind, evidenceId } = relationship;
		if (kind !== "supersedes" && kind !== "resolves") return [];
		const fromVersion = versions.get(fromRevisionId);
		const toVersion = versions.get(toRevisionId);
		const evidence = graph.revisions
			.get(fromRevisionId)
			?.evidence.find((entry) => entry.evidenceId === evidenceId);
		if (fromVersion === undefined || toVersion === undefined || evidence?.stance !== "supports")
			return [];
		const input = { relationship, evidence, fromVersion, toVersion, at };
		const verified = authority.link(input);
		return verified && validLink(input, verified) ? [verified] : [];
	});
}

function shadowSource(
	memory: Memory,
	claims: readonly ProjectionClaim[],
	authority: LearningShadowAuthority,
): LearningShadowSource {
	const { id, import_key, rev } = memory;
	return {
		observation: { ...memory, active: 1, deleted_at: null },
		claims,
		role: "candidate",
		separation:
			claims.length && authority.separable({ id, import_key, rev }) ? "separable" : "inseparable",
	};
}

function shadowSources(
	graph: Graph,
	claims: ReadonlyMap<number, ProjectionClaim[]>,
	authority: LearningShadowAuthority,
) {
	const sources = new Map<number, LearningShadowSource>();
	for (const memory of graph.memories.values()) {
		if (!memory.tracked) continue;
		sources.set(memory.id, shadowSource(memory, claims.get(memory.id) ?? [], authority));
	}
	return sources;
}

function matchingContextRevisions(
	source: LearningShadowSource,
	fileMatch: boolean,
	context: LearningResolverContext,
) {
	const taskMatches = new Set(
		source.claims
			.filter(
				({ applicability }) => context.taskKey != null && applicability.taskKey === context.taskKey,
			)
			.map(({ revisionId }) => revisionId),
	);
	return projectLearningShadowSpans({ sources: [source], context, decisions: [] }).flatMap(
		({ revisionId }) => (fileMatch || taskMatches.has(revisionId) ? [revisionId] : []),
	);
}

function prequalifyContext(
	db: Database,
	read: Reads,
	baselineIds: ReadonlySet<number>,
	hints: ReadonlyMap<number, boolean>,
	context: LearningResolverContext,
	authority: LearningShadowAuthority,
) {
	const seeds = new Set(baselineIds);
	const { siblings } = graphQueries(db);
	// Inspect sibling ranges before admission. Traverse relationship edges only from accepted seeds.
	for (const [id, fileMatch] of hints) {
		if (baselineIds.has(id)) continue;
		const memory = read.memory(id);
		if (!memory?.tracked) continue;
		const ids = siblings.all(memory.import_key, MAX_REVISIONS + 1);
		if (ids.length > MAX_REVISIONS) continue;
		const revisions = ids.map((revisionId) => read.revision(revisionId, MAX_ROWS_PER_REVISION));
		if (!revisions.every((revision): revision is Revision => revision?.memoryId === id)) continue;
		const current = currentClaims(revisions, context, authority);
		if (!current) continue;
		const source = shadowSource(memory, current.byMemory.get(id) ?? [], authority);
		if (matchingContextRevisions(source, fileMatch, context).length) seeds.add(id);
	}
	return seeds;
}

function candidateMemories(
	graph: Graph,
	baselineIds: ReadonlySet<number>,
	contextual: readonly string[],
	decisions: LearningShadowPackSnapshot["learning"]["decisions"],
) {
	const replacements = new Map<string, string[]>();
	for (const decision of decisions) {
		if (decision.action !== "suppress") continue;
		const { fromRevisionId, toRevisionId } = decision.relationship;
		const related = replacements.get(toRevisionId) ?? [];
		related.push(fromRevisionId);
		replacements.set(toRevisionId, related);
	}
	const reachable = new Set(contextual);
	for (const { revisionId, memoryId } of graph.revisions.values()) {
		if (baselineIds.has(memoryId)) reachable.add(revisionId);
	}
	const candidates = new Set(baselineIds);
	for (const id of reachable) {
		const revision = graph.revisions.get(id);
		if (revision) candidates.add(revision.memoryId);
		for (const replacement of replacements.get(id) ?? []) reachable.add(replacement);
	}
	return candidates;
}

type Sections = NonNullable<LearningShadowPackSnapshot["sectionOrder"]>;

function ordinaryCompressionSections(
	baseline: Readonly<PackArtifacts>,
	memories: ReadonlyMap<number, Memory>,
	baselineIds: ReadonlySet<number>,
): Sections {
	const { summary, timeline, observations } = baseline.trace.assembly.sections;
	const placed = new Set([...summary, ...timeline, ...observations]);
	const related = new Map(
		baseline.response.items.map(({ id, compressed_ids = [], duplicate_ids = [] }) => [
			id,
			[...compressed_ids, ...duplicate_ids],
		]),
	);
	function includeMembers(section: readonly number[]) {
		const ids = new Set<number>();
		for (const id of section) {
			ids.add(id);
			// Prior membership is only an ID hint. The renderer recomputes every related group.
			for (const member of related.get(id) ?? []) {
				if (baselineIds.has(member) && !placed.has(member) && memories.has(member)) {
					ids.add(member);
				}
			}
		}
		return [...ids];
	}
	return {
		summary: includeMembers(summary),
		timeline: includeMembers(timeline),
		observations: includeMembers(observations),
	};
}

function sectionsFor(
	memory: Memory,
	metadata: Record<string, unknown>,
	candidate: boolean,
	baselineIds: ReadonlySet<number>,
	sectionOrder: Sections,
): PackTraceSection[] {
	if (!candidate) return [];
	if (baselineIds.has(memory.id)) {
		return (["summary", "timeline", "observations"] as const).filter((section) =>
			sectionOrder[section].includes(memory.id),
		);
	}
	if (isSummaryLikeMemory({ kind: memory.kind, metadata })) return ["summary"];
	return ["observations"];
}

function memoryMappings(
	graph: Graph,
	candidates: ReadonlySet<number>,
	baselineIds: ReadonlySet<number>,
	sectionOrder: Sections,
) {
	const memories: LearningShadowPackSnapshot["memories"][number][] = [];
	for (const memory of graph.memories.values()) {
		const { id, import_key, rev, tracked, metadata_json } = memory;
		if (!tracked && !baselineIds.has(id)) continue;
		const metadata = getSummaryMetadata(metadata_json);
		const sections = sectionsFor(memory, metadata, candidates.has(id), baselineIds, sectionOrder);
		const mapping = { id, memoryImportKey: import_key, memoryRev: rev, sections };
		if (!tracked) {
			memories.push({
				...mapping,
				type: "ordinary",
				current: { ...memory, metadata, confidence: memory.confidence ?? 0 },
			});
			continue;
		}
		memories.push({ ...mapping, type: "tracked" });
	}
	return memories;
}

function crossedApplicabilityBoundary(graph: Graph, at: string, now: string) {
	return (
		now < at ||
		[...graph.revisions.values()].some(({ applicability }) =>
			applicability.some(
				({ validFrom, validUntil }) =>
					(at < validFrom && validFrom <= now) ||
					(validUntil !== null && at < validUntil && validUntil <= now),
			),
		)
	);
}

function replayContext(request: LearningShadowReplayRequest): LearningResolverContext {
	return {
		...Object.fromEntries(
			Object.entries(request.conditions).map(([key, value]) => [key, value?.trim() ? value : null]),
		),
		at: new Date().toISOString(),
		projectKey: request.repositoryIdentity,
	};
}

/**
 * Local evaluation only. Even ordinary baseline rows must qualify as local learning
 * sources. Exclude shared and synced rows from comparisons of useful recall.
 * Null means replay is unavailable. Identity changes and database contention can
 * throw. Callers must never deliver the shadow.
 */
export function replayLearningShadowPack(
	store: PackDeliveryStore,
	baseline: Readonly<PackArtifacts>,
	request: LearningShadowReplayRequest,
	authority: LearningShadowAuthority,
): LearningShadowPack | null {
	if (store.db.inTransaction) return null;
	const { item_ids, items } = baseline.response;
	const ids = item_ids.concat(items.flatMap((item) => item.duplicate_ids ?? []));
	if (ids.length > MAX_HINTS || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return null;
	const paths = request.workingSetPaths;
	if (paths.length > MAX_WORKING_SET || paths.some((path) => !path.trim() || path.length > 4096))
		return null;
	return beginLearningAccess(store, request.repositoryIdentity).useShadowReads((read) => {
		const context = replayContext(request);
		const baselineIds = new Set(ids);
		const hints = contextualMatches(store, context, paths);
		if (new Set([...baselineIds, ...hints.keys()]).size > MAX_HINTS) return null;
		const seeds = prequalifyContext(store.db, read, baselineIds, hints, context, authority);
		const graph = readGraph(store.db, read, seeds);
		if (!graph) return null;
		const current = currentClaims(graph.revisions.values(), context, authority);
		if (!current) return null;
		const proofs = activeProofs(graph, current, context.at, authority);
		const decisions = resolveLearningClaims({
			context,
			claims: current.claims,
			relationships: graph.relationships,
			verifiedLinks: proofs.map(({ proof }) => proof),
		});
		const sources = shadowSources(graph, current.byMemory, authority);
		const matching = [...sources].flatMap(([id, source]) =>
			hints.has(id) ? matchingContextRevisions(source, hints.get(id) === true, context) : [],
		);
		const candidates = candidateMemories(graph, baselineIds, matching, decisions);
		const sectionOrder = ordinaryCompressionSections(baseline, graph.memories, baselineIds);
		const result = buildLearningShadowPack(baseline, {
			memories: memoryMappings(graph, candidates, baselineIds, sectionOrder),
			learning: {
				context,
				sources: [...sources].map(([id, source]) => ({
					...source,
					role: candidates.has(id) ? "candidate" : "evidence-only",
				})),
				decisions,
			},
			rendering: request.rendering,
			sectionOrder,
		});
		const now = new Date().toISOString();
		if (crossedApplicabilityBoundary(graph, context.at, now)) return null;
		return proofs.some(({ validUntil }) => validUntil !== null && now >= validUntil)
			? null
			: result;
	});
}
