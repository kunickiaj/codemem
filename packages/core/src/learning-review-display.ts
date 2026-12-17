import { isDeepStrictEqual } from "node:util";
import { beginLearningAccess } from "./learning-access.js";
import {
	beginLearningReview,
	isGeneratedLesson,
	type ReviewClaimDependency,
} from "./learning-review-repository.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Access = ReturnType<typeof beginLearningAccess>;
type Reads = Parameters<Parameters<Access["useShadowReads"]>[0]>[0];

function displayClaim(
	read: Reads,
	dependency: ReviewClaimDependency,
	{ generated }: { generated: boolean },
) {
	const { claimRevisionId, applicabilityVersion, role } = dependency;
	const claim = read.reviewClaim(claimRevisionId, { generatedDisplay: generated });
	if (!claim) return null;
	const scope = claim.applicability.find((item) => item.version === applicabilityVersion);
	if (!scope && applicabilityVersion !== null) return null;
	if (generated && (!scope || !isDeepStrictEqual(scope, claim.confirmedScope))) return null;
	// A nested objection to an opposing claim supports the proposed lesson.
	const evidence = claim.evidence.map(({ stance, ...excerpt }) => ({
		...excerpt,
		role: stance === role ? ("supports" as const) : ("opposes" as const),
	}));
	return {
		role,
		scope: scope ?? null,
		source: claim.primary,
		evidence,
		...(generated && { generatedFromConfirmation: true as const }),
	};
}

/** Rebuild the display from eligible sources in one snapshot. No cached quotes or lineage IDs. */
export function readLearningReviewDetail(
	store: PackDeliveryStore,
	repositoryIdentity: string,
	displayRevision: string,
) {
	const access = beginLearningAccess(store, repositoryIdentity);
	const review = beginLearningReview(store, repositoryIdentity);
	return access.useShadowReads((read) => {
		const proposal = review.getCurrent(displayRevision);
		if (!proposal) return null;
		const claims = [];
		const generated = isGeneratedLesson(read, proposal);
		for (const dependency of proposal.dependencies) {
			const claim = displayClaim(read, dependency, { generated });
			if (!claim) return null;
			claims.push(claim);
		}
		return { displayRevision, channel: proposal.channel, claims };
	});
}
