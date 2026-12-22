import { beginLearningAccess } from "./learning-access.js";
import {
	type ComparisonRating,
	rateComparison,
	recentComparisons,
} from "./learning-comparison-display.js";
import type { CorrectionScope, PassageCorrection } from "./learning-correction-store.js";
import { beginLearningDelivery, type LearningPreferenceOperation } from "./learning-delivery.js";
import { type ReplacementOperation, reviewReplacement } from "./learning-replacement.js";
import type { LearningReviewDecisionInput } from "./learning-review-actions.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import {
	beginLearningReview,
	previewAmendment,
	reviewApprovalToken,
} from "./learning-review-repository.js";
import { reviewSource, type SourceOperation } from "./learning-source-review.js";
import { reviewStanding, type StandingOperation } from "./learning-standing-intent.js";
import type { TrainingOperation, TurnHost } from "./learning-turn-host.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { tableExists } from "./schema-lookups.js";

type PassageOperation = {
	kind: "previewPassage" | "confirmPassage";
	memoryId: number;
	conditions: CorrectionScope;
	change: ({ action: "suppress"; remove: string } | { action: "undo" }) & { position?: "trailing" };
	memoryRev?: number;
	previewToken?: string;
};

type Operation =
	| ComparisonRating
	| StandingOperation
	| ReplacementOperation
	| SourceOperation
	| PassageOperation
	| { kind: "list"; after?: string }
	| { kind: "detail"; displayRevision: string }
	| { kind: "preview"; displayRevision: string; expectedVersion: number }
	| ({ kind: "decide"; approvalToken?: string } & LearningReviewDecisionInput);

type Review = ReturnType<typeof beginLearningReview>;
const PAGE_SIZE = 20;

function summary(store: PackDeliveryStore, repository: string, review: Review, revision: string) {
	const state = review.getState(revision);
	if (!state) return null;
	const detail = readLearningReviewDetail(store, repository, revision);
	if (!detail) return null;
	const primary = detail.claims.find((claim) => claim.role === "supports") ?? detail.claims[0];
	if (!primary) return null;
	const { displayRevision, channel, status, version } = state;
	return {
		expires: Math.min(
			...detail.claims.map(({ scope }) =>
				scope?.validUntil ? Date.parse(scope.validUntil) : Infinity,
			),
		),
		item: {
			displayRevision,
			channel,
			status,
			version,
			title: (state.correction ?? primary.source.excerpt).slice(0, 200),
			hasConflict: detail.claims.some(
				(claim) =>
					claim.role === "opposes" || claim.evidence.some((item) => item.role === "opposes"),
			),
		},
	};
}

type Summary = NonNullable<ReturnType<typeof summary>>;

function finishPage(page: Summary[]) {
	// The database snapshot freezes source changes, but not applicability deadlines.
	const now = Date.now();
	if (page.some(({ expires }) => !(now < expires))) return null;
	const items = page.slice(0, PAGE_SIZE).map(({ item }) => item);
	return { items, next: page.length > PAGE_SIZE ? items.at(-1)?.displayRevision : null };
}

function candidateQuery(
	store: PackDeliveryStore,
	{ foreign, seek }: { foreign: boolean; seek: boolean },
) {
	// This is only an exclusion filter. It never grants access or replaces summary's rechecks.
	const foreignSource = foreign
		? `OR EXISTS (
		SELECT 1 FROM memory_foreign_revisions WHERE entity_id = claim.memory_import_key
		UNION ALL
		SELECT 1 FROM learning_claim_evidence evidence
			JOIN memory_foreign_revisions foreign_revision ON foreign_revision.entity_id = evidence.memory_import_key
		WHERE evidence.revision_id = dep.claim_revision_id
	)`
		: "";
	return store.db.prepare<
		{ owner: string; after: string | null; at: string; repository: string },
		{ displayRevision: string }
	>(
		`SELECT p.display_revision AS displayRevision FROM project_learning_review_proposals p
		WHERE p.owner_stamp = @owner AND p.is_current = 1
		${seek ? `AND p.rowid < (SELECT rowid FROM project_learning_review_proposals WHERE display_revision = @after)` : ""}
		AND NOT EXISTS (
			SELECT 1 FROM project_learning_review_dependencies dep
			LEFT JOIN learning_claim_revisions claim ON claim.revision_id = dep.claim_revision_id
			LEFT JOIN learning_claim_applicability scope
				ON scope.revision_id = dep.claim_revision_id AND scope.version = dep.applicability_version
			WHERE dep.display_revision = p.display_revision AND (
				claim.revision_id IS NULL
				OR NOT EXISTS (
					SELECT 1 FROM learning_source_refs ref
					JOIN memory_items m ON m.id = ref.memory_id
					WHERE ref.revision_id = dep.claim_revision_id AND ref.owner_stamp = @owner
						AND m.import_key = claim.memory_import_key AND m.rev = claim.memory_rev
						AND m.active = 1 AND m.deleted_at IS NULL
				)
				OR (dep.applicability_version IS NULL AND p.channel <> 'shadow')
				OR (dep.applicability_version IS NOT NULL AND (
					scope.version IS NULL OR scope.valid_until <= @at OR scope.project_key <> @repository
				))
				${foreignSource}
			)
		)
		ORDER BY p.rowid DESC LIMIT ${PAGE_SIZE + 1}`,
	);
}

function* candidateRevisions(
	store: PackDeliveryStore,
	repository: string,
	owner: string,
	after?: string,
) {
	// Scope timestamps are canonical UTC text with millisecond precision. Keep date and
	// rowid comparisons exact, and let later checks handle expiry during the scan.
	const at = new Date().toISOString();
	const foreign = tableExists(store.db, "memory_foreign_revisions");
	let nextPage: ReturnType<typeof candidateQuery> | undefined;
	let cursor = after ?? null;
	for (;;) {
		const seek = cursor !== null;
		if (seek) nextPage ??= candidateQuery(store, { foreign, seek });
		const query = nextPage ?? candidateQuery(store, { foreign, seek });
		const candidates = query.all({ owner, after: cursor, at, repository });
		for (const { displayRevision } of candidates) {
			cursor = displayRevision;
			yield displayRevision;
		}
		if (candidates.length < PAGE_SIZE + 1) return;
	}
}

function listReviews(
	store: PackDeliveryStore,
	repository: string,
	review: Review,
	read: Parameters<typeof recentComparisons>[2],
	after?: string,
) {
	if (after !== undefined && !review.getState(after)) return null;
	const comparisons = after ? undefined : recentComparisons(store, repository, read);
	const items = [];
	// A hidden proposal must not affect the returned count or produce a continuation token.
	for (const revision of candidateRevisions(store, repository, read.ownerStamp, after)) {
		const item = summary(store, repository, review, revision);
		if (!item) continue;
		items.push(item);
		if (items.length > PAGE_SIZE) break;
	}
	const page = finishPage(items);
	return page && comparisons ? { ...page, comparisons } : page;
}

function hasLearningActivity(store: PackDeliveryStore, repository: string) {
	return beginLearningAccess(store, repository).useShadowReads((read) => {
		if (recentComparisons(store, repository, read)) return true;
		const review = beginLearningReview(store, repository);
		for (const revision of candidateRevisions(store, repository, read.ownerStamp)) {
			const entry = summary(store, repository, review, revision);
			if (entry && Date.now() < entry.expires) return true;
		}
		return false;
	});
}

// Textareas collapse CRLF and CR to LF. Count the original code units so
// both confirmation and undo sign the stored split, including its line endings.
function storedSplit(body: string, input: string, position?: "trailing") {
	const normalized = body.replace(/\r\n?/g, "\n");
	const selected = input.replace(/\r\n?/g, "\n");
	const trailing = position === "trailing";
	const boundary = trailing ? normalized.length - selected.length - 1 : selected.length;
	if (normalized[boundary] !== " ") return null;
	if ((trailing ? normalized.slice(boundary + 1) : normalized.slice(0, boundary)) !== selected)
		return null;
	let end = 0;
	for (let index = 0; index < boundary; index++) {
		end += body.startsWith("\r\n", end) ? 2 : 1;
	}
	const first = body.slice(0, end);
	const second = body.slice(end + 1);
	if (!first.trim() || !second.trim()) return null;
	return trailing ? { remove: second, retain: first } : { remove: first, retain: second };
}

function passageRequest(
	access: ReturnType<typeof beginLearningAccess>,
	operation: PassageOperation,
) {
	const { memoryId, conditions, change } = operation;
	return access.useShadowReads((read): PassageCorrection | null => {
		const row = read.memory(memoryId);
		if (!row || row.tracked || row.narrative || row.facts || row.body_text.length > 16384)
			return null;
		const { body_text: body, rev: memoryRev } = row;
		const { position, action } = change;
		const base = { memoryId, memoryRev, conditions, action, position };
		if (change.action === "undo") {
			const active = read.correctedBody(memoryId, conditions, position ?? "opening");
			if (!active) return null;
			const remove =
				position === "trailing" ? body.slice(active.length + 1) : body.slice(0, -active.length - 1);
			return { ...base, remove, retain: active };
		}
		if (read.correctedBody(memoryId, conditions)) return null;
		const split = storedSplit(body, change.remove, position);
		return split && { ...base, ...split };
	});
}

function reviewPassage(store: PackDeliveryStore, repository: string, operation: PassageOperation) {
	try {
		const access = beginLearningAccess(store, repository);
		const request = passageRequest(access, operation);
		if (!request) return null;
		if (operation.kind === "previewPassage") return access.previewPassageCorrection(request);
		if (!operation.previewToken || request.memoryRev !== operation.memoryRev) return null;
		access.confirmPassageCorrection(request, operation.previewToken);
		return { action: request.action, memoryId: request.memoryId, memoryRev: request.memoryRev };
	} catch (error) {
		if (
			error instanceof Error &&
			["learning_sources_unavailable", "learning_correction_unavailable"].includes(error.message)
		)
			return null;
		throw error;
	}
}

type ActivityOperation = { kind: "projectActivity"; repositories: string[] };

function accountReview(
	store: PackDeliveryStore,
	op: ActivityOperation | LearningPreferenceOperation | TrainingOperation,
	turnHost?: TurnHost,
) {
	switch (op.kind) {
		case "projectActivity":
			return {
				active: [...new Set(op.repositories)].filter((repo) => hasLearningActivity(store, repo)),
			};
		case "trainingPreferences":
		case "trainingHistory":
		case "undoTraining":
		case "eraseTraining":
		case "eraseAllTraining":
		case "setTraining":
		case "listTurn":
		case "rateTurn":
			return turnHost?.review(store, op) ?? null;
		default:
			return beginLearningDelivery(store).preferences(op);
	}
}

/** Local viewer only. No caller-supplied owner, source proof, storage path or file operation. */
export function reviewLearning(
	store: PackDeliveryStore,
	request:
		| { repositoryIdentity: string; operation: Operation }
		| { operation: ActivityOperation | LearningPreferenceOperation | TrainingOperation },
	turnHost?: TurnHost,
) {
	if (store.db.inTransaction || !store.hasCurrentIdentity()) return null;
	if (!("repositoryIdentity" in request)) {
		return accountReview(store, request.operation, turnHost);
	}
	const { repositoryIdentity, operation } = request;
	if (
		operation.kind === "listStanding" ||
		operation.kind === "previewStanding" ||
		operation.kind === "confirmStanding"
	)
		return reviewStanding(store, repositoryIdentity, operation);
	if ("sourceKind" in operation) return reviewSource(store, repositoryIdentity, operation);
	if ("replacement" in operation) return reviewReplacement(store, repositoryIdentity, operation);
	if ("change" in operation) return reviewPassage(store, repositoryIdentity, operation);
	if (operation.kind === "rateComparison")
		return beginLearningAccess(store, repositoryIdentity).useShadowReads((read) =>
			rateComparison(store, repositoryIdentity, read, operation),
		);
	const review = beginLearningReview(store, repositoryIdentity);
	if (operation.kind === "decide") return review.recordDecision(operation, operation);
	return beginLearningAccess(store, repositoryIdentity).useShadowReads((read) => {
		if (operation.kind === "list")
			return listReviews(store, repositoryIdentity, review, read, operation.after);
		const revision =
			operation.kind === "preview"
				? previewAmendment(
						store.db,
						read,
						repositoryIdentity,
						operation.displayRevision,
						operation.expectedVersion,
					)
				: operation.displayRevision;
		if (!revision) return null;
		const detail = readLearningReviewDetail(store, repositoryIdentity, revision);
		const state = review.getState(revision);
		if (!detail || !state) {
			if (operation.kind === "preview") throw new Error("learning_review_preview_unavailable");
			return null;
		}
		const approvalToken =
			state.channel === "review" && !state.approvalNeedsRefresh
				? reviewApprovalToken(read.ownerStamp, revision, state.version)
				: null;
		return { ...detail, state, approvalToken };
	});
}
