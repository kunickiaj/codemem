import { beginLearningAccess } from "./learning-access.js";
import type { LearningReviewDecisionInput } from "./learning-review-actions.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import {
	beginLearningReview,
	previewAmendment,
	reviewApprovalToken,
} from "./learning-review-repository.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Operation =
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

function listReviews(
	store: PackDeliveryStore,
	repository: string,
	review: Review,
	owner: string,
	after?: string,
) {
	if (after !== undefined && !review.getState(after)) return null;
	const page = store.db.prepare<[string, string | null], { displayRevision: string }>(
		`SELECT display_revision AS displayRevision FROM project_learning_review_proposals
		WHERE owner_stamp = ? AND is_current = 1 AND rowid < COALESCE((
			SELECT rowid FROM project_learning_review_proposals WHERE display_revision = ?
		), 9223372036854775807) ORDER BY rowid DESC LIMIT 21`,
	);
	const items = [];
	let cursor = after ?? null;
	// A hidden proposal must not affect the returned count or produce a continuation token.
	for (;;) {
		const candidates = page.all(owner, cursor);
		for (const { displayRevision } of candidates) {
			cursor = displayRevision;
			const item = summary(store, repository, review, displayRevision);
			if (!item) continue;
			items.push(item);
			if (items.length > PAGE_SIZE) return finishPage(items);
		}
		if (candidates.length <= PAGE_SIZE) return finishPage(items);
	}
}

/** Local viewer only. No caller-supplied owner, source proof, storage path or file operation. */
export function reviewLearning(
	store: PackDeliveryStore,
	{ repositoryIdentity, operation }: { repositoryIdentity: string; operation: Operation },
) {
	if (store.db.inTransaction || !store.hasCurrentIdentity()) return null;
	const review = beginLearningReview(store, repositoryIdentity);
	if (operation.kind === "decide") return review.recordDecision(operation, operation);
	return beginLearningAccess(store, repositoryIdentity).useShadowReads((read) => {
		if (operation.kind === "list")
			return listReviews(store, repositoryIdentity, review, read.ownerStamp, operation.after);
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
