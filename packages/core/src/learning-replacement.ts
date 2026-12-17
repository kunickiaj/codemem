import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { beginLearningAccess } from "./learning-access.js";
import {
	readLearningClaimRelationships,
	recordLearningClaimRelationship,
	UNEXPIRED_REPLACEMENT_SQL,
} from "./learning-claim-store.js";
import { isConfirmationScopeCurrent } from "./learning-confirmation-store.js";
import { correctionDimensions } from "./learning-correction-store.js";
import { beginLearningReview, isGeneratedLesson } from "./learning-review-repository.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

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
	return { from, to, edge, evidence, keys, previous, sign, proposed };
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

function availablePair(store: PackDeliveryStore, pair: VerifiedPair) {
	const { from, to } = pair;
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

function passage(claim: VerifiedPair["from"]) {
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
			return { action, previewToken, replacement: passage(pair.from), original: passage(pair.to) };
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
