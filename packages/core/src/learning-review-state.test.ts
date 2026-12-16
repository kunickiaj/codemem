import { assert, expect, it } from "vitest";
import { narrowReviewScope, normalizeReviewDecision } from "./learning-review-actions.js";
import {
	decisionFields,
	projectReviewState,
	type StoredDecision,
} from "./learning-review-state.js";

const display = { displayRevision: "a".repeat(64), channel: "review" } as const;
const correction: StoredDecision = {
	displayRevision: display.displayRevision,
	action: "correct",
	version: 1,
	payloadToken: "b".repeat(64),
	correction: "Use the project wrapper",
	scopeJson: null,
	snoozeUntilMs: null,
};

it("requires a fresh display before approving an edited lesson", () => {
	const history = { latest: correction, correction, narrowings: [], undo: undefined };
	const edited = projectReviewState(display, history, 100);
	expect(edited).toMatchObject({ status: "corrected", approvalNeedsRefresh: true });
	assert(edited);
	expect(decisionFields(edited, { action: "approve" }, [], 100)).toBeNull();
	const fresh = projectReviewState({ ...display, displayRevision: "c".repeat(64) }, history, 100);
	expect(fresh).toMatchObject({
		status: "pending",
		correction: correction.correction,
		approvalNeedsRefresh: false,
	});
	assert(fresh);
	expect(decisionFields(fresh, { action: "approve" }, [], 100)?.action).toBe("approve");
});

it("expires a snooze at its deadline without resetting its version", () => {
	const latest: StoredDecision = {
		...correction,
		action: "snooze",
		correction: null,
		snoozeUntilMs: 100,
	};
	const history = { latest, correction: undefined, narrowings: [], undo: undefined };
	expect(projectReviewState(display, history, 99)?.status).toBe("snoozed");
	expect(projectReviewState(display, history, 100)).toMatchObject({
		version: 1,
		status: "pending",
		snoozeUntilMs: null,
	});
});

it("preserves previous restrictions and rejects redundant or conflicting conditions", () => {
	const claims = [{ tool: "builder" }];
	const previous = { branch: "main" };
	expect(narrowReviewScope(claims, previous, { toolVersion: "3" })).toEqual({
		branch: "main",
		toolVersion: "3",
	});
	expect(narrowReviewScope(claims, previous, { tool: "builder" })).toBeNull();
	expect(narrowReviewScope(claims, previous, { branch: "dev", taskKey: "test" })).toBeNull();
	expect(narrowReviewScope([], previous, { toolVersion: "3" })).toBeNull();
});

it.each(["", " first", "one\ntwo", "x".repeat(257)])(
	"rejects invalid correction labels",
	(text) => {
		expect(() =>
			normalizeReviewDecision({
				displayRevision: display.displayRevision,
				expectedVersion: 0,
				requestToken: "d".repeat(64),
				decision: { action: "correct", correction: text },
			}),
		).toThrow("learning_review_invalid_decision");
	},
);
