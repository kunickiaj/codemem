import { createHmac, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { beginLearningAccess } from "./learning-access.js";
import { expectViewerAssembly, matchesCapturedAttempt } from "./learning-attempt-capture.js";
import {
	readLearningClaimRelationships,
	recordLearningClaimRelationship,
	UNEXPIRED_REPLACEMENT_SQL,
} from "./learning-claim-store.js";
import type { workflowSuccessor } from "./learning-comparison-verification.js";
import { isConfirmationScopeCurrent } from "./learning-confirmation-store.js";
import { correctionDimensions } from "./learning-correction-store.js";
import { interpretLesson } from "./learning-meaning.js";
import type { OfflineTaskRunner } from "./learning-offline-task.js";
import { beginLearningReview, isGeneratedLesson } from "./learning-review-repository.js";
import {
	type LearningShadowAuthority,
	type LearningShadowReplayRequest,
	type RetainedBaseline,
	replayConfirmedShadowPack,
	replayMemberIds,
	type UnknownTaskMode,
} from "./learning-shadow-replay.js";
import type { PackArtifacts, PackAssemblyRequest } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { getRetrievalAttempt } from "./retrieval-ledger.js";

type Access = ReturnType<typeof beginLearningAccess>;
type Reads = Parameters<Parameters<Access["useShadowReads"]>[0]>[0];
type Decision = { generation: number; active: number; proof: string };
type Pair = { fromRevisionId: string; toRevisionId: string };

function confirmedClaim(access: Access, read: Reads, id: string) {
	const revision = read.revision(id, 32);
	if (revision?.applicability.length !== 1) return null;
	const { source, memoryId } = revision;
	const receipt = access.readConfirmation(source.span);
	if (!receipt || !isConfirmationScopeCurrent(receipt.applicability)) return null;
	const { link, applicability } = receipt;
	if (
		link.kind !== source.origin ||
		link.eventId !== source.eventId ||
		link.rootInteractionId !== source.rootInteractionId ||
		!isDeepStrictEqual(link.span, source.span) ||
		!isDeepStrictEqual(applicability, revision.applicability[0])
	)
		return null;
	return { id, memoryId, source, link, applicability, evidence: revision.evidence };
}

function subjectOf(read: Reads, claim: NonNullable<ReturnType<typeof confirmedClaim>>) {
	const { link, applicability, memoryId } = claim;
	const { field, start, end } = link.span;
	return interpretLesson(
		{ excerpt: link.excerpt, start, end },
		{
			field: read.memory(memoryId)?.[field],
			repository: applicability.projectKey ?? "",
			confirmedScope: applicability,
		},
	).subject;
}

// An edge locates the evidence. Neither the edge nor two approved passages
// prove that the owner decided to replace one with the other.
function inspectPair(
	store: PackDeliveryStore,
	access: Access,
	read: Reads,
	pair: Pair,
	mode: "existing" | "propose" = "existing",
) {
	const from = confirmedClaim(access, read, pair.fromRevisionId);
	const to = confirmedClaim(access, read, pair.toRevisionId);
	if (
		!from ||
		!to ||
		from.memoryId === to.memoryId ||
		from.link.kind !== "correction" ||
		from.link.rootInteractionId === to.link.rootInteractionId ||
		!correctionDimensions(from.applicability)
	)
		return null;
	const edges = readLearningClaimRelationships(store.db, from.id).filter(
		(edge) => edge.toRevisionId === to.id && edge.kind === "supersedes",
	);
	if (edges.length > 1) return null;
	const proposed = mode === "propose" && !edges.length;
	const edge = proposed ? proposedEdge(from, to.id) : edges[0];
	if (!edge) return null;
	const evidence = from.evidence.find((item) => item.evidenceId === edge.evidenceId);
	if (evidence?.stance !== "supports" || !isDeepStrictEqual(evidence.source, from.source))
		return null;
	const keys = [from.id, to.id, edge.evidenceId] as const;
	const previous = store.db
		.prepare<[string, string, string], Decision>(
			`SELECT generation,active,proof FROM project_learning_replacements
			WHERE from_revision_id=? AND to_revision_id=? AND evidence_id=?`,
		)
		.get(...keys);
	const sign = (generation: number, active: number) =>
		createHmac("sha256", read.ownerStamp)
			.update(JSON.stringify(["replacement", from, to, edge, generation, active]))
			.digest("hex");
	if (previous && (proposed || previous.proof !== sign(previous.generation, previous.active)))
		return null;
	// Keep subjects out of `from` and `to`. Saved proofs sign those objects.
	const subjects = { from: subjectOf(read, from), to: subjectOf(read, to) };
	return { from, to, subjects, edge, evidence, keys, previous, sign, proposed };
}

type VerifiedPair = NonNullable<ReturnType<typeof inspectPair>>;

function proposedEdge(from: NonNullable<ReturnType<typeof confirmedClaim>>, toRevisionId: string) {
	const [support] = from.evidence;
	if (from.evidence.length !== 1 || !support) return;
	return {
		fromRevisionId: from.id,
		toRevisionId,
		kind: "supersedes" as const,
		evidenceId: support.evidenceId,
		reasonCode: "viewer_replacement",
	};
}

type Selection = { replacement: string; original: string };
export type ReplacementOperation = Selection &
	(
		| { kind: "previewReplacement" }
		| { kind: "confirmReplacement"; action: "replace" | "withdraw"; previewToken: string }
	);

function reviewedClaim(
	review: ReturnType<typeof beginLearningReview>,
	read: Reads,
	display: string,
) {
	const proposal = review.getCurrent(display);
	const state = review.getState(display);
	if (!proposal || !isGeneratedLesson(read, proposal) || !state) return;
	const dependency = proposal.dependencies[0];
	if (!dependency) return;
	return {
		id: dependency.claimRevisionId,
		scopeVersion: dependency.applicabilityVersion,
		version: state.version,
		approved:
			state.status === "approved" &&
			!state.approvalNeedsRefresh &&
			state.correction === null &&
			state.scope === null,
		display,
	};
}

// One person's preference and a project convention can both be current. Unknown
// wording proves no mismatch, so the owner decides from the displayed passages.
function sameSubject({ subjects: { from, to } }: VerifiedPair) {
	if (from === "other_preference" || to === "other_preference") return false;
	return from === "unknown" || to === "unknown" || from === to;
}

function availablePair(store: PackDeliveryStore, pair: VerifiedPair) {
	const { from, to } = pair;
	if (!sameSubject(pair)) return false;
	if (from.evidence.length !== 1 || to.evidence.length !== 1) return false;
	for (const field of ["taskKey", "tool", "toolVersion", "branch", "environment"] as const) {
		const required = to.applicability[field];
		if (required !== null && required !== from.applicability[field]) return false;
	}
	return !store.db
		.prepare(`SELECT 1 FROM project_learning_replacements WHERE active=1 AND
		(from_revision_id IN (?,?) OR to_revision_id IN (?,?)) AND ${UNEXPIRED_REPLACEMENT_SQL} LIMIT 1`)
		.get(from.id, to.id, from.id, to.id, new Date().toISOString());
}

function passage({ subjects, ...pair }: VerifiedPair, side: "from" | "to") {
	const claim = pair[side];
	const { field, start, end, memoryRev } = claim.link.span;
	return {
		memoryId: claim.memoryId,
		memoryRev,
		field,
		start,
		end,
		excerpt: claim.link.excerpt,
		origin: claim.link.kind,
		scope: claim.applicability,
		subject: subjects[side],
	};
}

export function reviewReplacement(
	store: PackDeliveryStore,
	repository: string,
	operation: ReplacementOperation,
) {
	if (store.db.inTransaction) return null;
	const access = beginLearningAccess(store, repository);
	return access.useShadowReads((read) => {
		const preview = prepareReplacement(store, repository, operation, access, read);
		if (!preview) return null;
		const { pair, action, previewToken, active, generation, ids } = preview;
		if (operation.kind === "previewReplacement") {
			return {
				action,
				previewToken,
				replacement: passage(pair, "from"),
				original: passage(pair, "to"),
			};
		}
		if (operation.action !== action || operation.previewToken !== previewToken) return null;
		if (pair.proposed) recordLearningClaimRelationship(store.db, pair.edge);
		if (!persist(store, pair, active)) throw new Error("learning_replacement_conflict");
		const saved = inspectPair(store, access, read, ids);
		if (saved?.previous?.generation !== generation || saved.previous.active !== active)
			throw new Error("learning_replacement_conflict");
		return { action, saved: true };
	});
}

function prepareReplacement(
	store: PackDeliveryStore,
	repository: string,
	operation: Selection,
	access: Access,
	read: Reads,
) {
	const review = beginLearningReview(store, repository);
	const from = reviewedClaim(review, read, operation.replacement);
	const to = reviewedClaim(review, read, operation.original);
	if (!from || !to) return null;
	const ids = { fromRevisionId: from.id, toRevisionId: to.id };
	const pair = inspectPair(store, access, read, ids, "propose");
	if (
		!pair ||
		from.scopeVersion !== pair.from.applicability.version ||
		to.scopeVersion !== pair.to.applicability.version
	)
		return null;
	const action = pair.previous?.active ? "withdraw" : "replace";
	if (action === "replace" && (!from.approved || !to.approved || !availablePair(store, pair)))
		return null;
	const active = Number(action === "replace");
	const generation = (pair.previous?.generation ?? 0) + 1;
	const previewToken = createHmac("sha256", read.ownerStamp)
		.update(
			JSON.stringify([
				"viewer-replacement",
				repository,
				from,
				to,
				pair.proposed,
				pair.sign(generation, active),
			]),
		)
		.digest("hex");
	if (
		!isConfirmationScopeCurrent(pair.from.applicability) ||
		!isConfirmationScopeCurrent(pair.to.applicability)
	)
		return null;
	return { pair, action, previewToken, active, generation, ids };
}

function persist(store: PackDeliveryStore, pair: VerifiedPair, active: number) {
	const generation = (pair.previous?.generation ?? 0) + 1;
	if (!Number.isSafeInteger(generation)) return false;
	return (
		store.db
			.prepare(`INSERT INTO project_learning_replacements
		(from_revision_id,to_revision_id,evidence_id,generation,active,proof) VALUES(?,?,?,?,?,?)
		ON CONFLICT(from_revision_id,to_revision_id,evidence_id) DO UPDATE SET
		generation=excluded.generation,active=excluded.active,proof=excluded.proof
		WHERE generation=excluded.generation-1`)
			.run(...pair.keys, generation, active, pair.sign(generation, active)).changes === 1
	);
}

type ActivePair = Pair & Pick<Decision, "generation" | "proof"> & { evidenceId: string };

function stillVerified(pair: VerifiedPair, row: ActivePair) {
	return (
		pair.from.id === row.fromRevisionId &&
		pair.to.id === row.toRevisionId &&
		pair.edge.evidenceId === row.evidenceId &&
		pair.previous?.generation === row.generation &&
		pair.previous.proof === row.proof &&
		isConfirmationScopeCurrent(pair.from.applicability) &&
		isConfirmationScopeCurrent(pair.to.applicability)
	);
}

function pairLookup(store: PackDeliveryStore, repository: string) {
	const access = beginLearningAccess(store, repository);
	const verified = new Map<string, VerifiedPair>();
	function load(id: string) {
		if (verified.has(id)) return verified.get(id);
		const pairs = store.db
			.prepare<
				[string, string, string],
				ActivePair
			>(`SELECT from_revision_id AS fromRevisionId,to_revision_id AS toRevisionId,
			evidence_id AS evidenceId,generation,proof
			FROM project_learning_replacements WHERE active=1 AND (from_revision_id=? OR to_revision_id=?) AND ${UNEXPIRED_REPLACEMENT_SQL} LIMIT 2`)
			.all(id, id, new Date().toISOString());
		const ids = pairs[0];
		if (!ids || pairs.length !== 1) return;
		// Both endpoints must independently resolve to one row. Only the proof
		// verification is shared, within this replay's synchronous transaction.
		const other = id === ids.fromRevisionId ? ids.toRevisionId : ids.fromRevisionId;
		const prior = verified.get(other);
		const pair = access.useShadowReads((read) => {
			if (prior) return stillVerified(prior, ids) ? prior : null;
			return inspectPair(store, access, read, ids);
		});
		if (!pair?.previous?.active) return;
		verified.set(id, pair);
		return pair;
	}
	return { load, verified };
}

function pairExpiry({ from, to }: VerifiedPair) {
	const replacement = from.applicability.validUntil;
	const original = to.applicability.validUntil;
	if (original === null) return replacement;
	if (replacement === null) return original;
	return original < replacement ? original : replacement;
}

function receiptAuthority(store: PackDeliveryStore, repository: string) {
	const { load, verified } = pairLookup(store, repository);
	let unavailable = false;
	const authority: LearningShadowAuthority = {
		claim(source, id) {
			const pair = load(id);
			if (!pair) {
				unavailable = true;
				return null;
			}
			const claim = pair.from.id === id ? pair.from : pair.to;
			if (!isDeepStrictEqual(claim.source, source)) {
				unavailable = true;
				return null;
			}
			return { incidentKey: pair.to.id, original: claim.link };
		},
		separable(locator) {
			return [...verified.values()].some((pair) =>
				[pair.from, pair.to].some(
					(claim) =>
						claim.memoryId === locator.id &&
						claim.link.span.memoryRev === locator.rev &&
						claim.link.span.memoryImportKey === locator.import_key,
				),
			);
		},
		link({ relationship, evidence, fromVersion, toVersion }) {
			const pair = load(relationship.fromRevisionId);
			if (
				!pair?.previous ||
				!isDeepStrictEqual(pair.edge, relationship) ||
				!isDeepStrictEqual(pair.evidence, evidence) ||
				pair.from.applicability.version !== fromVersion ||
				pair.to.applicability.version !== toVersion
			)
				return null;
			return {
				validUntil: pairExpiry(pair),
				proof: {
					...pair.edge,
					kind: "supersedes",
					fromApplicabilityVersion: fromVersion,
					toApplicabilityVersion: toVersion,
					proofId: pair.previous.proof,
					basis: "confirmation",
				},
			};
		},
	};
	return { authority, available: () => !unavailable };
}

function currentAttemptRecord(
	store: PackDeliveryStore,
	access: Access,
	attemptId: string,
	baseline: PackArtifacts,
	purpose: "shadow" | "release",
) {
	const attempt = getRetrievalAttempt(store.db, attemptId);
	if (
		attempt?.source !== "opencode" ||
		!attempt.sourceSessionId ||
		attempt.trigger !== "automatic" ||
		attempt.retrievalStatus !== "succeeded" ||
		attempt.tokenBudget !== baseline.response.metrics.token_budget ||
		attempt.mode !== baseline.response.metrics.mode ||
		attempt.outputTokens !== baseline.response.metrics.pack_tokens
	)
		return null;
	const selected = attempt.exposures.filter((row) => row.disposition === "selected");
	const { items, item_ids } = baseline.response;
	const representatives = new Set(items.map((item) => item.id));
	const compressed = new Set(items.flatMap((item) => item.compressed_ids ?? []));
	if (
		!selected.length ||
		!isDeepStrictEqual(new Set(selected.map((row) => row.memoryId)), representatives) ||
		!isDeepStrictEqual(new Set(item_ids), new Set([...representatives, ...compressed]))
	)
		return null;
	const members = replayMemberIds(baseline);
	if (!members) return null;
	// Exact duplicates can be diagnostic exposures. Missing ledger evidence rules out replay.
	const exposures = new Map(attempt.exposures.map((row) => [row.memoryId, row]));
	for (const id of compressed) {
		if (exposures.get(id)?.disposition !== "compressed") return null;
	}
	return access.useShadowReads((read) => {
		const retained = new Set<number>();
		for (const id of members) {
			const row = exposures.get(id);
			if (!row) return null;
			let memory: ReturnType<Reads["memory"] | Reads["ordinaryBaseline"]> = read.memory(id);
			if (!memory && purpose === "shadow") {
				memory = read.ordinaryBaseline(id);
				retained.add(id);
			}
			if (!memory || memory.rev !== row.memoryRev || memory.import_key !== row.memoryImportKey)
				return null;
		}
		return {
			retained,
			owner: read.ownerStamp,
			attempt,
			local: store.db.prepare("SELECT total_changes()").safeIntegers().pluck().get(),
			peer: store.db.pragma("data_version", { simple: true }),
		};
	});
}

function prepareAttempt(
	store: PackDeliveryStore,
	attemptId: string,
	baseline: PackArtifacts,
	request: LearningShadowReplayRequest,
	unknownTask: UnknownTaskMode = "omit",
	matches = (pack: PackArtifacts, scope: LearningShadowReplayRequest) =>
		matchesCapturedAttempt(store.db, attemptId, pack, scope),
	purpose: "shadow" | "release" = "shadow",
) {
	if (store.db.inTransaction) return null;
	if (!matches(baseline, request)) return null;
	const scope = structuredClone(request);
	const access = beginLearningAccess(store, scope.repositoryIdentity);
	const readRecord = (pack: PackArtifacts) =>
		currentAttemptRecord(store, access, attemptId, pack, purpose);
	const record = readRecord(baseline);
	if (!record) return null;
	const started = Date.parse(record.attempt.startedAt);
	const currentTime = () => Date.now() >= started && Date.now() < started + 60_000;
	if (!currentTime()) return null;
	const snapshot = structuredClone(baseline);
	return {
		currentTime,
		attemptId,
		session: record.attempt.sourceSessionId,
		repository: scope.repositoryIdentity,
		conditions: structuredClone(scope.conditions),
		evaluate(currentAttempt: string, current: LearningShadowReplayRequest) {
			if (store.db.inTransaction) return null;
			if (
				currentAttempt !== attemptId ||
				!matches(snapshot, scope) ||
				!isDeepStrictEqual(scope, current) ||
				!currentTime() ||
				!isDeepStrictEqual(readRecord(snapshot), record)
			)
				return null;
			const verifier = receiptAuthority(store, scope.repositoryIdentity);
			const pack = replayConfirmedShadowPack(store, snapshot, scope, verifier.authority, {
				retained: record.retained,
				unknownTask: scope.conditions.taskKey === null ? unknownTask : undefined,
			});
			if (!verifier.available() || !currentTime()) return null;
			return isDeepStrictEqual(readRecord(snapshot), record) ? pack : null;
		},
	};
}

export type WorkflowProjection = {
	pack: { pack_text: string };
	candidate: NonNullable<ReturnType<typeof workflowSuccessor>>;
};

/** Consume the exact Viewer assembly and recheck its ledger and sources at handoff. */
export function beginWorkflowAttempt(
	store: PackDeliveryStore,
	context: NonNullable<PackAssemblyRequest["automaticContext"]>,
	attemptId: string,
	repository: string,
	purpose: "shadow" | "release" = "release",
) {
	const session = context.hostSessionId;
	const consume = expectViewerAssembly(store.db, context, attemptId);
	return <T extends WorkflowProjection>(
		baseline: PackArtifacts,
		project: (retained: RetainedBaseline) => T | null,
	) => {
		if (!consume(baseline) || store.db.inTransaction) return;
		const access = beginLearningAccess(store, repository);
		const read = () => currentAttemptRecord(store, access, attemptId, baseline, purpose);
		const record = read();
		if (!record || record.attempt.sourceSessionId !== session) return;
		const { deliveryStatus } = record.attempt;
		if (deliveryStatus !== "not_attempted" && deliveryStatus !== "handed_off") return;
		const started = Date.parse(record.attempt.startedAt);
		const fresh = () => {
			const elapsed = Date.now() - started;
			return elapsed >= 0 && elapsed < 60_000;
		};
		if (!fresh()) return;
		const projection = project(record.retained);
		if (!projection || !isDeepStrictEqual(read(), record) || !fresh()) return;
		return projection;
	};
}

export type CheckoutComparison = {
	sessionID: string;
	attemptId: string;
	baseline: { pack_text: string; item_ids: number[] };
	candidate: { pack_text: string; item_ids: number[] };
};

function comparisonText(pack: { pack_text: string; item_ids: readonly number[] }) {
	return { pack_text: pack.pack_text, item_ids: [...pack.item_ids] };
}

/** Internal, read-only Viewer comparison. Never replace the delivered pack. */
export function beginCheckoutComparison(
	store: PackDeliveryStore,
	context: NonNullable<PackAssemblyRequest["automaticContext"]>,
	attemptId: string,
	purpose: "shadow" | "release" = "release",
) {
	const sessionID = context.hostSessionId;
	const consume = expectViewerAssembly(store.db, context, attemptId);
	return (
		baseline: PackArtifacts,
		facts: { repositoryIdentity: string; version: string },
		current: () => boolean,
	): CheckoutComparison | null => {
		const proof = consume(baseline);
		if (!proof || !current()) return null;
		const scope: LearningShadowReplayRequest = {
			...proof.layout,
			repositoryIdentity: facts.repositoryIdentity,
			conditions: { taskKey: null, tool: "vitest", toolVersion: facts.version },
		};
		const prepared = prepareAttempt(
			store,
			attemptId,
			baseline,
			scope,
			"current",
			proof.matches,
			purpose,
		);
		if (prepared?.session !== sessionID) return null;
		const candidate = prepared.evaluate(attemptId, scope);
		if (!candidate || !current() || !prepared.currentTime()) return null;
		return {
			sessionID,
			attemptId,
			baseline: comparisonText(baseline.response),
			candidate: comparisonText(candidate),
		};
	};
}

/** No owner confirmation is minted or consumed on this offline path. */
export function evaluateOfflineTask(
	store: PackDeliveryStore,
	attemptId: string,
	baseline: PackArtifacts,
	runner: OfflineTaskRunner,
	options: { unknownTask?: UnknownTaskMode } = {},
) {
	const job = runner.current(store, attemptId);
	if (!job) return null;
	const request: LearningShadowReplayRequest = {
		repositoryIdentity: job.repositoryIdentity,
		conditions: job.conditions,
		workingSetPaths: [],
		rendering: { compressionMode: "compact" },
	};
	const prepared = prepareAttempt(store, attemptId, baseline, request, options.unknownTask);
	if (prepared?.session !== job.session) return null;
	const pack = prepared.evaluate(attemptId, request);
	if (!isDeepStrictEqual(job, runner.current(store, attemptId))) return null;
	return prepared.currentTime() ? pack : null;
}

/**
 * Offline simulation of an owner supplying the repository and conditions for one attempt.
 * The token prevents reuse. It proves neither an owner decision nor an observed checkout.
 * Use evaluateOfflineTask for independently observed task and checkout evidence.
 */
export function previewAttemptScope(
	store: PackDeliveryStore,
	attemptId: string,
	baseline: PackArtifacts,
	request: LearningShadowReplayRequest,
) {
	if (!correctionDimensions(request.conditions)) return null;
	const prepared = prepareAttempt(store, attemptId, baseline, request);
	if (!prepared) return null;
	const { attemptId: id, session, repository, conditions, evaluate } = prepared;
	const token = randomUUID();
	let consumed = false;
	return {
		attemptId: id,
		session,
		repository,
		conditions,
		token,
		confirmAndEvaluate(
			confirmation: string,
			currentAttempt: string,
			current: LearningShadowReplayRequest,
		) {
			if (consumed || store.db.inTransaction || confirmation !== token) return null;
			consumed = true;
			return evaluate(currentAttempt, current);
		},
	};
}
