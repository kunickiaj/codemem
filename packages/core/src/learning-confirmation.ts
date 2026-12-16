import { isDeepStrictEqual } from "node:util";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningProvenance } from "./learning-claim-store.js";
import type { LearningConfirmationInput } from "./learning-confirmation-store.js";
import type { LearningShadowAuthority } from "./learning-shadow-replay.js";
import type { LearningShadowOptions } from "./learning-shadow-worker.js";
import type { LearningEventLink } from "./learning-signals.js";
import type { PackDeliveryGuard, PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

/** Invoke only for a new explicit local viewer act, never for a review action or a copy. */
export function recordLearningConfirmation(
	store: PackDeliveryStore,
	request: LearningConfirmationInput,
	previewToken: string,
) {
	return beginLearningAccess(store, request.repositoryIdentity).confirmPassage(
		request,
		previewToken,
	);
}

/** Prepare the exact act for display. The eventual confirmation must return this token. */
export function previewLearningConfirmation(
	store: PackDeliveryStore,
	request: LearningConfirmationInput,
) {
	return beginLearningAccess(store, request.repositoryIdentity).previewConfirmation(request);
}

function sameAct(
	link: LearningEventLink,
	act: Pick<LearningProvenance, "eventId" | "rootInteractionId" | "span">,
) {
	return (
		link.eventId === act.eventId &&
		link.rootInteractionId === act.rootInteractionId &&
		isDeepStrictEqual(link.span, act.span)
	);
}

export function learningConfirmationAdapter(
	store: PackDeliveryStore,
	repositoryIdentity: string,
	ownerGuard?: PackDeliveryGuard,
) {
	const access = beginLearningAccess(store, repositoryIdentity, ownerGuard);
	const worker: Required<Pick<LearningShadowOptions, "trustedLinks" | "trustedApplicability">> = {
		trustedLinks(revision) {
			const receipt = access.readConfirmation(revision);
			return receipt ? [receipt.link] : [];
		},
		trustedApplicability(act) {
			const receipt = access.readConfirmation(act.span);
			if (receipt && sameAct(receipt.link, act)) return receipt.applicability;
		},
	};
	const replay: LearningShadowAuthority = {
		claim(source, revisionId) {
			const receipt = access.readConfirmation(source.span);
			if (!receipt || receipt.link.kind !== source.origin || !sameAct(receipt.link, source))
				return null;
			const revision = access.useShadowReads((read) => read.revision(revisionId, 32));
			if (
				!revision ||
				!isDeepStrictEqual(revision.source, source) ||
				!revision.applicability.some((scope) => isDeepStrictEqual(scope, receipt.applicability))
			)
				return null;
			return { incidentKey: receipt.link.rootInteractionId, original: receipt.link };
		},
		link: () => null,
		separable: () => false,
	};
	return { worker, replay };
}
