import { isDeepStrictEqual } from "node:util";
import { beginLearningAccess } from "./learning-access.js";
import { interpretLesson } from "./learning-meaning.js";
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
	{ generated, repository }: { generated: boolean; repository: string },
) {
	const { claimRevisionId, applicabilityVersion, role } = dependency;
	const claim = read.reviewClaim(claimRevisionId, { generatedDisplay: generated });
	if (!claim) return null;
	const scope = claim.applicability.find((item) => item.version === applicabilityVersion);
	if (!scope && applicabilityVersion !== null) return null;
	const confirmed = scope && isDeepStrictEqual(scope, claim.confirmedScope) ? scope : undefined;
	if (generated && !confirmed) return null;
	const { subject } = interpretLesson(claim.primary, {
		field: read.memory(claim.primary.memoryId)?.[claim.primary.field],
		repository,
		confirmedScope: confirmed,
	});
	// A nested objection to an opposing claim supports the proposed lesson.
	const evidence = claim.evidence.map(({ stance, ...excerpt }) => ({
		...excerpt,
		role: stance === role ? ("supports" as const) : ("opposes" as const),
	}));
	return {
		role,
		subject,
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
			const claim = displayClaim(read, dependency, { generated, repository: repositoryIdentity });
			if (!claim) return null;
			claims.push(claim);
		}
		return { displayRevision, channel: proposal.channel, claims };
	});
}
