import { createHash, createHmac, randomUUID } from "node:crypto";
import { beginLearningAccess } from "./learning-access.js";
import { recallStatements } from "./learning-comparison-verification.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Db = PackDeliveryStore["db"];
type Read = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Turn = { location: string; sessionId: string; messageId: string };
type Attempt = Turn & { attemptId: string; requestId: string };
type Source = { id: number; rev: number };
type Claim = {
	selected: Source;
	replacement?: Source;
	field: "title" | "body_text" | "narrative" | "checkout_statement";
	statementDigest?: string;
	start: number;
	end: number;
};
type SuppliedClaim = Claim & { excerpt: string };
type Rating = "useful" | "irrelevant" | "wrong" | "outdated" | "incorrect_replacement" | "missing";
type Change = {
	target: string;
	version: number;
	action: Rating | "undo" | "skip";
	correction?: string;
};
type Stored = {
	target: string;
	claim_json: string | null;
	version: number;
	rating: Rating | null;
	correction: string | null;
};
type AttemptRow = { attempt_id: string; request_id: string };
const MAX_ATTEMPTS_PER_TURN = 20;
export const MAX_TURN_CLAIMS = 100;

function preference(db: Db, owner: string) {
	const row = db
		.prepare<[], { enabled: number; version: number }>(
			"SELECT enabled,version FROM local_training_preference WHERE id=1",
		)
		.get();
	if (!row || !Number.isSafeInteger(row.version)) throw new Error("training_unavailable");
	const binding = createHmac("sha256", owner).update(`training:${row.version}`).digest("hex");
	return { enabled: row.enabled === 1, version: row.version, binding };
}

function turnKey(owner: string, { location, sessionId, messageId }: Turn) {
	const fields = [location, sessionId, messageId];
	if (!fields.every((s) => typeof s === "string" && s && s === s.trim() && !s.includes("\0")))
		return null;
	return createHmac("sha256", owner).update(JSON.stringify(fields)).digest("hex");
}

function selection(db: Db, sessionId: string, attempt: AttemptRow) {
	const result = db
		.prepare<
			[string, string, string],
			{ retrieval_status: string; delivery_status: string; selected_count: number }
		>(
			`SELECT retrieval_status,delivery_status,selected_count FROM retrieval_attempts
		WHERE attempt_id=? AND request_id=? AND source_session_id=? AND source='opencode'
		AND trigger='automatic' AND surface='prompt_pack' AND experiment_id IS NULL
		AND retrieval_status IN ('succeeded','no_results')`,
		)
		.get(attempt.attempt_id, attempt.request_id, sessionId);
	if (!result || result.selected_count > 50) return null;
	const rows = db
		.prepare<[string], { id: number; rev: number; key: string; handoff_status: string }>(
			`SELECT memory_id AS id,memory_rev AS rev,memory_import_key AS key,handoff_status
		FROM retrieval_exposures WHERE attempt_id=? AND disposition='selected' LIMIT 51`,
		)
		.all(attempt.attempt_id);
	if (rows.length !== result.selected_count) return null;
	const supplied =
		result.retrieval_status === "succeeded" &&
		result.delivery_status === "handed_off" &&
		rows.every((r) => r.handoff_status === "handed_off");
	return { rows, supplied };
}

function checkoutExcerpt(read: Read, claim: Claim) {
	const { replacement: source, start, end } = claim;
	if (!source) return null;
	const memory = read.memory(source.id);
	const earlier = read.memory(claim.selected.id);
	if (!memory || memory.rev !== source.rev || earlier?.rev !== claim.selected.rev) return null;
	const statement = recallStatements(earlier, memory)?.after;
	if (!statement || start !== 0 || end !== statement.length) return null;
	return createHash("sha256").update(statement).digest("hex") === claim.statementDigest
		? statement
		: null;
}

function excerpt(read: Read, claim: Claim) {
	const { field, start, end } = claim;
	if (field === "checkout_statement") return checkoutExcerpt(read, claim);
	const source = claim.replacement ?? claim.selected;
	const memory = read.memory(source.id);
	if (!memory || memory.rev !== source.rev || !["title", "body_text", "narrative"].includes(field))
		return null;
	const text = memory[field];
	if (
		!text ||
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		end <= start ||
		end > text.length
	)
		return null;
	// Only whole fields or complete lines. A truncated prefix can still be a
	// literal substring while reversing the meaning of the full statement.
	if (start && text[start - 1] !== "\n") return null;
	if (end < text.length && text[end] !== "\n") return null;
	return text.slice(start, end);
}

function selectedStamps(read: Read, rows: NonNullable<ReturnType<typeof selection>>["rows"]) {
	const stamps = new Map<number, string>();
	for (const { id, rev, key } of rows) {
		if (!Number.isSafeInteger(id)) return null;
		const memory = read.memory(id);
		if (!memory || memory.rev !== rev || memory.import_key !== key) return null;
		const stamp = read.comparisonStamp(id);
		if (!stamp) return null;
		stamps.set(id, stamp);
	}
	return stamps;
}

function stampSources(
	read: Read,
	selected: NonNullable<ReturnType<typeof selection>>,
	claims: SuppliedClaim[],
) {
	const stamps = selectedStamps(read, selected.rows);
	if (!stamps) return null;
	for (const claim of claims) {
		const { selected: original, replacement } = claim;
		if (
			!selected.supplied ||
			!selected.rows.some((r) => r.id === original.id && r.rev === original.rev)
		)
			return null;
		if (!claim.excerpt?.trim() || excerpt(read, claim) !== claim.excerpt) return null;
		if (!replacement) continue;
		if (replacement.id === original.id) return null;
		const stamp = read.comparisonStamp(replacement.id);
		if (!stamp) return null;
		stamps.set(replacement.id, stamp);
	}
	return stamps;
}

// Persist only source coordinates. The caller is the trusted final context renderer,
// never the rating client. Its output is not evidence of provider acceptance.
function record(
	db: Db,
	read: Read,
	attempt: Attempt,
	key: string,
	generation: number,
	claims: SuppliedClaim[],
) {
	const { attemptId, requestId, sessionId } = attempt;
	if (claims.length > MAX_TURN_CLAIMS || preference(db, read.ownerStamp).version !== generation)
		return false;
	// Preserve earlier ratings when a host repeatedly retries the same message.
	const full = db
		.prepare(`SELECT 1 FROM local_training_attempts
		WHERE turn_key=? AND generation=? LIMIT 1 OFFSET ?`)
		.get(key, generation, MAX_ATTEMPTS_PER_TURN - 1);
	if (full) return false;
	const selected = selection(db, sessionId, { attempt_id: attemptId, request_id: requestId });
	if (!selected) return false;
	const stamps = stampSources(read, selected, claims);
	if (!stamps) return false;
	const inserted = db
		.prepare(`INSERT INTO local_training_attempts VALUES(?,?,?,?)
		ON CONFLICT(attempt_id) DO NOTHING`)
		.run(attemptId, key, requestId, generation);
	if (!inserted.changes) return false;
	const addSource = db.prepare("INSERT INTO local_training_sources VALUES(?,?,?)");
	for (const [id, stamp] of stamps) addSource.run(attemptId, id, stamp);
	const add = db.prepare(
		"INSERT INTO local_training_feedback(target,attempt_id,claim_json) VALUES(?,?,?)",
	);
	add.run(randomUUID(), attemptId, null);
	const targets = new Set<string>();
	for (const { selected, replacement, field, start, end, statementDigest } of claims) {
		const original = { id: selected.id, rev: selected.rev };
		const successor = replacement && { id: replacement.id, rev: replacement.rev };
		targets.add(
			JSON.stringify({
				selected: original,
				replacement: successor,
				field,
				start,
				end,
				statementDigest: field === "checkout_statement" ? statementDigest : undefined,
			}),
		);
	}
	for (const target of targets) add.run(randomUUID(), attemptId, target);
	return true;
}

function currentTargets(db: Db, read: Read, turn: Turn) {
	const key = turnKey(read.ownerStamp, turn);
	const pref = preference(db, read.ownerStamp);
	if (!key || !pref.enabled) return [];
	const attempts = db
		.prepare<[string, number, number], AttemptRow>(
			"SELECT attempt_id,request_id FROM local_training_attempts WHERE turn_key=? AND generation=? LIMIT ?",
		)
		.all(key, pref.version, MAX_ATTEMPTS_PER_TURN);
	const sources = db.prepare<[string], { memory_id: number; stamp: string }>(
		"SELECT memory_id,stamp FROM local_training_sources WHERE attempt_id=?",
	);
	const feedback = db.prepare<[string], Stored>(
		"SELECT target,claim_json,version,rating,correction FROM local_training_feedback WHERE attempt_id=?",
	);
	return attempts.flatMap((attempt) => {
		const selected = selection(db, turn.sessionId, attempt);
		if (!selected) return [];
		const attemptId = attempt.attempt_id;
		const stamps = sources.all(attemptId);
		const current = selectedStamps(read, selected.rows);
		if (
			!current ||
			stamps.some(
				(s) => (current.get(s.memory_id) ?? read.comparisonStamp(s.memory_id)) !== s.stamp,
			)
		)
			return [];
		if (selected.rows.some((r) => !stamps.some((s) => s.memory_id === r.id))) return [];
		return feedback.all(attemptId).flatMap(({ claim_json, ...state }) => {
			const claim: Claim | null = claim_json ? JSON.parse(claim_json) : null;
			const text = claim && excerpt(read, claim);
			if (
				claim &&
				(!selected.supplied ||
					!text ||
					!selected.rows.some((r) => r.id === claim.selected.id && r.rev === claim.selected.rev))
			)
				return [];
			return [{ ...state, attemptId, claim, excerpt: text }];
		});
	});
}

function validRating(claim: Claim | null, { action, correction }: Change) {
	if (
		correction !== undefined &&
		(typeof correction !== "string" ||
			!correction.trim() ||
			correction.length > 2000 ||
			correction.includes("\0"))
	)
		return false;
	if (!claim) return action === "missing";
	if (action === "incorrect_replacement") return !!claim.replacement;
	return ["useful", "irrelevant", "wrong", "outdated"].includes(action);
}

function rate(db: Db, targets: ReturnType<typeof currentTargets>, change: Change) {
	const target = targets.find((t) => t.target === change.target);
	if (!target || target.version !== change.version) return false;
	const { action, correction } = change;
	if (action === "skip") return correction === undefined;
	if (action === "undo") {
		if (!target.rating || correction !== undefined) return false;
	} else if (!validRating(target.claim, change)) return false;
	if (action === target.rating && (correction ?? null) === target.correction) return true;
	return (
		db
			.prepare(`UPDATE local_training_feedback SET rating=?,correction=?,version=version+1
		WHERE target=? AND version=?`)
			.run(action === "undo" ? null : action, correction ?? null, target.target, target.version)
			.changes === 1
	);
}

/** Internal owner-side operations. Bind the host turn before the ledger attempt exists. */
export function beginTurnFeedback(store: PackDeliveryStore, repository: string) {
	const { db } = store;
	const access = beginLearningAccess(store, repository);
	return {
		preferences(change?: { binding: string; enabled: boolean }) {
			return access.useShadowReads(({ ownerStamp }) => {
				const pref = preference(db, ownerStamp);
				if (!change) return pref;
				if (change.binding !== pref.binding || typeof change.enabled !== "boolean") return null;
				if (change.enabled !== pref.enabled)
					db.prepare(
						"UPDATE local_training_preference SET enabled=?,version=version+1 WHERE id=1",
					).run(Number(change.enabled));
				return preference(db, ownerStamp);
			});
		},
		prepare(input: Attempt, expectedBinding?: string) {
			const attempt = { ...input };
			return access.useShadowReads((read) => {
				const key = turnKey(read.ownerStamp, attempt);
				const pref = preference(db, read.ownerStamp);
				if (expectedBinding !== undefined && expectedBinding !== pref.binding) return null;
				if (!key || !pref.enabled || !attempt.attemptId?.trim() || !attempt.requestId?.trim())
					return null;
				if (
					db.prepare("SELECT 1 FROM retrieval_attempts WHERE attempt_id=?").get(attempt.attemptId)
				)
					return null;
				// A retry can reach the renderer before its ledger row exists. Allow
				// completion later, but never reuse a completed handle after retention.
				let completed = false;
				return (claims: SuppliedClaim[]) => {
					if (completed) return false;
					completed = access.useShadowReads((current) =>
						record(db, current, attempt, key, pref.version, claims),
					);
					return completed;
				};
			});
		},
		list(turn: Turn) {
			return access.useShadowReads((read) => currentTargets(db, read, turn));
		},
		rate(turn: Turn, change: Change) {
			return access.useShadowReads((read) => rate(db, currentTargets(db, read, turn), change));
		},
	};
}
