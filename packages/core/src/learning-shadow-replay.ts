import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "./db.js";
import { beginLearningAccess } from "./learning-access.js";
import {
	type LearningClaimEvidence,
	type LearningClaimRelationship,
	UNEXPIRED_REPLACEMENT_SQL,
} from "./learning-claim-store.js";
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
import { type AuthorMark, unverifiedAuthorIds } from "./memory-reads.js";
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
export type RetainedBaseline = ReadonlySet<number>;
type RenderRow = Memory | NonNullable<ReturnType<Reads["ordinaryBaseline"]>>;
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
	if (context.taskKey == null && paths.length === 0) return new Map<number, boolean>();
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
		neighbors: db.prepare<[string, string, string, number], LearningClaimRelationship>(`
			SELECT from_revision_id AS fromRevisionId, to_revision_id AS toRevisionId,
				kind, evidence_id AS evidenceId, reason_code AS reasonCode
			FROM learning_claim_relationships WHERE (from_revision_id = ? OR to_revision_id = ?)
			AND (reason_code <> 'viewer_replacement' OR ${UNEXPIRED_REPLACEMENT_SQL}) LIMIT ?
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
	at: string,
) {
	const revision = read.revision(id, MAX_ROWS_PER_REVISION);
	if (!revision) return null;
	const memory = memories.get(revision.memoryId) ?? read.memory(revision.memoryId);
	if (!memory) return null;
	const neighbors = query.neighbors.all(id, id, at, MAX_EDGES + 1);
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
function readGraph(db: Database, read: Reads, seedIds: ReadonlySet<number>, at: string) {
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
		const node = readGraphNode(id, read, memories, query, at);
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
	memories: ReadonlyMap<number, RenderRow>,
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
	memory: Pick<Memory, "id" | "kind">,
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
	rows: Iterable<RenderRow>,
	candidates: ReadonlySet<number>,
	baselineIds: ReadonlySet<number>,
	sectionOrder: Sections,
	unverified: ReadonlyMap<number, AuthorMark>,
) {
	const memories: LearningShadowPackSnapshot["memories"][number][] = [];
	for (const memory of rows) {
		const { id, import_key, rev, tracked, metadata_json } = memory;
		if (!tracked && !baselineIds.has(id)) continue;
		const metadata = getSummaryMetadata(metadata_json);
		const sections = sectionsFor(memory, metadata, candidates.has(id), baselineIds, sectionOrder);
		// Keyless legacy rows need only a unique renderer slot, never a claim identity.
		const mapping = {
			id,
			memoryImportKey: import_key ?? `ordinary:${id}`,
			memoryRev: rev,
			sections,
		};
		if (!tracked) {
			memories.push({
				...mapping,
				type: "ordinary",
				current: {
					...memory,
					metadata,
					confidence: memory.confidence ?? 0,
					...(unverified.has(id) && { author_unverified: unverified.get(id) }),
				},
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

function correctionStamp(db: Database) {
	return {
		local: db.prepare("SELECT total_changes()").safeIntegers().pluck().get(),
		peer: db.pragma("data_version", { simple: true }),
	};
}

type CorrectionTarget = { memoryId: number; memoryRev: number; remove: string; retain: string };
type ShadowEdit = {
	memoryId: number;
	retain: string;
	valid(owner: string, memory: Memory): boolean;
};

function correctionSnapshot(
	store: PackDeliveryStore,
	repository: string,
	target: CorrectionTarget,
) {
	const { memoryId, memoryRev, remove, retain } = target;
	return beginLearningAccess(store, repository).useShadowReads((read) => {
		const memory = read.memory(memoryId);
		if (
			!memory ||
			memory.tracked ||
			memory.rev !== memoryRev ||
			memory.body_text !== `${remove} ${retain}` ||
			memory.narrative ||
			memory.facts
		)
			return null;
		return { memory, owner: read.ownerStamp, stamp: correctionStamp(store.db) };
	});
}

/** A one-use local shadow edit. The user explicitly retains the displayed suffix
 * as standalone guidance. This supplies no historical lineage or durable rule. */
export function previewShadowCorrection(
	store: PackDeliveryStore,
	request: LearningShadowReplayRequest,
	target: CorrectionTarget,
) {
	const { memoryId, memoryRev, remove, retain } = target;
	const { repositoryIdentity } = request;
	const conditions = structuredClone(request.conditions);
	if (
		store.db.inTransaction ||
		!remove.trim() ||
		!retain.trim() ||
		!conditions.taskKey?.trim() ||
		!conditions.tool?.trim() ||
		!conditions.toolVersion?.trim()
	)
		return null;
	const snapshot = correctionSnapshot(store, repositoryIdentity, {
		memoryId,
		memoryRev,
		remove,
		retain,
	});
	if (!snapshot) return null;
	const token = randomUUID();
	let consumed = false;
	return {
		token,
		repositoryIdentity,
		conditions: structuredClone(conditions),
		memoryId,
		memoryRev,
		title: snapshot.memory.title,
		remove,
		retain,
		confirmAndReplay(
			confirmedToken: string,
			baseline: Readonly<PackArtifacts>,
			current: LearningShadowReplayRequest,
			authority: LearningShadowAuthority,
		) {
			if (consumed || confirmedToken !== token) return null;
			consumed = true;
			if (
				current.repositoryIdentity !== repositoryIdentity ||
				!isDeepStrictEqual(current.conditions, conditions)
			)
				return null;
			return replaySnapshot(store, baseline, current, authority, {
				memoryId,
				retain,
				valid: (owner, memory) =>
					owner === snapshot.owner &&
					isDeepStrictEqual(memory, snapshot.memory) &&
					isDeepStrictEqual(correctionStamp(store.db), snapshot.stamp),
			});
		},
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
	return replaySnapshot(store, baseline, request, authority);
}

/** Separate from the frozen control and the live prompt path. */
export function replayConfirmedShadowPack(
	store: PackDeliveryStore,
	baseline: Readonly<PackArtifacts>,
	request: LearningShadowReplayRequest,
	authority: LearningShadowAuthority,
	options: { unknownTask?: UnknownTaskMode; retained?: RetainedBaseline } = {},
) {
	const { taskKey, tool, toolVersion } = request.conditions;
	if (options.unknownTask && (taskKey !== null || !tool || !toolVersion)) return null;
	const edit = options.unknownTask ?? "confirmed";
	const pack = replaySnapshot(store, baseline, request, authority, edit, options.retained);
	if (!pack || !options.retained?.size) return pack;
	// An equal budget may leave too little room for a longer replacement.
	for (const item of baseline.response.rendered_items ?? []) {
		if (!options.retained.has(item.id)) continue;
		if (
			!pack.rendered_items.some((row) => row.id === item.id && row.fingerprint === item.fingerprint)
		)
			return null;
	}
	return pack;
}

function disputedPrefix(graph: Graph, revisionId: string) {
	const revision = graph.revisions.get(revisionId);
	if (!revision) return null;
	const { span } = revision.source;
	if (span.field !== "body_text" || span.start !== 0) return null;
	return graph.memories.get(revision.memoryId)?.body_text.slice(0, span.end);
}

function confirmedSuffix(
	read: Reads,
	memory: Memory | undefined,
	prefix: string,
	scope: LearningShadowReplayRequest["conditions"],
) {
	if (!memory || memory.tracked || !memory.body_text.startsWith(`${prefix} `)) return null;
	const suffix = read.correctedBody(memory.id, scope, "opening");
	return suffix && memory.body_text === `${prefix} ${suffix}` ? suffix : null;
}

// Projection already withholds both tracked claims for an unresolved pair.
// A separate passage decision can show that an ordinary item is also disputed.
// Withhold that whole item: its scoped edit cannot authorize a broader quote.
function omitDisputedPassages(
	edit: ReplayEdit | undefined,
	read: Reads,
	graph: Graph,
	candidates: Set<number>,
	decisions: LearningShadowPackSnapshot["learning"]["decisions"],
	proofs: ReturnType<typeof activeProofs>,
) {
	if (!edit || typeof edit !== "string" || edit === "confirmed") return;
	const verified = new Set(proofs.map(({ proof }) => edgeKey(proof)));
	const retained = new Map<number, string>();
	for (const { reason, relationship, scope } of decisions) {
		if (reason !== "unknown_context" || !scope.taskKey || !verified.has(edgeKey(relationship)))
			continue;
		const prefix = disputedPrefix(graph, relationship.toRevisionId);
		if (!prefix) continue;
		for (const id of candidates) {
			const suffix = confirmedSuffix(read, graph.memories.get(id), prefix, scope);
			if (!suffix) continue;
			retained.set(id, suffix);
			candidates.delete(id);
		}
	}
	if (edit === "omit" || graph.relationships.length !== 1 || proofs.length !== 1) return;
	return { retained, proof: proofs[0]?.proof, mode: edit };
}

export type UnknownTaskMode = "omit" | "label" | "current";
type ReplayEdit = ShadowEdit | "confirmed" | UnknownTaskMode;

function applyShadowEdit(
	memories: ReturnType<typeof memoryMappings>,
	graph: Graph,
	read: Reads,
	conditions: LearningShadowReplayRequest["conditions"],
	edit?: ReplayEdit,
) {
	if (!edit || (typeof edit === "string" && edit !== "confirmed")) return true;
	if (edit === "confirmed") {
		for (const [index, mapping] of memories.entries()) {
			if (mapping.type !== "ordinary" || !mapping.sections.length) continue;
			const body = read.correctedBody(mapping.id, conditions);
			if (body) memories[index] = { ...mapping, current: { ...mapping.current, body_text: body } };
		}
		return true;
	}
	const memory = graph.memories.get(edit.memoryId);
	const index = memories.findIndex(({ id }) => id === edit.memoryId);
	const mapping = memories[index];
	if (
		!memory ||
		mapping?.type !== "ordinary" ||
		!mapping.sections.length ||
		!edit.valid(read.ownerStamp, memory)
	)
		return false;
	// Change only this authorized rendering before compression and budgeting.
	memories[index] = { ...mapping, current: { ...mapping.current, body_text: edit.retain } };
	return true;
}

function replayStillCurrent(graph: Graph, at: string, proofs: ReturnType<typeof activeProofs>) {
	const now = new Date().toISOString();
	if (crossedApplicabilityBoundary(graph, at, now)) return false;
	return proofs.every(({ validUntil }) => validUntil === null || now < validUntil);
}

export function replayMemberIds(baseline: Readonly<PackArtifacts>) {
	const { item_ids, items } = baseline.response;
	const ids = item_ids.concat(items.flatMap((item) => item.duplicate_ids ?? []));
	if (ids.length > MAX_HINTS || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return null;
	return new Set(ids);
}

// Only the captured attempt can contribute ordinary siblings. Keep them out of the claim graph.
function renderingRows(
	store: PackDeliveryStore,
	baseline: Readonly<PackArtifacts>,
	graph: Graph,
	read: Reads,
	baselineIds: ReadonlySet<number>,
	retained: RetainedBaseline,
	candidates: ReadonlySet<number>,
) {
	const rows = new Map<number, RenderRow>(graph.memories);
	for (const id of retained) {
		if (!baselineIds.has(id) || rows.has(id) || rows.size >= MAX_MEMORIES) return null;
		const row = read.ordinaryBaseline(id);
		if (!row) return null;
		rows.set(id, row);
	}
	const sectionOrder = ordinaryCompressionSections(baseline, rows, baselineIds);
	const memories = memoryMappings(
		rows.values(),
		candidates,
		baselineIds,
		sectionOrder,
		unverifiedAuthorIds(store, [...rows.keys()]),
	);
	return { sectionOrder, memories };
}

function replaySnapshot(
	store: PackDeliveryStore,
	baseline: Readonly<PackArtifacts>,
	request: LearningShadowReplayRequest,
	authority: LearningShadowAuthority,
	correction?: ReplayEdit,
	retained: RetainedBaseline = new Set(),
): LearningShadowPack | null {
	if (store.db.inTransaction) return null;
	const paths = request.workingSetPaths;
	if (paths.length > MAX_WORKING_SET || paths.some((path) => !path.trim() || path.length > 4096))
		return null;
	const baselineIds = replayMemberIds(baseline);
	if (!baselineIds) return null;
	return beginLearningAccess(store, request.repositoryIdentity).useShadowReads((read) => {
		const context = replayContext(request);
		const hints = contextualMatches(store, context, paths);
		if (new Set([...baselineIds, ...hints.keys()]).size > MAX_HINTS) return null;
		const seeds = prequalifyContext(store.db, read, baselineIds, hints, context, authority);
		const graph = readGraph(store.db, read, seeds, context.at);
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
		const alternatives = omitDisputedPassages(
			correction,
			read,
			graph,
			candidates,
			decisions,
			proofs,
		);
		const rows = renderingRows(store, baseline, graph, read, baselineIds, retained, candidates);
		if (!rows) return null;
		const { sectionOrder, memories } = rows;
		if (!applyShadowEdit(memories, graph, read, request.conditions, correction)) return null;
		const result = buildLearningShadowPack(baseline, {
			alternatives,
			memories,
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
		return replayStillCurrent(graph, context.at, proofs) ? result : null;
	});
}
