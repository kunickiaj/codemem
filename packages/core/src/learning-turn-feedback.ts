import { createHash, createHmac, randomUUID } from "node:crypto";
import { beginLearningAccess } from "./learning-access.js";
import { recallStatements } from "./learning-comparison-verification.js";
import { type HistoryOperation, trainingHistory } from "./learning-training-history.js";
import { sampleTrainingTurn, type TrainingMode } from "./learning-training-sample.js";
import { factLines } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import type { MemoryResult } from "./types.js";

type Db = PackDeliveryStore["db"];
type Read = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Turn = { location: string; sessionId: string; messageId: string };
type Attempt = Turn & { attemptId: string; requestId: string };
type Source = { id: number; rev: number };
type Claim = {
	selected: Source;
	uncertainty?: "recent_without_match";
	replacement?: Source;
	replacementStamp?: string;
	field: "title" | "body_text" | "narrative" | "facts" | "checkout_statement";
	statementDigest?: string;
	start: number;
	end: number;
};
type SuppliedClaim = Claim & { excerpt: string };
/** Feedback stamps taken when the context was captured. Erasing a source changes its stamp. */
type CapturedStamps = ReadonlyMap<number, string>;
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
		.prepare<
			[],
			{ enabled: number; version: number; mode_version: number; mode: Exclude<TrainingMode, "off"> }
		>("SELECT enabled,version,mode,mode_version FROM local_training_preference WHERE id=1")
		.get();
	if (!row || !Number.isSafeInteger(row.version)) throw new Error("training_unavailable");
	const binding = createHmac("sha256", owner)
		.update(`training:${row.version}:${row.mode_version}`)
		.digest("hex");
	const mode: TrainingMode = row.enabled === 1 ? row.mode : "off";
	return { enabled: row.enabled === 1, version: row.version, binding, mode };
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
			{ retrieval_status: string; delivery_status: string; selected_count: number; empty: number }
		>(
			`SELECT retrieval_status,delivery_status,selected_count,
		(retrieval_status='no_results' AND selected_count=0 AND candidate_count=0
		 AND persisted_candidate_count=0 AND delivery_status='not_attempted'
		 AND NOT EXISTS (SELECT 1 FROM retrieval_exposures e WHERE e.attempt_id=a.attempt_id)) AS empty
		FROM retrieval_attempts a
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
	return { rows, supplied, empty: result.empty === 1 };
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

function claimText(
	memory: Pick<MemoryResult, "title" | "body_text" | "narrative" | "facts">,
	field: Claim["field"],
) {
	switch (field) {
		case "facts":
			return factLines(memory.facts).join("\n");
		case "title":
		case "body_text":
		case "narrative":
			return memory[field];
		default:
			return null;
	}
}

function excerpt(read: Read, claim: Claim) {
	const { field, start, end } = claim;
	if (field === "checkout_statement") return checkoutExcerpt(read, claim);
	const source = claim.replacement ?? claim.selected;
	const memory = claim.replacement ? read.memory(source.id) : read.feedbackMemory(source.id);
	if (!memory || memory.rev !== source.rev) return null;
	const text = claimText(memory, field);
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
		if (id === null) continue;
		if (!Number.isSafeInteger(id)) return null;
		const memory = read.feedbackMemory(id);
		if (!memory || memory.rev !== rev || memory.import_key !== key) continue;
		const stamp = read.feedbackStamp(id);
		if (!stamp) continue;
		stamps.set(id, stamp);
	}
	return stamps;
}

function suppliedSource(selected: NonNullable<ReturnType<typeof selection>>, source: Source) {
	return (
		selected.supplied && selected.rows.some((row) => row.id === source.id && row.rev === source.rev)
	);
}

function verifiedClaim(read: Read, stamps: Map<number, string>, claim: SuppliedClaim) {
	if (!stamps.has(claim.selected.id)) return;
	if (!claim.excerpt?.trim() || excerpt(read, claim) !== claim.excerpt) return;
	const replacement = claim.replacement;
	if (!replacement) return claim;
	if (replacement.id === claim.selected.id) return;
	const stamp = read.comparisonStamp(replacement.id);
	if (!stamp) return;
	// A successor may also appear independently elsewhere in the supplied pack.
	if (!stamps.has(replacement.id)) stamps.set(replacement.id, stamp);
	return { ...claim, replacementStamp: stamp };
}

// A restored copy can match an erased memory's id, revision and text.
function capturedSources(current: Map<number, string> | null, captured?: CapturedStamps) {
	if (!current || !captured) return current;
	return new Map([...current].filter(([id, stamp]) => captured.get(id) === stamp));
}

function stampSources(
	read: Read,
	selected: NonNullable<ReturnType<typeof selection>>,
	claims: SuppliedClaim[],
	captured?: CapturedStamps,
) {
	const stamps = capturedSources(selectedStamps(read, selected.rows), captured);
	if (!stamps) return null;
	const retained: SuppliedClaim[] = [];
	const detached = selected.rows.some((row) => row.id === null);
	for (const claim of claims) {
		if (!suppliedSource(selected, claim.selected)) {
			if (detached) continue;
			return null;
		}
		const verified = verifiedClaim(read, stamps, claim);
		if (verified) retained.push(verified);
	}
	const partial =
		retained.length !== claims.length || selected.rows.some((row) => !stamps.has(row.id));
	if (partial && !retained.length) return null;
	// Keep the history anchor, but never offer a whole-turn action on partial evidence.
	if (partial) for (const [id, stamp] of stamps) stamps.set(id, `partial:${stamp}`);
	return { stamps, retained };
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
	captured?: CapturedStamps,
) {
	const { attemptId, requestId, sessionId } = attempt;
	if (claims.length > MAX_TURN_CLAIMS || preference(db, read.trainingOwner).version !== generation)
		return false;
	// Preserve earlier ratings when a host repeatedly retries the same message.
	const full = db
		.prepare(`SELECT 1 FROM local_training_attempts
		WHERE turn_key=? AND generation=? LIMIT 1 OFFSET ?`)
		.get(key, generation, MAX_ATTEMPTS_PER_TURN - 1);
	if (full) return false;
	const selected = selection(db, sessionId, { attempt_id: attemptId, request_id: requestId });
	if (!selected) return false;
	const capture = stampSources(read, selected, claims, captured);
	if (!capture) return false;
	const { stamps, retained } = capture;
	const inserted = db
		.prepare(`INSERT INTO local_training_attempts(attempt_id,turn_key,request_id,generation,history_owner) VALUES(?,?,?,?,?)
		ON CONFLICT(attempt_id) DO NOTHING`)
		.run(attemptId, key, requestId, generation, read.trainingOwner);
	if (!inserted.changes) return false;
	const addSource = db.prepare("INSERT INTO local_training_sources VALUES(?,?,?)");
	for (const [id, stamp] of stamps) addSource.run(attemptId, id, stamp);
	recordTargets(db, attemptId, retained);
	return true;
}

function recordTargets(db: Db, attemptId: string, retained: SuppliedClaim[]) {
	const add = db.prepare(
		"INSERT INTO local_training_feedback(target,attempt_id,claim_json) VALUES(?,?,?)",
	);
	add.run(randomUUID(), attemptId, null);
	const targets = new Set<string>();
	for (const {
		selected,
		replacement,
		replacementStamp,
		field,
		start,
		end,
		statementDigest,
		uncertainty,
	} of retained) {
		const original = { id: selected.id, rev: selected.rev };
		const successor = replacement && { id: replacement.id, rev: replacement.rev };
		targets.add(
			JSON.stringify({
				selected: original,
				replacement: successor,
				replacementStamp: successor ? replacementStamp : undefined,
				uncertainty:
					!replacement && uncertainty === "recent_without_match" ? uncertainty : undefined,
				field,
				start,
				end,
				statementDigest: field === "checkout_statement" ? statementDigest : undefined,
			}),
		);
	}
	for (const target of targets) add.run(randomUUID(), attemptId, target);
}

function currentSources(
	read: Read,
	selected: NonNullable<ReturnType<typeof selection>>,
	stamps: { memory_id: number; stamp: string }[],
) {
	const current = selectedStamps(read, selected.rows);
	if (!current) return null;
	const valid = new Set<number>();
	for (const { memory_id: id, stamp: stored } of stamps) {
		const stamp = stored.replace(/^partial:/, "");
		// Older attempts and replacement evidence use comparison proofs.
		const proof = stamp.startsWith("feedback:") ? current.get(id) : read.comparisonStamp(id);
		if (selected.rows.some((row) => row.id === id) && !current.has(id)) continue;
		if (proof === stamp) valid.add(id);
	}
	const complete =
		valid.size === stamps.length &&
		!stamps.some((s) => s.stamp.startsWith("partial:")) &&
		selected.rows.every((row) => valid.has(row.id));
	return { valid, complete };
}

function coversClaim(
	read: Read,
	current: NonNullable<ReturnType<typeof currentSources>>,
	claim: Claim,
) {
	if (!current.valid.has(claim.selected.id)) return false;
	if (!claim.replacement) return true;
	if (!current.valid.has(claim.replacement.id)) return false;
	return (
		!claim.replacementStamp || read.comparisonStamp(claim.replacement.id) === claim.replacementStamp
	);
}

// Aggregate lookup outcomes locally. Never explain a missing source to an RPC caller.
const lookupCounts = {
	noAttempts: 0,
	selectionUnavailable: 0,
	sourceUnavailable: 0,
	claimRejected: 0,
	excerptUnavailable: 0,
	notSupplied: 0,
	alreadySampled: 0,
	noClaims: 0,
};
export const turnLookupDiagnostics = () => ({ ...lookupCounts });

function reviewExcerpt(
	read: Read,
	selected: NonNullable<ReturnType<typeof selection>>,
	claim: Claim,
) {
	const text = excerpt(read, claim);
	if (!text) {
		lookupCounts.excerptUnavailable++;
		return null;
	}
	if (!suppliedSource(selected, claim.selected)) {
		lookupCounts.notSupplied++;
		return null;
	}
	return text;
}

function currentTargets(db: Db, read: Read, turn: Turn) {
	const key = turnKey(read.ownerStamp, turn);
	const pref = preference(db, read.trainingOwner);
	if (!key || !pref.enabled) return [];
	const attempts = db
		.prepare<[string, number, number], AttemptRow>(
			"SELECT attempt_id,request_id FROM local_training_attempts WHERE turn_key=? AND generation=? LIMIT ?",
		)
		.all(key, pref.version, MAX_ATTEMPTS_PER_TURN);
	if (!attempts.length) lookupCounts.noAttempts++;
	const sources = db.prepare<[string], { memory_id: number; stamp: string }>(
		"SELECT memory_id,stamp FROM local_training_sources WHERE attempt_id=?",
	);
	const feedback = db.prepare<[string], Stored>(
		// Each memory comes before the question about the whole attempt, so a review starts with one.
		`SELECT target,claim_json,version,rating,correction FROM local_training_feedback
		WHERE attempt_id=? ORDER BY claim_json IS NULL,rowid`,
	);
	return attempts.flatMap((attempt) => {
		const selected = selection(db, turn.sessionId, attempt);
		if (!selected) {
			lookupCounts.selectionUnavailable++;
			return [];
		}
		const attemptId = attempt.attempt_id;
		const current = currentSources(read, selected, sources.all(attemptId));
		if (!current?.complete) lookupCounts.sourceUnavailable++;
		if (!current) return [];
		const rows = feedback.all(attemptId).map(({ claim_json, ...state }) => ({
			...state,
			claim: claim_json ? (JSON.parse(claim_json) as Claim) : null,
		}));
		const available = rows.filter(({ claim }) => !claim || coversClaim(read, current, claim));
		lookupCounts.claimRejected += rows.length - available.length;
		return available.flatMap(({ claim, ...state }) => {
			if (!claim && (!current.complete || available.length !== rows.length)) return [];
			const text = claim && reviewExcerpt(read, selected, claim);
			if (claim && !text) return [];
			const diagnostic = !claim && selected.empty ? { empty: true as const } : {};
			return [{ ...state, attemptId, claim, excerpt: text, ...diagnostic }];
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

function samplingDecision({ claim }: ReturnType<typeof currentTargets>[number]) {
	if (claim?.replacement) return "replacement";
	if (claim?.uncertainty === "recent_without_match") return "uncertain";
	return "ordinary";
}

// Consume a suggestion on listing, never on rating. A lost response or a
// skipped card must not cause another client to prompt for the same turn.
function suggest(
	db: Db,
	read: Read,
	turn: Turn,
	binding: string,
	targets: ReturnType<typeof currentTargets>,
) {
	const pref = preference(db, read.trainingOwner);
	const key = turnKey(read.ownerStamp, turn);
	if (!key || pref.binding !== binding || !pref.enabled) return;
	const claims = targets.filter((t) => t.claim);
	if (!claims.length) {
		lookupCounts.noClaims++;
		return;
	}
	if (targets.some((t) => t.version !== 0)) return;
	const attempts = db
		.prepare<[string, number], AttemptRow & { claims: number; sample_json: string | null }>(`
		SELECT a.attempt_id,a.request_id,a.sample_json,count(f.claim_json) AS claims FROM local_training_attempts a
		JOIN local_training_feedback f ON a.attempt_id=f.attempt_id
		WHERE a.turn_key=? AND a.generation=? GROUP BY a.attempt_id`)
		.all(key, pref.version);
	if (attempts.some((a) => a.sample_json !== null)) {
		lookupCounts.alreadySampled++;
		return;
	}
	if (attempts.some((a) => !a.claims || !selection(db, turn.sessionId, a)?.supplied)) {
		lookupCounts.notSupplied++;
		return;
	}
	const sample = sampleTrainingTurn({
		mode: pref.mode,
		turnKey: key,
		skipped: false,
		decisions: claims.map(samplingDecision),
	});
	if (!sample) return;
	const item =
		claims.find((t) => t.claim?.replacement) ??
		claims.find((t) => samplingDecision(t) === "uncertain") ??
		claims[0];
	if (!item) return;
	db.prepare(
		"UPDATE local_training_attempts SET sample_json=? WHERE turn_key=? AND generation=?",
	).run(JSON.stringify({ ...sample, population: "opened_eligible_turns" }), key, pref.version);
	return item.target;
}

type PreferenceChange = { binding: string; enabled: boolean; mode?: TrainingMode };
function trainingPreference(db: Db, owner: string, change?: PreferenceChange) {
	const pref = preference(db, owner);
	if (!change) return pref;
	if (change.binding !== pref.binding || typeof change.enabled !== "boolean") return null;
	const mode = change.mode ?? (change.enabled ? "on_demand" : "off");
	if (
		!["off", "on_demand", "active", "intensive"].includes(mode) ||
		change.enabled !== (mode !== "off")
	)
		return null;
	if (mode === pref.mode) return pref;
	db.prepare(
		`UPDATE local_training_preference SET enabled=?,mode=?,version=version+?,
		mode_version=mode_version+1 WHERE id=1`,
	).run(
		Number(change.enabled),
		mode === "off" ? "on_demand" : mode,
		Number(change.enabled !== pref.enabled),
	);
	return preference(db, owner);
}

/** Internal owner-side operations. Bind the host turn before the ledger attempt exists. */
export function beginTurnFeedback(store: PackDeliveryStore, repository: string) {
	const { db } = store;
	const access = beginLearningAccess(store, repository);
	return {
		history(operation: HistoryOperation) {
			return access.useShadowReads((read) =>
				trainingHistory(
					db,
					read.trainingOwner,
					preference(db, read.trainingOwner),
					operation,
					(id) => read.feedbackMemory(id)?.title ?? null,
				),
			);
		},
		preferences(change?: PreferenceChange) {
			return access.useShadowReads(({ trainingOwner }) =>
				trainingPreference(db, trainingOwner, change),
			);
		},
		prepare(input: Attempt, expectedGeneration?: number) {
			const attempt = { ...input };
			return access.useShadowReads((read) => {
				const key = turnKey(read.ownerStamp, attempt);
				const pref = preference(db, read.trainingOwner);
				if (expectedGeneration !== undefined && expectedGeneration !== pref.version) return null;
				if (!key || !pref.enabled || !attempt.attemptId?.trim() || !attempt.requestId?.trim())
					return null;
				if (
					db.prepare("SELECT 1 FROM retrieval_attempts WHERE attempt_id=?").get(attempt.attemptId)
				)
					return null;
				// A retry can reach the renderer before its ledger row exists. Allow
				// completion later, but never reuse a completed handle after retention.
				let completed = false;
				return (claims: SuppliedClaim[], captured?: CapturedStamps) => {
					if (completed) return false;
					completed = access.useShadowReads((current) =>
						record(db, current, attempt, key, pref.version, claims, captured),
					);
					return completed;
				};
			});
		},
		list(turn: Turn) {
			return access.useShadowReads((read) => currentTargets(db, read, turn));
		},
		review(turn: Turn, sampleBinding?: string) {
			return access.useShadowReads((read) => {
				const targets = currentTargets(db, read, turn);
				const suggested = sampleBinding && suggest(db, read, turn, sampleBinding, targets);
				return { targets, suggested };
			});
		},
		rate(turn: Turn, change: Change) {
			return access.useShadowReads((read) => rate(db, currentTargets(db, read, turn), change));
		},
	};
}
