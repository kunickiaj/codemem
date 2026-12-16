import type { LearningApplicability } from "./learning-claim-store.js";

const DIMENSIONS = ["taskKey", "branch", "tool", "toolVersion", "environment"] as const;
export const MAX_ACTIVE_NARROWINGS = DIMENSIONS.length;
type Dimension = (typeof DIMENSIONS)[number];
export type LearningReviewScope = Partial<Record<Dimension, string>>;
export type LearningReviewAction =
	| { action: "approve" | "dismiss" | "undo" }
	| { action: "snooze"; snoozeUntilMs: number }
	| { action: "correct"; correction: string }
	| { action: "narrow"; scope: LearningReviewScope };

/** Matches the local viewer's decide operation. */
export interface LearningReviewDecisionInput {
	displayRevision: string;
	expectedVersion: number;
	requestToken: string;
	decision: LearningReviewAction;
}

export function reviewLabel(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value === value.trim() &&
		!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
	);
}

export function normalizeReviewScope(value: unknown): LearningReviewScope | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const fields = Object.keys(value);
	if (!fields.length || fields.some((key) => !DIMENSIONS.includes(key as Dimension))) return null;
	const scope: LearningReviewScope = {};
	for (const key of DIMENSIONS) {
		if (!Object.hasOwn(value, key)) continue;
		const label = (value as Record<string, unknown>)[key];
		if (!reviewLabel(label)) return null;
		scope[key] = label;
	}
	return scope;
}

function invalid(): never {
	throw new Error("learning_review_invalid_decision");
}

function normalizeAction(decision: LearningReviewAction): LearningReviewAction {
	const fields = Object.keys(decision).length;
	switch (decision.action) {
		case "approve":
		case "dismiss":
		case "undo":
			if (fields === 1) return { action: decision.action };
			break;
		case "correct":
			if (fields === 2 && reviewLabel(decision.correction))
				return { action: "correct", correction: decision.correction };
			break;
		case "snooze":
			if (
				fields === 2 &&
				Number.isSafeInteger(decision.snoozeUntilMs) &&
				decision.snoozeUntilMs > 0
			)
				return { action: "snooze", snoozeUntilMs: decision.snoozeUntilMs };
			break;
		case "narrow": {
			const scope = normalizeReviewScope(decision.scope);
			if (fields === 2 && scope) return { action: "narrow", scope };
		}
	}
	return invalid();
}

export const REVIEW_HANDLE = /^[a-f0-9]{64}$/;

export function normalizeReviewDecision(
	input: LearningReviewDecisionInput,
): LearningReviewDecisionInput {
	const { displayRevision, expectedVersion, requestToken, decision } = input;
	if (
		typeof displayRevision !== "string" ||
		!REVIEW_HANDLE.test(displayRevision) ||
		typeof requestToken !== "string" ||
		!REVIEW_HANDLE.test(requestToken) ||
		!Number.isSafeInteger(expectedVersion) ||
		expectedVersion < 0 ||
		!decision ||
		typeof decision !== "object"
	)
		return invalid();
	return { displayRevision, expectedVersion, requestToken, decision: normalizeAction(decision) };
}

type Conditions = Partial<Pick<LearningApplicability, Dimension>>;

function intersect(inputs: readonly Conditions[]): LearningReviewScope | null {
	const effective: LearningReviewScope = {};
	for (const input of inputs) {
		for (const key of DIMENSIONS) {
			const value = input[key];
			if (value == null) continue;
			if (effective[key] !== undefined && effective[key] !== value) return null;
			effective[key] = value;
		}
	}
	return effective;
}

/** A patch preserves prior restrictions and must remove at least one possible context. */
export function narrowReviewScope(
	claims: readonly Conditions[],
	previous: LearningReviewScope | null,
	requested: LearningReviewScope,
): LearningReviewScope | null {
	const current = intersect([...claims, previous ?? {}]);
	if (
		!current ||
		!DIMENSIONS.some((key) => requested[key] !== undefined && current[key] === undefined)
	)
		return null;
	const narrowed = intersect([current, requested]);
	if (!narrowed || (narrowed.toolVersion && !narrowed.tool)) return null;
	return { ...previous, ...requested };
}
