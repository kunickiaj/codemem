import {
	type LearningAttributionCase,
	measureLearningAttribution,
} from "./learning-attribution.js";

type Target = Omit<LearningAttributionCase, "followUp"> & {
	claimId: string;
	// Independent receipt for the rendered claim. Retrieval completion alone
	// cannot show when (or whether) this claim reached the host.
	handedOffAt: string | null;
};

type Link = {
	attemptId: string;
	promptEventId: string;
	claimId: string;
	memoryImportKey: string;
	memoryRev: number;
};
type Correction = Link & { eventId: string; at: string };

type Window = {
	project: string;
	sourceSessionId: string;
	claimId: string;
	cutoff: string;
	targets: readonly Target[];
	review: {
		through: string;
		links: readonly Link[];
		corrections: readonly Correction[];
	} | null;
};

function confirmedHandoff(target: Target, window: Window) {
	const { attempt, handedOffAt, observation } = target;
	if (!attempt || !handedOffAt || typeof observation === "string") return false;
	if (
		attempt.project !== window.project ||
		attempt.sourceSessionId !== window.sourceSessionId ||
		attempt.source !== "opencode" ||
		attempt.surface !== "prompt_pack" ||
		attempt.trigger !== "automatic" ||
		attempt.retrievalStatus !== "succeeded" ||
		target.claimId !== window.claimId
	)
		return false;
	const at = Date.parse(handedOffAt);
	if (!(Date.parse(attempt.completedAt ?? "") <= at && at < Date.parse(window.cutoff)))
		return false;
	const funnel = measureLearningAttribution([{ ...target, followUp: null }], window.cutoff);
	return funnel.handoff.counts.handed_off === 1;
}

function matchesTarget(event: Link, target: Target) {
	const { observation } = target;
	return (
		typeof observation !== "string" &&
		event.attemptId === target.attemptId &&
		event.promptEventId === target.promptEventId &&
		event.claimId === target.claimId &&
		event.memoryImportKey === observation.memoryImportKey &&
		event.memoryRev === observation.memoryRev
	);
}

function linkedCorrection(event: Correction, target: Target, cutoff: number) {
	const at = Date.parse(event.at);
	return matchesTarget(event, target) && at > Date.parse(target.handedOffAt ?? "") && at <= cutoff;
}

function reviewedAttempts(window: Window) {
	const { targets, review } = window;
	if (!review || !targets.length || review.links.length !== targets.length) return;
	const reviewed = new Map(review.links.map((link) => [link.attemptId, link]));
	const attempts = new Map<string, Target>();
	const prompts = new Set<string>();
	for (const target of targets) {
		if (!target.attemptId || attempts.has(target.attemptId) || prompts.has(target.promptEventId))
			return;
		const link = reviewed.get(target.attemptId);
		if (!link || !matchesTarget(link, target) || !confirmedHandoff(target, window)) return;
		attempts.set(target.attemptId, target);
		prompts.add(target.promptEventId);
	}
	return attempts;
}

/** One authorized, frozen task/claim history per arm. The independent reviewer
 * supplies explicit links, never inferred from proximity or prompt number.
 * No identifiers, prompt text or conclusions about model use leave this scorer. */
export function scoreAttemptCorrections(window: Window) {
	const { review } = window;
	const cutoff = Date.parse(window.cutoff);
	const unknown = { corrections: null, repeatedCorrections: null };
	if (!window.project.trim() || !window.sourceSessionId.trim() || !window.claimId.trim())
		return unknown;
	if (!review || !Number.isFinite(cutoff) || Date.parse(review.through) !== cutoff) return unknown;
	const attempts = reviewedAttempts(window);
	if (!attempts) return unknown;
	const events = new Set<string>();
	const instants = new Set<string>();
	for (const event of review.corrections) {
		const target = attempts.get(event.attemptId);
		// An imported copy can have a new event ID or a different UTC offset.
		const instant = `${event.attemptId}:${Date.parse(event.at)}`;
		if (
			!event.eventId.trim() ||
			events.has(event.eventId) ||
			instants.has(instant) ||
			!target ||
			!linkedCorrection(event, target, cutoff)
		)
			return unknown;
		events.add(event.eventId);
		instants.add(instant);
	}
	return { corrections: events.size, repeatedCorrections: Math.max(0, events.size - 1) };
}
