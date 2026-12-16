import {
	type LearningReviewAction,
	type LearningReviewScope,
	MAX_ACTIVE_NARROWINGS,
	narrowReviewScope,
	normalizeReviewScope,
} from "./learning-review-actions.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Status = "pending" | "dismissed" | "snoozed" | "approved" | "corrected" | "narrowed";

export interface LearningReviewState {
	displayRevision: string;
	channel: "review" | "shadow";
	version: number;
	status: Status;
	snoozeUntilMs: number | null;
	correction: string | null;
	/** User restrictions only. Projection must also apply the claims' original conditions. */
	scope: LearningReviewScope | null;
	approvalNeedsRefresh: boolean;
}

export interface ReviewStream {
	owner: string;
	lessonId: string;
	evidenceId: string;
}

export interface StoredDecision {
	displayRevision: string;
	action: LearningReviewAction["action"];
	version: number;
	payloadToken: string;
	snoozeUntilMs: number | null;
	correction: string | null;
	scopeJson: string | null;
}

type Db = PackDeliveryStore["db"];
const TABLE = "project_learning_review_decisions";
const COLUMNS = `display_revision AS displayRevision, action, decision_version AS version,
	payload_token AS payloadToken, snooze_until_ms AS snoozeUntilMs, correction, scope_json AS scopeJson`;

export function findReviewRequest(db: Db, owner: string, requestToken: string) {
	return db
		.prepare<[string, string], Pick<StoredDecision, "version" | "payloadToken">>(
			`SELECT decision_version AS version, payload_token AS payloadToken FROM ${TABLE} WHERE owner_stamp = ? AND request_token = ?`,
		)
		.get(owner, requestToken);
}

export function readReviewHistory(db: Db, stream: ReviewStream) {
	const where = "owner_stamp = @owner AND lesson_id = @lessonId AND evidence_id = @evidenceId";
	const latest = db
		.prepare<ReviewStream, StoredDecision>(
			`SELECT ${COLUMNS} FROM ${TABLE} WHERE ${where} ORDER BY decision_version DESC LIMIT 1`,
		)
		.get(stream);
	const find = db.prepare<
		ReviewStream & { action: string; since: number; limit: number },
		StoredDecision
	>(
		`SELECT ${COLUMNS} FROM ${TABLE} WHERE ${where} AND action = @action AND decision_version > @since
		ORDER BY decision_version DESC LIMIT @limit`,
	);
	const undo = find.get({ ...stream, action: "undo", since: 0, limit: 1 });
	const since = undo?.version ?? 0;
	const correction = find.get({ ...stream, action: "correct", since, limit: 1 });
	// Each strict narrowing fixes at least one previously unconstrained dimension.
	const narrowings = find.all({
		...stream,
		action: "narrow",
		since,
		limit: MAX_ACTIVE_NARROWINGS + 1,
	});
	if (narrowings.length > MAX_ACTIVE_NARROWINGS) return null;
	return { latest, undo, correction, narrowings };
}

export function resetReviewStream(db: Db, stream: ReviewStream, dismissal?: StoredDecision) {
	const where = "owner_stamp = @owner AND lesson_id = @lessonId AND evidence_id = @evidenceId";
	// Prune decisions first so deleting an old proposal cannot purge the retained dismissal.
	db.prepare(`DELETE FROM ${TABLE} WHERE ${where} AND decision_version IS NOT @keep`).run({
		...stream,
		keep: dismissal?.version ?? null,
	});
	db.prepare(
		`DELETE FROM project_learning_review_proposals WHERE ${where} AND display_revision IS NOT @keep`,
	).run({ ...stream, keep: dismissal?.displayRevision ?? null });
	if (dismissal)
		db.prepare(`UPDATE project_learning_review_proposals SET is_current = 0
		WHERE display_revision = ? AND is_current = 1`).run(dismissal.displayRevision);
}

function status(latest: StoredDecision | undefined, display: string, now: number): Status {
	switch (latest?.action) {
		case "dismiss":
			return "dismissed";
		case "snooze":
			return latest.snoozeUntilMs !== null && now < latest.snoozeUntilMs ? "snoozed" : "pending";
		case "approve":
			return latest.displayRevision === display ? "approved" : "pending";
		case "correct":
			return latest.displayRevision === display ? "corrected" : "pending";
		case "narrow":
			return latest.displayRevision === display ? "narrowed" : "pending";
		default:
			return "pending";
	}
}

export function projectReviewState(
	current: Pick<LearningReviewState, "displayRevision" | "channel">,
	{ latest, correction, narrowings }: NonNullable<ReturnType<typeof readReviewHistory>>,
	now: number,
): LearningReviewState | null {
	const approvalNeedsRefresh = [correction, ...narrowings].some(
		(amendment) => amendment?.displayRevision === current.displayRevision,
	);
	const effective = approvalNeedsRefresh && latest?.action === "approve" ? undefined : latest;
	const currentStatus = status(effective, current.displayRevision, now);
	const [narrowing] = narrowings;
	const scope = narrowing?.scopeJson ? normalizeReviewScope(JSON.parse(narrowing.scopeJson)) : null;
	if (narrowing && !scope) return null;
	return {
		...current,
		version: latest?.version ?? 0,
		status: currentStatus,
		snoozeUntilMs: currentStatus === "snoozed" ? (latest?.snoozeUntilMs ?? null) : null,
		correction: correction?.correction ?? null,
		scope,
		approvalNeedsRefresh,
	};
}

export function decisionFields(
	state: LearningReviewState,
	decision: LearningReviewAction,
	claims: Parameters<typeof narrowReviewScope>[0],
	now: number,
) {
	const { action } = decision;
	if ((action === "approve" && state.approvalNeedsRefresh) || (action === "undo" && !state.version))
		return null;
	const snoozeUntilMs = action === "snooze" ? decision.snoozeUntilMs : null;
	if (snoozeUntilMs !== null && snoozeUntilMs <= now) return null;
	const scope = action === "narrow" ? narrowReviewScope(claims, state.scope, decision.scope) : null;
	if (action === "narrow" && !scope) return null;
	return {
		action,
		snoozeUntilMs,
		correction: action === "correct" ? decision.correction : null,
		scopeJson: scope ? JSON.stringify(scope) : null,
	};
}

type DecisionRow = ReviewStream & {
	displayRevision: string;
	version: number;
	requestToken: string;
	payloadToken: string;
	action: LearningReviewAction["action"];
	decidedAtMs: number;
	snoozeUntilMs: number | null;
	correction: string | null;
	scopeJson: string | null;
};

export function insertReviewDecision(db: Db, row: DecisionRow) {
	db.prepare<DecisionRow>(
		`INSERT INTO ${TABLE}
		 (display_revision, owner_stamp, lesson_id, evidence_id, decision_version, request_token, payload_token,
		  action, decided_at_ms, snooze_until_ms, correction, scope_json)
		 VALUES (@displayRevision, @owner, @lessonId, @evidenceId, @version, @requestToken, @payloadToken,
		  @action, @decidedAtMs, @snoozeUntilMs, @correction, @scopeJson)`,
	).run(row);
}
