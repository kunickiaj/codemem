import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import { rewindCaptureCheck } from "./learning-capture-fixtures.js";
import type { LearningApplicability, LearningProvenance } from "./learning-claim-store.js";
import { beginLearningDelivery, type LearningInterruption } from "./learning-delivery.js";
import { reviewLearning } from "./learning-review.js";
import {
	beginLearningReview,
	type LearningReviewDecisionInput,
	type LearningReviewInput,
} from "./learning-review-repository.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { prepareOfflineScopeServingStore } from "./offline-serving-preparation.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	applySchemaMigrations,
	assertStoreUsableByThisCodemem,
	SCHEMA_MIGRATIONS,
} from "./schema-migrations.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";
import { MemoryStore } from "./store.js";

const REPO = "fixture/repository";
const OTHER = "fixture/other";
const NOW = "2026-01-01T00:00:00.000Z";
const END = "2026-01-02T00:00:00.000Z";
const PREPARATION = {
	coordinatorId: "fixture",
	groupId: "local",
	generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
};
const TABLES = [
	"project_learning_review_proposals",
	"project_learning_review_dependencies",
	"project_learning_review_decisions",
];
const CONDITION: LearningApplicability = {
	version: 1,
	projectKey: REPO,
	taskKey: "build",
	branch: null,
	tool: null,
	toolVersion: null,
	environment: null,
	validFrom: NOW,
	validUntil: END,
};

let directory: string;
let path: string;
let store: MemoryStore;
const open = () => new MemoryStore(path, { keysDir: join(directory, "keys") });
const counts = (db = store.db) =>
	TABLES.map((table) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
const review = (repository = REPO) => beginLearningReview(store, repository);

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
	directory = mkdtempSync(join(tmpdir(), "learning-review-"));
	path = join(directory, "review.sqlite");
	store = open();
});

afterEach(() => {
	if (store.db.open) store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function seed(text: string, repository = REPO, rootInteractionId?: string) {
	const sessionId = Number(
		store.db
			.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'fixture', ?)")
			.run(NOW, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository })).lastInsertRowid,
	);
	const id = store.remember(
		sessionId,
		"decision",
		`Review source ${sessionId}`,
		text,
		0.5,
		[],
		{
			actor_id: store.actorId,
			visibility: "private",
		},
		{ replicate: false },
	);
	const identity = store.db
		.prepare<[number], { memoryImportKey: string; memoryRev: number }>(
			"SELECT import_key AS memoryImportKey, rev AS memoryRev FROM memory_items WHERE id = ?",
		)
		.get(id);
	if (!identity) throw new Error("Missing test source");
	const source: LearningProvenance = {
		span: { ...identity, field: "body_text", start: 0, end: text.length },
		origin: "correction",
		eventId: `event-${id}`,
		rootInteractionId: rootInteractionId ?? `root-${id}`,
		sessionKey: null,
	};
	return { id, source, repository, sessionId };
}

function claim(
	primary: ReturnType<typeof seed>,
	inputs: {
		condition?: LearningApplicability | null;
		evidence?: ReturnType<typeof seed>;
	} = {},
) {
	const access = beginLearningAccess(store, primary.repository);
	const { id, source, repository } = primary;
	const sourceProofs = [primary, ...(inputs.evidence ? [inputs.evidence] : [])].map(
		({ source: span }) => {
			const read = access.readSource(span.span, span);
			if (!read) throw new Error("Test source was ineligible");
			return read.proof;
		},
	);
	const scope =
		inputs.condition === undefined ? { ...CONDITION, projectKey: repository } : inputs.condition;
	return access.write({
		claim: { claimKey: `fixture-${id}`, claimRev: 1, source },
		sourceProofs,
		evidence: inputs.evidence ? [{ stance: "opposes", source: inputs.evidence.source }] : [],
		applicability: scope ? [scope] : [],
	});
}

function input(
	revisionId: string,
	overrides: Partial<LearningReviewInput> = {},
): LearningReviewInput {
	return {
		lessonKey: "private-lesson-label",
		presentationKey: "private-display-label",
		channel: "review",
		dependencies: [{ claimRevisionId: revisionId, applicabilityVersion: 1, role: "supports" }],
		...overrides,
	};
}

function register(request: LearningReviewInput) {
	const result = review().register(request);
	if (!result) throw new Error("Expected eligible fixture proposal");
	return result;
}

function decide(
	display: string,
	action = "dismiss",
	version = 1,
	snooze: number | null = null,
	token = String(version).padStart(64, "0"),
) {
	return store.db
		.prepare(`INSERT INTO project_learning_review_decisions
		(display_revision, owner_stamp, lesson_id, evidence_id, decision_version, request_token, payload_token, action, decided_at_ms, snooze_until_ms)
		SELECT display_revision, owner_stamp, lesson_id, evidence_id, ?, ?, ?, ?, ?, ?
		FROM project_learning_review_proposals WHERE display_revision = ?`)
		.run(version, token, "0".repeat(64), action, Date.now(), snooze, display);
}

const request = (
	displayRevision: string,
	expectedVersion = 0,
	decision: LearningReviewDecisionInput["decision"] = { action: "approve" },
	token = expectedVersion + 1,
): LearningReviewDecisionInput => ({
	displayRevision,
	expectedVersion,
	requestToken: token.toString(16).padStart(64, "0"),
	decision,
});

function interruption(lessonKey: string, repository = REPO): LearningInterruption {
	const revision = claim(seed(`Check ${lessonKey}`, repository), {
		condition: { ...CONDITION, projectKey: repository, validUntil: null },
	});
	const proposal = review(repository).register(input(revision, { lessonKey }));
	if (!proposal) throw new Error("Missing delivery fixture");
	return {
		repositoryIdentity: repository,
		displayRevision: proposal.displayRevision,
		expectedVersion: 0,
		channel: "notice",
		sessionKey: `session-${lessonKey}`,
		recovery: "clear",
	};
}

type Timing = "working" | "pause" | "idle" | "unknown";
type Opportunity = {
	item: LearningInterruption;
	timing: Timing;
	task?: string;
	unresolved?: true;
};

// Synthetic context only. The reservation service has no live task or pause signal.
function shadowAttempt(client: MemoryStore, { item, timing, task, unresolved }: Opportunity) {
	if (item.channel === "question") {
		if (timing !== "pause" || task !== CONDITION.taskKey || !unresolved) return false;
	} else if (timing !== "idle") return false;
	return beginLearningDelivery(client).reserve(item);
}

function timingReplay() {
	const choice = { ...interruption("build command"), channel: "question" as const };
	const waiting = interruption("test instructions", OTHER);
	const digest = { ...interruption("queued reviews"), channel: "digest" as const };
	const dismissed = interruption("dismissed");
	decide(dismissed.displayRevision);
	const pause: Opportunity = { item: choice, timing: "pause", task: "build", unresolved: true };
	const idle: Opportunity = { item: waiting, timing: "idle" };
	const batch: Opportunity = { item: digest, timing: "idle" };
	const negatives: Record<string, Opportunity> = {
		"mid-command": { ...pause, timing: "working" },
		"unknown timing": { ...pause, timing: "unknown" },
		"unrelated task": { ...pause, task: "deploy" },
		"resolved choice": { ...pause, unresolved: undefined },
		"active recovery": { ...pause, item: { ...choice, recovery: "active" } },
		"unknown recovery": { ...pause, item: { ...choice, recovery: "unknown" } },
		"notice during work": { ...idle, timing: "working" },
		"digest during work": { ...batch, timing: "working" },
		"wrong repository": { ...idle, item: { ...waiting, repositoryIdentity: REPO } },
		"dismissed lesson": { ...idle, item: { ...dismissed, expectedVersion: 1 } },
	};
	return { pause, idle, batch, negatives };
}

it("replays two local days of competing sessions without delivering any suggestions", () => {
	const { pause, idle, batch, negatives } = timingReplay();
	const peer = open();
	try {
		const delivery = beginLearningDelivery(store);
		vi.setSystemTime(new Date(2026, 0, 3, 18));
		for (const event of [pause, idle, batch]) expect(shadowAttempt(peer, event)).toBe(false);
		for (const channel of ["question", "notice", "digest"] as const)
			delivery.setChannel({ channel, enabled: true });
		for (const [label, event] of Object.entries(negatives))
			expect(shadowAttempt(peer, event), label).toBe(false);

		expect(shadowAttempt(store, pause)).toBe(true);
		const competing = { ...pause.item, channel: "notice" as const, sessionKey: "peer" };
		expect(shadowAttempt(peer, { item: competing, timing: "idle" })).toBe(false);
		const sameSession = { ...idle.item, sessionKey: pause.item.sessionKey };
		expect(shadowAttempt(peer, { ...idle, item: sameSession })).toBe(false);
		expect(shadowAttempt(peer, idle)).toBe(true);
		expect(shadowAttempt(store, batch)).toBe(false);

		vi.setSystemTime(new Date(2026, 0, 4, 9));
		expect(shadowAttempt(peer, { item: competing, timing: "idle" })).toBe(false);
		expect(shadowAttempt(store, batch)).toBe(true);
		delivery.setChannel({ channel: "notice", enabled: false });
		expect(shadowAttempt(peer, { item: interruption("later"), timing: "idle" })).toBe(false);
		expect(
			store.db
				.prepare(`SELECT local_day, count(*) AS attempts
			FROM project_learning_delivery_slots GROUP BY local_day ORDER BY local_day`)
				.all(),
		).toEqual([
			{ local_day: 20260103, attempts: 2 },
			{ local_day: 20260104, attempts: 1 },
		]);
		for (const { item } of [pause, idle, batch])
			expect(review(item.repositoryIdentity).getState(item.displayRevision)?.status).toBe(
				"pending",
			);
	} finally {
		peer.close();
	}
});

function digest(sessionKey: string, ...members: LearningInterruption[]) {
	return {
		repositoryIdentity: REPO,
		sessionKey,
		members,
		recovery: "clear" as const,
		timing: "idle" as const,
	};
}

it("charges one slot per shadow digest and skips overlapping evidence across clients and channels", () => {
	const a = interruption("a"),
		b = interruption("b"),
		c = interruption("c"),
		d = interruption("d");
	const e = interruption("e"),
		f = interruption("f");
	const first = beginLearningDelivery(store);
	for (const channel of ["question", "notice", "digest"] as const)
		first.setChannel({ channel, enabled: true });
	const peer = open();
	try {
		const second = beginLearningDelivery(peer);
		peer.db.pragma("busy_timeout=0");
		store.db
			.transaction(() => {
				expect(() => second.reserveShadowDigest(digest("race", b, a))).toThrow(/locked/);
			})
			.immediate();
		expect(first.reserveShadowDigest(digest("one", a, b, a))).toEqual([
			a.displayRevision,
			b.displayRevision,
		]);
		expect(second.reserveShadowDigest(digest("retry", b, a))).toEqual([]);
		expect(second.reserve(b)).toBe(false);
		expect(second.reserve({ ...a, channel: "question" })).toBe(false);
		expect(second.reserveShadowDigest(digest("one", c, d))).toEqual([]);
		expect(second.reserveShadowDigest(digest("two", b, c, c))).toEqual([]);
		expect(second.reserveShadowDigest(digest("two", b, d, c, a))).toEqual([
			d.displayRevision,
			c.displayRevision,
		]);
		expect(first.reserveShadowDigest(digest("three", e, f))).toEqual([]);
		expect(first.reserve(interruption("other", OTHER))).toBe(false);
	} finally {
		peer.close();
	}
	store.close();
	store = open();
	vi.setSystemTime(Date.now() + 86400000);
	const next = beginLearningDelivery(store);
	for (const item of [a, b, c, d]) expect(next.reserve(item)).toBe(false);
	expect(next.reserve(e)).toBe(true);
	expect(next.reserveShadowDigest(digest("next", e, f))).toEqual([]);
	const g = interruption("g");
	expect(next.reserveShadowDigest(digest("next", e, f, g))).toEqual([
		f.displayRevision,
		g.displayRevision,
	]);
	const rows = store.db.prepare("SELECT * FROM project_learning_digest_members").all();
	expect(rows).toHaveLength(3);
	expect(JSON.stringify(rows)).not.toContain(b.displayRevision);
	expect(review().getState(b.displayRevision)?.status).toBe("pending");
});

it("declines muted, mistimed, stale or inaccessible batches without charging fresh members", () => {
	const a = interruption("alpha"),
		b = interruption("beta"),
		c = interruption("gamma");
	const delivery = beginLearningDelivery(store);
	const batch = digest("same", a, b);
	const reserve = delivery.reserveShadowDigest;
	expect(reserve(batch)).toEqual([]);
	delivery.setChannel({ channel: "digest", enabled: true });
	for (const timing of ["working", "pause", "unknown"] as const)
		expect(reserve({ ...batch, timing })).toEqual([]);
	for (const recovery of ["unknown", "active"] as const)
		expect(reserve({ ...batch, recovery })).toEqual([]);
	expect(reserve(digest("same", a))).toEqual([]);
	expect(reserve(digest("same", a, b, ...Array(19).fill(a)))).toEqual([]);
	expect(reserve(digest("same", a, b, interruption("foreign", OTHER)))).toEqual([]);
	expect(reserve(digest("same", a, b, { ...c, expectedVersion: 1 }))).toEqual([]);
	decide(c.displayRevision);
	expect(reserve(digest("same", a, b, { ...c, expectedVersion: 1 }))).toEqual([]);
	expect(reserve(batch)).toEqual([a.displayRevision, b.displayRevision]);
});

it("rolls back the slot and all extra keys if a later digest write is interrupted", () => {
	const delivery = beginLearningDelivery(store);
	delivery.setChannel({ channel: "digest", enabled: true });
	const batch = digest("retry", interruption("red"), interruption("blue"), interruption("green"));
	store.db.exec(`CREATE TEMP TRIGGER interrupt_digest BEFORE INSERT ON project_learning_digest_members
		WHEN EXISTS (SELECT 1 FROM project_learning_digest_members)
		BEGIN SELECT RAISE(IGNORE); END`);
	expect(() => delivery.reserveShadowDigest(batch)).toThrow("learning_digest_incomplete");
	store.close();
	store = open();
	expect(beginLearningDelivery(store).reserveShadowDigest(batch)).toEqual(
		batch.members.map((item) => item.displayRevision),
	);
});

it("serializes competing clients and reserves only one attempt across channels", () => {
	const item = interruption("first");
	const other = open();
	try {
		const first = beginLearningDelivery(store);
		const second = beginLearningDelivery(other);
		first.setChannel({ channel: "notice", enabled: true });
		second.setChannel({ channel: "question", enabled: true });
		const alternative = { ...item, channel: "question" as const, sessionKey: "another" };
		other.db.pragma("busy_timeout=0");
		store.db
			.transaction(() => {
				expect(() => second.reserve(alternative)).toThrow(/locked/);
				expect(() => first.reserve(item)).toThrow(
					"learning_delivery_requires_immediate_transaction",
				);
			})
			.immediate();
		expect(first.reserve(item)).toBe(true);
		expect(second.reserve(alternative)).toBe(false);
		expect(first.reserve(item)).toBe(false);
		expect(review().getState(item.displayRevision)).toMatchObject({
			status: "pending",
			version: 0,
		});
		const rows = store.db.prepare("SELECT * FROM project_learning_delivery_slots").all();
		expect(rows).toHaveLength(1);
		for (const raw of [item.sessionKey, item.displayRevision, REPO, "Check first"]) {
			expect(JSON.stringify(rows)).not.toContain(raw);
		}
	} finally {
		other.close();
	}
});

it("shares the session and local calendar budget across repositories and channels", () => {
	const delivery = beginLearningDelivery(store);
	const first = interruption("one");
	const second = { ...interruption("two", OTHER), channel: "digest" as const };
	const third = interruption("three");
	delivery.setChannel({ channel: "notice", enabled: true });
	delivery.setChannel({ channel: "digest", enabled: true });
	vi.setSystemTime(new Date(2026, 0, 2, 23, 59, 59));
	expect(delivery.reserve(first)).toBe(true);
	expect(delivery.reserve({ ...second, sessionKey: first.sessionKey })).toBe(false);
	expect(delivery.reserve(second)).toBe(true);
	expect(delivery.reserve(third)).toBe(false);
	vi.setSystemTime(new Date(2026, 0, 3, 0, 0, 0));
	expect(delivery.reserve({ ...third, sessionKey: first.sessionKey })).toBe(false);
	expect(delivery.reserve({ ...second, sessionKey: "later" })).toBe(false);
	expect(delivery.reserve(third)).toBe(true);
});

it("keeps muted and recovering sessions quiet without consuming a slot", () => {
	const delivery = beginLearningDelivery(store);
	const item = interruption("muted");
	expect(delivery.enabledChannels()).toEqual([]);
	expect(delivery.reserve(item)).toBe(false);
	delivery.setChannel({ channel: "notice", enabled: true });
	expect(delivery.reserve({ ...item, recovery: "active" })).toBe(false);
	expect(delivery.reserve({ ...item, recovery: "unknown" })).toBe(false);
	expect(delivery.reserve({ ...item, channel: "digest" })).toBe(false);
	expect(delivery.reserve({ ...item, sessionKey: " " })).toBe(false);
	delivery.setChannel({ channel: "notice", enabled: false });
	expect(delivery.reserve(item)).toBe(false);
	delivery.setChannel({ channel: "notice", enabled: true });
	expect(delivery.reserve(item)).toBe(true);
});

it("checks snooze, dismissal, approval and current version before spending the budget", () => {
	const delivery = beginLearningDelivery(store);
	delivery.setChannel({ channel: "notice", enabled: true });
	const item = interruption("waiting");
	const deadline = Date.now() + 1000;
	decide(item.displayRevision, "snooze", 1, deadline);
	expect(delivery.reserve({ ...item, expectedVersion: 1 })).toBe(false);
	vi.setSystemTime(deadline);
	expect(delivery.reserve(item)).toBe(false);
	expect(delivery.reserve({ ...item, expectedVersion: 1 })).toBe(true);
	for (const [index, action] of ["dismiss", "approve"].entries()) {
		const decided = interruption(action);
		decide(decided.displayRevision, action, 1, null, String(index + 2).repeat(64));
		expect(delivery.reserve({ ...decided, expectedVersion: 1 })).toBe(false);
	}
});

it("deduplicates paraphrases but accepts new independent evidence for the same lesson", () => {
	const delivery = beginLearningDelivery(store);
	delivery.setChannel({ channel: "notice", enabled: true });
	const first = register(input(claim(seed("Original", REPO, "shared"))));
	const offer = (displayRevision: string, sessionKey: string) =>
		delivery.reserve({
			displayRevision,
			sessionKey,
			channel: "notice",
			recovery: "clear",
			repositoryIdentity: REPO,
			expectedVersion: 0,
		});
	expect(offer(first.displayRevision, "initial")).toBe(true);
	const copy = register(input(claim(seed("Paraphrase", REPO, "shared"))));
	expect(offer(first.displayRevision, "next")).toBe(false);
	expect(offer(copy.displayRevision, "next")).toBe(false);
	const independent = register(input(claim(seed("Second act"))));
	expect(offer(independent.displayRevision, "next")).toBe(true);
});

it("does not interrupt a returning actor again for the same lesson and evidence", () => {
	const original = beginLearningDelivery(store);
	original.setChannel({ channel: "notice", enabled: true });
	const memory = seed("Same act");
	const first = register(input(claim(memory)));
	const item: LearningInterruption = {
		repositoryIdentity: REPO,
		displayRevision: first.displayRevision,
		expectedVersion: 0,
		sessionKey: "initial",
		channel: "notice",
		recovery: "clear",
	};
	expect(original.reserve(item)).toBe(true);
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(
			"INSERT INTO local_identity_generation (id, actor_id, generation, updated_at) VALUES (1, ?, 2, ?)",
		)
		.run("replacement-owner", NOW);
	expect(() => original.reserve(item)).toThrow(SemanticIdentityChangedError);
	store.db
		.prepare("UPDATE local_identity_generation SET actor_id=?, generation=3 WHERE id=1")
		.run(store.actorId);
	expect(review().getCurrent(first.displayRevision)).toBeNull();
	const next = register(input(claim(memory)));
	expect(next.displayRevision).not.toBe(first.displayRevision);
	const returning = beginLearningDelivery(store);
	expect(
		returning.reserve({ ...item, displayRevision: next.displayRevision, sessionKey: "later" }),
	).toBe(false);
	expect(returning.reserve(interruption("new"))).toBe(true);
});

it("rejects expired, withdrawn and shadow evidence before reserving", () => {
	const delivery = beginLearningDelivery(store);
	delivery.setChannel({ channel: "notice", enabled: true });
	const memory = seed("Withdrawn");
	const revision = claim(memory);
	const shadow = register(input(revision, { channel: "shadow" }));
	const item = interruption("control");
	expect(delivery.reserve({ ...item, displayRevision: shadow.displayRevision })).toBe(false);
	const withdrawn = register(input(revision));
	store.db.prepare("DELETE FROM memory_items WHERE id=?").run(memory.id);
	expect(delivery.reserve({ ...item, displayRevision: withdrawn.displayRevision })).toBe(false);
	const expired = register(input(claim(seed("Expired"))));
	vi.setSystemTime(new Date(END));
	expect(delivery.reserve({ ...item, displayRevision: expired.displayRevision })).toBe(false);
	expect(delivery.reserve(item)).toBe(true);
});

it("rejects a direct decision exactly at the expiry of a linked applicability", () => {
	const current = register(input(claim(seed("Scoped until the cutoff"))));
	vi.setSystemTime(new Date(END));
	expect(() => decide(current.displayRevision)).toThrow("learning_review_stale_revision");
	expect(counts()).toEqual([1, 1, 0]);
});

it("samples the decision clock only after acquiring the write transaction", () => {
	const current = register(input(claim(seed("Scope expires at lock acquisition"))));
	const repository = review();
	const clock = vi
		.spyOn(Date, "now")
		.mockImplementation(() => Date.parse(store.db.inTransaction ? END : NOW));
	try {
		expect(repository.recordDecision(request(current.displayRevision))).toBeNull();
		expect(counts()).toEqual([1, 1, 0]);
	} finally {
		clock.mockRestore();
	}
	expect(() =>
		store.db.transaction(() => repository.recordDecision(request(current.displayRevision)))(),
	).toThrow("learning_review_requires_immediate_transaction");
});

it("refuses a decision from a repository opened before an owner generation switch", () => {
	const current = register(input(claim(seed("Old owner"))));
	const stale = review();
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(
			"INSERT INTO local_identity_generation (id, actor_id, generation, updated_at) VALUES (1, ?, 2, ?)",
		)
		.run("replacement-owner", NOW);
	expect(() => stale.recordDecision(request(current.displayRevision))).toThrow(
		SemanticIdentityChangedError,
	);
	expect(() => stale.getCurrent(current.displayRevision)).toThrow(SemanticIdentityChangedError);
	expect(counts()).toEqual([1, 1, 0]);
});

it("refuses a decision after nested evidence loses local provenance even if the display still exists", () => {
	const nested = seed("Nested evidence");
	const current = register(input(claim(seed("Primary claim"), { evidence: nested })));
	store.db
		.transaction(() =>
			recordForeignMemoryRevision(store.db, nested.source.span.memoryImportKey, "import"),
		)
		.immediate();
	expect(counts()).toEqual([1, 1, 0]);
	expect(review().recordDecision(request(current.displayRevision))).toBeNull();
	expect(counts()).toEqual([1, 1, 0]);
});

it("replays a current decision once and rejects incompatible reuse of the same request", () => {
	const current = register(input(claim(seed("Review a current display"))));
	const repository = review();
	const first = repository.recordDecision(request(current.displayRevision));
	expect(first).toMatchObject({
		displayRevision: current.displayRevision,
		status: "approved",
		version: 1,
	});
	expect(repository.recordDecision(request(current.displayRevision))).toEqual(first);
	expect(counts()).toEqual([1, 1, 1]);
	expect(
		repository.recordDecision(request(current.displayRevision, 0, { action: "dismiss" })),
	).toBeNull();
});

it("rejects stale concurrent versions and does not replay a superseded approval", () => {
	const current = register(input(claim(seed("Concurrent decisions"))));
	const repository = review();
	const secondHandle = open();
	try {
		const second = beginLearningReview(secondHandle, REPO);
		const approve = request(current.displayRevision);
		expect(second.getState(current.displayRevision)).toMatchObject({
			status: "pending",
			version: 0,
		});
		expect(repository.recordDecision(approve)).toMatchObject({ status: "approved", version: 1 });
		expect(
			second.recordDecision(request(current.displayRevision, 0, { action: "dismiss" }, 7)),
		).toBeNull();
		expect(
			second.recordDecision(request(current.displayRevision, 1, { action: "undo" })),
		).toMatchObject({ status: "pending", version: 2 });
		expect(repository.recordDecision(approve)).toBeNull();
		expect(repository.getState(current.displayRevision)).toMatchObject({
			status: "pending",
			version: 2,
		});
	} finally {
		secondHandle.close();
	}
});

it("binds corrections to a fresh review before approval and compares the full correction on retries", () => {
	const draft = input(claim(seed("Original evidence")));
	const first = register(draft);
	const repository = review();
	const correction = { action: "correct", correction: "Run check before deployment." } as const;
	const correct = request(first.displayRevision, 0, correction);
	expect(repository.recordDecision(correct)).toMatchObject({
		status: "corrected",
		version: 1,
		correction: correction.correction,
		approvalNeedsRefresh: true,
	});
	expect(repository.recordDecision(correct)?.version).toBe(1);
	expect(
		repository.recordDecision(
			request(first.displayRevision, 0, { ...correction, correction: "Different text" }),
		),
	).toBeNull();
	expect(repository.recordDecision(request(first.displayRevision, 1))).toBeNull();
	const snoozeUntilMs = Date.parse(NOW) + 100;
	repository.recordDecision(request(first.displayRevision, 1, { action: "snooze", snoozeUntilMs }));
	vi.setSystemTime(snoozeUntilMs);
	expect(repository.getState(first.displayRevision)).toMatchObject({
		status: "pending",
		approvalNeedsRefresh: true,
	});
	expect(repository.recordDecision(request(first.displayRevision, 2))).toBeNull();
	const next = register({ ...draft, presentationKey: "review the correction" });
	expect(repository.getState(next.displayRevision)).toMatchObject({
		status: "pending",
		correction: correction.correction,
		approvalNeedsRefresh: false,
		version: 2,
	});
	expect(repository.recordDecision(correct)).toBeNull();
	expect(repository.recordDecision(request(next.displayRevision, 2))?.status).toBe("approved");
	expect(
		repository.recordDecision(request(next.displayRevision, 3, { action: "undo" })),
	).toMatchObject({ status: "pending", correction: null, version: 4 });
});

it("strictly narrows scopes and preserves earlier restrictions when a later patch omits them", () => {
	const draft = input(claim(seed("Scoped evidence")));
	const first = register(draft);
	const repository = review();
	const narrow = (
		version: number,
		scope: { taskKey?: string; branch?: string; tool?: string; toolVersion?: string },
	) =>
		repository.recordDecision(request(first.displayRevision, version, { action: "narrow", scope }));
	expect(narrow(0, { taskKey: "build" })).toBeNull();
	expect(narrow(0, { taskKey: "test", branch: "main" })).toBeNull();
	expect(narrow(0, { toolVersion: "1" })).toBeNull();
	const move = { branch: "main", projectKey: OTHER };
	expect(() => narrow(0, move)).toThrow("learning_review_invalid_decision");
	expect(narrow(0, { branch: "main" })).toMatchObject({
		status: "narrowed",
		scope: { branch: "main" },
		version: 1,
	});
	expect(narrow(0, { branch: "other" })).toBeNull();
	expect(narrow(1, { branch: "other", tool: "builder" })).toBeNull();
	const narrower = narrow(1, { tool: "builder", toolVersion: "3" });
	expect(narrower).toMatchObject({
		scope: { branch: "main", tool: "builder", toolVersion: "3" },
		version: 2,
	});
	expect(narrow(1, { toolVersion: "3", tool: "builder" })).toEqual(narrower);
	expect(narrow(1, { tool: "builder", toolVersion: "4" })).toBeNull();
	expect(repository.recordDecision(request(first.displayRevision, 2))).toBeNull();
	const next = register({ ...draft, presentationKey: "review the narrowed scope" });
	expect(repository.getState(next.displayRevision)).toMatchObject({
		status: "pending",
		scope: { branch: "main", tool: "builder", toolVersion: "3" },
		version: 2,
	});
	expect(repository.recordDecision(request(next.displayRevision, 2))?.status).toBe("approved");
});

function loseProvenance(source: ReturnType<typeof seed>) {
	store.db
		.transaction(() =>
			recordForeignMemoryRevision(store.db, source.source.span.memoryImportKey, "import"),
		)
		.immediate();
}

it.each([true, false])(
	"requires all cumulative narrowing sources to remain eligible (%s)",
	(eligible) => {
		const original = seed("First restriction", REPO, "shared-root");
		const repository = review();
		const first = register(input(claim(original)));
		expect(
			repository.recordDecision(
				request(first.displayRevision, 0, {
					action: "narrow",
					scope: { branch: "stable" },
				}),
			)?.status,
		).toBe("narrowed");
		const draft = input(claim(seed("Second restriction", REPO, "shared-root")));
		const second = register(draft);
		expect(
			repository.recordDecision(
				request(second.displayRevision, 1, {
					action: "narrow",
					scope: { environment: "staging" },
				}),
			)?.scope,
		).toEqual({ branch: "stable", environment: "staging" });
		const current = register({ ...draft, presentationKey: "review both restrictions" });
		const approve = request(current.displayRevision, 2);
		if (!eligible) {
			loseProvenance(original);
			expect(repository.getCurrent(current.displayRevision)).not.toBeNull();
			expect(repository.getState(current.displayRevision)).toBeNull();
			expect(repository.recordDecision(approve)).toBeNull();
			return;
		}
		expect(repository.getState(current.displayRevision)?.scope).toEqual({
			branch: "stable",
			environment: "staging",
		});
		expect(repository.recordDecision(approve)?.status).toBe("approved");
		repository.recordDecision(request(current.displayRevision, 3, { action: "undo" }));
		loseProvenance(original);
		expect(repository.getState(current.displayRevision)).toMatchObject({
			status: "pending",
			scope: null,
			version: 4,
		});
	},
);

it("expires snooze to pending without changing version or reviving an earlier approval", () => {
	const { displayRevision } = register(input(claim(seed("Snoozed"))));
	const repository = review();
	const snoozeUntilMs = Date.parse(NOW) + 100;
	const snooze = request(displayRevision, 1, { action: "snooze", snoozeUntilMs });
	repository.recordDecision(request(displayRevision));
	expect(repository.recordDecision(snooze)).toMatchObject({
		status: "snoozed",
		snoozeUntilMs,
		version: 2,
	});
	expect(
		repository.recordDecision(
			request(displayRevision, 1, { action: "snooze", snoozeUntilMs: snoozeUntilMs + 1 }),
		),
	).toBeNull();
	vi.setSystemTime(snoozeUntilMs);
	expect(repository.getState(displayRevision)).toMatchObject({
		status: "pending",
		snoozeUntilMs: null,
		version: 2,
	});
	expect(repository.recordDecision(snooze)).toMatchObject({ status: "pending", version: 2 });
	expect(repository.recordDecision(request(displayRevision))).toBeNull();
});

it("retires a surviving head before erasure can reuse decision versions", () => {
	const original = seed("Before", REPO, "shared-root");
	const a = register(input(claim(original)));
	const repository = review();
	const dismiss = { action: "dismiss" } as const;
	expect(repository.recordDecision(request(a.displayRevision, 0, dismiss))?.status).toBe(
		"dismissed",
	);
	const draft = input(claim(seed("After", REPO, "shared-root")));
	const b = register(draft);
	expect(repository.getState(b.displayRevision)).toMatchObject({ status: "dismissed", version: 1 });
	expect(register(draft)).toEqual(b);
	const stale = request(b.displayRevision, 1);
	expect(repository.recordDecision(stale)?.version).toBe(2);
	store.db.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?").run(original.id);
	expect(repository.getState(b.displayRevision)).toBeNull();
	const c = register(draft);
	expect(c.displayRevision).not.toBe(b.displayRevision);
	expect(repository.recordDecision(request(c.displayRevision, 0, dismiss, 10))?.version).toBe(1);
	expect(repository.recordDecision(stale)).toBeNull();
	expect(repository.getState(c.displayRevision)).toMatchObject({ status: "dismissed", version: 1 });
});

it.each([
	{ action: "correct", correction: "User draft" },
	{ action: "narrow", scope: { branch: "stable" } },
] as const)(
	"recovers an equivalent head only on explicit re-registration after losing $action evidence",
	(decision) => {
		const original = seed("Original claim", REPO, "shared-root");
		const repository = review();
		const a = register(input(claim(original)));
		expect(repository.recordDecision(request(a.displayRevision))?.status).toBe("approved");
		expect(repository.recordDecision(request(a.displayRevision, 1, decision))?.version).toBe(2);
		const draft = input(claim(seed("A copy", REPO, "shared-root")));
		const b = register(draft);
		expect(repository.getState(b.displayRevision)).toMatchObject({ version: 2, status: "pending" });
		loseProvenance(original);
		expect(repository.getCurrent(b.displayRevision)).not.toBeNull();
		expect(repository.getState(b.displayRevision)).toBeNull();
		expect(repository.recordDecision(request(b.displayRevision, 2))).toBeNull();

		const recovered = register(draft);
		expect(recovered.displayRevision).not.toBe(b.displayRevision);
		expect(recovered.evidenceId).toBe(b.evidenceId);
		expect(repository.getState(recovered.displayRevision)).toMatchObject({
			version: 0,
			status: "pending",
			correction: null,
			scope: null,
			approvalNeedsRefresh: false,
		});
		expect(repository.recordDecision(request(b.displayRevision, 0))).toBeNull();
		expect(
			repository.recordDecision(request(recovered.displayRevision, 0, { action: "dismiss" })),
		).toMatchObject({ version: 1, status: "dismissed" });
	},
);

it("keeps an eligible dismissal when re-registering discards an unavailable control", () => {
	const original = seed("Restricted source", REPO, "shared-root");
	const repository = review();
	const a = register(input(claim(original)));
	repository.recordDecision(
		request(a.displayRevision, 0, { action: "narrow", scope: { branch: "stable" } }),
	);
	const draft = input(claim(seed("Equivalent eligible source", REPO, "shared-root")));
	const b = register(draft);
	expect(
		repository.recordDecision(request(b.displayRevision, 1, { action: "dismiss" }))?.status,
	).toBe("dismissed");
	loseProvenance(original);
	const current = register(draft);
	expect(current.displayRevision).not.toBe(b.displayRevision);
	expect(repository.getState(b.displayRevision)).toBeNull();
	expect(repository.getState(current.displayRevision)).toMatchObject({
		version: 2,
		status: "dismissed",
		scope: null,
	});
});

it("registers idempotently and keeps lesson, display and source text out of storage", () => {
	const text = "Only the exact source holds this excerpt";
	const request = input(claim(seed(text)));
	const first = register(request);
	expect(review().register(request)).toEqual(first);
	expect(review().getCurrent(first.displayRevision)).toEqual(first);
	expect(counts()).toEqual([1, 1, 0]);
	const raw = JSON.stringify(
		TABLES.map((table) => store.db.prepare(`SELECT * FROM ${table}`).all()),
	);
	for (const value of [text, request.lessonKey, request.presentationKey])
		expect(raw).not.toContain(value);
});

it("rotates stale display handles without resetting dismissal for a paraphrase or a copy", () => {
	const original = seed("Try the dry-run command first", REPO, "root-shared-act");
	const earlierReader = review();
	const one = register(input(claim(original)));
	decide(one.displayRevision);
	const copy = claim(seed("Check the preview before applying changes", REPO, "root-shared-act"), {
		condition: { ...CONDITION, version: 2 },
	});
	const secondHandle = open();
	let two: ReturnType<typeof register> | null;
	try {
		two = beginLearningReview(secondHandle, REPO).register(
			input(copy, {
				presentationKey: "paraphrased display",
				dependencies: [{ claimRevisionId: copy, applicabilityVersion: 2, role: "supports" }],
			}),
		);
	} finally {
		secondHandle.close();
	}
	if (!two) throw new Error("Expected eligible paraphrase");
	expect(two).toMatchObject({ lessonId: one.lessonId, evidenceId: one.evidenceId });
	expect(two.displayRevision).not.toBe(one.displayRevision);
	expect(earlierReader.getCurrent(one.displayRevision)).toBeNull();
	expect(() => decide(one.displayRevision, "approve", 2)).toThrow("learning_review_stale_revision");
	expect(
		store.db.prepare(`SELECT evidence_id, action FROM project_learning_review_decisions`).all(),
	).toEqual([{ evidence_id: two.evidenceId, action: "dismiss" }]);
	const three = register(input(claim(original)));
	expect(three.displayRevision).not.toBe(one.displayRevision);
	expect(three.evidenceId).toBe(one.evidenceId);
});

it("deduplicates repeated roots but distinguishes independent evidence and changed conditions", () => {
	const a = claim(seed("One act", REPO, "independent-a"));
	const alias = claim(seed("Same act", REPO, "independent-a"));
	const b = claim(seed("Another act", REPO, "independent-b"));
	const dep = (revision: string) => ({
		claimRevisionId: revision,
		applicabilityVersion: 1,
		role: "supports" as const,
	});
	const initial = register(input(a));
	const duplicate = register(input(a, { dependencies: [dep(a), dep(alias)] }));
	expect(duplicate.evidenceId).toBe(initial.evidenceId);
	const next = register(input(a, { dependencies: [dep(a), { ...dep(b), role: "opposes" }] }));
	expect(next.lessonId).toBe(initial.lessonId);
	expect(next.evidenceId).not.toBe(initial.evidenceId);
	const scoped = claim(seed("A different condition", REPO, "independent-a"), {
		condition: { ...CONDITION, branch: "stable" },
	});
	expect(register(input(scoped)).evidenceId).not.toBe(initial.evidenceId);
	expect(review().getCurrent(initial.displayRevision)).toBeNull();
});

it("does not reset dismissal when the same interaction comes back with a different direct origin", () => {
	const a = claim(seed("Correction", REPO, "same-interaction"));
	const observed = seed("Observed result", REPO, "same-interaction");
	observed.source.origin = "observed_result";
	const b = claim(observed);
	const before = register(input(a));
	decide(before.displayRevision);
	const after = register(
		input(b, {
			dependencies: [...input(a).dependencies, ...input(b).dependencies],
		}),
	);
	expect(after.evidenceId).toBe(before.evidenceId);
	expect(
		store.db.prepare("SELECT evidence_id FROM project_learning_review_decisions").pluck().all(),
	).toEqual([after.evidenceId]);
});

it("refuses unbound, foreign-to-this-repo and expired evidence without exposing proposals", () => {
	const local = claim(seed("Local"));
	const unrelated = claim(seed("Other repository", OTHER));
	expect(review().register(input(unrelated))).toBeNull();
	expect(review().register(input("0".repeat(64)))).toBeNull();
	const current = register(input(local));
	expect(review(OTHER).getCurrent(current.displayRevision)).toBeNull();
	vi.setSystemTime(new Date(END));
	expect(review().getCurrent(current.displayRevision)).toBeNull();
	expect(review().register(input(local))).toBeNull();
});

it("keeps shadow records separate and enforces displayed revision, sequence and snooze constraints", () => {
	const unscoped = claim(seed("Shadow only"), { condition: null });
	const shadow = register(
		input(unscoped, {
			channel: "shadow",
			dependencies: [{ claimRevisionId: unscoped, applicabilityVersion: null, role: "supports" }],
		}),
	);
	expect(() => decide(shadow.displayRevision)).toThrow("learning_review_stale_revision");
	expect(review().register(input(unscoped))).toBeNull();
	const scoped = claim(seed("Reviewable"));
	const scopedShadow = register(input(scoped, { channel: "shadow" }));
	const current = register(input(scoped));
	expect(review().getCurrent(scopedShadow.displayRevision)?.channel).toBe("shadow");
	expect(scopedShadow.lessonId).toBe(current.lessonId);
	expect(scopedShadow.evidenceId).not.toBe(current.evidenceId);
	expect(review().getState(scopedShadow.displayRevision)).toMatchObject({
		channel: "shadow",
		version: 0,
	});
	expect(review().recordDecision(request(scopedShadow.displayRevision))).toBeNull();
	expect(() => decide(scopedShadow.displayRevision)).toThrow("learning_review_stale_revision");
	expect(() => decide(current.displayRevision, "snooze")).toThrow("CHECK");
	expect(() => decide(current.displayRevision, "dismiss", 1, null, "x".repeat(64))).toThrow(
		"CHECK",
	);
	expect(() => decide(current.displayRevision, "dismiss", 2)).toThrow(
		"learning_review_decision_version",
	);
	decide(current.displayRevision, "snooze", 1, Date.parse(END));
	expect(() => decide(current.displayRevision, "dismiss", 2, null, "1".padStart(64, "0"))).toThrow(
		"UNIQUE",
	);
	expect(counts()).toEqual([2, 2, 1]);
});

it.each(["erase", "withdraw", "remap"] as const)(
	"purges proposals and decisions on nested evidence %s with raw foreign keys off",
	(change) => {
		const supporting = seed("Claim source");
		const opposing = seed("Linked opposing source");
		const first = claim(supporting, { evidence: opposing });
		const current = register(input(first));
		decide(current.displayRevision);
		const raw = new Database(path);
		try {
			raw.pragma("foreign_keys=OFF");
			raw.pragma("recursive_triggers=OFF");
			if (change === "erase") raw.prepare("DELETE FROM memory_items WHERE id = ?").run(opposing.id);
			else if (change === "withdraw")
				raw.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?").run(opposing.id);
			else
				raw
					.prepare("UPDATE sessions SET metadata_json = '{}' WHERE id = ?")
					.run(opposing.sessionId);
			expect(counts(raw)).toEqual([0, 0, 0]);
		} finally {
			raw.close();
		}
		expect(review().getCurrent(current.displayRevision)).toBeNull();
	},
);

it("cleans the whole decision stream if a later reversal loses its source", () => {
	const first = seed("Original", REPO, "same-root-for-undo");
	const second = seed("Paraphrase", REPO, "same-root-for-undo");
	decide(register(input(claim(first))).displayRevision);
	decide(register(input(claim(second))).displayRevision, "undo", 2);
	store.db.prepare("UPDATE memory_items SET body_text = 'edited' WHERE id = ?").run(second.id);
	expect(counts()).toEqual([1, 1, 0]);
});

it("purges the user-authored correction and restriction with their last eligible source", () => {
	const source = seed("Source for amendments");
	const { displayRevision } = register(input(claim(source)));
	const repository = review();
	const correction = "Use the new check.";
	expect(
		repository.recordDecision(request(displayRevision, 0, { action: "correct", correction }))
			?.correction,
	).toBe(correction);
	expect(
		repository.recordDecision(
			request(displayRevision, 1, { action: "narrow", scope: { branch: "stable" } }),
		)?.scope,
	).toEqual({ branch: "stable" });
	const payloads = store.db
		.prepare(
			"SELECT correction, scope_json FROM project_learning_review_decisions ORDER BY decision_version",
		)
		.all();
	expect(payloads).toEqual([
		{ correction, scope_json: null },
		{ correction: null, scope_json: '{"branch":"stable"}' },
	]);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(source.id);
	expect(counts()).toEqual([0, 0, 0]);
	expect(repository.getState(displayRevision)).toBeNull();
});

it("purges review data through the existing offline converter and still erases on the converted names", () => {
	decide(register(input(claim(seed("Before transition")))).displayRevision);
	store.close();
	prepareOfflineScopeServingStore(path, PREPARATION, []);
	store = open();
	expect(counts()).toEqual([0, 0, 0]);
	const converted = seed("After transition");
	const { displayRevision } = register(input(claim(converted)));
	const list = () =>
		reviewLearning(store, { repositoryIdentity: REPO, operation: { kind: "list" } });
	expect(list()).toMatchObject({ items: [{ displayRevision }], next: null });
	decide(displayRevision);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(converted.id);
	expect(list()).toEqual({ items: [], next: null });
	expect(counts()).toEqual([0, 0, 0]);
	expect(store.db.pragma("foreign_key_check")).toEqual([]);
});

it.each([false, true])(
	"adds step 3 without a gate on either storage shape (converted first: %s)",
	(converted) => {
		// Recreate a released step-2 fixture. No production file can take this path.
		store.db.exec(`
		${rewindCaptureCheck}
		DROP TABLE project_learning_delivery_channels;
		DROP TABLE project_learning_delivery_slots;
		DROP TRIGGER project_learning_purge_erased_confirmation;
		DROP TRIGGER project_learning_purge_changed_confirmation;
		DROP TABLE project_learning_confirmations;
		DROP TRIGGER project_learning_purge_erased_retry;
		DROP TRIGGER project_learning_purge_changed_retry;
		DROP TABLE project_learning_retry_slots;
		DROP TRIGGER project_learning_checkpoint_insert_generation;
		DROP TRIGGER project_learning_checkpoint_update_generation;
		ALTER TABLE learning_checkpoints DROP COLUMN last_write_generation;
		DROP TRIGGER project_learning_review_added_passage;
		DROP TRIGGER project_learning_review_purge_claim;
		DROP TABLE project_learning_review_decisions;
		DROP TABLE project_learning_review_dependencies;
		DROP TABLE project_learning_review_proposals;
		DELETE FROM schema_migrations WHERE id >= 3;`);
		store.close();
		if (converted) prepareOfflineScopeServingStore(path, PREPARATION, []);
		store = open();
		const previous = SCHEMA_MIGRATIONS.slice(0, 2);
		expect(() => assertStoreUsableByThisCodemem(store.db, previous)).toThrow("schema step 33");
		expect(() => applySchemaMigrations(store.db, previous)).toThrow("schema step 33");
		expect(
			store.db
				.prepare("SELECT blocks_older_releases FROM schema_migrations WHERE id = 3")
				.pluck()
				.get(),
		).toBe(0);
		decide(register(input(claim(seed("On the upgraded schema")))).displayRevision);
		expect(counts()).toEqual([1, 1, 1]);
		expect(store.db.pragma("foreign_key_check")).toEqual([]);
	},
);
