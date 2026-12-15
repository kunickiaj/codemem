import type { MemoryItem } from "./types.js";

type SignalField = "title" | "narrative" | "body_text";
type Observation = Pick<MemoryItem, SignalField | "import_key" | "rev" | "active" | "deleted_at">;

/** Half-open UTF-16 offsets in one unmodified memory field. */
export interface LearningSpan {
	memoryImportKey: string;
	memoryRev: number;
	field: SignalField;
	start: number;
	end: number;
}

export interface LearningCandidate {
	observation: Readonly<Observation>;
	span: LearningSpan;
	text: string;
	eventId: string | null;
}

type UserEvidence = "correction" | "explicit_request" | "explicit_approval";
type EventEvidence =
	| { actor: "user"; kind: UserEvidence }
	| { actor: "tool"; kind: "observed_result" }
	| { actor: "policy"; kind: "inherited_policy" }
	| { actor: "agent"; kind: "agent_inference" }
	| { actor: "indirect"; kind: "quote" | "summary" | "copy" | "injection" | "echo" };

/**
 * Trusted links supplied separately from observer output. A user link must
 * attest to the act itself, not merely to text inside a user message. Supply
 * the entire verified excerpt for that act, never a caller-selected substring.
 * Approval here is evidence only. It cannot authorize a standing instruction.
 */
export type LearningEventLink = EventEvidence & {
	eventId: string;
	rootInteractionId: string | null;
	span: LearningSpan;
	excerpt: string;
};

export interface LearningSignal {
	span: LearningSpan;
	eventId: string | null;
	rootInteractionId: string | null;
	origin: UserEvidence | "observed_result" | "inherited_policy" | "agent_inference" | "unknown";
}

function validId(id: string | null): id is string {
	return typeof id === "string" && id.length > 0 && id.trim() === id;
}

function matchesObservation({ observation, span, text }: LearningCandidate) {
	if (observation.active !== 1 || observation.deleted_at !== null) return false;
	if (!validId(span.memoryImportKey) || span.memoryImportKey !== observation.import_key)
		return false;
	if (
		!Number.isSafeInteger(span.memoryRev) ||
		span.memoryRev < 0 ||
		span.memoryRev !== observation.rev
	)
		return false;
	if (span.field !== "title" && span.field !== "narrative" && span.field !== "body_text")
		return false;
	const field = observation[span.field];
	if (!field || !text.trim()) return false;
	return (
		Number.isSafeInteger(span.start) &&
		Number.isSafeInteger(span.end) &&
		span.start >= 0 &&
		span.end <= field.length &&
		field.slice(span.start, span.end) === text
	);
}

function sameSpan(left: LearningSpan, right: LearningSpan) {
	return (
		left.memoryImportKey === right.memoryImportKey &&
		left.memoryRev === right.memoryRev &&
		left.field === right.field &&
		left.start === right.start &&
		left.end === right.end
	);
}

function origin(link: LearningEventLink): LearningSignal["origin"] {
	switch (link.kind) {
		case "correction":
		case "explicit_request":
		case "explicit_approval":
			return link.actor === "user" ? link.kind : "unknown";
		case "observed_result":
			return link.actor === "tool" ? link.kind : "unknown";
		case "inherited_policy":
			return link.actor === "policy" ? link.kind : "unknown";
		case "agent_inference":
			return link.actor === "agent" ? link.kind : "unknown";
		default:
			return "unknown";
	}
}

function signal(candidate: LearningCandidate, links: readonly LearningEventLink[]): LearningSignal {
	const { memoryImportKey, memoryRev, field, start, end } = candidate.span;
	const span = { memoryImportKey, memoryRev, field, start, end };
	const unknown: LearningSignal = {
		span,
		eventId: null,
		rootInteractionId: null,
		origin: "unknown",
	};
	if (!validId(candidate.eventId)) return unknown;
	const event = links.filter((link) => link.eventId === candidate.eventId);
	const matches = event.filter((link) => sameSpan(span, link.span));
	const [link] = matches;
	if (!link || link.excerpt !== candidate.text) return unknown;
	// Identical replay is harmless. Conflicting attestations cannot pick a winner.
	if (event.some((other) => other.rootInteractionId !== link.rootInteractionId)) return unknown;
	if (
		matches.some(
			(other) =>
				other.excerpt !== link.excerpt || other.actor !== link.actor || other.kind !== link.kind,
		)
	)
		return unknown;
	return {
		span,
		eventId: link.eventId,
		rootInteractionId: validId(link.rootInteractionId) ? link.rootInteractionId : null,
		origin: origin(link),
	};
}

/**
 * Evaluate one claim at a time from already permitted snapshots in one project.
 * Keep provenance per span, but count only distinct roots of direct acts or
 * observed outcomes. Neither copied policy nor agent inference confirms a claim.
 */
export function extractLearningSignals(
	candidates: readonly LearningCandidate[],
	links: readonly LearningEventLink[],
) {
	const signals: LearningSignal[] = [];
	const independentRoots = new Set<string>();
	for (const candidate of candidates) {
		if (!matchesObservation(candidate)) continue;
		const evidence = signal(candidate, links);
		if (
			signals.some(
				(item) => sameSpan(item.span, evidence.span) && item.eventId === evidence.eventId,
			)
		)
			continue;
		signals.push(evidence);
		if (!evidence.rootInteractionId) continue;
		switch (evidence.origin) {
			case "correction":
			case "explicit_request":
			case "explicit_approval":
			case "observed_result":
				independentRoots.add(evidence.rootInteractionId);
		}
	}
	return { signals, independentRoots: [...independentRoots] };
}
