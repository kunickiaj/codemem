import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type IngestOptions, ingest, supersedePriorObserverSummaries } from "./ingest-pipeline.js";
import { beginLearningAccess } from "./learning-access.js";
import * as branchSnapshots from "./learning-branch-snapshots.js";
import { readLearningBranchHistory } from "./learning-branch-snapshots.js";
import {
	captureTransaction,
	insertWithCaptureCheck,
	withCaptureBatch,
} from "./learning-capture.js";
import { rewindCaptureCheck, rewindCorrections } from "./learning-capture-fixtures.js";
import { gitIdentity } from "./learning-checkout-discovery.js";
import type { LearningApplicability, LearningProvenance } from "./learning-claim-store.js";
import { runComparisonBackfill } from "./learning-comparison-backfill.js";
import { createComparisonMaintenance } from "./learning-comparison-maintenance.js";
import { beginComparisonStore } from "./learning-comparison-store.js";
import { verifyComparisonSuccessors } from "./learning-comparison-verification.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import { evaluateLocalFeedback, reviewedFeedback } from "./learning-feedback.eval.js";
import { beginLearningJudgments, learningProposal } from "./learning-judgment.js";
import * as comparisons from "./learning-observation-comparison.js";
import { compareNewObservation } from "./learning-observation-comparison.js";
import { createObserverComparisonMaintenance } from "./learning-observer-comparison.js";
import { previewPersonalRanking } from "./learning-personal-ranking.eval.js";
import {
	createComparisonPilot,
	isLearningPilotStore,
	openLearningPilotStore,
} from "./learning-pilot-store.js";
import { createRecallSupervisor, permittedRecallText } from "./learning-recall-supervisor.js";
import { beginLearningReview } from "./learning-review-repository.js";
import * as subscriptions from "./learning-subscription.js";
import { beginTurnFeedback, turnLookupDiagnostics } from "./learning-turn-feedback.js";
import { createWorkflowRepository } from "./learning-workflow-fixtures.js";
import * as workflowReplay from "./learning-workflow-replay.js";
import { prepareWorkflowReplay, replayWorkflowSuccessor } from "./learning-workflow-replay.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { applyMemoryDedupKeyUpdates } from "./maintenance/dedup-keys.js";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import { prepareOfflineScopeServingStore } from "./offline-serving-preparation.js";
import { buildMemoryPackWithTrace } from "./pack.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { flushRawEvents } from "./raw-event-flush.js";
import { ingestRawEvents } from "./raw-event-ingest.js";
import * as schema from "./schema.js";
import { bootstrapSchema } from "./schema-bootstrap.js";
import { assertStoreUsableByThisCodemem, SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";

const REPO = "fixture/repository";
const CLOCK = "2026-01-01T00:00:00.000Z";
const CLAIM_KEY = "fixture-claim";
const CONDITIONS: LearningApplicability = {
	version: 1,
	taskKey: "fixture-task",
	projectKey: REPO,
	branch: null,
	environment: null,
	tool: null,
	toolVersion: null,
	validFrom: CLOCK,
	validUntil: null,
};
const PREPARATION = {
	coordinatorId: "fixture",
	groupId: "team",
	generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
};

let directory: string;
let path: string;
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "learning-access-"));
	path = join(directory, "fixture.sqlite");
	store = new MemoryStore(path, { keysDir: join(directory, "keys") });
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	if (store.db.open) store.close();
	rmSync(directory, { recursive: true, force: true });
});

function source(
	key: string,
	options: { repository?: string; actor?: string; event?: string; historical?: boolean } = {},
): LearningProvenance {
	const session = store.db
		.prepare(
			"INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'same-basename', ?)",
		)
		.run(
			CLOCK,
			JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: options.repository ?? REPO }),
		).lastInsertRowid;
	store.db
		.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key,
		 scope_id, actor_id, origin_device_id, rev, visibility)
		 VALUES (?, 'decision', 'fixture', 'fixture excerpt', ?, ?, ?, 'local-default', ?, ?, 1, 'private')`,
		)
		.run(session, CLOCK, CLOCK, key, options.actor ?? store.actorId, store.deviceId);
	ensureMemorySourceIdentitySchema(store.db);
	if (!options.historical)
		store.db
			.prepare(`INSERT INTO memory_source_bindings (entity_id, source_device_id, evidence, created_at)
		VALUES (?, ?, 'local_creation', ?)`)
			.run(key, store.deviceId, CLOCK);
	return {
		span: { memoryImportKey: key, memoryRev: 1, field: "body_text", start: 0, end: 7 },
		eventId: options.event ?? `event-${key}`,
		rootInteractionId: `root-${key}`,
		sessionKey: null,
		origin: "correction",
	};
}

const turn = { location: "local-checkout", sessionId: "ses_fixture", messageId: "msg_user" };
const attempt = { ...turn, attemptId: "first", requestId: "request-1" };
const ordinary = {
	selected: { id: 1, rev: 1 },
	field: "body_text",
	start: 0,
	end: 15,
	excerpt: "fixture excerpt",
} as const;
const replacement = {
	...ordinary,
	replacement: { id: 2, rev: 1 },
	end: 12,
	excerpt: "new decision",
};

function recordAttempt(input = attempt, delivery = "handed_off") {
	store.db
		.prepare(`INSERT INTO retrieval_attempts
	(attempt_id,request_id,source_session_id,source,trigger,surface,contract_version,recorder_version,
	started_at,retrieval_status,delivery_status,candidate_count,selected_count,persisted_candidate_count)
	VALUES(?,?,?,'opencode','automatic','prompt_pack',1,'fixture',?,'succeeded',?,1,1,1)`)
		.run(input.attemptId, input.requestId, input.sessionId, CLOCK, delivery);
	store.db
		.prepare(`INSERT INTO retrieval_exposures
	(attempt_id,memory_id,memory_rev,memory_import_key,rank,disposition,handoff_status)
	VALUES(?,1,1,'original',1,'selected',?)`)
		.run(input.attemptId, delivery);
}

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing training fixture");
	return value;
}

function training() {
	source("original");
	source("successor");
	store.db.exec("UPDATE memory_items SET body_text='new decision' WHERE id=2");
	const api = beginTurnFeedback(store, REPO);
	const pref = required(api.preferences());
	expect(pref.enabled).toBe(false);
	expect(api.prepare(attempt)).toBeNull();
	expect(api.preferences({ binding: pref.binding, enabled: true })?.enabled).toBe(true);
	expect(api.preferences({ ...pref, enabled: false })).toBeNull();
	return api;
}

it.each(["active", "intensive"] as const)(
	"shares one %s suggestion across clients and rejects stale controls",
	(mode) => {
		const a = training();
		const initial = required(a.preferences());
		const pref = required(a.preferences({ binding: initial.binding, enabled: true, mode }));
		const b = beginTurnFeedback(store, REPO);
		expect(b.preferences()).toEqual(pref);
		expect(pref.mode).toBe(mode);
		const supply = required(a.prepare(attempt));
		recordAttempt();
		expect(supply([mode === "active" ? replacement : ordinary])).toBe(true);
		expect(b.review(turn, initial.binding).suggested).toBeUndefined();
		const global = required(beginTurnFeedback(store, "local-training").preferences());
		expect(global).toEqual(pref);
		const first = a.review(turn, global.binding);
		const item = required(first.targets.find((t) => t.claim));
		expect(first.suggested).toBe(item.target);
		expect(b.review(turn, pref.binding).suggested).toBeUndefined();
		expect(b.rate(turn, { target: item.target, version: 0, action: "skip" })).toBe(true);
		expect(a.review(turn, pref.binding).suggested).toBeUndefined();
		const row = store.db
			.prepare<[], { sample_json: string }>("SELECT sample_json FROM local_training_attempts")
			.get();
		expect(JSON.parse(required(row).sample_json)).toMatchObject({
			mode,
			policy: "turn-v1",
			population: "opened_eligible_turns",
			probability: 1,
		});
		const disabled = required(b.preferences({ binding: pref.binding, enabled: false }));
		expect(disabled.mode).toBe("off");
		expect(a.review(turn, pref.binding).targets).toEqual([]);
		expect(a.rate(turn, { target: item.target, version: 0, action: "useful" })).toBe(false);
		expect(a.preferences({ binding: pref.binding, enabled: true, mode })).toBeNull();
	},
);

it("prioritizes an uncertain retry over an ordinary claim without duplicating the turn", () => {
	const api = training();
	const pref = required(
		api.preferences({
			binding: required(api.preferences()).binding,
			enabled: true,
			mode: "active",
		}),
	);
	const first = required(api.prepare(attempt));
	recordAttempt();
	expect(first([ordinary])).toBe(true);
	const retry = { ...attempt, attemptId: "second", requestId: "cache_reuse:2:from:first" };
	const second = required(api.prepare(retry));
	recordAttempt(retry);
	expect(second([{ ...ordinary, uncertainty: "recent_without_match" }])).toBe(true);
	const { targets, suggested } = api.review(turn, pref.binding);
	expect(targets.find((t) => t.target === suggested)).toMatchObject({
		attemptId: "second",
		excerpt: ordinary.excerpt,
	});
	expect(beginTurnFeedback(store, REPO).review(turn, pref.binding).suggested).toBeUndefined();
});

it("keeps prior ratings and pending captures when switching enabled modes", () => {
	const { api, claim } = capturedTurn();
	expect(api.rate(turn, { target: claim.target, version: 0, action: "useful" })).toBe(true);
	const retry = { ...attempt, attemptId: "second", requestId: "cache_reuse:2:from:first" };
	const pending = required(api.prepare(retry));
	const pref = required(api.preferences());
	const active = required(
		api.preferences({ binding: pref.binding, enabled: true, mode: "active" }),
	);
	expect(active.binding).not.toBe(pref.binding);
	expect(api.list(turn)).toHaveLength(2);
	expect(api.rate(turn, { target: claim.target, version: 1, action: "undo" })).toBe(true);
	recordAttempt(retry);
	expect(pending([ordinary])).toBe(true);
	const back = required(
		api.preferences({ binding: active.binding, enabled: true, mode: "on_demand" }),
	);
	expect(back.binding).not.toBe(pref.binding);
	expect(back.version).toBe(pref.version);
});

function capturedTurn() {
	const api = training();
	const supply = required(api.prepare(attempt));
	recordAttempt();
	expect(supply([replacement, replacement])).toBe(true);
	expect(supply([ordinary])).toBe(false);
	const targets = api.list(turn);
	// A review starts with a memory, then asks about the whole attempt.
	expect(targets.map((t) => t.claim !== null)).toEqual([true, false]);
	return {
		api,
		claim: required(targets.find((t) => t.claim)),
		missing: required(targets.find((t) => !t.claim)),
	};
}

it("counts missing turns and failed source revalidation without exposing either over RPC", () => {
	const { api } = capturedTurn();
	const before = turnLookupDiagnostics();
	const unknown = api.review({ ...turn, messageId: "private-missing-message" });
	// Editing the memory would erase the only claim before the lookup runs.
	store.db.exec("UPDATE local_training_sources SET stamp='feedback:stale' WHERE memory_id=1");
	expect(api.review(turn)).toEqual(unknown);
	expect(unknown.targets).toEqual([]);
	const after = turnLookupDiagnostics();
	expect(after.noAttempts).toBe(before.noAttempts + 1);
	expect(after.sourceUnavailable).toBe(before.sourceUnavailable + 1);
	expect(after.claimRejected).toBe(before.claimRejected + 1);
	expect(Object.values(after).every(Number.isSafeInteger)).toBe(true);
});

it.each(["attempt", "exposure"] as const)(
	"excludes claims without a completed %s handoff but keeps missing-context reports",
	(stage) => {
		const { api, missing } = capturedTurn();
		if (stage === "attempt")
			store.db.exec("UPDATE retrieval_attempts SET delivery_status='failed'");
		else store.db.exec("UPDATE retrieval_exposures SET handoff_status='unknown'");
		expect(api.list(turn).map((item) => item.target)).toEqual([missing.target]);
		expect(api.rate(turn, { target: missing.target, version: 0, action: "missing" })).toBe(true);
		expect(evaluateLocalFeedback(store)).toMatchObject({
			attempts: 1,
			attemptsWithoutReviewableClaims: 1,
			unansweredAttempts: 0,
			missingContext: { reported: 1, unknown: 0 },
			claims: { total: 0, unrated: 0 },
			replacements: { total: 0, unrated: 0 },
		});
	},
);

it("checks independent reviews against current ratings and rejects overlap across splits", () => {
	const { api, claim, missing } = capturedTurn();
	const review = {
		target: claim.target,
		version: 1,
		group: "pins",
		evidence: "snapshot",
		assessment: "rejected",
		split: "tuning",
	} as const;
	expect(() => reviewedFeedback(store, [review])).toThrow("Unavailable feedback review");
	expect(
		api.rate(turn, { target: claim.target, version: 0, action: "wrong", correction: "private" }),
	).toBe(true);
	expect(api.rate(turn, { target: missing.target, version: 0, action: "missing" })).toBe(true);
	const other = {
		...review,
		target: missing.target,
		group: "jobs",
		evidence: "history",
		assessment: "confirmed",
	} as const;
	expect(reviewedFeedback(store, [review, other])).toEqual([
		{ ...review, rating: "wrong" },
		{ ...other, rating: "missing" },
	]);
	expect(() => reviewedFeedback(store, [review, review])).toThrow("Invalid feedback review");
	expect(() => reviewedFeedback(store, [review, { ...other, split: "holdout" }])).toThrow(
		"Overlapping feedback groups",
	);
	expect(() => reviewedFeedback(store, [{ ...review, evidence: "" }])).toThrow(
		"Invalid feedback review",
	);
	expect(api.rate(turn, { target: claim.target, version: 1, action: "undo" })).toBe(true);
	expect(() => reviewedFeedback(store, [review])).toThrow("Unavailable feedback review");
});

it("allows separate holdout topics only when evidence and source memories are disjoint", () => {
	const { api, missing } = capturedTurn();
	expect(api.rate(turn, { target: missing.target, version: 0, action: "missing" })).toBe(true);
	const tuning = {
		target: missing.target,
		version: 1,
		group: "pins",
		evidence: "history",
		assessment: "confirmed",
		split: "tuning",
	} as const;
	for (const shared of [true, false]) {
		const id = shared ? "shared" : "separate";
		const next = { ...turn, messageId: id, attemptId: id, requestId: id };
		const supply = required(api.prepare(next));
		recordAttempt(next);
		if (!shared) {
			store.db.exec(`DELETE FROM retrieval_exposures WHERE attempt_id='separate';
			UPDATE retrieval_attempts SET selected_count=0,candidate_count=0,persisted_candidate_count=0,
			retrieval_status='no_results' WHERE attempt_id='separate'`);
		}
		expect(supply([])).toBe(true);
		const { target } = required(api.list(next)[0]);
		expect(api.rate(next, { target, version: 0, action: "missing" })).toBe(true);
		const holdout = {
			...tuning,
			target,
			group: "jobs",
			evidence: "schedule",
			split: "holdout",
		} as const;
		if (shared) {
			expect(() => reviewedFeedback(store, [tuning, holdout])).toThrow(
				"Overlapping feedback groups",
			);
			continue;
		}
		expect(reviewedFeedback(store, [tuning, holdout])).toHaveLength(2);
		for (const overlap of [{ group: tuning.group }, { evidence: tuning.evidence }]) {
			expect(() => reviewedFeedback(store, [tuning, { ...holdout, ...overlap }])).toThrow(
				"Overlapping feedback groups",
			);
		}
	}
});

it("counts only retained owner ratings, separating retry claims from missing-context reports", () => {
	const { api, claim, missing } = capturedTurn();
	const retry = { ...attempt, attemptId: "second", requestId: "cache_reuse:2:from:first" };
	const supply = required(api.prepare(retry));
	recordAttempt(retry);
	expect(supply([ordinary])).toBe(true);
	const other = required(api.list(turn).find((t) => t.attemptId === "second" && t.claim));
	const retryTarget = { target: other.target, version: other.version };
	expect(api.rate(turn, { ...retryTarget, action: "skip" })).toBe(true);
	expect(
		api.rate(turn, {
			target: claim.target,
			version: 0,
			action: "incorrect_replacement",
			correction: "private",
		}),
	).toBe(true);
	expect(api.rate(turn, { target: missing.target, version: 0, action: "missing" })).toBe(true);
	expect(evaluateLocalFeedback(store)).toEqual({
		sample: "retained voluntary feedback",
		turns: 1,
		attempts: 2,
		unansweredAttempts: 1,
		attemptsWithoutReviewableClaims: 0,
		missingContext: { reported: 1, unknown: 1 },
		claims: {
			total: 2,
			rated: 1,
			unrated: 1,
			useful: 0,
			irrelevant: 0,
			wrong: 0,
			outdated: 0,
			incorrectReplacement: 1,
		},
		replacements: { total: 1, rated: 1, unrated: 0, incorrect: 1 },
	});
	expect(api.rate(turn, { target: claim.target, version: 1, action: "undo" })).toBe(true);
	expect(api.rate(turn, { ...retryTarget, action: "outdated" })).toBe(true);
	expect(evaluateLocalFeedback(store)).toMatchObject({
		claims: { rated: 1, outdated: 1, incorrectReplacement: 0 },
		replacements: { rated: 0, unrated: 1 },
	});
	store.db.exec(
		"UPDATE local_training_attempts SET history_owner='another' WHERE attempt_id='second'",
	);
	expect(evaluateLocalFeedback(store)).toMatchObject({
		attempts: 1,
		claims: { rated: 0, outdated: 0 },
	});
	const history = required(api.history({ kind: "trainingHistory" }));
	if (!("attempts" in history)) throw new Error("missing history");
	const { anchor, token } = required(history.attempts[0]);
	expect(api.history({ kind: "eraseTraining", binding: history.binding, anchor, token })).toEqual({
		saved: true,
	});
	expect(evaluateLocalFeedback(store)).toMatchObject({
		turns: 0,
		attempts: 0,
		claims: { total: 0, rated: 0 },
	});
});

it("names a rated memory in history only while the reader can access it", () => {
	const { api } = capturedTurn();
	const history = () => {
		const page = required(api.history({ kind: "trainingHistory" }));
		if (!("attempts" in page)) throw new Error("missing history");
		return page.attempts.flatMap((entry) => entry.ratings);
	};
	expect(history()).toEqual([]);
	const retry = { ...attempt, attemptId: "second", requestId: "cache_reuse:2:from:first" };
	const supply = required(api.prepare(retry));
	recordAttempt(retry);
	expect(supply([ordinary])).toBe(true);
	const { target } = required(api.list(turn).find((t) => t.attemptId === "second" && t.claim));
	expect(api.rate(turn, { target, version: 0, action: "useful" })).toBe(true);
	const title = store.db.prepare("SELECT title FROM memory_items WHERE id=1").pluck().get();
	expect(history()).toEqual([{ target, rating: "useful", memory: title }]);
	// Dropping the trigger keeps the rating, as when membership ends without a memory change.
	store.db.exec(
		"DROP TRIGGER IF EXISTS project_learning_invalidate_changed_memory; UPDATE memory_items SET scope_id='withdrawn', visibility='shared', actor_id='teammate', origin_device_id='teammate-device' WHERE id=1",
	);
	expect(history()).toEqual([{ target, rating: "useful", memory: null }]);
});

it("binds separate attempts to an exact owner, location, session and user message", () => {
	const { api, claim } = capturedTurn();
	expect(claim.excerpt).toBe("new decision");
	expect(api.prepare(attempt)).toBeNull();
	for (const other of [{ location: "elsewhere" }, { sessionId: "other" }, { messageId: "other" }]) {
		expect(api.list({ ...turn, ...other })).toEqual([]);
		expect(api.rate({ ...turn, ...other }, { ...claim, action: "wrong" })).toBe(false);
	}
	expect(beginTurnFeedback(store, "another/repo").list(turn)).toEqual([]);
	const retry = { ...attempt, attemptId: "second", requestId: "cache_reuse:2:from:first" };
	const supply = required(api.prepare(retry));
	recordAttempt(retry);
	expect(supply([ordinary])).toBe(true);
	const other = required(api.list(turn).find((t) => t.attemptId === "second" && t.claim));
	expect(other.excerpt).toBe("fixture excerpt");
	expect(
		api.rate(turn, { target: other.target, version: 0, action: "incorrect_replacement" }),
	).toBe(false);
	expect(
		api.rate(turn, { target: claim.target, version: 0, action: "incorrect_replacement" }),
	).toBe(true);
	expect(
		api
			.list(turn)
			.filter((t) => t.rating)
			.map((t) => t.attemptId),
	).toEqual(["first"]);
});

it("keeps one current rating, treats skip as silence and clears correction text on undo", () => {
	const { api, claim, missing } = capturedTurn();
	const second = beginTurnFeedback(store, REPO);
	const first = { target: claim.target, version: 0 };
	expect(api.rate(turn, { ...first, action: "skip" })).toBe(true);
	expect(api.rate(turn, { ...first, action: "missing" })).toBe(false);
	expect(api.rate(turn, { ...first, action: "wrong", correction: "x".repeat(2001) })).toBe(false);
	const edit = { ...first, action: "wrong", correction: "private owner note" } as const;
	expect(api.rate(turn, edit)).toBe(true);
	expect(second.rate(turn, edit)).toBe(false);
	expect(second.rate(turn, { ...first, action: "useful" })).toBe(false);
	expect(second.rate(turn, { ...edit, version: 1 })).toBe(true);
	expect(api.list(turn).find((t) => t.claim)).toMatchObject({
		version: 1,
		rating: "wrong",
		correction: edit.correction,
	});
	expect(api.rate(turn, { ...first, action: "undo", version: 1 })).toBe(true);
	expect(api.rate(turn, { ...first, action: "undo", version: 2 })).toBe(false);
	expect(second.list(turn).find((t) => t.claim)).toMatchObject({
		version: 2,
		rating: null,
		correction: null,
	});
	expect(api.rate(turn, { target: missing.target, version: 0, action: "useful" })).toBe(false);
	expect(api.rate(turn, { target: missing.target, version: 0, action: "missing" })).toBe(true);
	expect(store.db.prepare("SELECT body_text FROM memory_items ORDER BY id").pluck().all()).toEqual([
		"fixture excerpt",
		"new decision",
	]);
	expect(store.db.prepare("SELECT * FROM local_learning_discovery").all()).toEqual([]);
});

function sharedTrainingTurn() {
	const api = training();
	source("legacy", { actor: "peer", historical: true });
	store.db
		.prepare(`INSERT INTO replication_scopes
		(scope_id,label,kind,authority_type,membership_epoch,status,created_at,updated_at)
		VALUES ('team-fixture','Fixture','team','manual',1,'active',?,?)`)
		.run(CLOCK, CLOCK);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
		VALUES ('team-fixture',?,'member','active',1,?)`)
		.run(store.deviceId, CLOCK);
	store.db.exec(
		`UPDATE memory_items SET origin_device_id='peer',visibility='shared',scope_id='team-fixture' WHERE id=3`,
	);
	expect(store.deliverableMemoryIds([3]).has(3)).toBe(true);
	const supply = required(api.prepare(attempt));
	recordAttempt();
	store.db.exec(`UPDATE retrieval_attempts SET candidate_count=2,selected_count=2,persisted_candidate_count=2;
		INSERT INTO retrieval_exposures(attempt_id,memory_id,memory_rev,memory_import_key,rank,disposition,handoff_status)
		VALUES('first',3,1,'legacy',2,'selected','handed_off')`);
	return {
		api,
		supply: (first: typeof ordinary | typeof replacement = ordinary) =>
			supply([first, { ...ordinary, selected: { id: 3, rev: 1 } }]),
		revoke: () =>
			store.db.exec("UPDATE scope_memberships SET status='revoked' WHERE scope_id='team-fixture'"),
	};
}

it.each(["wrong", "outdated", "incorrect_replacement", "irrelevant"] as const)(
	"keeps personal replay neutral when Useful conflicts with %s",
	(action) => {
		const api = training();
		toggleComparisonPilot(true);
		const next = { ...attempt, messageId: "second", attemptId: "second", requestId: "request-2" };
		for (const input of [attempt, next]) {
			const supply = required(api.prepare(input));
			recordAttempt(input);
			expect(supply([replacement])).toBe(true);
			const { target } = required(api.list(input).find((item) => item.claim?.replacement));
			expect(
				api.rate(input, { target, version: 0, action: input === attempt ? "useful" : action }),
			).toBe(true);
		}
		const candidates = [1, 2].map((id) => ({ id, rev: 1, score: 1, tokens: 8 }));
		expect(previewPersonalRanking(store, REPO, candidates, [turn])).toEqual([1, 0]);
		expect(previewPersonalRanking(store, REPO, candidates, [turn, next])).toEqual([0, 1]);
		if (action !== "irrelevant")
			expect(previewPersonalRanking(store, REPO, candidates.reverse(), [next])).toEqual([0, 1]);
	},
);

it("replays a private historical rating only on authorized equal-budget ties", () => {
	const { api, supply, revoke } = sharedTrainingTurn();
	expect(supply()).toBe(true);
	const shared = required(api.list(turn).find((item) => item.claim?.selected.id === 3));
	const candidates = [1, 3].map((id) => ({ id, rev: 1, score: 1, tokens: 8 }));
	const replay = () => previewPersonalRanking(store, REPO, candidates, [turn]);
	expect(api.rate(turn, { target: shared.target, version: 0, action: "useful" })).toBe(true);
	expect(replay()).toEqual([0, 1]);
	toggleComparisonPilot(true);
	expect(replay()).toEqual([1, 0]);
	expect(previewPersonalRanking(store, "another/repository", candidates, [turn])).toEqual([0, 1]);
	expect(
		previewPersonalRanking(store, REPO, candidates, [{ ...turn, location: "/other" }]),
	).toEqual([0, 1]);
	expect(
		previewPersonalRanking(
			store,
			REPO,
			candidates.map((row) => ({ ...row, tokens: row.id })),
			[turn],
		),
	).toEqual([0, 1]);
	expect(
		previewPersonalRanking(
			store,
			REPO,
			candidates.map((row) => ({ ...row, score: 1 / row.id })),
			[turn],
		),
	).toEqual([0, 1]);
	expect(api.rate(turn, { target: shared.target, version: 1, action: "undo" })).toBe(true);
	expect(replay()).toEqual([0, 1]);
	expect(api.rate(turn, { target: shared.target, version: 2, action: "useful" })).toBe(true);
	expect(replay()).toEqual([1, 0]);
	revoke();
	expect(replay()).toBeNull();
	expect(previewPersonalRanking(store, REPO, candidates.slice(0, 1), [turn])).toEqual([0]);
});

it.each(["adaptive", "training", "identity"] as const)(
	"withdraws personal replay on %s change",
	(change) => {
		const { api, supply } = sharedTrainingTurn();
		expect(supply()).toBe(true);
		toggleComparisonPilot(true);
		const local = required(api.list(turn).find((item) => item.claim?.selected.id === 1));
		expect(api.rate(turn, { target: local.target, version: 0, action: "irrelevant" })).toBe(true);
		const candidates = [1, 3].map((id) => ({ id, rev: 1, score: 1, tokens: 8 }));
		const replay = () => previewPersonalRanking(store, REPO, candidates, [turn]);
		expect(replay()).toEqual([1, 0]);
		if (change === "identity") {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run("another", CLOCK);
			expect(replay).toThrow();
			return;
		}
		if (change === "adaptive") toggleComparisonPilot(false);
		else api.preferences({ binding: required(api.preferences()).binding, enabled: false });
		expect(replay()).toEqual([0, 1]);
	},
);

it("reviews a historical shared item alongside a local one without granting inference authority", () => {
	const { api, supply, revoke } = sharedTrainingTurn();
	expect(supply()).toBe(true);
	const items = api.list(turn);
	expect(items.flatMap((item) => (item.claim ? [item.claim.selected.id] : []))).toEqual([1, 3]);
	const shared = required(items.find((item) => item.claim?.selected.id === 3));
	expect(api.rate(turn, { target: shared.target, version: 0, action: "useful" })).toBe(true);
	expect(beginLearningAccess(store, REPO).useShadowReads((read) => read.memory(3))).toBeNull();
	revoke();
	expect(api.rate(turn, { target: shared.target, version: 1, action: "wrong" })).toBe(false);
	expect(api.list(turn).map((item) => item.claim?.selected.id)).toEqual([1]);
});

it.each([
	["edit", "UPDATE memory_items SET body_text='changed',rev=2 WHERE id=3"],
	["forget", "UPDATE memory_items SET active=0 WHERE id=3"],
	["delete", "DELETE FROM memory_items WHERE id=3"],
] as const)("preserves unrelated ratings but removes dependent text on %s", (_, change) => {
	const { api, supply } = sharedTrainingTurn();
	expect(supply()).toBe(true);
	const items = api.list(turn);
	const local = required(items.find((item) => item.claim?.selected.id === 1));
	for (const { target, claim } of items) {
		expect(
			api.rate(turn, {
				target,
				version: 0,
				action: claim ? "wrong" : "missing",
				correction: "mentions both sources",
			}),
		).toBe(true);
	}
	store.db.exec("PRAGMA foreign_keys=OFF");
	store.db.exec(change);
	expect(api.list(turn)).toMatchObject([
		{ target: local.target, rating: "wrong", version: 2, correction: null },
	]);
	expect(
		store.db
			.prepare(
				"SELECT target FROM local_training_feedback WHERE correction IS NOT NULL OR rating IS NOT NULL",
			)
			.all(),
	).toEqual([{ target: local.target }]);
	expect(api.rate(turn, { target: local.target, version: 2, action: "undo" })).toBe(true);
});

it("invalidates an open sibling card even when it has no saved note", () => {
	const { api, supply } = sharedTrainingTurn();
	expect(supply()).toBe(true);
	const local = required(api.list(turn).find((item) => item.claim?.selected.id === 1));
	store.db.exec("DELETE FROM memory_items WHERE id=3");
	expect(
		api.rate(turn, {
			target: local.target,
			version: local.version,
			action: "wrong",
			correction: "old draft",
		}),
	).toBe(false);
});

it.each(["DELETE FROM memory_items WHERE id=3", "UPDATE memory_items SET active=0 WHERE id=3"])(
	"clears intervening notes after an edit followed by %s",
	(change) => {
		const { api, supply } = sharedTrainingTurn();
		expect(supply()).toBe(true);
		store.db.exec("UPDATE memory_items SET body_text='changed',rev=2 WHERE id=3");
		const local = required(api.list(turn)[0]);
		expect(
			api.rate(turn, {
				target: local.target,
				version: local.version,
				action: "wrong",
				correction: "later note",
			}),
		).toBe(true);
		store.db.exec(change);
		expect(api.list(turn)).toMatchObject([
			{ target: local.target, correction: null, rating: "wrong" },
		]);
	},
);

it("waits for a retry handoff before consuming the only suggestion", () => {
	const api = training();
	const first = required(api.prepare(attempt));
	recordAttempt();
	expect(first([ordinary])).toBe(true);
	const pref = required(
		api.preferences({
			binding: required(api.preferences()).binding,
			enabled: true,
			mode: "intensive",
		}),
	);
	const retry = { ...attempt, attemptId: "second", requestId: "cache_reuse:2:from:first" };
	const supply = required(api.prepare(retry));
	recordAttempt(retry);
	expect(supply([replacement])).toBe(true);
	store.db.exec("UPDATE retrieval_attempts SET delivery_status='failed' WHERE attempt_id='second'");
	expect(api.review(turn, pref.binding).suggested).toBeUndefined();
	store.db.exec(
		"UPDATE retrieval_attempts SET delivery_status='handed_off' WHERE attempt_id='second'",
	);
	const { targets, suggested } = api.review(turn, pref.binding);
	expect(targets.find((item) => item.target === suggested)?.attemptId).toBe("second");
});

it("removes replacement feedback without restoring the whole-turn action", () => {
	const { api, supply } = sharedTrainingTurn();
	expect(supply(replacement)).toBe(true);
	store.db.exec("DELETE FROM memory_items WHERE id=2");
	expect(api.list(turn).map((item) => item.claim?.selected.id)).toEqual([3]);
	store.db.exec("DELETE FROM memory_items WHERE id=3");
	expect(store.db.prepare("SELECT * FROM local_training_attempts").all()).toEqual([]);
});

it("suggests the available excerpt once after a sibling loses access", () => {
	const { api, supply, revoke } = sharedTrainingTurn();
	expect(supply()).toBe(true);
	revoke();
	const { binding } = required(
		api.preferences({
			binding: required(api.preferences()).binding,
			enabled: true,
			mode: "intensive",
		}),
	);
	const local = required(api.list(turn)[0]);
	expect(api.review(turn, binding).suggested).toBe(local.target);
	expect(api.review(turn, binding).suggested).toBeUndefined();
});

it("retains the local review if membership expires before final handoff", () => {
	const { api, supply, revoke } = sharedTrainingTurn();
	revoke();
	expect(supply()).toBe(true);
	expect(api.list(turn).map((item) => item.claim?.selected.id)).toEqual([1]);
});

it("keeps the local excerpt when a peer memory is forgotten before handoff", () => {
	const { api, supply } = sharedTrainingTurn();
	store.db.exec("UPDATE memory_items SET active=0 WHERE id=3");
	expect(supply()).toBe(true);
	expect(api.list(turn).map((item) => item.claim?.selected.id)).toEqual([1]);
});

it("drops only a stale replacement and the whole-turn action before handoff", () => {
	const { api, supply } = sharedTrainingTurn();
	store.db.exec("UPDATE memory_items SET rev=2 WHERE id=2");
	expect(supply(replacement)).toBe(true);
	expect(api.list(turn).map((item) => item.claim?.selected.id)).toEqual([3]);
});

it("keeps a separate feedback proof when a successor was also supplied independently", () => {
	const api = training();
	const supply = required(api.prepare(attempt));
	recordAttempt();
	store.db.exec(`UPDATE retrieval_attempts SET candidate_count=2,selected_count=2,persisted_candidate_count=2;
		INSERT INTO retrieval_exposures(attempt_id,memory_id,memory_rev,memory_import_key,rank,disposition,handoff_status)
		VALUES('first',2,1,'successor',2,'selected','handed_off')`);
	expect(
		supply([
			replacement,
			{ ...ordinary, selected: { id: 2, rev: 1 }, excerpt: "new decision", end: 12 },
		]),
	).toBe(true);
	store.db
		.prepare("UPDATE learning_source_refs SET owner_stamp=? WHERE memory_id=2")
		.run("a".repeat(64));
	expect(api.list(turn).map((item) => item.claim?.selected.id)).toEqual([2]);
});

it("rejects mismatched attempts, selection, revisions and truncated rendered claims", () => {
	const api = training();
	const wrongSession = required(api.prepare({ ...attempt, sessionId: "other" }));
	const wrongRequest = required(api.prepare({ ...attempt, requestId: "other" }));
	const supply = required(api.prepare(attempt));
	recordAttempt();
	expect(wrongSession([ordinary])).toBe(false);
	expect(wrongRequest([ordinary])).toBe(false);
	expect(
		supply([{ ...ordinary, selected: { id: 2, rev: 1 }, excerpt: "new decision", end: 12 }]),
	).toBe(false);
	expect(supply([{ ...replacement, replacement: { id: 2, rev: 2 } }])).toBe(false);
	expect(supply([{ ...ordinary, excerpt: "fixture", end: 7 }])).toBe(false);
	expect(supply([{ ...ordinary, excerpt: "different" }])).toBe(false);
	expect(api.list(turn)).toEqual([]);
});

it("allows only missing-context feedback when the queued prompt has no supplied claim", () => {
	const api = training();
	const supply = required(api.prepare(attempt));
	recordAttempt(attempt, "unknown");
	expect(supply([ordinary])).toBe(false);
	expect(supply([])).toBe(true);
	expect(api.list(turn)).toMatchObject([{ claim: null, excerpt: null, rating: null }]);
	expect(api.list(turn)[0]).not.toHaveProperty("empty");
});

it("does not infer an empty retrieval from missing selection evidence", () => {
	const { api } = capturedTurn();
	for (const target of api.list(turn)) expect(target).not.toHaveProperty("empty");
	store.db.exec("DELETE FROM retrieval_exposures");
	expect(api.list(turn)).toEqual([]);
});

it("requires a consistent no_results ledger even when no selections were recorded", () => {
	const api = training();
	const supply = required(api.prepare(attempt));
	recordAttempt();
	store.db.exec(`DELETE FROM retrieval_exposures;
		UPDATE retrieval_attempts SET selected_count=0,persisted_candidate_count=0,delivery_status='not_attempted'`);
	expect(supply([])).toBe(true);
	expect(required(api.list(turn)[0])).not.toHaveProperty("empty");
	store.db.exec("UPDATE retrieval_attempts SET retrieval_status='no_results'");
	expect(required(api.list(turn)[0])).not.toHaveProperty("empty");
	store.db.exec("UPDATE retrieval_attempts SET candidate_count=0");
	expect(api.list(turn)).toMatchObject([{ claim: null, empty: true }]);
});

it("keeps the first twenty attempts reviewable when the same message retries again", () => {
	const { api, claim } = capturedTurn();
	expect(api.rate(turn, { target: claim.target, version: 0, action: "useful" })).toBe(true);
	for (let i = 2; i <= 21; i++) {
		const retry = { ...attempt, attemptId: `retry-${i}`, requestId: `request-${i}` };
		const supply = required(api.prepare(retry));
		recordAttempt(retry);
		const accepted = supply([ordinary]);
		if (i <= 20) expect(accepted).toBe(true);
	}
	const targets = api.list(turn);
	expect(targets.find((t) => t.target === claim.target)?.rating).toBe("useful");
	expect(new Set(targets.map((t) => t.attemptId)).size).toBe(20);
	expect(targets.some((t) => t.attemptId === "retry-21")).toBe(false);
});

it("cannot replay a completed capture after ledger retention removes its attempt", () => {
	const api = training();
	const supply = required(api.prepare(attempt));
	recordAttempt();
	expect(supply([ordinary])).toBe(true);
	store.db.exec("DELETE FROM retrieval_exposures; DELETE FROM retrieval_attempts");
	recordAttempt();
	expect(supply([ordinary])).toBe(false);
	expect(api.list(turn)).toEqual([]);
});

it("revokes pending captures and open controls across off and on", () => {
	const { api, claim } = capturedTurn();
	const next = { ...attempt, attemptId: "pending", requestId: "pending" };
	const supply = required(api.prepare(next));
	recordAttempt(next);
	const off = required(
		api.preferences({ binding: required(api.preferences()).binding, enabled: false }),
	);
	expect(api.list(turn)).toEqual([]);
	expect(api.preferences({ binding: off.binding, enabled: true })?.enabled).toBe(true);
	expect(supply([ordinary])).toBe(false);
	expect(api.list(turn)).toEqual([]);
	expect(api.rate(turn, { target: claim.target, version: 0, action: "useful" })).toBe(false);
});

it("rechecks the current owner before displaying or rating a supplied excerpt", () => {
	const { api, claim } = capturedTurn();
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(
			"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
		)
		.run("another", CLOCK);
	expect(() => api.list(turn)).toThrow();
	expect(() => api.rate(turn, { target: claim.target, version: 0, action: "useful" })).toThrow();
});

it.each([
	"UPDATE memory_items SET rev=2 WHERE id=2",
	"UPDATE memory_items SET actor_id='someone-else' WHERE id=1",
	"UPDATE memory_items SET active=0 WHERE id=2",
	"DELETE FROM memory_items WHERE id=1",
	"DELETE FROM sessions WHERE id=2",
	"DELETE FROM retrieval_attempts",
])("erases ratings and private correction text transactionally: %s", (sql) => {
	const { api, missing } = capturedTurn();
	expect(
		api.rate(turn, {
			target: missing.target,
			version: 0,
			action: "missing",
			correction: "private",
		}),
	).toBe(true);
	store.db.pragma("foreign_keys=OFF");
	store.db.exec(sql);
	expect(api.list(turn)).toEqual([]);
	for (const table of [
		"local_training_attempts",
		"local_training_sources",
		"local_training_feedback",
	]) {
		expect(store.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
	}
});

function batch(origin: LearningProvenance, claimKey = CLAIM_KEY) {
	return { claim: { claimKey, claimRev: 1, source: origin }, applicability: [CONDITIONS] };
}

type Access = ReturnType<typeof beginLearningAccess>;
type Draft = Omit<Parameters<Access["write"]>[0], "sourceProofs">;

function prepare(access: Access, draft: Draft) {
	const sources = [draft.claim.source, ...(draft.evidence ?? []).map((item) => item.source)];
	const sourceProofs = sources.flatMap((item) => {
		const observed = access.readSource(item.span, item);
		return observed ? [observed.proof] : [];
	});
	return { ...draft, sourceProofs };
}

function write(access: Access, draft: Draft) {
	return access.write(prepare(access, draft));
}

function comparisonFixture(shape: "ordinary" | "pilot" = "pilot") {
	if (shape === "pilot") {
		store.close();
		store = openLearningPilotStore();
	}
	store.db.exec("INSERT INTO local_adaptive_learning VALUES (1,1,3)");
	function observation(key: string, day: number, body: string, repository = REPO) {
		source(key, { repository });
		const at = `2026-01-0${day}T00:00:00.000Z`;
		return store.db
			.prepare<[string, string, string, string], { id: number }>(
				`UPDATE memory_items SET body_text=?,created_at=?,updated_at=? WHERE import_key=? RETURNING id`,
			)
			.get(body, at, at, key)?.id;
	}
	const old = observation("old", 1, "Required TypeScript test shards skip ordinary pull requests");
	observation("noise", 2, "Test database upgrade migrations");
	observation(
		"other",
		3,
		"Required TypeScript test shards run ordinary pull requests",
		"other/repository",
	);
	const memoryId = observation(
		"new",
		4,
		"Required TypeScript test shards run ordinary pull requests",
	);
	observation("future", 5, "Required TypeScript test shards run ordinary pull requests");
	if (!old || !memoryId) throw new Error("Missing test observation");
	const grant = new AbortController();
	const proposal = { kind: "supersedes", confidence: 0.8, rationale: "The shard policy changed." };
	const compare = vi.fn(async (_request: { evidence: string; signal: AbortSignal }) => proposal);
	const options = {
		repository: REPO,
		memoryId,
		memoryRev: 1,
		preferenceVersion: 3,
		provider: "synthetic",
		requestedModel: "fixture",
		policyVersion: "1",
		grant: grant.signal,
		signal: new AbortController().signal,
		compare,
	};
	return { old, options, grant, proposal };
}

function backfillFixture() {
	store.close();
	const open = createComparisonPilot(directory);
	store = open();
	const { options, proposal } = comparisonFixture("ordinary");
	const historyGrant = new AbortController();
	const { repository, preferenceVersion, provider, requestedModel, policyVersion } = options;
	const history = {
		store,
		repository,
		preferenceVersion,
		provider,
		requestedModel,
		policyVersion,
		through: "2026-01-04T00:00:00.000Z",
		signal: historyGrant.signal,
	};
	const run = (budget = 16) =>
		runComparisonBackfill(store, { ...options, budget, history: { ...history, store } });
	return { run, historyGrant, options, history, proposal, open };
}

it("resumes a historical comparison after disk reopen and excludes future observations", async () => {
	const { run, open, options } = backfillFixture();
	expect(await run(2)).toEqual({ scanned: 2, saved: 0, failures: 0 });
	store.close();
	store = open();
	expect(await run()).toEqual({ scanned: 1, saved: 1, failures: 0 });
	expect(await run()).toEqual({ scanned: 0, saved: 0, failures: 0 });
	expect(options.compare).toHaveBeenCalledTimes(1);
	expect(store.db.prepare("SELECT from_id FROM project_learning_comparisons").pluck().get()).toBe(
		options.memoryId,
	);
});

it("stops the losing historical batch without rejecting or dispatching twice", async () => {
	const { run, options } = backfillFixture();
	await run(2);
	const results = await Promise.all([run(), run()]);
	expect(results).toContain(null);
	expect(options.compare).toHaveBeenCalledTimes(1);
	expect(
		store.db
			.prepare("SELECT count(*) FROM project_learning_comparisons WHERE result_json IS NOT NULL")
			.pluck()
			.get(),
	).toBe(1);
});

it("requires a separate history grant and a bounded work budget", async () => {
	const { run, options, history } = backfillFixture();
	expect(await runComparisonBackfill(store, { ...options, budget: 1 })).toBeNull();
	expect(await run(17)).toBeNull();
	history.repository = "other";
	expect(await run()).toBeNull();
	expect(options.compare).not.toHaveBeenCalled();
});

it("backs off historical failures across reopen without dispatching a completed pair twice", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const { run, options, open } = backfillFixture();
	options.compare.mockRejectedValueOnce(new Error("unavailable"));
	expect(await run()).toMatchObject({ failures: 1, saved: 0 });
	store.close();
	store = open();
	vi.setSystemTime(Date.now() + 59_999);
	expect(await run()).toMatchObject({ scanned: 0 });
	vi.setSystemTime(Date.now() + 1);
	expect(await run()).toMatchObject({ saved: 1 });
	vi.setSystemTime(Date.now() + 60_000);
	expect(await run()).toMatchObject({ saved: 0 });
	expect(options.compare).toHaveBeenCalledTimes(2);
});

it("allows a new observation to finish while historical inference is pending and revocable", async () => {
	const { run, options, proposal, historyGrant } = backfillFixture();
	const pending = Promise.withResolvers<typeof proposal>();
	options.compare.mockReturnValueOnce(pending.promise);
	await run(2);
	const historical = run();
	expect(options.compare).toHaveBeenCalledTimes(1);
	const future = store.db
		.prepare<[], { id: number }>("SELECT id FROM memory_items WHERE import_key='future'")
		.get();
	if (!future) throw new Error("Missing future observation");
	expect(await compareNewObservation(store, { ...options, memoryId: future.id })).toMatchObject({
		from: { id: future.id },
	});
	historyGrant.abort();
	expect(await historical).toBeNull();
	pending.resolve(proposal);
	expect(await run()).toBeNull();
	expect(
		store.db
			.prepare("SELECT from_id FROM project_learning_comparisons WHERE result_json IS NOT NULL")
			.pluck()
			.all(),
	).toEqual([future.id]);
});

it("rechecks the historical cutoff after asynchronous subscription preparation", async () => {
	const { options, history } = backfillFixture();
	const dispatch = vi.fn();
	const compare = {
		current: () => true,
		prepare: async () => {
			store.db.exec(
				"UPDATE memory_items SET updated_at='2026-01-07T00:00:00.000Z' WHERE import_key='new'",
			);
			return dispatch;
		},
	};
	expect(
		await runComparisonBackfill(store, { ...options, history, budget: 16, compare }),
	).toMatchObject({ saved: 0 });
	expect(dispatch).not.toHaveBeenCalled();
});

function workflowRepository() {
	return createWorkflowRepository(directory);
}

async function workflowFixture(
	seed: "older" | "newer" | "advisory" = "older",
	shape: "ordinary" | "pilot" = "pilot",
) {
	const { root, git, commit } = workflowRepository();
	const { options, old, grant } = comparisonFixture(shape);
	const repository = await gitIdentity(root, options.signal);
	if (!repository) throw new Error("Expected fixture identity");
	store.db
		.prepare(
			"UPDATE sessions SET metadata_json=? WHERE id IN (SELECT session_id FROM memory_items WHERE import_key IN ('new','old'))",
		)
		.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }));
	const edit = store.db.prepare("UPDATE memory_items SET body_text=? WHERE import_key=?");
	edit.run("CI job shards sets continue-on-error to true in .github/workflows/ci.yml.", "old");
	edit.run("CI job shards sets continue-on-error to false in .github/workflows/ci.yml.", "new");
	store.db.exec(`UPDATE memory_items SET title=body_text WHERE import_key='old';
		UPDATE memory_items SET title='Unverified replacement title' WHERE import_key='new'`);
	if (seed === "advisory")
		edit.run("CI job advisory sets continue-on-error to true in .github/workflows/ci.yml.", "new");
	if (seed !== "older")
		store.db.exec("UPDATE memory_items SET title=body_text WHERE import_key='new'");
	const saved = await compareNewObservation(store, { ...options, repository });
	if (!saved) throw new Error("Missing comparison");
	return { root, git, commit, options, old, grant, repository };
}

it("supplements only an exact request with room for both current jobs", async () => {
	const { root, git, commit, options, old, repository } = await workflowFixture("advisory");
	const pin = {
		root,
		repository,
		branch: "main",
		head: git("rev-parse", "HEAD"),
		signal: options.signal,
		grant: options.grant,
		preferenceVersion: 3,
	};
	const baseline = buildMemoryPackWithTrace(
		store,
		"CI job advisory",
		1,
		500,
		undefined,
		undefined,
		{ compressionMode: "off" },
		{ source: "opencode", hostSessionId: "workflow-pilot" },
	);
	expect(baseline.response.item_ids).toEqual([options.memoryId]);
	for (const query of [
		"CI job shards_extra continue-on-error",
		"CI job shards continue-on-error true",
		"CI job advisory continue-on-error",
	]) {
		baseline.trace.inputs.query = query;
		expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
	}
	baseline.trace.inputs.query = "CI job shards continue-on-error";
	const replay = await replayWorkflowSuccessor(store, baseline, pin);
	expect(replay?.candidate.action).toBe("supplement");
	expect(replay?.pack.item_ids).toEqual(expect.arrayContaining([old, options.memoryId]));
	const tight = structuredClone(baseline);
	if (!replay) throw new Error("Expected both jobs");
	expect(permittedRecallText(replay)).toBe(replay.pack.pack_text.trim());
	expect(permittedRecallText(replay, AbortSignal.abort())).toBe(replay.pack.pack_text.trim());
	const scoped = structuredClone(baseline);
	scoped.trace.inputs.project = "engine";
	scoped.trace.inputs.query = `${baseline.trace.inputs.query} engine`;
	expect((await replayWorkflowSuccessor(store, scoped, pin))?.candidate.action).toBe("supplement");
	for (const suffix of ["other", "engine file.ts", "engine engine", "true engine"]) {
		scoped.trace.inputs.query = `${baseline.trace.inputs.query} ${suffix}`;
		expect(await replayWorkflowSuccessor(store, scoped, pin)).toBeNull();
	}
	scoped.trace.inputs.project = null;
	for (const suffix of ["engine", "null"]) {
		scoped.trace.inputs.query = `${baseline.trace.inputs.query} ${suffix}`;
		expect(await replayWorkflowSuccessor(store, scoped, pin)).toBeNull();
	}
	tight.response.metrics.token_budget = replay.pack.pack_tokens - 1;
	expect(await replayWorkflowSuccessor(store, tight, pin)).toBeNull();
	commit("false");
	pin.head = git("rev-parse", "HEAD");
	expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
});

it("finds a successor only after the feature merges and until the setting reverts", async () => {
	const { root, git, commit, options, old, repository } = await workflowFixture();
	const inspect = async () => {
		const pin = {
			root,
			repository,
			branch: "main",
			head: git("rev-parse", "HEAD"),
			signal: options.signal,
		};
		const history = await readLearningBranchHistory(pin);
		if (!history) throw new Error("Missing branch snapshots");
		return verifyComparisonSuccessors(store, {
			...pin,
			history,
			seedId: old,
			preferenceVersion: 3,
			grant: options.grant,
		});
	};
	git("switch", "-qc", "feature");
	commit("false");
	git("switch", "-q", "main");
	expect(await inspect()).toMatchObject([{ action: "review" }]);
	git("merge", "--no-ff", "-qm", "Merge feature", "feature");
	expect(await inspect()).toMatchObject([{ action: "successor", successorId: options.memoryId }]);
	commit("true");
	expect(await inspect()).toMatchObject([{ action: "review" }]);
});

it.skipIf(process.platform === "win32")(
	"reads full repositories with Git 2.43 syntax and refuses partial clones",
	async () => {
		const { root, git } = workflowRepository();
		const signal = new AbortController().signal;
		const repository = await gitIdentity(root, signal);
		if (!repository) throw new Error("Expected fixture identity");
		const pin = { root, repository, branch: "main", head: git("rev-parse", "HEAD"), signal };
		const bin = join(directory, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh
for arg in "$@"; do
  if test "$arg" = "--no-lazy-fetch"; then exit 129; fi
done
export PATH="\${PATH#*:}"
exec git "$@"
`,
			{ mode: 0o700 },
		);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		expect((await readLearningBranchHistory(pin))?.snapshots).toHaveLength(1);
		git("config", "remote.origin.promisor", "true");
		expect(await readLearningBranchHistory(pin)).toBeNull();
	},
);

async function workflowReplayFixture(shape: "ordinary" | "pilot" = "pilot") {
	const { root, git, commit, options, old, repository, grant } = await workflowFixture(
		"older",
		shape,
	);
	commit("false");
	const pin = {
		root,
		repository,
		branch: "main",
		head: git("rev-parse", "HEAD"),
		signal: options.signal,
		grant: options.grant,
		preferenceVersion: 3,
	};
	const retrieve = (limit = 1, hostSessionId = "workflow-pilot") =>
		buildMemoryPackWithTrace(
			store,
			"CI job shards true",
			limit,
			500,
			undefined,
			undefined,
			{ compressionMode: "off" },
			{ source: "opencode", hostSessionId },
		);
	return { pin, retrieve, old, options, git, grant };
}

function toggleComparisonPilot(enabled: boolean) {
	const delivery = beginLearningDelivery(store);
	const previous = delivery.preferences({ kind: "preferences" })?.adaptive;
	if (!previous) throw new Error("Missing pilot preference");
	const result = delivery.preferences({ kind: "setAdaptive", binding: previous.binding, enabled });
	expect(result?.adaptive.enabled).toBe(enabled);
}

it.each(["advance", "checkout", "grant", "off/on", "withdraw", "close"] as const)(
	"uses prepared workflow evidence synchronously until %s",
	async (change) => {
		const { pin, retrieve, options, git, grant } = await workflowReplayFixture();
		const baseline = retrieve();
		const replay = await prepareWorkflowReplay(store, pin);
		if (!replay) throw new Error("Missing prepared workflow");
		expect(replay(baseline)?.pack.item_ids).toEqual([options.memoryId]);
		switch (change) {
			case "advance":
				git("commit", "--allow-empty", "-qm", "Advance main");
				break;
			case "checkout":
				git("switch", "-qc", "other");
				break;
			case "grant":
				grant.abort();
				break;
			case "off/on":
				toggleComparisonPilot(false);
				toggleComparisonPilot(true);
				break;
			case "withdraw":
				store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(options.memoryId);
				break;
			case "close":
				store.close();
				break;
		}
		expect(replay(baseline)).toBeNull();
		expect(options.compare).toHaveBeenCalledOnce();
	},
);

it.each(["advance", "off/on", "grant", "close", "abort during renewal"] as const)(
	"stops background workflow renewal on %s",
	async (change) => {
		const { pin, git, grant, options } = await workflowReplayFixture();
		const lifetime = new AbortController();
		const cancel = vi.fn();
		const schedule = vi.fn((_delay: number, _job: () => Promise<void>) => cancel);
		const supervisor = await createRecallSupervisor(store, pin.root, lifetime.signal, pin, {
			schedule,
		});
		await supervisor.refresh(store);
		expect(schedule).toHaveBeenCalledOnce();
		expect(supervisor.snapshot()).toBeDefined();
		const job = schedule.mock.calls[0]?.[1];
		if (!job) throw new Error("Missing renewal");
		const history = vi.spyOn(branchSnapshots, "readLearningBranchHistory");
		switch (change) {
			case "advance":
				git("commit", "--allow-empty", "-qm", "Advance main");
				pin.head = git("rev-parse", "HEAD");
				break;
			case "off/on":
				toggleComparisonPilot(false);
				toggleComparisonPilot(true);
				break;
			case "grant":
				grant.abort();
				expect(cancel).toHaveBeenCalledOnce();
				break;
			case "close":
				store.close();
				break;
			case "abort during renewal":
				history.mockImplementationOnce(async () => {
					lifetime.abort();
					return null;
				});
				break;
		}
		await job();
		expect(supervisor.snapshot()).toBeUndefined();
		expect(schedule).toHaveBeenCalledOnce();
		expect(history).toHaveBeenCalledTimes(change === "abort during renewal" ? 1 : 0);
		expect(options.compare).toHaveBeenCalledOnce();
		lifetime.abort();
	},
);

it("does not reschedule a successful renewal if its grant expires before publication", async () => {
	const { pin, grant } = await workflowReplayFixture();
	const schedule = vi.fn((_delay: number, _job: () => Promise<void>) => vi.fn());
	const supervisor = await createRecallSupervisor(store, pin.root, pin.signal, pin, { schedule });
	const job = schedule.mock.calls[0]?.[1];
	if (!job) throw new Error("Missing renewal");
	const prepare = workflowReplay.prepareWorkflowReplay;
	const renewed = vi
		.spyOn(workflowReplay, "prepareWorkflowReplay")
		.mockImplementationOnce(async (...args) => {
			const replay = await prepare(...args);
			grant.abort();
			return replay;
		});
	await job();
	expect(renewed).toHaveResolvedWith(expect.any(Function));
	expect(schedule).toHaveBeenCalledOnce();
	expect(supervisor.snapshot()).toBeUndefined();
});

it("rejects a ref that changes after reading history but before preparation completes", async () => {
	const { pin, git } = await workflowReplayFixture();
	const read = branchSnapshots.readLearningBranchHistory;
	const spy = vi
		.spyOn(branchSnapshots, "readLearningBranchHistory")
		.mockImplementationOnce(async (request) => {
			const history = await read(request);
			git("commit", "--allow-empty", "-qm", "Advance during discovery");
			return history;
		});
	try {
		expect(await prepareWorkflowReplay(store, pin)).toBeNull();
		expect(spy).toHaveBeenCalledOnce();
		expect(git("rev-parse", "HEAD")).not.toBe(pin.head);
	} finally {
		spy.mockRestore();
	}
});

it("rejects other branches and unsupported workflow pack sizes", async () => {
	const { pin, retrieve, git } = await workflowReplayFixture();
	const replay = await prepareWorkflowReplay(store, pin);
	if (!replay) throw new Error("Missing prepared workflow");
	const baseline = retrieve();
	const empty = structuredClone(baseline);
	empty.response.rendered_items = [];
	expect(replay(empty)).toBeNull();
	const oversized = structuredClone(baseline);
	oversized.response.items = Array(33).fill(baseline.response.items[0]);
	expect(replay(oversized)).toBeNull();
	git("switch", "-qc", "feature");
	expect(replay(baseline)).toBeNull();
	expect(await prepareWorkflowReplay(store, { ...pin, branch: "feature" })).toBeNull();
});

it("requires a current preference and loose main when Git packs refs", async () => {
	const { pin, git, retrieve } = await workflowReplayFixture();
	expect(await prepareWorkflowReplay(store, { ...pin, preferenceVersion: 2 })).toBeNull();
	const baseline = retrieve();
	const replay = await prepareWorkflowReplay(store, pin);
	expect(replay?.(baseline)).toBeTruthy();
	git("pack-refs", "--all", "--no-prune");
	expect(replay?.(baseline)).toBeNull();
	const refreshed = await prepareWorkflowReplay(store, pin);
	expect(refreshed?.(baseline)).toBeTruthy();
	git("pack-refs", "--all");
	expect(await prepareWorkflowReplay(store, pin)).toBeNull();
});

it("does not prepare an ordinary store for workflow projection", async () => {
	const { root, git } = workflowRepository();
	const { options } = comparisonFixture("ordinary");
	const repository = await gitIdentity(root, options.signal);
	if (!repository) throw new Error("Missing repository");
	const pin = { ...options, root, repository, branch: "main", head: git("rev-parse", "HEAD") };
	expect(await prepareWorkflowReplay(store, pin)).toBeNull();
});

it("restores ordinary recall after opt-out and restart without reusing a prior comparison grant", async () => {
	store.close();
	const open = createComparisonPilot(directory);
	store = open();
	const { pin, retrieve, old, options } = await workflowReplayFixture("ordinary");
	const history = () =>
		store.db.prepare("SELECT * FROM project_learning_comparisons ORDER BY id").all();
	const baseline = retrieve();
	const ordinary = baseline.response.pack_text;
	const saved = history();
	expect(saved).toHaveLength(1);
	expect(baseline.response.item_ids).toEqual([old]);
	const before = await replayWorkflowSuccessor(store, baseline, pin);
	expect(before?.pack.item_ids).toEqual([options.memoryId]);
	expect(before?.pack.pack_text).not.toBe(ordinary);
	toggleComparisonPilot(false);
	expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
	store.close();
	store = open();
	const fresh = retrieve(1, "after-restart");
	expect(fresh.response.pack_text).toBe(ordinary);
	expect(await replayWorkflowSuccessor(store, fresh, pin)).toBeNull();
	expect(history()).toEqual(saved);
	toggleComparisonPilot(true);
	const resumed = retrieve(1, "after-reenable");
	expect(resumed.response.pack_text).toBe(ordinary);
	expect(await replayWorkflowSuccessor(store, resumed, pin)).toBeNull();
	const renewed = { ...pin, grant: new AbortController().signal, preferenceVersion: 5 };
	expect(await replayWorkflowSuccessor(store, resumed, renewed)).toBeNull();
	expect(await compareNewObservation(store, { ...options, repository: pin.repository })).toBeNull();
	expect(options.compare).toHaveBeenCalledTimes(1);
	expect(history()).toEqual(saved);
	const result = await compareNewObservation(store, { ...options, ...renewed });
	expect(result?.to.id).toBe(old);
	expect((await replayWorkflowSuccessor(store, resumed, renewed))?.pack.item_ids).toEqual([
		options.memoryId,
	]);
	expect(await replayWorkflowSuccessor(store, resumed, pin)).toBeNull();
	expect(history()).toEqual(expect.arrayContaining(saved));
});

it.each(["competing comparison", "withdrawn alternative", "advanced checkout", "computed value"])(
	"revalidates the earlier checkout fact after %s",
	async (change) => {
		const { root, git, commit, options, old, repository } = await workflowFixture("newer");
		const pin = {
			root,
			repository,
			branch: "main",
			head: git("rev-parse", "HEAD"),
			signal: options.signal,
			grant: options.grant,
			preferenceVersion: 3,
		};
		const baseline = buildMemoryPackWithTrace(
			store,
			"CI job shards false",
			1,
			500,
			undefined,
			undefined,
			{ compressionMode: "off" },
			{ source: "opencode", hostSessionId: "workflow-pilot" },
		);
		expect(baseline.response.item_ids).toEqual([options.memoryId]);
		const replay = await replayWorkflowSuccessor(store, baseline, pin);
		expect(replay?.candidate.action).toBe("checkout");
		expect(replay?.pack.item_ids).toEqual([old]);
		if (change === "withdrawn alternative")
			store.db.exec("DELETE FROM memory_items WHERE import_key='old'");
		if (change === "advanced checkout") commit("false");
		if (change === "computed value") {
			commit("expression");
			pin.head = git("rev-parse", "HEAD");
		}
		if (change === "competing comparison") {
			await compareNewObservation(store, { ...options, repository, policyVersion: "another" });
			expect(
				store.db.prepare("SELECT count(*) FROM project_learning_comparisons").pluck().get(),
			).toBe(2);
		}
		expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
	},
);

it.each(["complete", "pending", "corrupt"])(
	"rechecks checkout recovery with %s history after re-enabling",
	async (history) => {
		const { root, git, options, old, repository } = await workflowFixture("newer");
		const pin = {
			root,
			repository,
			branch: "main",
			head: git("rev-parse", "HEAD"),
			signal: options.signal,
			grant: options.grant,
			preferenceVersion: 3,
		};
		const baseline = buildMemoryPackWithTrace(
			store,
			"CI job shards false",
			1,
			500,
			undefined,
			undefined,
			{ compressionMode: "off" },
			{ source: "opencode", hostSessionId: "renewed" },
		);
		const prior = await replayWorkflowSuccessor(store, baseline, pin);
		if (!prior) throw new Error("Expected initial comparison");
		if (history === "pending")
			store.db.exec("UPDATE project_learning_comparisons SET result_json=NULL");
		if (history === "corrupt")
			store.db.exec(`UPDATE project_learning_comparisons SET input_json='{}'`);
		toggleComparisonPilot(false);
		toggleComparisonPilot(true);
		const renewed = { ...pin, grant: new AbortController().signal, preferenceVersion: 5 };
		expect(await replayWorkflowSuccessor(store, baseline, renewed)).toBeNull();
		const saved = await compareNewObservation(store, { ...options, ...renewed });
		expect(saved?.to.id).toBe(old);
		expect(saved?.id).not.toBe(prior.candidate.id);
		expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
		const replay = await replayWorkflowSuccessor(store, baseline, renewed);
		if (history === "corrupt") expect(replay).toBeNull();
		else
			expect(replay?.candidate).toMatchObject({
				action: "checkout",
				id: saved?.id,
				successorId: old,
			});
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_comparisons").pluck().get(),
		).toBe(2);
	},
);

it("renders only the verified successor at the ordinary budget and rechecks the pinned branch", async () => {
	const { pin, retrieve, old, options, git, grant } = await workflowReplayFixture();
	const baseline = retrieve();
	expect(baseline.response.item_ids).toEqual([old]);
	const original = structuredClone(baseline.response);
	const replay = await replayWorkflowSuccessor(store, baseline, pin);
	expect(replay?.pack.item_ids).toEqual([options.memoryId]);
	expect(replay?.pack.pack_text).toContain(
		"CI job shards sets continue-on-error to false in .github/workflows/ci.yml.",
	);
	expect(replay?.pack.pack_text).not.toMatch(
		/Unverified replacement title|shard policy changed|to true/,
	);
	expect(replay?.pack.pack_tokens).toBeLessThanOrEqual(500);
	expect(baseline.response).toEqual(original);
	const narrow = structuredClone(baseline);
	narrow.response.metrics.token_budget = 1;
	expect(await replayWorkflowSuccessor(store, narrow, pin)).toBeNull();
	git("switch", "-qc", "other");
	expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
	git("switch", "-q", "main");
	grant.abort();
	expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
});

it("preserves separate rationale while replacing a verified workflow fact", async () => {
	const { pin, retrieve, old, options } = await workflowReplayFixture();
	source("rationale", { repository: pin.repository });
	store.db.exec(
		`UPDATE memory_items SET title='CI job shards true',body_text='Keep fast checks separate for prompt feedback.' WHERE import_key='rationale'`,
	);
	const baseline = retrieve(2);
	expect(baseline.response.item_ids).toContain(old);
	expect(baseline.response.item_ids).not.toContain(options.memoryId);
	expect(baseline.response.pack_text).toContain("Keep fast checks separate");
	const replay = await replayWorkflowSuccessor(store, baseline, pin);
	expect(replay?.pack.pack_text).toContain("Keep fast checks separate");
	expect(replay?.pack.item_ids).toContain(options.memoryId);
});

it.each(["pending", "contradiction", "withdrawn source"])(
	"declines workflow projection with %s",
	async (change) => {
		const { pin, retrieve, options } = await workflowReplayFixture();
		const baseline = retrieve();
		if (change === "withdrawn source")
			store.db.exec("DELETE FROM memory_items WHERE import_key='new'");
		else {
			await compareNewObservation(store, {
				...options,
				repository: pin.repository,
				policyVersion: "another",
				compare: async () =>
					change === "pending"
						? null
						: { kind: "contradicts", confidence: null, rationale: "Conflict" },
			});
			expect(
				store.db.prepare("SELECT count(*) FROM project_learning_comparisons").pluck().get(),
			).toBe(2);
		}
		expect(await replayWorkflowSuccessor(store, baseline, pin)).toBeNull();
	},
);

it("keeps later evidence without proving a transition across an unsupported YAML alias", async () => {
	const { root, git, commit } = workflowRepository();
	const signal = new AbortController().signal;
	const repository = await gitIdentity(root, signal);
	if (!repository) throw new Error("Expected fixture identity");
	commit("&setting true\n    if: *setting");
	commit("false");
	commit("true");
	const pin = { root, repository, branch: "main", head: git("rev-parse", "HEAD"), signal };
	const history = await readLearningBranchHistory(pin);
	expect(history?.snapshots.map((snapshot) => snapshot.facts.length)).toEqual([2, 0, 2, 2]);
});

it("rejects stale checkout pins and ignores computed job settings", async () => {
	const { root, git, commit } = workflowRepository();
	const signal = new AbortController().signal;
	const repository = await gitIdentity(root, signal);
	if (!repository) throw new Error("Expected fixture identity");
	const pin = { root, repository, branch: "main", head: git("rev-parse", "HEAD"), signal };
	commit(`\${{ matrix.optional }}`);
	expect(await readLearningBranchHistory(pin)).toBeNull();
	const current = { ...pin, head: git("rev-parse", "HEAD") };
	expect(await readLearningBranchHistory({ ...current, repository: "other" })).toBeNull();
	expect(await readLearningBranchHistory({ ...current, signal: AbortSignal.abort() })).toBeNull();
	const history = await readLearningBranchHistory(current);
	expect(history?.snapshots.at(-1)?.facts).toEqual([
		{
			subject: ".github/workflows/ci.yml:jobs.advisory.continue-on-error",
			body: "CI job advisory sets continue-on-error to true in .github/workflows/ci.yml.",
		},
	]);
	git("switch", "-qc", "other");
	expect(await readLearningBranchHistory(current)).toBeNull();
});

async function verificationFixture(kind = "supersedes") {
	const { options, old, grant, proposal } = comparisonFixture();
	proposal.kind = kind;
	const saved = await compareNewObservation(store, options);
	if (!saved) throw new Error("Expected comparison");
	const subject = "required/shards";
	const before = {
		commit: "base",
		firstParent: null,
		facts: [{ subject, body: "Required TypeScript test shards skip ordinary pull requests" }],
	};
	const after = {
		commit: "merged",
		firstParent: "base",
		facts: [{ subject, body: "Required TypeScript test shards run ordinary pull requests" }],
	};
	const history = { repository: REPO, branch: "main", snapshots: [before, after] };
	const request = {
		repository: REPO,
		branch: "main",
		head: "merged",
		history,
		grant: grant.signal,
		seedId: old,
		preferenceVersion: 3,
	};
	return { request, before, after, grant, saved, options };
}

it("finds the merged successor outside the single ordinary seed without promoting either observation", async () => {
	const { request, saved, options } = await verificationFixture();
	expect(verifyComparisonSuccessors(store, request)).toEqual([
		{
			action: "successor",
			id: saved.id,
			successorId: options.memoryId,
			proofId: expect.stringMatching(/^[a-f0-9]{64}$/),
		},
	]);
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
});

it.each([
	"unmerged",
	"reverted",
	"advisory",
	"different branch",
	"ambiguous",
	"earlier body still current",
	"intervening",
	"disconnected",
])("withholds an %s change from successor retrieval", async (change) => {
	const { request, before, after, saved } = await verificationFixture();
	if (change === "unmerged") request.history.snapshots = [before];
	if (change === "reverted") {
		request.head = "revert";
		request.history.snapshots.push({ ...before, commit: request.head, firstParent: "merged" });
	}
	if (change === "advisory") after.facts[0].subject = "advisory/shards";
	if (change === "different branch") request.branch = "feature";
	if (change === "ambiguous") after.facts.push({ ...after.facts[0], subject: "other" });
	if (change === "earlier body still current")
		after.facts.push({ ...before.facts[0], subject: "other" });
	if (change === "disconnected") after.firstParent = "other";
	if (change === "intervening") {
		after.firstParent = "other";
		request.history.snapshots.splice(1, 0, { commit: "other", firstParent: "base", facts: [] });
	}
	expect(verifyComparisonSuccessors(store, request)).toEqual([
		{ action: "review", kind: "supersedes", id: saved.id },
	]);
});

it.each(["qualifies", "contradicts", "unrelated", "abstain"])(
	"does not infer a replacement from %s",
	async (kind) => {
		const { request, saved } = await verificationFixture(kind);
		const result = verifyComparisonSuccessors(store, request);
		if (kind === "qualifies") expect(result).toEqual([{ id: saved.id, action: "keep", kind }]);
		else if (kind === "contradicts")
			expect(result).toEqual([{ id: saved.id, action: "review", kind }]);
		else expect(result).toEqual([]);
	},
);

it("withholds a candidate when another comparison disputes the transition or cannot be read", async () => {
	const { request, options } = await verificationFixture();
	const other = await compareNewObservation(store, {
		...options,
		policyVersion: "2",
		compare: async () => ({ kind: "contradicts", confidence: null, rationale: "Unresolved" }),
	});
	if (!other) throw new Error("Expected opposing comparison");
	expect(verifyComparisonSuccessors(store, request).map((item) => item.action)).toEqual([
		"review",
		"review",
	]);
	store.db
		.prepare("UPDATE project_learning_comparisons SET result_json='broken' WHERE id=?")
		.run(other.id);
	expect(verifyComparisonSuccessors(store, request)).toEqual([]);
});

it.each(["grant", "source", "preference"])(
	"rechecks %s before revealing a successor",
	async (change) => {
		const { request, grant } = await verificationFixture();
		if (change === "grant") grant.abort();
		if (change === "source") store.db.exec("DELETE FROM memory_items WHERE import_key='new'");
		if (change === "preference") store.db.exec("UPDATE local_adaptive_learning SET version=5");
		expect(verifyComparisonSuccessors(store, request)).toEqual([]);
	},
);

function comparisonSchedule(shape: "pilot" | "ordinary" = "pilot") {
	const { options, proposal, grant } = comparisonFixture(shape);
	store.db.exec("DELETE FROM memory_items WHERE import_key='future'");
	let next: (() => Promise<void>) | undefined;
	const clock = {
		now: () => Date.now(),
		schedule(_delay: number, job: () => Promise<void>) {
			next = job;
			return () => {
				next = undefined;
			};
		},
	};
	const onError = vi.fn();
	function start() {
		const runner = createComparisonMaintenance(store, {
			...options,
			clock,
			onError,
			since: "2026-01-04T00:00:00.000Z",
		});
		if (!runner) throw new Error("Expected pilot schedule");
		runner.start();
		return runner;
	}
	function tick() {
		const job = next;
		if (!job) throw new Error("Expected scheduled comparison");
		next = undefined;
		return job();
	}
	return { options, proposal, start, tick, onError, grant };
}

function observerSchedule(cli: "claude" | "codex" = "codex") {
	const { options, grant, proposal } = comparisonFixture();
	store.db.exec("DELETE FROM memory_items WHERE import_key='future'");
	const run = vi.fn(async () => ({
		proposal,
		reportedModel: null,
		requestedEffort: "high" as const,
		reportedEffort: null,
		inputTokens: 99,
		outputTokens: 24,
	}));
	const prepare = vi.spyOn(subscriptions, "preflightComparison").mockResolvedValue(run);
	const onError = vi.fn();
	const config = { observerRuntime: `${cli}_sidecar` };
	let tick: (() => Promise<void>) | undefined;
	const runtime = {
		observer: () => config,
		emptyDirectory: join(directory, "never-opened"),
		signal: options.signal,
		onError,
		clock: {
			now: () => Date.now(),
			schedule(_delay: number, job: () => Promise<void>) {
				tick = job;
				return () => {
					tick = undefined;
				};
			},
		},
		permission: {
			store,
			repository: REPO,
			preferenceVersion: 3,
			since: "2026-01-04T00:00:00.000Z",
			cli,
			signal: grant.signal,
		},
	};
	function start() {
		const runner = createObserverComparisonMaintenance(store, runtime);
		if (!runner) throw new Error("Expected comparison maintenance");
		runner.start();
		return runner;
	}
	function visit() {
		if (!tick) throw new Error("Expected scheduled visit");
		return tick();
	}
	return { prepare, run, runtime, grant, config, start, visit, onError };
}

it.each(["claude", "codex"] as const)(
	"uses the permitted %s observer subscription once and persists usage",
	async (cli) => {
		const { start, visit, prepare, run } = observerSchedule(cli);
		const runner = start();
		await visit();
		await runner.stop();
		const resumed = start();
		await visit();
		await resumed.stop();
		expect(prepare).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ cli }),
			expect.any(AbortSignal),
		);
		expect(run).toHaveBeenCalledTimes(1);
		const saved = store.db
			.prepare<[], { input_json: string; result_json: string }>(
				"SELECT input_json,result_json FROM project_learning_comparisons",
			)
			.get();
		expect(JSON.parse(saved?.input_json ?? "null")).toMatchObject({
			provider: cli,
			requestedModel: subscriptions.subscriptionModels[cli],
		});
		expect(JSON.parse(saved?.result_json ?? "null")).toMatchObject({
			reportedModel: null,
			requestedEffort: "high",
			inputTokens: 99,
			outputTokens: 24,
			costUsdMicros: null,
		});
	},
);

it("never treats capture settings as permission or replaces an unsupported observer command", () => {
	const { runtime, prepare } = observerSchedule();
	expect(
		createObserverComparisonMaintenance(store, { ...runtime, permission: undefined }),
	).toBeUndefined();
	for (const config of [
		{ observerRuntime: "api_key" },
		{ observerRuntime: "api_http" },
		{ observerRuntime: "claude_sidecar" },
		{ observerRuntime: "codex_sidecar", codexCommand: ["custom"] },
	]) {
		expect(
			createObserverComparisonMaintenance(store, { ...runtime, observer: () => config }),
		).toBeUndefined();
	}
	expect(prepare).not.toHaveBeenCalled();
});

it.each(["grant", "off/on", "earlier", "newer", "runtime", "unavailable"])(
	"withholds evidence after %s during subscription preflight",
	async (change) => {
		const { start, visit, prepare, run, grant, config, onError } = observerSchedule();
		prepare.mockImplementationOnce(async () => {
			if (change === "grant") grant.abort();
			if (change === "runtime") config.observerRuntime = "api_key";
			if (change === "off/on") store.db.exec("UPDATE local_adaptive_learning SET version=5");
			if (change === "earlier") store.db.exec("DELETE FROM memory_items WHERE import_key='old'");
			if (change === "newer")
				store.db.exec("UPDATE memory_items SET title='edited' WHERE import_key='new'");
			if (change === "unavailable") throw new Error("subscription unavailable");
			return run;
		});
		const runner = start();
		await visit();
		await runner.stop();
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(run).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(change === "unavailable" ? 1 : 0);
		expect(store.db.prepare("SELECT * FROM project_learning_comparisons").all()).toEqual([]);
	},
);

it("skips unchanged idle walks but notices writes behind the live cursor", async () => {
	const { start, visit, runtime, run } = observerSchedule();
	const visits = vi.spyOn(comparisons, "compareNewObservation");
	let now = Date.now();
	runtime.clock.now = () => now;
	const runner = start();
	try {
		await visit();
		now += 60_000;
		await visit();
		await visit();
		visits.mockClear();
		now += 60_000;
		await visit();
		expect(visits).not.toHaveBeenCalled();
		store.db.exec(
			"UPDATE memory_items SET body_text=body_text || ' revised',rev=rev+1 WHERE import_key='new'",
		);
		now += 60_000;
		await visit();
		expect(run).toHaveBeenCalledTimes(2);
	} finally {
		await runner.stop();
	}
});

it("keeps retrying failed preflight even without a database change", async () => {
	const { start, visit, runtime, prepare, run } = observerSchedule();
	prepare.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
	let now = Date.now();
	runtime.clock.now = () => now;
	const runner = start();
	try {
		await visit();
		now += 60_000;
		await visit();
		await visit();
		expect(run).not.toHaveBeenCalled();
		now += 60_000;
		await visit();
		expect(run).toHaveBeenCalledTimes(1);
	} finally {
		await runner.stop();
	}
});

it("expires in-flight answers and retries on the scheduler's wall clock", async () => {
	const { runtime, start, visit, run, prepare } = observerSchedule();
	let now = Date.parse("2025-01-01T00:00:00Z");
	runtime.clock.now = () => now;
	const answer = run.getMockImplementation();
	if (!answer) throw new Error("Missing fixture response");
	run.mockImplementationOnce(async () => {
		now += 60_000;
		return answer();
	});
	const runner = start();
	try {
		await visit();
		expect(run).toHaveBeenCalledTimes(1);
		const status = store.db.prepare(
			"SELECT attempts,retry_at,result_json IS NOT NULL AS saved FROM project_learning_comparisons",
		);
		expect(status.get()).toEqual({ attempts: 1, retry_at: now, saved: 0 });
		await visit();
		expect(prepare).toHaveBeenCalledTimes(2);
		expect(status.get()).toEqual({ attempts: 2, retry_at: now + 60_000, saved: 1 });
	} finally {
		await runner.stop();
	}
});

it("does not preflight a subscription when learning is off", async () => {
	const { start, visit, prepare } = observerSchedule();
	store.db.exec("UPDATE local_adaptive_learning SET enabled=0");
	const runner = start();
	await visit();
	await runner.stop();
	expect(prepare).not.toHaveBeenCalled();
});

it("starts the subscription under the renewed lease and withholds a result after a runtime change", async () => {
	const { start, visit, run, config } = observerSchedule();
	run.mockImplementationOnce(async () => {
		expect(store.db.inTransaction).toBe(true);
		expect(
			store.db.prepare("SELECT attempts FROM project_learning_comparisons").pluck().get(),
		).toBe(1);
		await Promise.resolve();
		expect(store.db.inTransaction).toBe(false);
		config.observerRuntime = "api_http";
		return {
			proposal: { kind: "unrelated", confidence: 0.9, rationale: "Separate jobs" },
			reportedModel: null,
			requestedEffort: "high",
			reportedEffort: null,
			inputTokens: 99,
			outputTokens: 24,
		};
	});
	const runner = start();
	await visit();
	await runner.stop();
	expect(run).toHaveBeenCalledTimes(1);
	expect(config.observerRuntime).toBe("api_http");
	expect(
		store.db.prepare("SELECT result_json FROM project_learning_comparisons").pluck().get(),
	).toBeNull();
});

it("automatically compares a new revision once across disk and schedule restarts", async () => {
	store.close();
	const open = createComparisonPilot(directory);
	store = open();
	expect(isLearningPilotStore(store)).toBe(false);
	const { options, start, tick, proposal } = comparisonSchedule("ordinary");
	const first = start();
	await tick();
	await first.stop();
	store.close();
	store = open();
	const second = start();
	await tick();
	await second.stop();
	expect(options.compare).toHaveBeenCalledTimes(1);
	const id = store.db
		.prepare<[], string>("SELECT id FROM project_learning_comparisons")
		.pluck()
		.get();
	if (!id) throw new Error("Expected saved comparison");
	const records = beginComparisonStore(store, REPO, options.signal);
	expect(records.replay(id)).toMatchObject({
		result: { proposal, costUsdMicros: null, reportedModel: null },
	});
	store.db.exec("UPDATE local_adaptive_learning SET enabled=0, version=4");
	expect(records.replay(id)).toBeNull();
});

it("does not schedule comparisons on an ordinary disk store", () => {
	const { start } = comparisonSchedule("ordinary");
	expect(start).toThrow("Expected pilot schedule");
});

it.each(["opt-out", "grant withdrawal"])(
	"does not save a scheduled response after %s",
	async (change) => {
		const { options, start, tick, proposal, grant } = comparisonSchedule();
		const pending = Promise.withResolvers<typeof proposal>();
		options.compare.mockReturnValueOnce(pending.promise);
		const runner = start();
		const active = tick();
		expect(options.compare).toHaveBeenCalledTimes(1);
		if (change === "opt-out")
			store.db.exec("UPDATE local_adaptive_learning SET enabled=0,version=4");
		else grant.abort();
		pending.resolve(proposal);
		await active;
		await runner.stop();
		expect(
			store.db.prepare("SELECT result_json FROM project_learning_comparisons").pluck().get(),
		).toBeNull();
	},
);

it("compares a newly committed observation even when a previous result is malformed", async () => {
	const { options, start, tick } = comparisonSchedule();
	const runner = start();
	await tick();
	const row = store.db
		.prepare<[], { id: string }>("SELECT id FROM project_learning_comparisons")
		.get();
	if (!row) throw new Error("Expected saved comparison");
	store.db.exec("UPDATE project_learning_comparisons SET result_json='sensitive broken result'");
	const records = beginComparisonStore(store, REPO, options.signal);
	expect(() => records.replay(row.id)).toThrow(/^invalid_learning_comparison$/);
	store.db.transaction(() => {
		source("incoming");
		store.db.exec(`UPDATE memory_items SET title='New policy',body_text='Required TypeScript test jobs',
			created_at='2026-01-06T00:00:00.000Z',updated_at='2026-01-06T00:00:00.000Z' WHERE import_key='incoming'`);
	})();
	await tick();
	await runner.stop();
	expect(options.compare).toHaveBeenCalledTimes(2);
	expect(options.compare.mock.calls[1]?.[0].evidence).toContain("New policy");
});

it("stops a pending comparison even if the provider ignores the signal", async () => {
	const { options, start, tick, proposal } = comparisonSchedule();
	const pending = Promise.withResolvers<typeof proposal>();
	options.compare.mockReturnValueOnce(pending.promise);
	const runner = start();
	const active = tick();
	expect(options.compare).toHaveBeenCalledTimes(1);
	await runner.stop();
	pending.resolve(proposal);
	await active;
	expect(
		store.db.prepare("SELECT result_json FROM project_learning_comparisons").pluck().get(),
	).toBeNull();
});

it("backs off after a failed call and retries after a restart without duplicate dispatch", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const { options, start, tick, onError } = comparisonSchedule();
	options.compare.mockRejectedValueOnce(new Error("synthetic failure"));
	const runner = start();
	await tick();
	expect(onError).toHaveBeenCalledWith();
	await runner.stop();
	const retry = start();
	await tick();
	expect(options.compare).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(60_001);
	await tick();
	await tick();
	await retry.stop();
	expect(options.compare).toHaveBeenCalledTimes(2);
	expect(
		store.db
			.prepare("SELECT attempts FROM project_learning_comparisons WHERE result_json IS NOT NULL")
			.pluck()
			.get(),
	).toBe(2);
});

function diskComparison() {
	const { old, options, proposal } = comparisonFixture("ordinary");
	const access = beginLearningAccess(store, REPO);
	const pair = access.useShadowReads((read) => {
		const ref = (id: number) => {
			const stamp = read.comparisonStamp(id);
			if (!stamp) throw new Error("Expected comparison source");
			return { id, rev: 1, stamp };
		};
		return {
			from: ref(options.memoryId),
			to: ref(old),
			provider: options.provider,
			requestedModel: options.requestedModel,
			policyVersion: options.policyVersion,
			preferenceVersion: options.preferenceVersion,
		};
	});
	const result = {
		proposal: learningProposal.parse(proposal),
		elapsedMs: 10,
		reportedModel: null,
		inputTokens: null,
		outputTokens: null,
		costUsdMicros: null,
	};
	const records = beginComparisonStore(store, REPO, options.signal);
	const lease = records.reserve(pair, 0);
	if (!lease) throw new Error("Expected lease");
	return { pair, result, records, lease, signal: options.signal };
}

it("retains a single proposal across disk reopen and rejects stale lease completions", () => {
	const { pair, result, records, lease, signal } = diskComparison();
	expect(records.reserve(pair, 59_999)).toBeNull();
	expect(records.complete(lease, result, 60_000)).toBe(false);
	const replacement = records.reserve(pair, 60_000);
	if (!replacement) throw new Error("Missing retry");
	expect(records.complete(lease, result, 60_001)).toBe(false);
	expect(records.complete(replacement, result, 60_001)).toBe(true);
	reopenCaptureStore("legacy");
	const reopened = beginComparisonStore(store, REPO, signal);
	expect(reopened.replay(lease.id)).toEqual({ input: pair, result });
	expect(reopened.reserve(pair, 180_000)).toBeNull();
	expect(beginComparisonStore(store, "other/repository", signal).replay(lease.id)).toBeNull();
});

it("limits repeated provider attempts per pair and policy", () => {
	const { records, pair } = diskComparison();
	expect(records.reserve(pair, 60_000)).not.toBeNull();
	expect(records.reserve(pair, 120_000)).not.toBeNull();
	expect(records.reserve(pair, 180_000)).toBeNull();
	expect(records.reserve({ ...pair, policyVersion: "2" }, 180_000)).not.toBeNull();
});

it.each(["old", "new"])("purges a comparison when a raw writer erases %s", (key) => {
	const { records, lease, result } = diskComparison();
	expect(records.complete(lease, result, 1)).toBe(true);
	const raw = new Database(path);
	try {
		raw.pragma("foreign_keys = OFF");
		raw.pragma("recursive_triggers = OFF");
		raw.prepare("DELETE FROM memory_items WHERE import_key=?").run(key);
		expect(raw.prepare("SELECT * FROM project_learning_comparisons").all()).toEqual([]);
	} finally {
		raw.close();
	}
});

it("does not dispatch from an ordinary store even when learning is enabled", async () => {
	const { options } = comparisonFixture("ordinary");
	expect(await compareNewObservation(store, options)).toBeNull();
	expect(options.compare).not.toHaveBeenCalled();
});

it("rejects a provider response that attempts to choose the earlier revision", async () => {
	const { options, proposal } = comparisonFixture();
	const compare = vi.fn(async () => ({ ...proposal, to: 123 }));
	expect(await compareNewObservation(store, { ...options, compare })).toBeNull();
	expect(compare).toHaveBeenCalledTimes(1);
});

it.each(["2025-12-31", "2026-01-02"])(
	"prefers the strongest match over a competing observation dated %s",
	async (day) => {
		const { old, options } = comparisonFixture();
		const at = `${day}T00:00:00.000Z`;
		store.db
			.prepare(`UPDATE memory_items SET body_text='Required TypeScript test coverage',
			created_at=?, updated_at=? WHERE import_key='noise'`)
			.run(at, at);
		expect((await compareNewObservation(store, options))?.to.id).toBe(old);
		store.db.exec("DELETE FROM memory_items WHERE import_key='old'");
		const fallback = await compareNewObservation(store, options);
		expect(fallback).not.toBeNull();
		expect(fallback?.to.id).not.toBe(old);
	},
);

it("compares the incoming revision with earlier local evidence without a confirmed claim", async () => {
	const { old, options, proposal } = comparisonFixture();
	expect(await compareNewObservation(store, options)).toMatchObject({
		from: { id: options.memoryId },
		to: { id: old },
		proposal,
	});
	expect(options.compare).toHaveBeenCalledTimes(1);
	const request = options.compare.mock.calls[0]?.[0];
	expect(JSON.parse(request?.evidence ?? "null")).toEqual({
		newer: { title: "fixture", body: "Required TypeScript test shards run ordinary pull requests" },
		earlier: {
			title: "fixture",
			body: "Required TypeScript test shards skip ordinary pull requests",
		},
	});
	const access = beginLearningAccess(store, REPO);
	expect(
		access.useShadowReads((read) => [
			read.memory(old)?.tracked,
			read.memory(options.memoryId)?.tracked,
		]),
	).toEqual([false, false]);
	expect(store.db.prepare("SELECT * FROM learning_claim_revisions").all()).toEqual([]);
});

it.each(["withdraw", "off/on", "abort", "edit/restore", "erase"])(
	"discards comparison after %s",
	async (change) => {
		const { options, grant, proposal } = comparisonFixture();
		options.compare.mockImplementationOnce(async () => {
			expect(store.db.inTransaction).toBe(false);
			if (change === "abort") grant.abort();
			if (change === "withdraw")
				store.db.exec("UPDATE memory_items SET scope_id='withdrawn' WHERE import_key='old'");
			if (change === "off/on")
				store.db.exec(
					"UPDATE local_adaptive_learning SET enabled=0,version=4; UPDATE local_adaptive_learning SET enabled=1,version=5",
				);
			if (change === "erase") store.db.exec("DELETE FROM memory_items WHERE import_key='old'");
			if (change === "edit/restore")
				store.db.exec(`UPDATE memory_items SET title='changed' WHERE import_key='new';
			UPDATE memory_items SET title='fixture' WHERE import_key='new'`);
			return proposal;
		});
		expect(await compareNewObservation(store, options)).toBeNull();
		expect(options.compare).toHaveBeenCalledTimes(1);
	},
);

it("does not dispatch with stale input, a disabled preference, withdrawn permission or no match", async () => {
	const { options, grant } = comparisonFixture();
	expect(await compareNewObservation(store, { ...options, memoryRev: 2 })).toBeNull();
	expect(await compareNewObservation(store, { ...options, preferenceVersion: 1 })).toBeNull();
	store.db.exec("UPDATE local_adaptive_learning SET enabled=0");
	expect(await compareNewObservation(store, options)).toBeNull();
	store.db.exec("UPDATE local_adaptive_learning SET enabled=1");
	grant.abort();
	expect(await compareNewObservation(store, options)).toBeNull();
	store.db.exec("DELETE FROM memory_items WHERE import_key='old'");
	expect(
		await compareNewObservation(store, { ...options, grant: new AbortController().signal }),
	).toBeNull();
	expect(options.compare).not.toHaveBeenCalled();
});

function judgmentFixture() {
	const access = beginLearningAccess(store, REPO);
	const from = write(access, {
		...batch(source("new"), "new"),
		evidence: [{ stance: "opposes", source: source("objection") }],
	});
	const to = write(access, batch(source("old"), "old"));
	const judgments = beginLearningJudgments(store, REPO);
	const input = {
		from: { revisionId: from, applicabilityVersion: 1 },
		to: { revisionId: to, applicabilityVersion: 1 },
		provider: "fixture",
		requestedModel: "fixture-1",
		policyVersion: "1",
	};
	const pair = judgments.prepare(input);
	if (!pair) throw new Error("Expected eligible pair");
	const answer = {
		proposal: learningProposal.parse({
			kind: "supersedes",
			confidence: 0.7,
			rationale: "Changed default",
		}),
		reportedModel: null,
		elapsedMs: 30,
		inputTokens: 20,
		outputTokens: null,
		costUsdMicros: null,
	};
	return { judgments, input, id: pair.id, answer };
}

it("replays a directed proposal with opposing evidence without granting suppression", () => {
	const { judgments, input, id, answer } = judgmentFixture();
	expect(judgments.prepare({ ...input, from: input.to, to: input.from })?.id).not.toBe(id);
	expect(judgments.prepare({ ...input, to: input.from })).toBeNull();
	expect(judgments.prepare({ ...input, policyVersion: "2" })?.id).not.toBe(id);
	const saved = judgments.record(id, input, answer);
	expect(saved).toMatchObject({
		input,
		from: { scope: CONDITIONS, revision: { evidence: [{ stance: "opposes" }] } },
		result: answer,
	});
	expect(judgments.record(id, input, { ...answer, elapsedMs: 99 })).toEqual(saved);
	expect(judgments.replay(id)).toEqual({ ...saved, verifications: [], review: null });
	store.close();
	store = new MemoryStore(path, { keysDir: join(directory, "keys") });
	const reopened = beginLearningJudgments(store, REPO);
	expect(reopened.replay(id)).toEqual({ ...saved, verifications: [], review: null });
	expect(beginLearningJudgments(store, "other/repository").replay(id)).toBeNull();
	expect(store.db.prepare("SELECT * FROM learning_claim_relationships").all()).toEqual([]);
});

it.each(["abstain", "unrelated"] as const)(
	"preserves %s separately from a relationship",
	(kind) => {
		const { judgments, input, id, answer } = judgmentFixture();
		const proposal = { ...answer.proposal, kind, confidence: null };
		expect(learningProposal.safeParse({ ...proposal, approved: true }).success).toBe(false);
		expect(learningProposal.safeParse({ ...proposal, confidence: 2 }).success).toBe(false);
		expect(judgments.record(id, input, { ...answer, proposal })?.result.proposal).toEqual(proposal);
	},
);

it("keeps verifier events and user corrections separate from the original prediction", () => {
	const { judgments, input, id, answer } = judgmentFixture();
	judgments.record(id, input, answer);
	const event = { eventKey: "a".repeat(64), outcome: "rejected" as const };
	expect(judgments.verify(id, event)).toBe(true);
	expect(judgments.verify(id, event)).toBe(true);
	expect(judgments.verify(id, { ...event, outcome: "verified" })).toBe(false);
	const review = beginLearningReview(store, REPO);
	const display = review.register({
		lessonKey: `judgment:${id}`,
		presentationKey: id,
		channel: "review",
		dependencies: [input.from, input.to].map((ref) => ({
			claimRevisionId: ref.revisionId,
			applicabilityVersion: 1,
			role: "supports",
		})),
	});
	if (!display) throw new Error("Expected review");
	const { displayRevision } = display;
	review.recordDecision({
		displayRevision,
		expectedVersion: 0,
		requestToken: "b".repeat(64),
		decision: { action: "correct", correction: "Only on main" },
	});
	expect(judgments.replay(id)).toMatchObject({
		result: answer,
		verifications: [event],
		review: { displayRevision, status: "corrected", version: 1 },
	});
	review.recordDecision({
		displayRevision,
		expectedVersion: 1,
		requestToken: "c".repeat(64),
		decision: { action: "undo" },
	});
	expect(judgments.replay(id)?.review).toMatchObject({
		version: 2,
		status: "pending",
		correction: null,
	});
});

it.each(["old", "new", "objection"])(
	"withholds judgment and feedback after losing access to %s",
	(key) => {
		const { judgments, input, id, answer } = judgmentFixture();
		expect(judgments.record(id, input, answer)).not.toBeNull();
		store.db.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE import_key=?").run(key);
		expect(judgments.replay(id)).toBeNull();
		expect(judgments.record(id, input, answer)).toBeNull();
		expect(judgments.verify(id, { eventKey: "a".repeat(64), outcome: "verified" })).toBe(false);
	},
);

it.each([
	{ shape: "legacy", foreignKeys: 0 },
	{ shape: "legacy", foreignKeys: 1 },
	{ shape: "converted", foreignKeys: 0 },
	{ shape: "converted", foreignKeys: 1 },
])(
	"erases judgments and feedback with opposing evidence ($shape, foreign_keys=$foreignKeys)",
	({ shape, foreignKeys }) => {
		if (shape === "converted") reopenCaptureStore(shape);
		const table = shape === "converted" ? "project_memory_items" : "memory_items";
		const { judgments, input, id, answer } = judgmentFixture();
		judgments.record(id, input, answer);
		expect(judgments.verify(id, { eventKey: "a".repeat(64), outcome: "inconclusive" })).toBe(true);
		const raw = new Database(path);
		try {
			raw.pragma(`foreign_keys = ${foreignKeys}`);
			raw.pragma("recursive_triggers = OFF");
			expect(raw.prepare(`DELETE FROM ${table} WHERE import_key='objection'`).run().changes).toBe(
				1,
			);
			expect(raw.prepare("SELECT * FROM project_learning_judgments").all()).toEqual([]);
			expect(raw.prepare("SELECT * FROM project_learning_feedback").all()).toEqual([]);
		} finally {
			raw.close();
		}
		expect(judgments.record(id, input, answer)).toBeNull();
	},
);

it("blocks the pre-erasure runtime at its store gate before it can convert the file", () => {
	const oldRegistry = SCHEMA_MIGRATIONS.slice(0, 1);
	expect(() => assertStoreUsableByThisCodemem(store.db, oldRegistry)).toThrow("schema step 2");
	expect(
		store.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'project_memory_items'").get(),
	).toBeUndefined();
});

it("retires a review on added evidence and erases the decision with its source", () => {
	const access = beginLearningAccess(store, REPO);
	const draft = batch(source("review-source"));
	const revision = write(access, draft);
	const display = "a".repeat(64);
	store.db
		.prepare(`INSERT INTO project_learning_review_proposals
		(display_revision, owner_stamp, lesson_id, evidence_id, display_stamp, channel, is_current)
		VALUES (@display, @display, @display, @display, @display, 'review', 1)`)
		.run({ display });
	store.db
		.prepare(`INSERT INTO project_learning_review_dependencies
		(display_revision, claim_revision_id, applicability_version, role)
		VALUES (?, ?, 1, 'supports')`)
		.run(display, revision);
	const decide = store.db.prepare(`INSERT INTO project_learning_review_decisions
		(display_revision, owner_stamp, lesson_id, evidence_id, decision_version,
		 request_token, payload_token, action, decided_at_ms, correction)
		SELECT display_revision, owner_stamp, lesson_id, evidence_id, ?, ?, ?, 'correct', ?, 'Use check'
		FROM project_learning_review_proposals WHERE display_revision = ?`);
	decide.run(1, display, display, Date.parse(CLOCK), display);
	write(access, { ...draft, evidence: [{ stance: "supports", source: source("new-passage") }] });
	expect(() => decide.run(2, "b".repeat(64), display, Date.parse(CLOCK), display)).toThrow(
		"learning_review_stale_revision",
	);
	const decisions = store.db
		.prepare("SELECT count(*) FROM project_learning_review_decisions")
		.pluck();
	expect(decisions.get()).toBe(1);
	store.db.prepare("DELETE FROM memory_items WHERE import_key = 'review-source'").run();
	expect(decisions.get()).toBe(0);
	expect(store.db.pragma("foreign_key_check")).toEqual([]);
});

it("uses only the current owner and exact recorded repository for source reads or writes", () => {
	const access = beginLearningAccess(store, REPO);
	const mine = source("mine");
	const unrelated = [
		source("other-repo", { repository: "different/repository" }),
		source("theirs", { actor: "another" }),
	];
	expect(access.readSource(mine.span, mine)?.text).toBe("fixture");
	const revision = write(access, batch(mine));
	expect(write(access, batch(mine))).toBe(revision);
	for (const candidate of unrelated) {
		expect(access.readSource(candidate.span, candidate)).toBeNull();
		expect(() => write(access, batch(candidate))).toThrow("learning_sources_unavailable");
	}
	expect(beginLearningAccess(store, "different/repository").select(CLAIM_KEY)).toEqual([]);
	expect(access.select(CLAIM_KEY)).toHaveLength(1);
});

it.each([
	["withdrawal", "UPDATE memory_items SET scope_id = 'withdrawn' WHERE import_key = ?"],
	["revision edit", "UPDATE memory_items SET rev = 2 WHERE import_key = ?"],
	[
		"same-revision edit",
		"UPDATE memory_items SET body_text = 'changed excerpt' WHERE import_key = ?",
	],
])("does not expose counts, provenance or cached output after %s", (_label, sql) => {
	const access = beginLearningAccess(store, REPO);
	const primary = source("primary");
	const other = source("other");
	const draft = prepare(access, {
		...batch(primary),
		evidence: [{ stance: "opposes", source: other }],
	});
	access.write(draft);
	const selected = access.select(CLAIM_KEY);
	expect(selected[0]?.evidence).toHaveLength(1);
	const use = vi.fn(() => "would suppress");
	expect(access.useSelection(CLAIM_KEY, selected, use)).toBe("would suppress");
	use.mockClear();

	store.db.prepare(sql).run("other");

	expect(access.select(CLAIM_KEY)).toEqual([]);
	expect(access.useSelection(CLAIM_KEY, selected, use)).toBeNull();
	expect(() => access.write(draft)).toThrow("learning_sources_unavailable");
	expect(use).not.toHaveBeenCalled();
});

it("recomputes the same claim after a same-revision edit only with fresh proof", () => {
	const access = beginLearningAccess(store, REPO);
	const draft = batch(source("edited"));
	const stale = prepare(access, draft);
	const revision = access.write(stale);
	const selected = access.select(CLAIM_KEY);
	store.db.exec(
		"UPDATE memory_items SET body_text = 'changed excerpt' WHERE import_key = 'edited'",
	);
	expect(access.select(CLAIM_KEY)).toEqual([]);
	expect(() => access.write(stale)).toThrow("learning_sources_unavailable");
	expect(write(access, draft)).toBe(revision);
	expect(access.select(CLAIM_KEY)).toHaveLength(1);
	expect(access.useSelection(CLAIM_KEY, selected, () => "stale")).toBeNull();
	expect(() => access.write(stale)).toThrow("learning_sources_unavailable");
});

it("drops relationships when the destination loses an eligible source", () => {
	const access = beginLearningAccess(store, REPO);
	const parent = write(access, batch(source("parent"), "parent"));
	const correction = source("correction");
	const input = {
		...batch(correction),
		evidence: [{ stance: "supports" as const, source: correction }],
		relationships: [
			{
				toRevisionId: parent,
				kind: "supersedes" as const,
				evidenceIndex: 0,
				reasonCode: "corrected",
			},
		],
	};
	write(access, input);
	const selected = access.select(CLAIM_KEY);
	expect(selected[0]?.relationships).toHaveLength(1);
	store.db.prepare("DELETE FROM memory_items WHERE import_key = 'parent'").run();
	expect(access.select(CLAIM_KEY)[0]?.relationships).toEqual([]);
	expect(access.useSelection(CLAIM_KEY, selected, () => "suppress")).toBeNull();
	expect(() => write(access, input)).toThrow("learning_sources_unavailable");
});

it("does not restore a cached derivation when its source returns to the same repository", () => {
	const access = beginLearningAccess(store, REPO);
	const draft = batch(source("moved"));
	const prepared = prepare(access, draft);
	access.write(prepared);
	const selected = access.select(CLAIM_KEY);
	const change = store.db.prepare(
		"UPDATE sessions SET metadata_json = ? WHERE id = (SELECT session_id FROM memory_items WHERE import_key = 'moved')",
	);
	const metadata = (repo: string) => JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repo });
	change.run(metadata("other/repository"));
	change.run(metadata(REPO));
	expect(access.useSelection(CLAIM_KEY, selected, () => "suppress")).toBeNull();
	expect(() => access.write(prepared)).toThrow("learning_sources_unavailable");
	expect(write(access, draft)).toBeTruthy();
});

it("retains the source proof and exact retry after a dedup maintenance rebuild", () => {
	const access = beginLearningAccess(store, REPO);
	const item = source("dedup-maintenance");
	const prepared = prepare(access, batch(item));
	const revision = access.write(prepared);
	const selected = access.select(CLAIM_KEY);
	const id = Number(
		store.db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(item.span.memoryImportKey),
	);
	applyMemoryDedupKeyUpdates(store.db, [{ id, dedupKey: "fixture-rebuilt" }]);
	expect(access.useSelection(CLAIM_KEY, selected, () => "current")).toBe("current");
	expect(access.write(prepared)).toBe(revision);
});

it.each([
	{ eventId: "other-event" },
	{ eventId: null, rootInteractionId: null, origin: "unknown" as const },
	{ rootInteractionId: "other-root" },
	{ rootInteractionId: null },
])("rejects changes to the verified lineage in a source proof: %j", (lineage) => {
	const access = beginLearningAccess(store, REPO);
	const item = source("attested");
	const prepared = prepare(access, batch(item));
	expect(() =>
		access.write({
			...prepared,
			claim: { ...prepared.claim, source: { ...item, ...lineage } },
		}),
	).toThrow("learning_sources_unavailable");
	expect(access.select(CLAIM_KEY)).toEqual([]);
});

it("accepts native creation and excludes a supplied identity with matching local labels", () => {
	const access = beginLearningAccess(store, REPO);
	const session = Number(
		store.db
			.prepare("INSERT INTO sessions (started_at, project, metadata_json) VALUES (?, 'fixture', ?)")
			.run(CLOCK, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: REPO })).lastInsertRowid,
	);
	const meta = { visibility: "private", actor_id: store.actorId };
	const native = store.remember(
		session,
		"decision",
		"Native fixture",
		"native excerpt",
		0.5,
		[],
		meta,
		{ replicate: false },
	);
	const foreign = store.remember(
		session,
		"decision",
		"Supplied fixture",
		"supplied excerpt",
		0.5,
		[],
		{
			...meta,
			origin_device_id: store.deviceId,
			import_key: "supplied-fixture-key",
		},
		{ replicate: false },
	);
	const proof = (id: number) => {
		const memoryImportKey = String(
			store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id),
		);
		return access.readSource(
			{ memoryImportKey, memoryRev: 1, field: "body_text", start: 0, end: 6 },
			{
				eventId: null,
				rootInteractionId: null,
			},
		);
	};
	expect(proof(native)?.text).toBe("native");
	expect(proof(foreign)).toBeNull();
	const nativeKey = String(
		store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(native),
	);
	store.db
		.transaction(() => recordForeignMemoryRevision(store.db, nativeKey, "import"))
		.immediate();
	expect(proof(native)).toBeNull();
});

it("blocks a stale memory copy using the existing tombstone even before learning saw the source", () => {
	const access = beginLearningAccess(store, REPO);
	const copy = source("stale-copy");
	store.db
		.prepare(`INSERT INTO memory_tombstones (
		import_key, scope_id, author_device_id, clock_rev, clock_updated_at, clock_device_id, verified
	) VALUES ('stale-copy', 'local-default', ?, 2, ?, ?, 1)`)
		.run(store.deviceId, CLOCK, store.deviceId);
	expect(access.readSource(copy.span, copy)).toBeNull();
	expect(() => write(access, batch(copy))).toThrow("learning_sources_unavailable");
});

function confirmedAct(key: string, applicability = CONDITIONS) {
	const access = beginLearningAccess(store, REPO);
	const { span } = source(key);
	const memoryId = Number(
		store.db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(key),
	);
	const request = {
		...span,
		memoryId,
		repositoryIdentity: REPO,
		expectedExcerpt: "fixture",
		kind: "correction" as const,
		requestKey: key,
		applicability,
	};
	const ids = access.confirmPassage(request, access.previewConfirmation(request));
	const signal = { ...ids, span, origin: request.kind };
	return (skipProcessor?: string) =>
		beginLearningAccess(store, REPO).startAttestedSource(
			signal,
			request.expectedExcerpt,
			(_, binding) => binding,
			{ confirmedReceiptsOnly: true, skipProcessor },
		);
}

it("remembers a confirmed skip only for its processor and verified act across restart", () => {
	const start = confirmedAct("first");
	const access = beginLearningAccess(store, REPO);
	const binding = start("extract");
	if (!binding) throw new Error("missing confirmed act");
	const checkpoint = { processorKey: "extract", expectedGeneration: 0, cursorKey: "first" };
	expect(
		access.writeCheckpoint(checkpoint, binding, { remember: true, skipProcessor: "extract" }),
	).toBe(true);
	store.close();
	store = new MemoryStore(path, { keysDir: join(directory, "keys") });
	expect(start("extract")).toBeNull();
	expect(start("other")).not.toBeNull();
	expect(start()).not.toBeNull();
	expect(confirmedAct("second")("extract")).not.toBeNull();
});

it("keeps ordinary skip receipts separate from confirmed processor skips", () => {
	const start = confirmedAct("ordinary");
	const binding = start();
	if (!binding) throw new Error("missing confirmed act");
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "ordinary", expectedGeneration: 0, cursorKey: "first" };
	expect(access.writeCheckpoint(checkpoint, binding, { remember: true })).toBe(true);
	expect(start()).not.toBeNull();
	expect(start("extract")).not.toBeNull();
	expect(access.startAttestedSource(binding.source, "fixture", () => true)).toBeNull();
});

it("rejects mismatched skip processors without advancing either checkpoint", () => {
	const start = confirmedAct("mismatch");
	const binding = start("extract");
	if (!binding) throw new Error("missing confirmed act");
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "other", expectedGeneration: 0, cursorKey: "first" };
	for (const skipProcessor of ["extract", "other", undefined]) {
		expect(() =>
			access.writeCheckpoint(checkpoint, binding, { remember: true, skipProcessor }),
		).toThrow("learning_checkpoint_conflict");
	}
	expect(access.readCheckpoint("other")).toBeNull();
	expect(access.readCheckpoint("extract")).toBeNull();
	expect(start("extract")).not.toBeNull();
});

it("rolls back a confirmed skip for an altered proof, changed scope or expired confirmation", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(CLOCK));
	const validUntil = "2026-01-02T00:00:00.000Z";
	const scope = { ...CONDITIONS, validUntil };
	const start = confirmedAct("expired", scope);
	const binding = start("extract");
	if (!binding) throw new Error("missing confirmed act");
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "extract", expectedGeneration: 0, cursorKey: "first" };
	const options = { remember: true, skipProcessor: "extract" };
	for (const changed of [
		{ proof: "invalid" },
		{ confirmationScope: { ...scope, branch: "other" } },
	]) {
		expect(() => access.writeCheckpoint(checkpoint, { ...binding, ...changed }, options)).toThrow(
			"learning_sources_unavailable",
		);
	}
	expect(start("extract")).not.toBeNull();
	vi.setSystemTime(new Date(validUntil));
	expect(() => access.writeCheckpoint(checkpoint, binding, options)).toThrow(
		"learning_sources_unavailable",
	);
	expect(access.readCheckpoint("extract")).toBeNull();
	expect(start("extract")).toBeNull();
});

it("commits record and checkpoint together and rolls back a stale competing batch", () => {
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "fixture", expectedGeneration: 0, cursorKey: "cursor-first" };
	write(access, { ...batch(source("winner")), checkpoint });
	expect(() =>
		write(access, {
			...batch(source("loser"), "loser"),
			checkpoint: { ...checkpoint, cursorKey: "cursor-competing" },
		}),
	).toThrow("learning_checkpoint_conflict");
	expect(access.readCheckpoint("fixture")).toEqual({ generation: 1, cursorKey: "cursor-first" });
	expect(access.select("loser")).toEqual([]);
});

it("resumes from the committed checkpoint after restart without replaying an unacknowledged batch", () => {
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "fixture", expectedGeneration: 0, cursorKey: "first" };
	const first = prepare(access, { ...batch(source("first")), checkpoint });
	access.write(first);
	store.close();

	store = new MemoryStore(path, { keysDir: join(directory, "keys") });
	const resumed = beginLearningAccess(store, REPO);
	const saved = resumed.readCheckpoint("fixture");
	expect(saved).toEqual({ generation: 1, cursorKey: "first" });
	expect(() => resumed.write(first)).toThrow("learning_checkpoint_conflict");
	expect(resumed.select(CLAIM_KEY)).toHaveLength(1);
	write(resumed, {
		...batch(source("second"), "second"),
		checkpoint: { ...checkpoint, expectedGeneration: saved?.generation ?? 0, cursorKey: "second" },
	});
	expect(resumed.readCheckpoint("fixture")).toEqual({ generation: 2, cursorKey: "second" });
});

it("does not commit a different batch even when its stale cursor matches the last checkpoint", () => {
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "fixture", expectedGeneration: 0, cursorKey: "same-cursor" };
	write(access, { ...batch(source("winner")), checkpoint });
	expect(() => write(access, { ...batch(source("loser"), "loser"), checkpoint })).toThrow(
		"learning_checkpoint_conflict",
	);
	expect(access.select("loser")).toEqual([]);
});

it("preserves monotonic checkpoint generations through erasure and restart", () => {
	const access = beginLearningAccess(store, REPO);
	const checkpoint = { processorKey: "fixture", expectedGeneration: 0, cursorKey: "initial" };
	write(access, { ...batch(source("erased-checkpoint")), checkpoint });
	const stale = prepare(access, {
		...batch(source("stale-worker"), "stale-worker"),
		checkpoint: { ...checkpoint, expectedGeneration: 1, cursorKey: "stale-cursor" },
	});
	store.db.exec("DELETE FROM memory_items WHERE import_key = 'erased-checkpoint'");
	const restart = access.readCheckpoint("fixture");
	expect(restart).toEqual({ generation: 2, cursorKey: null });
	write(access, {
		...batch(source("restart"), "restart"),
		checkpoint: {
			...checkpoint,
			expectedGeneration: restart?.generation ?? 0,
			cursorKey: "restarted",
		},
	});
	expect(() => access.write(stale)).toThrow("learning_checkpoint_conflict");
	expect(access.select("stale-worker")).toEqual([]);
	expect(access.readCheckpoint("fixture")?.generation).toBe(3);
});

it.each(["2025-12-31T00:00:00.000Z", "2026-01-02T00:00:00.000Z"])(
	"stores inactive claims and links at %s without selecting them outside their window",
	(now) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(now));
		const access = beginLearningAccess(store, REPO);
		const parent = write(access, {
			...batch(source("parent"), "parent"),
			applicability: [{ ...CONDITIONS, validUntil: "2026-01-02T00:00:00.000Z" }],
			checkpoint: { processorKey: "fixture", expectedGeneration: 0, cursorKey: "saved" },
		});
		expect(access.readCheckpoint("fixture")).toEqual({ generation: 1, cursorKey: "saved" });
		const correction = source("correction");
		write(access, {
			...batch(correction),
			applicability: [],
			evidence: [{ stance: "supports", source: correction }],
			relationships: [
				{ toRevisionId: parent, kind: "supersedes", evidenceIndex: 0, reasonCode: "corrected" },
			],
		});
		expect(access.select("parent")).toEqual([]);
		expect(access.select(CLAIM_KEY)[0]?.relationships).toEqual([]);
		vi.setSystemTime(new Date(CLOCK));
		expect(access.select("parent")).toHaveLength(1);
		expect(access.select(CLAIM_KEY)[0]?.relationships).toHaveLength(1);
	},
);

it("rechecks delivery identity and applicability expiry before use", () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(CLOCK));
	const access = beginLearningAccess(store, REPO);
	write(access, {
		...batch(source("expiring")),
		applicability: [{ ...CONDITIONS, validUntil: "2026-01-02T00:00:00.000Z" }],
	});
	const selected = access.select(CLAIM_KEY);
	expect(selected).toHaveLength(1);
	vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
	expect(access.useSelection(CLAIM_KEY, selected, () => true)).toBeNull();
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(
			"INSERT INTO local_identity_generation (id, actor_id, generation, updated_at) VALUES (1, ?, 2, ?)",
		)
		.run("replacement-actor", CLOCK);
	expect(() => access.useSelection(CLAIM_KEY, selected, () => true)).toThrow();
});

it("keeps an attested copy out of ordinary replay when erasure leaves only its proof anchor", () => {
	const access = beginLearningAccess(store, REPO);
	const original = source("original");
	const copy = {
		...source("copy"),
		eventId: original.eventId,
		rootInteractionId: original.rootInteractionId,
	};
	const id = store.db
		.prepare<[], number>("SELECT id FROM memory_items WHERE import_key = 'copy'")
		.pluck()
		.get();
	if (!id) throw new Error("Missing copy");
	const tracked = () => access.useShadowReads((read) => read.memory(id)?.tracked);
	expect(tracked()).toBe(false);
	expect(access.readSource(original.span, original)).not.toBeNull();
	expect(access.readSource(copy.span, copy)).not.toBeNull();
	expect(tracked()).toBe(true);
	store.db.exec("DELETE FROM memory_items WHERE import_key = 'original'");
	expect(access.readSource(copy.span, copy)).toBeNull();
	expect(
		store.db
			.prepare("SELECT revision_id, event_token FROM learning_source_refs WHERE memory_id = ?")
			.all(id),
	).toEqual([{ revision_id: "", event_token: "" }]);
	expect(tracked()).toBe(true);
});

it.each(["hard", "soft"])(
	"purges multi-source derivations and rejects erased replay after a %s delete",
	(mode) => {
		const access = beginLearningAccess(store, REPO);
		const primary = source("primary");
		const erased = source("erased");
		write(access, {
			...batch(primary),
			evidence: [{ stance: "supports", source: erased }],
			checkpoint: { processorKey: "fixture", expectedGeneration: 0, cursorKey: "cursor-1" },
		});
		const replay = source("copy", { event: erased.eventId ?? undefined });
		write(access, batch(replay, "same-event-alias"));
		write(access, batch({ ...replay, eventId: "previously-unrelated-event" }, "unrelated"));

		// Use a plain connection with no JavaScript SQL functions or foreign keys.
		const raw = new Database(path);
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.exec(
				mode === "hard"
					? "DELETE FROM memory_items WHERE import_key = 'erased'"
					: "UPDATE memory_items SET active = 0, deleted_at = 'now' WHERE import_key = 'erased'",
			);
			expect(raw.prepare("SELECT * FROM learning_claim_revisions").all()).toHaveLength(1);
			expect(raw.prepare("SELECT * FROM learning_claim_evidence").all()).toEqual([]);
			expect(raw.prepare("SELECT * FROM learning_claim_applicability").all()).toHaveLength(1);
			expect(
				raw
					.prepare(
						"SELECT * FROM learning_source_refs WHERE memory_id NOT IN (SELECT id FROM memory_items WHERE active = 1)",
					)
					.all(),
			).toEqual([]);
			expect(raw.prepare("SELECT token FROM learning_erasure_markers").pluck().all()).toEqual(
				Array.from({ length: 3 }, () => expect.stringMatching(/^[a-f0-9]{64}$/)),
			);
		} finally {
			raw.close();
		}

		expect(access.readCheckpoint("fixture")).toEqual({ generation: 2, cursorKey: null });
		expect(access.readSource(replay.span, replay)).toBeNull();
		expect(() => write(access, batch(replay))).toThrow("learning_sources_unavailable");
		const after = source("different-event");
		expect(() =>
			write(access, batch({ ...after, rootInteractionId: erased.rootInteractionId })),
		).toThrow("learning_sources_unavailable");
		expect(access.select(CLAIM_KEY)).toEqual([]);
		expect(access.select("same-event-alias")).toEqual([]);
		expect(access.select("unrelated")).toHaveLength(1);
	},
);

it("preserves opaque barriers across Project storage conversion and erases new claims on the converted names", () => {
	const access = beginLearningAccess(store, REPO);
	const erased = source("pre-conversion");
	write(access, batch(erased));
	const notErased = batch(source("stale-pre-conversion-proof"), "stale-project-proof");
	const beforeConversion = prepare(access, notErased);
	store.db.prepare("DELETE FROM memory_items WHERE import_key = 'pre-conversion'").run();
	store.close();
	prepareOfflineScopeServingStore(path, PREPARATION, []);
	store = new MemoryStore(path, { keysDir: join(directory, "keys") });

	const current = beginLearningAccess(store, REPO);
	expect(() => current.write(beforeConversion)).toThrow("learning_sources_unavailable");
	expect(write(current, notErased)).toBeTruthy();
	const copy = source("new-copy", { event: erased.eventId ?? undefined });
	expect(() => write(current, batch(copy))).toThrow("learning_sources_unavailable");
	const fresh = source("fresh");
	write(current, batch(fresh));
	store.db.prepare("DELETE FROM memory_items WHERE import_key = 'fresh'").run();
	expect(current.select(CLAIM_KEY)).toEqual([]);
	expect(store.db.prepare("SELECT * FROM learning_claim_revisions").all()).toHaveLength(1);
});

it("rebuilds the source statement when the ownership predicate changes", () => {
	const item = source("local");
	const access = beginLearningAccess(store, REPO);
	const peers = vi.spyOn(store, "sameActorPeerIds").mockReturnValue([]);
	const prepare = vi.spyOn(store.db, "prepare");
	try {
		expect(access.readSource(item.span, item)?.text).toBe("fixture");
		peers.mockReturnValue(["another-device"]);
		expect(access.readSource(item.span, item)?.text).toBe("fixture");
		const queries = prepare.mock.calls.filter(([sql]) =>
			sql.includes("SELECT memory_items.id, memory_items.session_id, memory_items.rev"),
		);
		expect(queries).toHaveLength(2);
		expect(queries[0]?.[0]).not.toBe(queries[1]?.[0]);
	} finally {
		prepare.mockRestore();
		peers.mockRestore();
	}
});

it("reuses source statements while rechecking withdrawal, rollback and erasure", () => {
	const original = source("original");
	const copy = source("copy", { event: original.eventId ?? undefined });
	const imported = source("imported");
	source("unrelated");
	store.db.transaction(() => recordForeignMemoryRevision(store.db, "unrelated", "import"))();
	const access = beginLearningAccess(store, REPO);
	const read = () => access.readSource(original.span, original);
	const prepare = vi.spyOn(store.db, "prepare");
	try {
		expect(read()?.text).toBe("fixture");
		store.db.exec("SAVEPOINT withdraw");
		store.db
			.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE import_key = ?")
			.run("original");
		expect(read()).toBeNull();
		store.db.exec("ROLLBACK TO withdraw; RELEASE withdraw");
		expect(read()?.text).toBe("fixture");
		expect(access.readSource(copy.span, copy)?.text).toBe("fixture");
		store.db.prepare("DELETE FROM memory_items WHERE import_key = ?").run("original");
		expect(read()).toBeNull();
		expect(access.readSource(copy.span, copy)).toBeNull();
		expect(access.readSource(imported.span, imported)?.text).toBe("fixture");
		for (const fragment of [
			"SELECT memory_items.id, memory_items.session_id, memory_items.rev",
			"SELECT 1 FROM memory_foreign_revisions WHERE entity_id",
			"SELECT 1 FROM learning_erasure_markers WHERE token",
		]) {
			expect(prepare.mock.calls.filter(([sql]) => sql.includes(fragment)).length, fragment).toBe(1);
		}
	} finally {
		prepare.mockRestore();
	}
	store.db.transaction(() => recordForeignMemoryRevision(store.db, "imported", "import"))();
	expect(access.readSource(imported.span, imported)).toBeNull();
});

it("blocks replay if the source is erased while processing is still in flight", () => {
	const access = beginLearningAccess(store, REPO);
	const incoming = source("in-flight");
	const prepared = prepare(access, batch(incoming));
	expect(prepared.sourceProofs).toHaveLength(1);
	store.db.prepare("DELETE FROM memory_items WHERE import_key = 'in-flight'").run();
	expect(() => access.write(prepared)).toThrow("learning_sources_unavailable");
	const replay = source("other-source", { event: incoming.eventId ?? undefined });
	expect(access.readSource(replay.span, replay)).toBeNull();
});

function rawReplacementCases(memories: string, sessions: string) {
	const target = `FROM ${memories} WHERE import_key = 'raw-target'`;
	return [
		...["rowid", "oid", "_rowid_"].flatMap((alias) => [
			`UPDATE ${memories} SET ${alias} = -1 WHERE import_key = 'raw-target'`,
			`UPDATE ${sessions} SET ${alias} = -1 WHERE id = (SELECT session_id ${target})`,
			`UPDATE OR REPLACE ${memories} SET ${alias} = (SELECT id ${target}) WHERE import_key = 'raw-update'`,
			`UPDATE OR REPLACE ${sessions} SET ${alias} = (SELECT session_id ${target})
			 WHERE id = (SELECT session_id FROM ${memories} WHERE import_key = 'raw-update')`,
			`INSERT OR REPLACE INTO ${memories} (${alias}, session_id, kind, title, body_text, created_at, updated_at)
			 SELECT id, session_id, kind, title, body_text, created_at, updated_at ${target}`,
		]),
		`REPLACE INTO ${memories} SELECT * ${target}`,
		`REPLACE INTO ${sessions} SELECT * FROM ${sessions} WHERE id = (SELECT session_id ${target})`,
		`INSERT OR REPLACE INTO ${memories}
		 (session_id, kind, title, body_text, created_at, updated_at, visibility, workspace_id, dedup_key)
		 SELECT session_id, kind, title, body_text, created_at, updated_at, visibility, workspace_id, dedup_key ${target}`,
		`UPDATE OR REPLACE ${memories} SET session_id = (SELECT session_id ${target}),
		 visibility = 'private', workspace_id = 'fixture', dedup_key = 'fixture-dedup'
		 WHERE import_key = 'raw-update'`,
	];
}

it.each(["legacy", "converted"])(
	"purges raw session deletion and rejects tracked REPLACE conflicts in %s format",
	(shape) => {
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const access = beginLearningAccess(store, REPO);
		const target = source("raw-target");
		const alias = source("raw-alias", { event: target.eventId ?? undefined });
		source("raw-update");
		store.db.exec(
			"UPDATE memory_items SET workspace_id = 'fixture', dedup_key = 'fixture-dedup' WHERE import_key = 'raw-target'",
		);
		write(access, batch(target));
		write(access, batch(alias, "raw-alias"));
		const prefix = shape === "converted" ? "project_" : "";
		const memories = `${prefix}memory_items`;
		const sessions = `${prefix}sessions`;
		const raw = new Database(path);
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.pragma("trusted_schema = OFF");
			const sessionId = raw
				.prepare(`SELECT session_id FROM ${memories} WHERE import_key = 'raw-target'`)
				.pluck()
				.get();
			expect(() =>
				raw
					.prepare(`INSERT INTO ${sessions}(id, started_at)
			VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at`)
					.run(sessionId, CLOCK),
			).not.toThrow();
			expect(() =>
				raw.exec(`INSERT INTO ${memories}(id, session_id, kind, title, body_text, created_at, updated_at)
				SELECT id, session_id, kind, title, body_text, created_at, updated_at FROM ${memories}
				WHERE import_key = 'raw-target' ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`),
			).not.toThrow();
			for (const replace of rawReplacementCases(memories, sessions)) {
				expect(() => raw.exec(replace), replace).toThrow("learning_source_replacement");
			}
			raw.prepare(`DELETE FROM ${sessions} WHERE id = ?`).run(sessionId);
			expect(raw.prepare(`SELECT 1 FROM ${prefix}learning_claim_revisions`).all()).toEqual([]);
		} finally {
			raw.close();
		}
		expect(access.readSource(alias.span, alias)).toBeNull();
		expect(() => write(access, batch(alias))).toThrow("learning_sources_unavailable");
	},
);

function fixtureDedupSource(key: string) {
	const item = source(key);
	store.db
		.prepare("UPDATE memory_items SET workspace_id = 'fixture', dedup_key = ? WHERE import_key = ?")
		.run(key, key);
	return item;
}

function keyedInserts(memories: string) {
	return `INTO ${memories}
		(id, session_id, kind, title, body_text, created_at, updated_at, visibility, workspace_id, dedup_key, active)`;
}

it.each([
	["legacy", "NEW.session_id", ""],
	["converted", "NEW.session_id", ""],
	["legacy", "NEW.session_id + 1", "SELECT RAISE(IGNORE);"],
	["converted", "NEW.session_id + 1", "SELECT RAISE(IGNORE);"],
])(
	"protects secondary-key victims through nested inserts in %s format (%s)",
	(shape, nestedSession, ignoreOuter) => {
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const target = fixtureDedupSource("nested-target");
		write(beginLearningAccess(store, REPO), batch(target));
		const prefix = shape === "converted" ? "project_" : "";
		const memories = `${prefix}memory_items`;
		const raw = new Database(path, { fileMustExist: true });
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.exec(`
				CREATE TEMP TRIGGER nested_memory AFTER INSERT ON main.${memories} WHEN NEW.id = 100 BEGIN
					INSERT ${keyedInserts(memories)}
					VALUES (101, ${nestedSession}, NEW.kind, NEW.title, NEW.body_text, NEW.created_at,
						NEW.updated_at, NEW.visibility, NEW.workspace_id, 'unrelated', 1);
					${ignoreOuter}
				END;
			`);
			expect(() =>
				raw.exec(`INSERT OR REPLACE ${keyedInserts(memories)}
					SELECT 100, session_id, kind, title, body_text, created_at, updated_at,
						visibility, workspace_id, dedup_key, active
					FROM ${memories} WHERE import_key = 'nested-target'`),
			).toThrow("learning_source_replacement");
			expect(raw.prepare(`SELECT import_key FROM ${memories}`).pluck().all()).toEqual([
				"nested-target",
			]);
		} finally {
			raw.close();
		}
	},
);

it.each(["legacy", "converted"])(
	"fails closed if a local trigger skips all persistent insert checks in %s format",
	(shape) => {
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const target = fixtureDedupSource("skipped-target");
		const access = beginLearningAccess(store, REPO);
		write(access, batch(target));
		const selected = access.select(CLAIM_KEY);
		expect(selected).toHaveLength(1);
		const session = store.db
			.prepare<[], { id: number }>(
				"SELECT session_id AS id FROM memory_items WHERE import_key = 'skipped-target'",
			)
			.get();
		if (!session) throw new Error("Missing fixture session");
		const capture = (title: string) =>
			store.remember(
				session.id,
				"decision",
				title,
				"Local fixture",
				0.5,
				[],
				{},
				{ replicate: false },
			);
		// Exercise the same connection before and after a different writer commits.
		capture("Warm capture");
		const memories = shape === "converted" ? "project_memory_items" : "memory_items";
		const raw = new Database(path, { fileMustExist: true });
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.exec(`
				CREATE TEMP TRIGGER skip_checks AFTER INSERT ON main.${memories} WHEN NEW.id = 100 BEGIN
					SELECT RAISE(IGNORE);
				END;
				INSERT OR REPLACE ${keyedInserts(memories)}
					SELECT 100, session_id, kind, title, body_text, created_at, updated_at,
						visibility, workspace_id, dedup_key, active
					FROM ${memories} WHERE import_key = 'skipped-target';
			`);
			expect(access.readSource(target.span, target)).toBeNull();
			expect(access.select(CLAIM_KEY)).toEqual([]);
			expect(access.useSelection(CLAIM_KEY, selected, () => "obsolete")).toBeNull();
			expect(() => capture("Unrelated capture")).toThrow("learning_source_replacement");
			expect(() =>
				raw.exec(`INSERT ${keyedInserts(memories)}
				SELECT 101, session_id, kind, title, body_text, created_at, updated_at,
					visibility, workspace_id, 'unrelated', active FROM ${memories} WHERE id = 100`),
			).toThrow("learning_source_replacement");
		} finally {
			raw.close();
		}
	},
);

it.each([
	["legacy", "batch"],
	["converted", "batch"],
	["legacy", "committed"],
	["converted", "committed"],
])(
	"rejects capture after an unobserved same-connection deletion with unchanged versions in %s format (%s)",
	(shape, mode) => {
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const target = fixtureDedupSource("local-target");
		write(beginLearningAccess(store, REPO), batch(target));
		const db = store.db;
		const session = db
			.prepare<[], { session_id: number }>(
				"SELECT session_id FROM memory_items WHERE import_key = 'local-target'",
			)
			.get();
		if (!session) throw new Error("Missing fixture session");
		const capture = (title: string) =>
			store.remember(
				session.session_id,
				"decision",
				title,
				"Local fixture",
				0.5,
				[],
				{},
				{ replicate: false },
			);
		capture("Warm local capture");
		const version = db.pragma("schema_version", { simple: true });
		const data = db.pragma("data_version", { simple: true });
		const table = shape === "converted" ? "project_memory_items" : "memory_items";
		const triggers = db
			.prepare<[string], { name: string; sql: string }>(
				"SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid",
			)
			.all(table);
		const removeSource = () => {
			// Simulate a writer with triggers disabled on this disposable handle. Restore
			// the schema cookie so neither SQLite version exposes the missing source.
			for (const { name } of triggers) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
			expect(
				db.prepare("DELETE FROM memory_items WHERE import_key = 'local-target'").run().changes,
			).toBe(1);
			for (const { sql } of triggers) db.exec(sql);
			db.unsafeMode(true);
			try {
				db.pragma(`schema_version = ${version}`);
			} finally {
				db.unsafeMode(false);
			}
		};
		if (mode === "committed") {
			db.transaction(removeSource).immediate();
		} else {
			db.transaction(() =>
				withCaptureBatch(db, () => {
					capture("First batch capture");
					capture("Second batch capture");
					expect(
						db.prepare("SELECT before_count FROM project_learning_capture_check").pluck().get(),
					).toBeTypeOf("number");
					removeSource();
					expect(db.pragma("schema_version", { simple: true })).toBe(version);
					expect(db.pragma("data_version", { simple: true })).toBe(data);
					expect(() => capture("Later batch capture")).toThrow("learning_source_replacement");
				}),
			).immediate();
		}
		expect(db.prepare("SELECT 1 FROM project_learning_capture_check").get()).toBeUndefined();
		expect(db.pragma("schema_version", { simple: true })).toBe(version);
		expect(db.pragma("data_version", { simple: true })).toBe(data);
		expect(db.prepare("SELECT 1 FROM learning_source_refs").get()).toBeDefined();
		expect(() => capture("After local deletion")).toThrow("learning_source_replacement");
	},
);

it("rechecks a batch after an extra trigger write or a rollback and rejects skipped checks", () => {
	fixtureDedupSource("batch-source");
	const db = store.db;
	const session = db
		.prepare<[], { session_id: number }>(
			"SELECT session_id FROM memory_items WHERE import_key = 'batch-source'",
		)
		.get();
	if (!session) throw new Error("Missing batch session");
	const capture = (title: string) =>
		store.remember(session.session_id, "decision", title, "Local fixture", 0.5, [], {
			files_read: ["src/queue.ts"],
		});
	const count = db.prepare("SELECT before_count FROM project_learning_capture_check").pluck();
	db.transaction(() =>
		withCaptureBatch(db, () => {
			capture("Initial capture");
			expect(count.get()).toBeNull();
			capture("Accounted file reference");
			expect(count.get()).toBeTypeOf("number");
			db.exec(`CREATE TEMP TABLE extra_write(id INTEGER);
			CREATE TEMP TRIGGER extra_ref AFTER INSERT ON memory_file_refs
			BEGIN INSERT INTO extra_write VALUES(NEW.memory_id); END`);
			capture("Trigger writes a second row");
			db.exec("DROP TRIGGER extra_ref");
			expect(db.prepare("SELECT 1 FROM extra_write").get()).toBeDefined();
			capture("Unaccounted trigger effect");
			expect(count.get()).toBeNull();
			db.exec("SAVEPOINT discarded");
			capture("Discarded capture");
			expect(count.get()).toBeTypeOf("number");
			db.exec("ROLLBACK TO discarded; RELEASE discarded");
			capture("After savepoint rollback");
			expect(count.get()).toBeNull();
			db.exec(`CREATE TEMP TRIGGER ignore_capture AFTER INSERT ON memory_items
			BEGIN SELECT RAISE(IGNORE); END`);
			expect(() => capture("Skipped check")).toThrow("memory insert returned no id");
			db.exec("DROP TRIGGER ignore_capture");
			capture("After skipped check");
			expect(count.get()).toBeNull();
		}),
	).immediate();
	expect(count.get()).toBeUndefined();
	expect(
		db
			.prepare("SELECT id FROM memory_items WHERE title IN ('Discarded capture', 'Skipped check')")
			.all(),
	).toEqual([]);
});

it.each(["before", "after"])(
	"accepts a nested row with the same import key %s the outer check",
	(order) => {
		const target = fixtureDedupSource("nested-batch");
		write(beginLearningAccess(store, REPO), batch(target));
		const db = store.db;
		const session = db
			.prepare<[], { session_id: number }>(
				"SELECT session_id FROM memory_items WHERE import_key = 'nested-batch'",
			)
			.get();
		if (!session) throw new Error("Missing batch session");
		const capture = (title: string) =>
			store.remember(session.session_id, "decision", title, "Batch");
		const guard = db
			.prepare<[], { sql: string }>(
				"SELECT sql FROM sqlite_schema WHERE name = 'project_learning_guard_memory_insert'",
			)
			.get();
		if (!guard) throw new Error("Missing capture guard");
		db.exec(`CREATE ${order === "before" ? "TEMP" : ""} TRIGGER add_related AFTER INSERT ON memory_items
		WHEN NEW.title = 'Outer capture' BEGIN
			INSERT INTO memory_items (import_key, session_id, kind, title, body_text, created_at,
				updated_at, visibility, workspace_id, dedup_key, active) VALUES
				(NEW.import_key, NEW.session_id, NEW.kind, 'Related capture', 'Batch', NEW.created_at,
				NEW.updated_at, NEW.visibility, NEW.workspace_id, 'related', 1);
		END`);
		if (order === "after")
			db.exec(`DROP TRIGGER project_learning_guard_memory_insert; ${guard.sql}`);
		db.transaction(() =>
			withCaptureBatch(db, () => {
				capture("Warm capture");
				capture("Outer capture");
				capture("After nested capture");
				expect(
					db.prepare("SELECT before_count FROM project_learning_capture_check").pluck().get(),
				).toBeNull();
			}),
		).immediate();
		expect(
			db
				.prepare(
					"SELECT title FROM memory_items WHERE title IN ('Outer capture','Related capture') ORDER BY title",
				)
				.pluck()
				.all(),
		).toEqual(["Outer capture", "Related capture"]);
		expect(beginLearningAccess(store, REPO).select(CLAIM_KEY)).toHaveLength(1);
	},
);

it.each(["legacy", "converted"])(
	"checks replacements on the first warm insert in %s format",
	(shape) => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const source = fixtureDedupSource("warm-target");
		const access = beginLearningAccess(store, REPO);
		write(access, batch(source));
		const db = store.db;
		db.pragma("recursive_triggers = OFF");
		const row = db
			.prepare<[], { id: number; session_id: number }>(
				"SELECT id, session_id FROM memory_items WHERE import_key = 'warm-target'",
			)
			.get();
		if (!row) throw new Error("Missing replacement target");
		for (const id of [row.id, row.id + 100]) {
			store.remember(row.session_id, "decision", `Prime ${id}`, "Local fixture");
			const replace = () =>
				insertWithCaptureCheck(db, () => {
					expect(db.prepare("SELECT phase FROM project_learning_capture_check").pluck().get()).toBe(
						"reuse",
					);
					db.prepare(`INSERT OR REPLACE ${keyedInserts("memory_items")}
				SELECT ?, session_id, kind, title, body_text, created_at, updated_at,
					visibility, workspace_id, dedup_key, active
				FROM memory_items WHERE import_key = 'warm-target'`).run(id);
					return id;
				});
			expect(() => captureTransaction(db, replace)).toThrow("learning_source_replacement");
			expect(access.select(CLAIM_KEY)).toHaveLength(1);
		}
	},
);

function reopenCaptureStore(shape: string) {
	store.close();
	if (shape === "converted") prepareOfflineScopeServingStore(path, PREPARATION, []);
	store = new MemoryStore(path, { keysDir: join(directory, "keys") });
}

it.each(["legacy", "converted", "converted upgrade", "repeat bootstrap"])(
	"indexes only changed content and row keys after migration 8 (%s)",
	(shape) => {
		if (shape === "converted upgrade") reopenCaptureStore("converted");
		if (shape !== "converted") {
			// Simulate the unconditional trigger on a store that last ran step 7.
			store.db.exec(`${rewindCorrections} DELETE FROM schema_migrations WHERE id = 8;
				DROP TRIGGER memory_items_au;
				CREATE TRIGGER memory_items_au AFTER UPDATE ON memory_items BEGIN
					INSERT INTO memory_fts(memory_fts,rowid,title,body_text,tags_text)
					VALUES('delete',old.id,old.title,old.body_text,old.tags_text);
					INSERT INTO memory_fts(rowid,title,body_text,tags_text)
					VALUES(new.id,new.title,new.body_text,new.tags_text);
				END`);
		}
		reopenCaptureStore(shape);
		const db = store.db;
		if (shape === "repeat bootstrap") bootstrapSchema(db);
		expect(db.prepare("SELECT id FROM schema_migrations WHERE id = 8").pluck().get()).toBe(8);
		db.exec(`INSERT INTO sessions(id,started_at) VALUES(1,'2026');
			INSERT INTO memory_items(id,session_id,kind,title,body_text,tags_text,created_at,updated_at)
			VALUES(1,1,'decision','alpha','bravo','charlie','2026','2026')`);
		const search = (term: string) =>
			db.prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?").pluck().all(term);
		const total = db.prepare("SELECT total_changes()").pluck();
		const before = Number(total.get());
		db.exec("UPDATE memory_items SET metadata_json='{}', title=title WHERE id=1");
		expect(Number(total.get()) - before).toBe(1);
		db.exec("UPDATE memory_items SET rowid=2 WHERE id=1");
		expect(search("alpha AND bravo AND charlie")).toEqual([2]);
		db.exec(`UPDATE memory_items SET title='delta' WHERE id=2;
			UPDATE memory_items SET body_text='echo' WHERE id=2;
			UPDATE memory_items SET tags_text=NULL WHERE id=2`);
		expect(search("alpha OR bravo OR charlie")).toEqual([]);
		expect(search("delta AND echo")).toEqual([2]);
		db.exec(`SAVEPOINT undo; UPDATE memory_items SET tags_text='foxtrot' WHERE id=2`);
		expect(search("foxtrot")).toEqual([2]);
		db.exec("ROLLBACK TO undo; RELEASE undo");
		expect(search("foxtrot")).toEqual([]);
		db.exec("INSERT INTO memory_fts(memory_fts,rank) VALUES('integrity-check',1)");
	},
);

it.each(["legacy", "converted"])("rechecks unexpected retirement writes in %s format", (shape) => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	reopenCaptureStore(shape);
	const db = store.db;
	const orm = drizzle(db, { schema });
	db.exec("INSERT INTO sessions(id,started_at) VALUES(1,'2026')");
	const trace = traceCaptureChecks();
	const replace = (name: string) =>
		captureTransaction(db, () => {
			store.remember(1, "decision", `Observation ${name}`, "Context");
			supersedePriorObserverSummaries(store, orm, 1);
			store.remember(1, "session_summary", `Summary ${name}`, "Body", 0.5, [], {
				source: "observer_summary",
			});
		});
	replace("initial");
	replace("ordinary");
	expect(trace()).toEqual([0, 1, 1, 1]);
	db.exec(`CREATE TEMP TABLE side(id INTEGER);
		CREATE TEMP TRIGGER extra_retire AFTER UPDATE OF active ON memory_items
		BEGIN INSERT INTO side VALUES(OLD.id); END`);
	replace("extra");
	expect(trace().at(-1)).toBe(0);
	// Even a delta of two cannot authorize reuse if the epoch didn't advance.
	db.exec("DROP TRIGGER vector_corpus_epoch_update");
	replace("missing epoch bump");
	expect(trace().at(-1)).toBe(0);
	db.exec(`CREATE TEMP TRIGGER orphan_retire BEFORE UPDATE OF active ON memory_items
		BEGIN INSERT INTO learning_source_refs VALUES(999999,'',hex(zeroblob(32)),hex(zeroblob(32)),hex(zeroblob(32)),''); END`);
	expect(() =>
		captureTransaction(db, () => {
			store.remember(1, "decision", "Before orphan", "Context");
			supersedePriorObserverSummaries(store, orm, 1);
		}),
	).toThrow("learning_source_replacement");
	expect(
		db
			.prepare("SELECT title FROM memory_items WHERE active=1 AND kind='session_summary'")
			.pluck()
			.all(),
	).toEqual(["Summary missing epoch bump"]);
});

function traceCaptureChecks() {
	// Observe the choice before the insert's change counter snapshot. No writes
	// between captures, and a failed transaction rolls back its trace too.
	store.db.exec(`CREATE TEMP TABLE capture_trace(reused INTEGER);
		CREATE TEMP TRIGGER trace_capture AFTER UPDATE OF phase ON project_learning_capture_check
		WHEN NEW.phase = 'verified' BEGIN
			INSERT INTO capture_trace VALUES (NEW.before_count IS NOT NULL);
		END`);
	return () => store.db.prepare("SELECT reused FROM capture_trace ORDER BY rowid").pluck().all();
}

it.each(["legacy", "converted"])(
	"publishes only successful owned capture commits in %s format",
	(shape) => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const db = store.db;
		const session = Number(
			db.prepare("INSERT INTO sessions(started_at,project) VALUES (?,?)").run(CLOCK, REPO)
				.lastInsertRowid,
		);
		const trace = traceCaptureChecks();
		const capture = (title: string) => store.remember(session, "decision", title, "Body");
		db.exec(`PRAGMA foreign_keys = ON;
		CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
		CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
		CREATE TEMP TRIGGER fail_commit AFTER INSERT ON memory_items WHEN NEW.title = 'Failed commit'
		BEGIN INSERT INTO child VALUES (1); END;`);
		capture("Cold start");
		store.rememberForUser(session, "decision", "Owned capture", "Body");
		expect(trace()).toEqual([0, 1]);
		expect(() => capture("Failed commit")).toThrow(/FOREIGN KEY/);
		expect(db.inTransaction).toBe(false);
		expect(
			db.prepare("SELECT id FROM memory_items WHERE title = 'Failed commit'").get(),
		).toBeUndefined();
		capture("After commit failure");
		capture("Next capture");
		expect(trace()).toEqual([0, 1, 0, 1]);
		expect(() =>
			db
				.transaction(() => {
					capture("Outer rollback");
					throw new Error("discard capture");
				})
				.immediate(),
		).toThrow("discard capture");
		capture("After outer rollback");
		store.endSession(session, { post: "complete" });
		capture("After session write");
		db.exec(`CREATE TEMP TRIGGER extra_session_write AFTER UPDATE ON sessions
		BEGIN INSERT INTO parent VALUES(1); END`);
		store.endSession(session, { post: "changed" });
		capture("After extra write");
		expect(trace()).toEqual([0, 1, 0, 1, 0, 1, 0]);
		expect(db.prepare("SELECT 1 FROM project_learning_capture_check").get()).toBeUndefined();
	},
);

function observerOptions(name: string, stream?: string) {
	return {
		storeSummary: Boolean(stream),
		observer: {
			observe: async () => ({
				raw: `<observation><type>discovery</type><title>Worker ${name} shares the queue deadline</title>
				<narrative>The shared deadline affects all retries on worker ${name}.</narrative></observation>
				${stream ? `<summary><request>Investigate worker ${name}</request><completed>Found the shared deadline for ${name}.</completed></summary>` : ""}`,
				parsed: null,
				provider: "test",
				model: "fixture",
			}),
			getStatus: () => ({
				provider: "test",
				model: "fixture",
				runtime: "test",
				auth: { source: "none", type: "none", hasToken: false },
			}),
		},
	} as unknown as IngestOptions;
}

function flush(name: string, stream?: string) {
	return ingest(
		{
			cwd: directory,
			project: REPO,
			events: [
				{ type: "user_prompt", prompt_text: `Investigate worker ${name}`, timestamp: CLOCK },
				{
					type: "tool.execute.after",
					tool: "read",
					args: { filePath: "queue.ts" },
					result: "Shared deadline",
					timestamp: CLOCK,
				},
			],
			sessionContext: stream
				? { source: "opencode", streamId: stream, flusher: "raw_events", opencodeSessionId: stream }
				: { source: "opencode", streamId: name },
		},
		store,
		observerOptions(name, stream),
	);
}

const rawStream = "capture-check-stream";
type RecordingMode = "single" | "batch" | "envelope";
function recordEvents(name: string, mode: RecordingMode) {
	const events = [
		{ type: "user_prompt", prompt_text: `Investigate worker ${name}` },
		{
			type: "tool.execute.after",
			tool: "read",
			args: { filePath: "queue.ts" },
			result: "Shared deadline",
		},
		{ type: "assistant_message", assistant_text: `Worker ${name} shares a deadline.` },
	].map((payload) => ({
		event_id: `${name}-${payload.type}`,
		event_type: payload.type,
		payload,
		ts_wall_ms: Date.parse(CLOCK),
	}));
	if (mode === "batch") {
		expect(store.recordRawEventsBatch(rawStream, events).inserted).toBe(3);
		return;
	}
	for (const event of events) {
		if (mode === "envelope") {
			const request = { ...event, source: "opencode", session_stream_id: rawStream };
			expect(ingestRawEvents(store, request).inserted).toBe(1);
			expect(ingestRawEvents(store, request).skipped).toBe(1);
			continue;
		}
		expect(
			store.recordRawEvent({
				opencodeSessionId: rawStream,
				eventId: event.event_id,
				eventType: event.event_type,
				payload: event.payload,
				tsWallMs: event.ts_wall_ms,
			}),
		).toBe(true);
	}
}

async function captureEvents(name: string, mode: RecordingMode = "envelope") {
	recordEvents(name, mode);
	const result = await flushRawEvents(store, observerOptions(name, rawStream), {
		opencodeSessionId: rawStream,
		source: "opencode",
		cwd: directory,
		project: REPO,
		startedAt: CLOCK,
		maxEvents: null,
	});
	expect(result).toEqual({ flushed: 3, updatedState: 1 });
}

it.each(["legacy", "converted"])(
	"reuses verification across owned raw flushes in %s storage",
	async (shape) => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		vi.stubEnv("CODEMEM_CAPTURE_ROUTING", "0");
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const trace = traceCaptureChecks();
		await captureEvents("alpha");
		await captureEvents("beta", "batch");
		await captureEvents("single", "single");
		await captureEvents("gamma");
		expect(trace()).toEqual([0, 1, 1, 1, 1, 1, 1, 1]);
		const peer = new Database(path, { fileMustExist: true });
		try {
			peer.exec(`UPDATE ${shape === "converted" ? "project_" : ""}sessions SET ended_at='peer'`);
		} finally {
			peer.close();
		}
		await captureEvents("delta");
		expect(trace().slice(-2)).toEqual([0, 1]);
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_capture_check").pluck().get(),
		).toBe(0);
	},
);

it("rejects a raw flush when an event trigger creates an orphan after verification", async () => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CAPTURE_ROUTING", "0");
	await captureEvents("alpha");
	store.db.exec(`CREATE TEMP TRIGGER orphan_event AFTER INSERT ON raw_events
		WHEN NEW.event_type='user_prompt' BEGIN
		INSERT INTO learning_source_refs VALUES(999999,'',hex(zeroblob(32)),hex(zeroblob(32)),hex(zeroblob(32)),''); END`);
	await expect(captureEvents("beta")).rejects.toThrow("learning_source_replacement");
	expect(store.rawEventFlushState(rawStream)).toBe(2);
});

it("invalidates raw flush reuse on unaccounted writes, claim and completion side effects and rollback", async () => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CAPTURE_ROUTING", "0");
	const trace = traceCaptureChecks();
	await captureEvents("alpha");
	store.db.exec(`CREATE TEMP TABLE audit(id INTEGER);
		CREATE TEMP TRIGGER extra_claim AFTER UPDATE OF status ON raw_event_flush_batches
		WHEN NEW.status='claimed' BEGIN INSERT INTO audit VALUES(NEW.id); END`);
	await captureEvents("beta");
	expect(trace().slice(-2)).toEqual([0, 1]);
	store.db.exec(`DROP TRIGGER extra_claim;
		CREATE TEMP TRIGGER extra_cursor AFTER UPDATE OF last_flushed_event_seq ON raw_event_sessions
		BEGIN INSERT INTO audit VALUES(1); END`);
	await captureEvents("gamma");
	store.db.exec("DROP TRIGGER extra_cursor");
	await captureEvents("delta");
	expect(trace().slice(-4)).toEqual([1, 1, 0, 1]);
	expect(() =>
		store.db.transaction(() => {
			recordEvents("rolled-back", "batch");
			throw new Error("discard raw batch");
		})(),
	).toThrow("discard raw batch");
	await captureEvents("epsilon");
	expect(trace().slice(-2)).toEqual([0, 1]);
	store.db.exec("INSERT INTO audit VALUES(2)");
	await captureEvents("zeta");
	expect(trace().slice(-2)).toEqual([0, 1]);
});

it("reuses checks across continued ingest unless a summary audit writes extra rows", async () => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CAPTURE_ROUTING", "0");
	const trace = traceCaptureChecks();
	await flush("alpha", "shared");
	await flush("beta", "shared");
	await flush("gamma", "shared");
	expect(trace()).toEqual([0, 1, 1, 1, 1, 1]);
	store.db.exec(`CREATE TEMP TABLE audited(id INTEGER);
		CREATE TEMP TRIGGER audit_side_effect AFTER UPDATE OF metadata_json ON memory_items
		WHEN json_extract(NEW.metadata_json,'$.superseded_by') IS NOT NULL
		BEGIN INSERT INTO audited VALUES(NEW.id); END`);
	await flush("delta", "shared");
	await flush("epsilon", "shared");
	expect(trace().slice(-4)).toEqual([1, 1, 0, 1]);
});

it("reuses the first insert across real ingest commits but rechecks after a peer write", async () => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CAPTURE_ROUTING", "0");
	const trace = traceCaptureChecks();
	await flush("alpha");
	await flush("beta");
	expect(trace()).toEqual([0, 1]);
	const peer = new Database(path, { fileMustExist: true });
	try {
		peer.exec("UPDATE sessions SET ended_at = 'peer'");
	} finally {
		peer.close();
	}
	await flush("gamma");
	expect(trace()).toEqual([0, 1, 0]);
});

it("protects equal REAL and INTEGER session values at the signed 64-bit boundary", () => {
	const target = fixtureDedupSource("min-integer");
	write(beginLearningAccess(store, REPO), batch(target));
	const raw = new Database(path, { fileMustExist: true });
	try {
		raw.pragma("foreign_keys = OFF");
		raw.pragma("recursive_triggers = OFF");
		raw.exec("UPDATE memory_items SET session_id = -9223372036854775808.0");
		expect(raw.prepare("SELECT typeof(session_id) FROM memory_items").pluck().get()).toBe("real");
		expect(() =>
			raw.exec(`INSERT OR REPLACE ${keyedInserts("memory_items")}
			SELECT 100, -9223372036854775808, kind, title, body_text, created_at, updated_at,
				visibility, workspace_id, dedup_key, active FROM memory_items`),
		).toThrow("learning_source_replacement");
	} finally {
		raw.close();
	}
});

it.each(["legacy", "converted"])(
	"protects the final key and session after a nested update in %s format",
	(shape) => {
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = new MemoryStore(path, { keysDir: join(directory, "keys") });
		}
		const target = fixtureDedupSource("nested-update");
		write(beginLearningAccess(store, REPO), batch(target));
		const memories = shape === "converted" ? "project_memory_items" : "memory_items";
		const raw = new Database(path, { fileMustExist: true });
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.exec(`
				CREATE TEMP TRIGGER nested_key AFTER UPDATE OF session_id, dedup_key ON main.${memories}
				WHEN NEW.dedup_key = 'intermediate' BEGIN
					UPDATE ${memories} SET session_id = 200, dedup_key = 'final' WHERE id = NEW.id;
				END;
				UPDATE ${memories} SET session_id = 100, dedup_key = 'intermediate'
				WHERE import_key = 'nested-update';
			`);
			expect(raw.prepare(`SELECT session_id, dedup_key FROM ${memories}`).get()).toEqual({
				session_id: 200,
				dedup_key: "final",
			});
			expect(() =>
				raw.exec(`INSERT OR REPLACE ${keyedInserts(memories)}
					SELECT 100, session_id, kind, title, body_text, created_at, updated_at,
						visibility, workspace_id, dedup_key, active
					FROM ${memories} WHERE import_key = 'nested-update'`),
			).toThrow("learning_source_replacement");
		} finally {
			raw.close();
		}
	},
);

it("handles ignored rows, UPSERT, and nullable or inactive keys without false replacement errors", () => {
	const target = fixtureDedupSource("tracked");
	write(beginLearningAccess(store, REPO), batch(target));
	const session = store.db.prepare("SELECT session_id FROM memory_items").pluck().get();
	const insert = keyedInserts("memory_items");
	const values = "(?, ?, 'decision', 'fixture', 'body', ?, ?, ?, ?, ?, ?)";
	const valid = [session, CLOCK, CLOCK, "private", "fixture", "tracked", 1];
	expect(
		store.db
			.prepare(`INSERT OR IGNORE ${insert} VALUES ${values}, ${values}`)
			.run(100, ...valid, 101, ...valid.slice(0, -1), 0).changes,
	).toBe(1);
	expect(
		store.db
			.prepare(`INSERT ${insert} VALUES ${values}
				ON CONFLICT(session_id, kind, visibility, workspace_id, dedup_key)
				WHERE active = 1 AND dedup_key IS NOT NULL DO UPDATE SET updated_at = excluded.updated_at`)
			.run(102, ...valid).changes,
	).toBe(1);
	const replace = store.db.prepare(`INSERT OR REPLACE ${insert} VALUES ${values}`);
	expect(replace.run(103, session, CLOCK, CLOCK, null, "fixture", "tracked", 1).changes).toBe(1);
	expect(replace.run(104, session, CLOCK, CLOCK, "private", null, "tracked", 1).changes).toBe(1);
	expect(
		replace.run(105, session, CLOCK, CLOCK, "private", "fixture", "tracked", null).changes,
	).toBe(1);
	expect(replace.run(106, session, CLOCK, CLOCK, "private", "fixture", null, 1).changes).toBe(1);
	expect(
		store.db.prepare("SELECT id FROM memory_items WHERE id >= 100 ORDER BY id").pluck().all(),
	).toEqual([101, 103, 104, 105, 106]);
});

it.each(["primary", "secondary"])(
	"rolls a multi-row replacement back when the later row displaces a tracked %s victim",
	(tracked) => {
		const primary = source("primary");
		const secondary = fixtureDedupSource("secondary");
		const access = beginLearningAccess(store, REPO);
		write(access, batch(tracked === "primary" ? primary : secondary));
		expect(() =>
			store.db.exec(`
		INSERT OR REPLACE ${keyedInserts("memory_items")}
		SELECT 100, session_id, kind, title, body_text, created_at, updated_at,
			visibility, workspace_id, 'unrelated', active FROM memory_items WHERE import_key = 'secondary'
		UNION ALL
		SELECT (SELECT id FROM memory_items WHERE import_key = 'primary'), session_id, kind, title,
			body_text, created_at, updated_at, visibility, workspace_id, dedup_key, active
		FROM memory_items WHERE import_key = 'secondary'
	`),
		).toThrow("learning_source_replacement");
		expect(
			store.db.prepare("SELECT import_key FROM memory_items ORDER BY id").pluck().all(),
		).toEqual(["primary", "secondary"]);
	},
);

it("installs migration 2 on a store that transitioned before it had learning erasure tables", () => {
	// Restore this disposable fixture to the pre-step shape before converting it.
	store.db.exec(`
		${rewindCaptureCheck}
		DROP TABLE project_learning_delivery_channels;
		DROP TABLE project_learning_delivery_slots;
		DROP TRIGGER project_learning_purge_erased_confirmation;
		DROP TRIGGER project_learning_purge_changed_confirmation;
		DROP TABLE project_learning_confirmations;
		DROP TRIGGER project_learning_review_added_passage;
		DROP TRIGGER project_learning_review_purge_claim;
		DROP TABLE project_learning_review_decisions;
		DROP TABLE project_learning_review_dependencies;
		DROP TABLE project_learning_review_proposals;
		DROP TRIGGER project_learning_purge_erased_retry;
		DROP TRIGGER project_learning_purge_changed_retry;
		DROP TABLE project_learning_retry_slots;
		DROP TRIGGER project_learning_checkpoint_insert_generation;
		DROP TRIGGER project_learning_checkpoint_update_generation;
		ALTER TABLE learning_checkpoints DROP COLUMN last_write_generation;
		DROP TRIGGER project_learning_guard_memory_insert;
		DROP TRIGGER project_learning_guard_memory_update;
		DROP TRIGGER project_learning_guard_session_insert;
		DROP TRIGGER project_learning_guard_session_update;
		DROP TRIGGER project_learning_erase_deleted_session;
		DROP TRIGGER project_learning_invalidate_changed_repository;
		DROP TRIGGER project_learning_invalidate_changed_memory;
		DROP TRIGGER project_learning_erase_unavailable_memory;
		DROP TRIGGER project_learning_erase_deleted_memory;
		DROP TRIGGER project_learning_purge_revision;
		DROP TABLE learning_source_refs;
		DROP TABLE learning_erasure_markers;
		DELETE FROM schema_migrations WHERE id >= 2;
	`);
	store.close();
	prepareOfflineScopeServingStore(path, PREPARATION, []);
	store = new MemoryStore(path, { keysDir: join(directory, "keys") });
	const access = beginLearningAccess(store, REPO);
	write(access, batch(source("after-upgrade")));
	store.db.prepare("DELETE FROM memory_items WHERE import_key = 'after-upgrade'").run();
	expect(store.db.prepare("SELECT token FROM learning_erasure_markers").all()).toHaveLength(3);
	expect(access.select(CLAIM_KEY)).toEqual([]);
});
