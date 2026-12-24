import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import { beginAttemptCapture } from "./learning-attempt-capture.js";
import * as branchSnapshots from "./learning-branch-snapshots.js";
import { gitIdentity } from "./learning-checkout-discovery.js";
import { beginComparisonStore } from "./learning-comparison-store.js";
import * as confirmations from "./learning-confirmation.js";
import {
	learningConfirmationAdapter,
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "./learning-confirmation.js";
import {
	createLearningConfirmationMaintenance,
	createProjectLearningMaintenance,
	createSubscriptionLearningPilot,
} from "./learning-confirmation-maintenance.js";
import type { LearningConfirmationInput } from "./learning-confirmation-store.js";
import type { PassageCorrection } from "./learning-correction-store.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import { matchesLocalRanking, readLocalCandidate } from "./learning-local-candidates.js";
import { interpretLesson } from "./learning-meaning.js";
import { OfflineTaskRunner } from "./learning-offline-task.js";
import { openLearningPilotStore } from "./learning-pilot-store.js";
import {
	prepareLocalWorkflowRelease,
	prepareViewerWorkflowShadow,
} from "./learning-recall-supervisor.js";
import {
	beginCheckoutComparison,
	evaluateOfflineTask,
	previewAttemptScope,
	reviewReplacement,
} from "./learning-replacement.js";
import { reviewLearning } from "./learning-review.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import { beginLearningReview, confirmedLessonKey } from "./learning-review-repository.js";
import * as shadowWorker from "./learning-shadow-worker.js";
import {
	type DiskExtraction,
	type LearningShadowOptions,
	runLearningShadowBatch,
	runStandingExtractionPass,
} from "./learning-shadow-worker.js";
import { learningStandingIntent } from "./learning-standing-intent.js";
import * as subscriptions from "./learning-subscription.js";
import { beginSuppliedTurn } from "./learning-supplied-turn.js";
import type { ReconciliationReader } from "./learning-synthesis.js";
import { beginTurnFeedback } from "./learning-turn-feedback.js";
import {
	createWorkflowRepository,
	regularShards,
	restrictedShards,
} from "./learning-workflow-fixtures.js";
import { prepareLocalWorkflowShadow } from "./learning-workflow-replay.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { prepareOfflineScopeServingStore } from "./offline-serving-preparation.js";
import { buildMemoryPackWithTraceAsync } from "./pack.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { clonePromptPackAttempt, recordPromptPackArtifacts } from "./prompt-pack-ledger.js";
import { updateRetrievalDelivery } from "./retrieval-ledger.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";
import { MemoryStore } from "./store.js";

vi.mock("./learning-meaning.js", { spy: true });

const REPO = "fixture/confirmation";
const OTHER = "fixture/unrelated";
const CLOCK = "2026-06-01T00:00:00.000Z";
const EXCERPT = "Use the explicitly confirmed passage 🛠.";
const PREFIX = "Unconfirmed prefix. ";
const SUFFIX = " Unconfirmed suffix.";
const PREPARATION = {
	coordinatorId: "fixture",
	groupId: "team",
	generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
};
const SCOPE = {
	version: 1,
	projectKey: REPO,
	taskKey: "fixture-task",
	branch: null,
	tool: null,
	toolVersion: null,
	environment: null,
	validFrom: CLOCK,
	validUntil: null,
};

let directory: string;
let path: string;
let store: MemoryStore;
const open = () => new MemoryStore(path, { keysDir: join(directory, "keys") });
const adapter = () => learningConfirmationAdapter(store, REPO);
const receipts = () => store.db.prepare("SELECT * FROM project_learning_confirmations").all();
const preview = (input: LearningConfirmationInput) => previewLearningConfirmation(store, input);
const confirm = (input: LearningConfirmationInput, token = preview(input)) =>
	recordLearningConfirmation(store, input, token);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(CLOCK));
	directory = mkdtempSync(join(tmpdir(), "learning-confirmation-"));
	path = join(directory, "fixture.sqlite");
	store = open();
});

afterEach(() => {
	vi.useRealTimers();
	if (store.db.open) store.close();
	rmSync(directory, { recursive: true, force: true });
});

function memory(
	options: {
		repository?: string;
		actor?: string;
		text?: string;
		origin?: string;
		title?: string;
	} = {},
) {
	const sessionId = store.db
		.prepare("INSERT INTO sessions(started_at, metadata_json) VALUES (?, ?)")
		.run(
			CLOCK,
			JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: options.repository ?? REPO }),
		).lastInsertRowid;
	const id = store.remember(
		Number(sessionId),
		"decision",
		options.title ?? `Fixture ${sessionId}`,
		options.text ?? `${PREFIX}${EXCERPT}${SUFFIX}`,
		0.8,
		[],
		{
			actor_id: options.actor ?? store.actorId,
			visibility: "private",
			origin_kind: options.origin,
		},
		{ replicate: false },
	);
	const item = store.get(id);
	if (!item?.import_key) throw new Error("missing fixture source");
	return { id, memoryImportKey: item.import_key, memoryRev: item.rev };
}

function input(item: { id: number; memoryRev: number } = memory()): LearningConfirmationInput {
	return {
		repositoryIdentity: REPO,
		memoryId: item.id,
		memoryRev: item.memoryRev,
		field: "body_text",
		start: PREFIX.length,
		end: PREFIX.length + EXCERPT.length,
		expectedExcerpt: EXCERPT,
		kind: "explicit_request",
		applicability: SCOPE,
		requestKey: `request-${item.id}`,
	};
}

const proposals = () =>
	store.db
		.prepare("SELECT display_revision FROM project_learning_review_proposals ORDER BY rowid")
		.pluck()
		.all();

function toggleAdaptive() {
	const delivery = beginLearningDelivery(store);
	const previous = delivery.preferences({ kind: "preferences" })?.adaptive;
	if (!previous) throw new Error("Missing learning preference");
	expect(
		delivery.preferences({
			kind: "setAdaptive",
			enabled: !previous.enabled,
			binding: previous.binding,
		})?.adaptive.enabled,
	).toBe(!previous.enabled);
}

function reopenStanding() {
	store.close();
	store = open();
	return learningStandingIntent(store);
}

function grantedStanding() {
	toggleAdaptive();
	const item = memory();
	confirm(input(item));
	const grant = learningStandingIntent(store).preview(REPO, item);
	if (!grant) throw new Error("Missing standing preview");
	expect(grant.confirm("standing_project")).toBe(true);
	return { item, act: grant.display.act };
}

function supervised(extract: DiskExtraction) {
	const { item, act } = grantedStanding();
	const version = Number(
		store.db.prepare("SELECT version FROM local_adaptive_learning WHERE id=1").pluck().get(),
	);
	const project = {
		repository: REPO,
		owner: act.ownerStamp,
		version,
		extract,
		signal: new AbortController().signal,
		now: Date.now,
	};
	return { item, project, pass: () => runStandingExtractionPass(store, project) };
}

const exactLesson = JSON.stringify({ lesson: { excerpt: EXCERPT } });
const extractionProgress = () =>
	beginLearningAccess(store, REPO).readShadowProgress("shadow-confirmed-extraction-v1");

it("dispatches once outside SQLite and keeps the supervised review separate", async () => {
	const calls: boolean[] = [];
	const extract = vi.fn(async () => {
		calls.push(store.db.inTransaction);
		return exactLesson;
	});
	const { pass, project } = supervised(extract);
	const second = memory();
	confirm(input(second));
	expect(learningStandingIntent(store).preview(REPO, second)?.confirm("standing_project")).toBe(
		true,
	);
	await runStandingExtractionPass(store, { ...project, owner: "unrelated" });
	await runStandingExtractionPass(store, { ...project, version: project.version + 1 });
	const ordinary = vi.fn(() => "skip" as const);
	await runConfirmation(ordinary, { confirmedReceiptsOnly: true });
	expect(ordinary).not.toHaveBeenCalled();
	expect(extract).not.toHaveBeenCalled();
	expect(await pass()).toBe("recorded");
	expect(calls).toEqual([false]);
	expect(extract).toHaveBeenCalledWith(
		expect.objectContaining({ observation: JSON.stringify({ text: EXCERPT }) }),
	);
	expect(
		store.db
			.prepare("SELECT channel FROM project_learning_review_proposals ORDER BY rowid")
			.pluck()
			.all(),
	).toEqual(["review", "review", "shadow"]);
});

it("does not replay a supervised abstention after a restart and sweep", async () => {
	const extract = vi.fn(async () => JSON.stringify({ lesson: null }));
	const { pass } = supervised(extract);
	await pass();
	const saved = extractionProgress().checkpoint;
	expect(saved?.generation).toBe(1);
	reopenStanding();
	vi.setSystemTime(Date.now() + 61_000);
	await pass();
	expect(extractionProgress().checkpoint?.generation).toBe(2);
	expect(extract).toHaveBeenCalledTimes(1);
	expect(proposals()).toEqual([]);
});

it("backs off unavailable extraction independently and resumes with the same confirmed binding", async () => {
	const extract = vi.fn(async () => exactLesson).mockRejectedValueOnce(new Error("offline"));
	const { pass } = supervised(extract);
	await pass();
	expect(extractionProgress().retry).toMatchObject({ failures: 1, at: Date.now() + 1000 });
	await runConfirmation(undefined, { confirmedReceiptsOnly: true });
	await pass();
	expect(extract).toHaveBeenCalledTimes(1);
	vi.setSystemTime(Date.now() + 1000);
	expect(await pass()).toBe("recorded");
	expect(extract).toHaveBeenCalledTimes(2);
	expect(extractionProgress().retry).toBeUndefined();
});

it("signals a cooldown when the deadline interrupts a dispatched extraction", async () => {
	const deadline = new AbortController();
	const { pass } = supervised(async () => {
		deadline.abort();
		return exactLesson;
	});
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	try {
		expect(await pass()).toBe("deadline_after_dispatch");
		expect(timeout).toHaveBeenCalledWith(60_000);
		expect(extractionProgress().checkpoint).toBeNull();
		expect(proposals()).toEqual([]);
	} finally {
		timeout.mockRestore();
	}
});

it("runs preflight outside SQLite and rechecks standing intent before sending evidence", async () => {
	const extract = vi.fn(async () => exactLesson);
	const { pass, item } = supervised({
		subscription: { cli: "codex", emptyDirectory: join(directory, "unused") },
	});
	const transactions: boolean[] = [];
	const preflight = vi
		.spyOn(subscriptions, "preflightExtraction")
		.mockRejectedValueOnce(new Error("offline"))
		.mockImplementation(async () => {
			transactions.push(store.db.inTransaction);
			learningStandingIntent(store).preview(REPO, item)?.confirm("withdraw");
			return extract;
		});
	try {
		expect(await pass()).toBe("preflight_unavailable");
		expect(extractionProgress().retry).toBeUndefined();
		await pass();
		expect(transactions).toEqual([false]);
		expect(extract).not.toHaveBeenCalled();
		expect(extractionProgress().checkpoint).toBeNull();
	} finally {
		preflight.mockRestore();
	}
});

it.each(["record", "skip", "unavailable"])(
	"discards %s after withdrawal and regrant during inference",
	async (decision) => {
		const pending = Promise.withResolvers<string>();
		const started = Promise.withResolvers<void>();
		const { pass, item } = supervised(async () => {
			started.resolve();
			return pending.promise;
		});
		const result = pass();
		await started.promise;
		expect(store.db.inTransaction).toBe(false);
		const intent = learningStandingIntent(store);
		expect(intent.preview(REPO, item)?.confirm("withdraw")).toBe(true);
		expect(intent.preview(REPO, item)?.confirm("standing_project")).toBe(true);
		if (decision === "unavailable") pending.reject(new Error("offline"));
		else pending.resolve(decision === "record" ? exactLesson : JSON.stringify({ lesson: null }));
		expect(await result).toBeUndefined();
		expect(proposals()).toEqual([]);
		expect(extractionProgress().checkpoint).toBeNull();
		expect(extractionProgress().retry).toBeUndefined();
	},
);

it("requires an independent whole-act decision for the exact confirmed passage", () => {
	const item = memory();
	const { eventId } = confirm(input(item));
	const source = learningStandingIntent(store);
	expect(source.preview(REPO, item)).toBeUndefined();
	toggleAdaptive();
	expect(source.preview(OTHER, item)).toBeUndefined();
	expect(source.preview(REPO, memory())).toBeUndefined();
	const grant = source.preview(REPO, item);
	if (!grant) throw new Error("Missing standing preview");
	expect(grant.display).toMatchObject({
		act: { eventId, repositoryIdentity: REPO },
		field: PREFIX + EXCERPT + SUFFIX,
		excerpt: EXCERPT,
		applicability: SCOPE,
	});
	const { act } = grant.display;
	expect(source.standingGeneration(act)).toBeUndefined();
	expect(grant.confirm("withdraw")).toBe(false);
	expect(grant.confirm("standing_project")).toBe(true);
	expect(grant.confirm("standing_project")).toBe(false);
	expect(source.standingGeneration(act)).toBe(1);
	for (const changed of [
		{ ownerStamp: "other" },
		{ rootInteractionId: "other" },
		{ eventId: "other" },
		{ repositoryIdentity: OTHER },
		{ span: { ...act.span, start: 0 } },
	]) {
		expect(source.standingGeneration({ ...act, ...changed })).toBeUndefined();
	}
	expect(proposals()).toEqual([]);
});

it.each(["Dana prefers short API timeouts.", "The API timeout is 30 seconds."])(
	"does not offer a description as a standing instruction: %s",
	(text) => {
		toggleAdaptive();
		const item = memory({ text });
		confirm({ ...input(item), start: 0, end: text.length, expectedExcerpt: text });
		expect(learningStandingIntent(store).preview(REPO, item)).toBeUndefined();
	},
);

it("persists only the standing binding and advances the generation across withdrawal and regrant", () => {
	const { item, act } = grantedStanding();
	const restored = reopenStanding();
	expect(restored.standingGeneration(act)).toBe(1);
	expect(restored.preview(REPO, item)?.confirm("withdraw")).toBe(true);
	const withdrawn = reopenStanding();
	expect(withdrawn.standingGeneration(act)).toBeUndefined();
	expect(withdrawn.preview(REPO, item)?.confirm("standing_project")).toBe(true);
	expect(reopenStanding().standingGeneration(act)).toBe(3);
	const rows = store.db.prepare("SELECT * FROM project_learning_standing_intent").all();
	expect(rows).toHaveLength(1);
	for (const text of [EXCERPT, PREFIX, SUFFIX, REPO, item.memoryImportKey])
		expect(JSON.stringify(rows)).not.toContain(text);
});

it("keeps a standing grant expired after opt-out and re-enable across reopens", () => {
	const { item, act } = grantedStanding();
	toggleAdaptive();
	const disabled = reopenStanding();
	expect(disabled.standingGeneration(act)).toBeUndefined();
	expect(disabled.preview(REPO, item)).toBeUndefined();
	toggleAdaptive();
	const enabled = reopenStanding();
	expect(enabled.standingGeneration(act)).toBeUndefined();
	expect(enabled.preview(REPO, item)?.confirm("standing_project")).toBe(true);
	expect(reopenStanding().standingGeneration(act)).toBe(2);
});

it("rejects a persisted grant after the same owner returns in a new identity generation", () => {
	ensureLocalIdentitySwitchSchema(store.db);
	const change =
		store.db.prepare(`INSERT INTO local_identity_generation(id,actor_id,generation,updated_at)
		VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,generation=excluded.generation`);
	change.run(store.actorId, 1, CLOCK);
	const { item, act } = grantedStanding();
	change.run("other-actor", 2, CLOCK);
	change.run(store.actorId, 3, CLOCK);
	const fresh = reopenStanding();
	expect(fresh.standingGeneration(act)).toBeUndefined();
	expect(fresh.preview(REPO, item)).toBeUndefined();
});

it("rejects competing standing previews across connections even after withdrawal and regrant", () => {
	const { item, act } = grantedStanding();
	const source = learningStandingIntent(store);
	const stale = source.preview(REPO, item);
	const peer = open();
	try {
		const other = learningStandingIntent(peer);
		expect(other.preview(REPO, item)?.confirm("withdraw")).toBe(true);
		expect(other.preview(REPO, item)?.confirm("standing_project")).toBe(true);
		expect(stale?.confirm("withdraw")).toBe(false);
		expect(source.preview(REPO, item)?.previewToken).not.toBe(stale?.previewToken);
		expect(source.standingGeneration(act)).toBe(3);
	} finally {
		peer.close();
	}
});

it("erases standing intent with its receipt even on a connection without foreign keys", () => {
	const { item, act } = grantedStanding();
	store.close();
	const raw = new Database(path, { fileMustExist: true });
	try {
		raw.pragma("foreign_keys=OFF");
		const withdraw = raw.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE id=?");
		const count = raw.prepare("SELECT count(*) FROM project_learning_standing_intent").pluck();
		expect(() =>
			raw.transaction(() => {
				withdraw.run(item.id);
				expect(count.get()).toBe(0);
				throw new Error("rollback withdrawal");
			})(),
		).toThrow("rollback withdrawal");
		expect(count.get()).toBe(1);
		withdraw.run(item.id);
		expect(count.get()).toBe(0);
	} finally {
		raw.close();
	}
	store = open();
	expect(learningStandingIntent(store).standingGeneration(act)).toBeUndefined();
	expect(receipts()).toEqual([]);
});

it("rejects omitted one-off context, altered previews, opt-in cycles and withdrawn sources", () => {
	toggleAdaptive();
	const source = learningStandingIntent(store);
	for (const limit of [
		"Just this once.",
		"For today’s rehearsal only.",
		"For this run alone.",
		"This time only.",
		"For tonight only.",
		"For the next session only.",
	]) {
		const once = memory({ text: `${PREFIX}${EXCERPT} ${limit}` });
		confirm(input(once));
		expect(source.preview(REPO, once)).toBeUndefined();
	}
	const item = memory();
	confirm(input(item));
	const altered = source.preview(REPO, item);
	if (!altered) throw new Error("Missing preview");
	altered.display.field = EXCERPT;
	expect(altered.confirm("standing_project")).toBe(false);
	const stale = source.preview(REPO, item);
	toggleAdaptive();
	toggleAdaptive();
	expect(stale?.confirm("standing_project")).toBe(false);
	const withdrawn = source.preview(REPO, item);
	store.db.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE id=?").run(item.id);
	expect(withdrawn?.confirm("standing_project")).toBe(false);
});

it("prepares only confirmed lessons across projects after opt-in and preserves reviews after opt-out", async () => {
	vi.useFakeTimers();
	const onError = vi.fn();
	let worker = createProjectLearningMaintenance(store, { onError });
	try {
		memory();
		confirm(input());
		confirmOther();
		worker.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toEqual([]);
		toggleAdaptive();
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(2);
		await worker.stop();
		store.close();
		store = open();
		confirm(input());
		worker = createProjectLearningMaintenance(store, { onError });
		worker.start();
		await vi.advanceTimersByTimeAsync(1000);
		const existing = proposals();
		expect(existing).toHaveLength(3);
		toggleAdaptive();
		confirm(input());
		await vi.advanceTimersByTimeAsync(2000);
		expect(proposals()).toEqual(existing);
		expect(onError).not.toHaveBeenCalled();
	} finally {
		await worker.stop();
	}
});

function confirmOther() {
	const item = memory({ repository: OTHER });
	confirm({
		...input(item),
		repositoryIdentity: OTHER,
		applicability: { ...SCOPE, projectKey: OTHER },
	});
	return item;
}

function scheduledExtraction(
	extract: DiskExtraction,
	{
		signal,
		onReconciliation,
	}: {
		signal?: AbortSignal;
		onReconciliation?: (read: ReconciliationReader) => void;
	} = {},
) {
	const onError = vi.fn();
	let scheduled: (() => Promise<void>) | undefined;
	const runner = createProjectLearningMaintenance(store, {
		extract,
		signal,
		onReconciliation,
		onError,
		clock: {
			now: Date.now,
			schedule(_delay, job) {
				scheduled = job;
				return () => {
					scheduled = undefined;
				};
			},
		},
	});
	runner.start();
	return {
		stop: runner.stop,
		onError,
		pending: () => !!scheduled,
		pass() {
			const job = scheduled;
			if (!job) throw new Error("Missing scheduled extraction");
			scheduled = undefined;
			return job();
		},
	};
}

function standingGuidance(text: string, branch: string | null = null) {
	const item = memory({ text: PREFIX + text + SUFFIX });
	confirm({
		...input(item),
		end: PREFIX.length + text.length,
		expectedExcerpt: text,
		applicability: { ...SCOPE, branch },
	});
	expect(learningStandingIntent(store).preview(REPO, item)?.confirm("standing_project")).toBe(true);
	return item;
}

async function echoLesson({ observation }: { observation: string }) {
	return JSON.stringify({ lesson: { excerpt: JSON.parse(observation).text } });
}

function supervisedGuidance() {
	const readers: ReconciliationReader[] = [];
	const extract = vi.fn(echoLesson);
	const runner = scheduledExtraction(extract, { onReconciliation: (read) => readers.push(read) });
	return { runner, readers, extract };
}

it("reconciles sixteen reopened shadow displays and invalidates the reader on a seventeenth", async () => {
	toggleAdaptive();
	for (let i = 0; i < 16; i++) standingGuidance("In this repo, run targeted tests first.");
	standingGuidance("In this repo, run all tests first.");
	const initial = scheduledExtraction(echoLesson);
	try {
		for (let i = 0; i < 15; i++) await initial.pass();
		expect(proposals()).toHaveLength(15);
	} finally {
		await initial.stop();
	}
	reopenStanding();
	const { runner, readers, extract } = supervisedGuidance();
	try {
		await runner.pass();
		expect(readers[0]?.()?.comparisons).toHaveLength(15);
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		expect(proposals()).toHaveLength(17);
		expect(readers).toHaveLength(1);
		expect(readers[0]?.()).toBeNull();
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		await runner.stop();
	}
}, 15000);

it("reconciles guidance across sessions without changing individual reviews and retires readers on stop", async () => {
	toggleAdaptive();
	const first = standingGuidance("Across all my projects, use brief progress updates.");
	standingGuidance("Everywhere, keep status reports concise.");
	standingGuidance("In this repo on branch Release, give detailed progress reports.", "Release");
	const { runner, readers, extract } = supervisedGuidance();
	try {
		await runner.pass();
		const original = proposals();
		expect(original).toHaveLength(1);
		expect(readers).toHaveLength(0);
		await runner.pass();
		expect(readers[0]?.()?.comparisons[0]?.relation).toBe("reinforcement");
		await runner.pass();
		expect(readers[0]?.()).toBeNull();
		expect(readers[1]?.()).toMatchObject({
			anchor: {
				displayRevision: original[0],
				intent: "personal",
				scope: SCOPE,
				primary: { memoryId: first.id },
			},
			comparisons: [
				{ relation: "reinforcement" },
				{
					intent: "project",
					relation: "possible_project_exception",
					scope: { ...SCOPE, branch: "Release" },
				},
			],
		});
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(3);
		expect(readers).toHaveLength(2);
		expect(proposals()).toHaveLength(3);
		expect(proposals()).toContain(original[0]);
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_review_decisions").pluck().get(),
		).toBe(0);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		await runner.stop();
	}
	expect(readers[1]?.()).toBeNull();
});

it("does not reconcile independent decisions about test order and progress detail", async () => {
	toggleAdaptive();
	standingGuidance("In this repo, run targeted tests first.");
	standingGuidance("In this repo, use brief progress updates.");
	const { runner, readers } = supervisedGuidance();
	try {
		await runner.pass();
		await runner.pass();
		expect(proposals()).toHaveLength(2);
		expect(readers).toHaveLength(0);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		await runner.stop();
	}
});

it.each(["withdraw/regrant", "off/on", "source", "ambiguous"] as const)(
	"invalidates a supervised comparison after %s",
	async (reason) => {
		toggleAdaptive();
		const first = standingGuidance("In this repo, run targeted tests first.");
		standingGuidance("In this repo, run all tests first.");
		const { runner, readers } = supervisedGuidance();
		try {
			await runner.pass();
			await runner.pass();
			const read = readers[0];
			expect(read?.()?.comparisons[0]?.relation).toBe("competing_guidance");
			if (reason === "withdraw/regrant") {
				const decisions = learningStandingIntent(store);
				expect(decisions.preview(REPO, first)?.confirm("withdraw")).toBe(true);
				expect(read?.()).toBeNull();
				expect(decisions.preview(REPO, first)?.confirm("standing_project")).toBe(true);
			}
			if (reason === "off/on") {
				toggleAdaptive();
				toggleAdaptive();
			}
			if (reason === "source")
				store.db.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE id=?").run(first.id);
			if (reason === "ambiguous") {
				standingGuidance("Run focused tests first.");
				await runner.pass();
				expect(proposals()).toHaveLength(3);
			}
			expect(read?.()).toBeNull();
			expect(readers).toHaveLength(1);
			expect(runner.onError).not.toHaveBeenCalled();
		} finally {
			await runner.stop();
		}
	},
);

function grantOther() {
	const item = confirmOther();
	expect(learningStandingIntent(store).preview(OTHER, item)?.confirm("standing_project")).toBe(
		true,
	);
}

it("does not schedule supervised disk extraction on an in-memory store", async () => {
	store.close();
	store = new MemoryStore(":memory:", { keysDir: join(directory, "keys") });
	const runner = scheduledExtraction(async () => exactLesson);
	try {
		expect(runner.pending()).toBe(false);
	} finally {
		await runner.stop();
	}
});

it("rotates supervised extraction across projects one per tick without preparing ordinary reviews", async () => {
	grantedStanding();
	grantOther();
	const extract = vi.fn(async () => exactLesson);
	const runner = scheduledExtraction(extract);
	try {
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		expect(
			store.db.prepare("SELECT channel FROM project_learning_review_proposals").pluck().all(),
		).toEqual(["shadow", "shadow"]);
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		await runner.stop();
	}
});

it("requires a durable standing grant even for an explicitly scheduled extractor", async () => {
	const item = memory();
	confirm(input(item));
	toggleAdaptive();
	const extract = vi.fn(async () => exactLesson);
	const runner = scheduledExtraction(extract);
	try {
		await runner.pass();
		expect(extract).not.toHaveBeenCalled();
		expect(proposals()).toEqual([]);
		expect(learningStandingIntent(store).preview(REPO, item)?.confirm("standing_project")).toBe(
			true,
		);
		vi.setSystemTime(Date.now() + 61_000);
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		await runner.stop();
	}
});

it("cools only the timed-out project for a minute starting at the dispatch deadline", async () => {
	grantedStanding();
	const deadline = new AbortController();
	const extract = vi
		.fn(async () => exactLesson)
		.mockImplementationOnce(async () => {
			vi.setSystemTime(Date.now() + 60_000);
			deadline.abort();
			return exactLesson;
		});
	const runner = scheduledExtraction(extract);
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
	try {
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		expect(proposals()).toEqual([]);
		const due = Date.now() + 60_000;
		vi.setSystemTime(due - 59_000);
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		grantOther();
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		expect(extractionProgress().checkpoint).toBeNull();
		vi.setSystemTime(due - 1);
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		vi.setSystemTime(due);
		await runner.pass();
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(3);
		expect(proposals()).toHaveLength(2);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		timeout.mockRestore();
		await runner.stop();
	}
});

it.each(["standing", "withdrawn"])(
	"rechecks a %s grant when a disk retry comes due after restart",
	async (grant) => {
		const { item } = grantedStanding();
		const extract = vi.fn(async () => exactLesson).mockRejectedValueOnce(new Error("offline"));
		const due = Date.now() + 1000;
		let runner = scheduledExtraction(extract);
		try {
			await runner.pass();
			await runner.stop();
			expect(runner.onError).not.toHaveBeenCalled();
			expect(extractionProgress().retry).toMatchObject({ failures: 1, at: due });
			if (grant === "withdrawn") {
				expect(learningStandingIntent(store).preview(REPO, item)?.confirm("withdraw")).toBe(true);
			}
			reopenStanding();
			runner = scheduledExtraction(extract);
			vi.setSystemTime(due - 1);
			await runner.pass();
			expect(extract).toHaveBeenCalledOnce();
			if (grant === "standing") {
				expect(extractionProgress().retry).toMatchObject({ failures: 1, at: due });
			}
			vi.setSystemTime(due);
			await runner.pass();
			expect(extractionProgress().retry).toBeUndefined();
			expect(extract).toHaveBeenCalledTimes(grant === "standing" ? 2 : 1);
			expect(proposals()).toHaveLength(grant === "standing" ? 1 : 0);
			expect(runner.onError).not.toHaveBeenCalled();
		} finally {
			await runner.stop();
		}
	},
);

it("cools nine denied preflights and counts only a dispatched failure toward retries", async () => {
	grantedStanding();
	const extract = vi.fn(async () => exactLesson).mockRejectedValueOnce(new Error("offline"));
	const preflight = vi
		.spyOn(subscriptions, "preflightExtraction")
		.mockRejectedValue(new Error("unavailable"));
	const runner = scheduledExtraction({
		subscription: { cli: "codex", emptyDirectory: join(directory, "unused") },
	});
	try {
		// Exceed the eight-failure provider budget without dispatching evidence.
		for (let denied = 1; denied <= 9; denied++) {
			await runner.pass();
			vi.setSystemTime(Date.now() + 59_999);
			await runner.pass();
			expect(preflight).toHaveBeenCalledTimes(denied);
			expect(extract).not.toHaveBeenCalled();
			expect(extractionProgress().retry).toBeUndefined();
			vi.setSystemTime(Date.now() + 1);
		}
		preflight.mockResolvedValue(extract);
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		expect(extractionProgress().retry).toMatchObject({ failures: 1, at: Date.now() + 1000 });
		vi.setSystemTime(Date.now() + 1000);
		await runner.pass();
		expect(preflight).toHaveBeenCalledTimes(11);
		expect(extract).toHaveBeenCalledTimes(2);
		expect(extractionProgress().retry).toBeUndefined();
		expect(proposals()).toHaveLength(1);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		preflight.mockRestore();
		await runner.stop();
	}
});

it.each([42, "", "   "])(
	"filters invalid repository %j before scheduling a standing pass",
	async (projectKey) => {
		grantedStanding();
		store.db
			.prepare("UPDATE project_learning_confirmations SET scope_json = ?")
			.run(JSON.stringify({ ...SCOPE, projectKey }));
		const dispatch = vi.spyOn(shadowWorker, "runStandingExtractionPass");
		const runner = scheduledExtraction(async () => exactLesson);
		try {
			await runner.pass();
			expect(dispatch).not.toHaveBeenCalled();
			grantOther();
			await runner.pass();
			expect(dispatch).toHaveBeenCalledOnce();
			expect(proposals()).toHaveLength(1);
			expect(runner.onError).not.toHaveBeenCalled();
		} finally {
			dispatch.mockRestore();
			await runner.stop();
		}
	},
);

it("reports a thrown save error and waits a minute before dispatching again", async () => {
	grantedStanding();
	let failing = true;
	store.db.function("failing", () => Number(failing));
	store.db.exec(`CREATE TEMP TRIGGER interrupt_review BEFORE INSERT ON project_learning_review_proposals
		WHEN failing() BEGIN SELECT RAISE(ABORT, 'registration failed'); END`);
	const extract = vi.fn(async () => exactLesson);
	const runner = scheduledExtraction(extract);
	try {
		await runner.pass();
		expect(runner.onError).toHaveBeenCalledOnce();
		expect(extract).toHaveBeenCalledOnce();
		expect(extractionProgress().checkpoint).toBeNull();
		failing = false;
		vi.setSystemTime(Date.now() + 59_999);
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		vi.setSystemTime(Date.now() + 1);
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		expect(proposals()).toHaveLength(1);
		expect(runner.onError).toHaveBeenCalledOnce();
	} finally {
		await runner.stop();
	}
});

it("yields to a competing writer before dispatch without consuming a retry or cooling down", async () => {
	const { act } = grantedStanding();
	const peer = open();
	const extract = vi.fn(async () => exactLesson);
	const runner = scheduledExtraction(extract);
	store.db.pragma("busy_timeout=250");
	try {
		peer.db.exec("BEGIN IMMEDIATE");
		expect(learningStandingIntent(store).standingGeneration(act)).toBe(1);
		await runner.pass();
		expect(extract).not.toHaveBeenCalled();
		expect(store.db.pragma("busy_timeout", { simple: true })).toBe(250);
		peer.db.exec("ROLLBACK");
		expect(extractionProgress().retry).toBeUndefined();
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		expect(proposals()).toHaveLength(1);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		peer.close();
		await runner.stop();
	}
});

it("backs off when a competing writer prevents the supervised save", async () => {
	grantedStanding();
	const peer = open();
	const extract = vi
		.fn(async () => exactLesson)
		.mockImplementationOnce(async () => {
			peer.db.exec("BEGIN IMMEDIATE");
			return exactLesson;
		});
	const runner = scheduledExtraction(extract);
	try {
		await runner.pass();
		peer.db.exec("ROLLBACK");
		expect(proposals()).toEqual([]);
		vi.setSystemTime(Date.now() + 59_999);
		await runner.pass();
		expect(extract).toHaveBeenCalledOnce();
		vi.setSystemTime(Date.now() + 1);
		await runner.pass();
		expect(extract).toHaveBeenCalledTimes(2);
		expect(proposals()).toHaveLength(1);
		expect(runner.onError).not.toHaveBeenCalled();
	} finally {
		peer.close();
		await runner.stop();
	}
});

it.each(["owner", "preference", "stop", "abort"] as const)(
	"discards the supervised result on %s change during inference",
	async (reason) => {
		ensureLocalIdentitySwitchSchema(store.db);
		const change =
			store.db.prepare(`INSERT INTO local_identity_generation(id,actor_id,generation,updated_at)
			VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,generation=excluded.generation`);
		change.run(store.actorId, 1, CLOCK);
		grantedStanding();
		const controller = new AbortController();
		const started = Promise.withResolvers<AbortSignal>();
		const result = Promise.withResolvers<string>();
		const runner = scheduledExtraction(
			({ signal }) => {
				started.resolve(signal);
				return result.promise;
			},
			{ signal: controller.signal },
		);
		try {
			const work = runner.pass();
			const signal = await started.promise;
			expect(runner.pending()).toBe(false);
			if (reason === "owner") {
				change.run("other-actor", 2, CLOCK);
				change.run(store.actorId, 3, CLOCK);
			}
			if (reason === "preference") {
				toggleAdaptive();
				toggleAdaptive();
			}
			if (reason === "stop") await runner.stop();
			if (reason === "abort") controller.abort();
			result.resolve(exactLesson);
			await work;
			const cancelled = reason === "stop" || reason === "abort";
			expect(signal.aborted).toBe(cancelled);
			expect(runner.pending()).toBe(!cancelled);
			expect(proposals()).toEqual([]);
			expect(runner.onError).not.toHaveBeenCalled();
		} finally {
			result.resolve(exactLesson);
			await runner.stop();
		}
	},
);

it("rechecks the latest eligible edit without reviving retired or pre-opt-in observations", async () => {
	vi.useFakeTimers();
	const older = memory({ text: "Before opt-in." });
	toggleAdaptive();
	const edited = memory({ text: "Original local observation." });
	const retired = memory({ text: "Retracted local observation." });
	const worker = createProjectLearningMaintenance(store);
	const pending = () =>
		store.db.prepare("SELECT memory_id, revision FROM local_learning_pending").all();
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(pending()).toHaveLength(2);
		const edit = store.db.prepare("UPDATE memory_items SET body_text=?, rev=rev+1 WHERE id=?");
		for (const item of [older, edited, retired]) edit.run("First change.", item.id);
		edit.run("Second change.", edited.id);
		store.db.prepare("UPDATE memory_items SET active=0 WHERE id=?").run(retired.id);
		expect(pending()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(pending()).toEqual([{ memory_id: edited.id, revision: edited.memoryRev + 2 }]);
		edit.run("Withdraw this work.", edited.id);
		toggleAdaptive();
		toggleAdaptive();
		await vi.advanceTimersByTimeAsync(1000);
		expect(pending()).toEqual([]);
	} finally {
		await worker.stop();
	}
});

it("skips peer backlogs and revisits local observations when their repository arrives", async () => {
	vi.useFakeTimers();
	toggleAdaptive();
	for (let index = 0; index < 12; index++) {
		const peer = memory({ text: `Peer observation ${index}` });
		store.db.prepare("UPDATE memory_items SET origin_device_id='peer' WHERE id=?").run(peer.id);
	}
	const late = memory({ text: "Repository not yet recorded.", repository: "" });
	const ready = memory({ text: "Ready now." });
	const worker = createProjectLearningMaintenance(store);
	const ids = () =>
		store.db
			.prepare("SELECT memory_id FROM local_learning_pending ORDER BY memory_id")
			.pluck()
			.all();
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(ids()).toEqual([ready.id]);
		store.db
			.prepare(`UPDATE sessions SET metadata_json=? WHERE id=(
			SELECT session_id FROM memory_items WHERE id=?)`)
			.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: REPO }), late.id);
		await vi.advanceTimersByTimeAsync(1000);
		expect(ids()).toEqual([late.id, ready.id]);
		store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(late.id);
		store.db
			.prepare("UPDATE sessions SET metadata_json=?")
			.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: OTHER }));
		await vi.advanceTimersByTimeAsync(1000);
		expect(ids()).toEqual([]);
	} finally {
		await worker.stop();
	}
});

const localCandidates = () =>
	store.db
		.prepare(
			"SELECT memory_id, earlier_id FROM local_learning_pending WHERE ranked=1 ORDER BY memory_id",
		)
		.all();

it.each([0, 1000])(
	"revisits newer rankings when a repository arrives after %i ms",
	async (delay) => {
		vi.useFakeTimers();
		toggleAdaptive();
		const late = memory({ text: "Run cobalt compiler tests on Linux.", repository: "" });
		await vi.advanceTimersByTimeAsync(1000);
		const newer = memory({ text: "Run cobalt compiler tests on Windows." });
		const worker = createProjectLearningMaintenance(store);
		try {
			worker.start();
			await vi.advanceTimersByTimeAsync(delay);
			if (delay) expect(localCandidates()).toEqual([{ memory_id: newer.id, earlier_id: null }]);
			store.db
				.prepare(`UPDATE sessions SET metadata_json=? WHERE id=(
			SELECT session_id FROM memory_items WHERE id=?)`)
				.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: REPO }), late.id);
			await vi.advanceTimersByTimeAsync(3000);
			expect(localCandidates()).toContainEqual({ memory_id: newer.id, earlier_id: late.id });
		} finally {
			await worker.stop();
		}
	},
);

it("selects only earlier local observations from the same opt-in and repository", async () => {
	vi.useFakeTimers();
	const text = "Run the cobalt compiler checks on every platform.";
	memory({ text });
	toggleAdaptive();
	const first = memory({ text: "Run cobalt compiler checks on Linux." });
	const other = memory({ text, repository: OTHER });
	await vi.advanceTimersByTimeAsync(1000);
	const latest = memory({ text });
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(4000);
		const standalone = [
			{ memory_id: first.id, earlier_id: null },
			{ memory_id: other.id, earlier_id: null },
		];
		expect(localCandidates()).toEqual([
			...standalone,
			{ memory_id: latest.id, earlier_id: first.id },
		]);
		expect(store.db.prepare("SELECT * FROM project_learning_comparisons").all()).toEqual([]);
		store.db.prepare("UPDATE memory_items SET active=0 WHERE id=?").run(first.id);
		expect(localCandidates()).toEqual([standalone[1]]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(localCandidates()).toEqual([standalone[1], { memory_id: latest.id, earlier_id: null }]);
		toggleAdaptive();
		expect(localCandidates()).toEqual([]);
	} finally {
		await worker.stop();
	}
});

it("retires stale queue entries before ranking and advances to the next eligible observation", async () => {
	vi.useFakeTimers();
	toggleAdaptive();
	const wrongOwner = memory({ text: "Wrong owner." });
	const stale = memory({ text: "Wrong revision." });
	const foreign = memory({ text: "Imported after discovery." });
	const valid = memory({ text: "Still current." });
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		store.db
			.prepare("UPDATE local_learning_pending SET owner_stamp='other' WHERE memory_id=?")
			.run(wrongOwner.id);
		store.db
			.prepare("UPDATE local_learning_pending SET revision=revision+1 WHERE memory_id=?")
			.run(stale.id);
		store.db.transaction(() =>
			recordForeignMemoryRevision(store.db, foreign.memoryImportKey, "import"),
		)();
		await vi.advanceTimersByTimeAsync(5000);
		expect(store.db.prepare("SELECT memory_id FROM local_learning_pending").pluck().all()).toEqual([
			valid.id,
		]);
		expect(localCandidates()).toEqual([{ memory_id: valid.id, earlier_id: null }]);
	} finally {
		await worker.stop();
	}
});

it("rechecks the earlier source and ignores an intervening off/on cycle", async () => {
	vi.useFakeTimers();
	toggleAdaptive();
	const first = memory({ text: "Use the cobalt compiler on Linux." });
	await vi.advanceTimersByTimeAsync(1000);
	const second = memory({ text: "Use the cobalt compiler on macOS." });
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect(localCandidates()).toEqual([{ memory_id: first.id, earlier_id: null }]);
		store.db.transaction(() =>
			recordForeignMemoryRevision(store.db, first.memoryImportKey, "import"),
		)();
		await vi.advanceTimersByTimeAsync(1000);
		expect(localCandidates()).toContainEqual({ memory_id: second.id, earlier_id: null });
		memory({ text: "Use the cobalt compiler on Windows." });
		await vi.advanceTimersByTimeAsync(1000);
		toggleAdaptive();
		toggleAdaptive();
		await vi.advanceTimersByTimeAsync(1000);
		expect(localCandidates()).toEqual([]);
	} finally {
		await worker.stop();
	}
});

function setStructuredEvidence(id: number, narrative: string, fact: string) {
	store.db
		.prepare("UPDATE memory_items SET narrative=?,facts=?,body_text=? WHERE id=?")
		.run(narrative, JSON.stringify([fact]), `${narrative}\n\n- ${fact}`, id);
}

async function subscriptionPair(
	onError?: () => void,
	checkout?: {
		directory: string;
		repository: string;
		observation?: string;
		statements?: {
			before: string;
			after: string;
			title: string;
			narrative?: string;
			narrativeFact?: string;
		};
	},
) {
	vi.useFakeTimers();
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "codex_sidecar");
	vi.stubEnv("CODEMEM_CODEX_COMMAND", "codex");
	const preflight = vi.spyOn(subscriptions, "preflightComparison");
	const run = vi.fn(async () => ({
		proposal: {
			kind: checkout ? "supersedes" : "qualifies",
			confidence: 0.7,
			rationale: "Different platforms.",
		},
		reportedModel: null,
		requestedEffort: "high" as const,
		reportedEffort: null,
		inputTokens: 10,
		outputTokens: 5,
	}));
	preflight.mockResolvedValue(run);
	const worker = createProjectLearningMaintenance(store, {
		subscriptionComparisons: true,
		launchDirectory: checkout?.directory,
		onError,
	});
	worker.start();
	memory({ text: "Historical cobalt compiler flags." });
	await vi.advanceTimersByTimeAsync(1000);
	const delivery = beginLearningDelivery(store);
	const offered = delivery.preferences({ kind: "preferences" })?.adaptive;
	if (
		!offered ||
		!("subscription" in offered) ||
		!offered.subscription ||
		!("consent" in offered.subscription)
	)
		throw new Error("Missing comparison offer");
	expect(
		delivery.preferences({
			kind: "setAdaptive",
			enabled: true,
			binding: offered.binding,
			consent: offered.subscription.consent,
		})?.adaptive.enabled,
	).toBe(true);
	const before = checkout?.statements?.before ?? originalSetting;
	const narrative = checkout?.statements?.narrative;
	const earlier =
		checkout?.observation && checkout.observation !== "plain-seed"
			? addRankingObservation(checkout.repository, checkout.observation)
			: memory({
					repository: checkout?.repository,
					title: narrative ?? (checkout && before),
					text: checkout ? before : "Check cobalt compiler flags on Linux.",
				});
	const narrativeFact = checkout?.statements?.narrativeFact;
	if (narrativeFact) setStructuredEvidence(earlier.id, before, narrativeFact);
	else if (narrative) setStructuredEvidence(earlier.id, narrative, before);
	memory({ repository: OTHER, text: "Private cobalt compiler flags." });
	await vi.advanceTimersByTimeAsync(2000);
	expect(preflight).not.toHaveBeenCalled();
	const mixedNext = checkout?.observation === "plain-seed" || checkout?.observation === "both";
	const newer = memory({
		repository: checkout?.repository,
		title: checkout?.statements?.title,
		text: checkout
			? (checkout.statements?.after ?? changedSetting)
			: "Check cobalt compiler flags on macOS.",
	});
	if (mixedNext) {
		const extra = "Unrelated successor details.";
		setStructuredEvidence(newer.id, extra, changedSetting);
	}
	return { worker, preflight, run, earlier, newer };
}

it("pauses queued comparisons at zero and resumes when the owner raises the limit", async () => {
	const { worker, preflight, run } = await subscriptionPair();
	const delivery = beginLearningDelivery(store);
	const setLimit = (limit: number) => {
		const budget = delivery.preferences({ kind: "preferences" })?.budget;
		if (!budget) throw new Error("Missing budget");
		return delivery.preferences({ kind: "setComparisonLimit", binding: budget.binding, limit })
			?.budget;
	};
	try {
		expect(setLimit(0)).toMatchObject({ limit: 0, attempts: 0 });
		await vi.advanceTimersByTimeAsync(5000);
		expect(preflight).not.toHaveBeenCalled();
		expect(setLimit(2)).toMatchObject({ limit: 2, attempts: 0 });
		await vi.advanceTimersByTimeAsync(5000);
		expect(run).toHaveBeenCalledOnce();
		expect(setLimit(0)).toMatchObject({ limit: 0, attempts: 1 });
		expect(setLimit(100)).toMatchObject({ limit: 100, attempts: 1 });
	} finally {
		await worker.stop();
		preflight.mockRestore();
	}
});

it("pauses comparisons on a backward date without restoring spent slots", async () => {
	const { worker, preflight, run } = await subscriptionPair();
	const delivery = beginLearningDelivery(store);
	const budget = () => delivery.preferences({ kind: "preferences" })?.budget;
	try {
		const tomorrow = new Date();
		tomorrow.setDate(tomorrow.getDate() + 1);
		const day =
			tomorrow.getFullYear() * 10000 + (tomorrow.getMonth() + 1) * 100 + tomorrow.getDate();
		store.db.prepare("UPDATE local_learning_budget SET day=?,attempts=12").run(day);
		await vi.advanceTimersByTimeAsync(5000);
		expect(preflight).not.toHaveBeenCalled();
		expect(budget()).toMatchObject({ clockPaused: true, attempts: 12 });
		vi.setSystemTime(tomorrow);
		await vi.advanceTimersByTimeAsync(5000);
		expect(run).toHaveBeenCalledOnce();
		expect(budget()).toMatchObject({ clockPaused: false, attempts: 13 });
	} finally {
		await worker.stop();
		preflight.mockRestore();
	}
});

it("shares the daily comparison limit across workers and resumes pending work tomorrow", async () => {
	const { worker, preflight, run } = await subscriptionPair();
	const other = open();
	try {
		const today = () => Number(new Date().toLocaleDateString("sv-SE").replaceAll("-", ""));
		const count = () =>
			other.db.prepare("SELECT attempts FROM local_learning_budget").pluck().get();
		other.db.prepare("UPDATE local_learning_budget SET day=?,attempts=49").run(today());
		preflight.mockImplementationOnce(async () => {
			other.db.prepare("UPDATE local_learning_budget SET attempts=50").run();
			return run;
		});
		await vi.advanceTimersByTimeAsync(5000);
		expect(preflight).toHaveBeenCalledOnce();
		expect(run).not.toHaveBeenCalled();
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_comparisons").pluck().get(),
		).toBe(0);
		vi.setSystemTime(Date.now() + 86400000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(run).toHaveBeenCalledOnce();
		expect(count()).toBe(1);
		toggleAdaptive();
		toggleAdaptive();
		expect(count()).toBe(1);
	} finally {
		await worker.stop();
		other.close();
		preflight.mockRestore();
	}
});

it("charges the last daily slot for a failed call but not a failed preflight", async () => {
	const { worker, preflight, run } = await subscriptionPair(vi.fn());
	try {
		preflight.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(5000);
		const count = () =>
			store.db.prepare("SELECT attempts FROM local_learning_budget").pluck().get();
		expect(count()).toBe(0);
		run.mockRejectedValueOnce(new Error("provider failed"));
		await vi.advanceTimersByTimeAsync(61000);
		expect(count()).toBe(1);
		store.db.prepare("UPDATE local_learning_budget SET attempts=49").run();
		run.mockRejectedValueOnce(new Error("retry failed"));
		await vi.advanceTimersByTimeAsync(130000);
		expect(count()).toBe(50);
		expect(run).toHaveBeenCalledTimes(2);
	} finally {
		await worker.stop();
		preflight.mockRestore();
	}
});

it.each([
	[".nvmrc", "v24.12.0\n", true],
	[".node-version", "24.12.0\r\n", true],
	[".nvmrc", "24.12.0", true, "mixed"],
	[".nvmrc", "24.12.0", true, "binary sibling"],
	[".nvmrc", "lts/*\n", false],
	[".nvmrc", "24.12.0\n22.10.0\n", false],
	[".nvmrc", "24.12.0-beta.1", false],
	[".nvmrc", "24.12.0", false, "gap"],
	[".nvmrc", "24.12.0", false, "other file"],
	[".nvmrc", "24.12.0", false, "symlink"],
	[".nvmrc", "24.12.0", false, "uncommitted"],
] as const)("checks committed Node pins: %s %j %s %s", async (file, value, matched, scenario) => {
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	const { root, git } = createWorkflowRepository(directory);
	const record = (path: string, content: string) => {
		writeFileSync(join(root, path), content);
		git("add", path);
		git("commit", "-qm", "Update Node pin");
	};
	record(file, "22.10.0\n");
	if (scenario === "binary sibling") {
		writeFileSync(join(root, ".node-version"), Buffer.from([255]));
		git("add", ".node-version");
	}
	if (scenario === "gap") record(file, "lts/*");
	if (scenario === "symlink") {
		writeFileSync(join(root, file), value);
		const oid = git("hash-object", "-w", file);
		git("update-index", "--cacheinfo", `120000,${oid},${file}`);
		git("commit", "-qm", "Record a symlink instead of a version file");
	} else if (scenario === "uncommitted") writeFileSync(join(root, file), value);
	else record(scenario === "other file" ? ".node-version" : file, value);
	const signal = new AbortController().signal;
	const repository = await gitIdentity(root, signal);
	if (!repository) throw new Error("Missing repository");
	const before = `${file} pins Node.js to 22.10.0.`;
	const target = scenario === "other file" ? ".node-version" : file;
	const after = `${target} pins Node.js to 24.12.0.`;
	const narrative = scenario === "mixed" ? "We picked Node 22 for the initial rollout." : undefined;
	const { worker, run, earlier, newer } = await subscriptionPair(undefined, {
		directory: root,
		repository,
		statements: { before, after, title: `Node version pin change from ${file}`, narrative },
	});
	try {
		await vi.advanceTimersByTimeAsync(3000);
	} finally {
		await worker.stop();
	}
	expect(run).toHaveBeenCalledOnce();
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const baseline = await buildMemoryPackWithTraceAsync(
		store,
		"Node pins 22.10.0",
		1,
		512,
		{},
		{ compressionMode: "off" },
		{ source: "opencode", hostSessionId: randomUUID() },
	);
	expect(baseline.response.items.map((item) => item.id)).toEqual([earlier.id]);
	const project = await prepareLocalWorkflowShadow(store, {
		root,
		repository,
		branch: "main",
		head: git("rev-parse", "HEAD"),
		signal,
	});
	if (!project) throw new Error("Missing shadow");
	const history = vi.spyOn(branchSnapshots, "readLearningBranchHistory");
	const result = project(baseline);
	expect(history).not.toHaveBeenCalled();
	expect(run).toHaveBeenCalledOnce();
	expect(baseline.response.pack_text).toContain(before);
	if (!matched) {
		expect(result).toBeNull();
		return;
	}
	expect(result?.pack.item_ids).toEqual([narrative ? earlier.id : newer.id]);
	if (narrative)
		expect(result?.pack.pack_text).toContain(`${narrative}\n\n- Current [${newer.id}]: ${after}`);
	expect(result?.pack.pack_text).toContain(after);
	expect(result?.pack.pack_text).not.toContain(before);
	toggleAdaptive();
	expect(project(baseline)).toBeNull();
});

async function ordinaryWorkflowFixture(observation?: string) {
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	const { root, git, commit } = createWorkflowRepository(directory);
	commit("false");
	const controller = new AbortController();
	const repository = await gitIdentity(root, controller.signal);
	if (!repository) throw new Error("Missing repository");
	const { worker, preflight, run, earlier, newer } = await subscriptionPair(undefined, {
		directory: root,
		repository,
		observation,
	});
	try {
		await vi.advanceTimersByTimeAsync(3000);
		await worker.stop();
		expect(run).toHaveBeenCalledOnce();
		vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
		const context = { source: "opencode", hostSessionId: randomUUID() } as const;
		const assemble = (limit = 1) =>
			buildMemoryPackWithTraceAsync(
				store,
				"CI job shards true",
				limit,
				512,
				{},
				{ compressionMode: "off" },
				context,
			);
		const pin = {
			root,
			repository,
			branch: "main",
			head: git("rev-parse", "HEAD"),
			signal: controller.signal,
		};
		return {
			pin,
			controller,
			commit,
			git,
			earlier,
			newer,
			repository,
			preflight,
			assemble,
			context,
		};
	} finally {
		await worker.stop();
	}
}

it("checks loose main beside packed refs and retires evidence when Git repacks them", async () => {
	const { pin, controller, git, newer, assemble } = await ordinaryWorkflowFixture();
	try {
		const baseline = await assemble();
		git("pack-refs", "--all", "--no-prune");
		const project = await prepareLocalWorkflowShadow(store, pin);
		expect(project?.(baseline)?.candidate.successorId).toBe(newer.id);
		git("branch", "another");
		git("pack-refs", "--all", "--no-prune");
		expect(project?.(baseline)).toBeNull();
		const refreshed = await prepareLocalWorkflowShadow(store, pin);
		expect(refreshed?.(baseline)?.candidate.successorId).toBe(newer.id);
		git("pack-refs", "--all");
		expect(refreshed?.(baseline)).toBeNull();
		expect(await prepareLocalWorkflowShadow(store, pin)).toBeNull();
	} finally {
		controller.abort();
	}
});

it("rejects a foreign Viewer binder and retires the snapshot on cancellation", async () => {
	const { pin, controller, context } = await ordinaryWorkflowFixture();
	const snapshot = await prepareViewerWorkflowShadow(store, pin, vi.fn());
	const bind = snapshot?.();
	if (!bind) throw new Error("Missing binder");
	const request = {
		sessionID: context.hostSessionId,
		context,
		attemptId: randomUUID(),
		cwd: pin.root,
	};
	const other = open();
	try {
		expect(bind(other, request)).toBeUndefined();
		expect(bind(store, { ...request, cwd: directory })).toBeUndefined();
		expect(bind(store, { ...request, sessionID: randomUUID() })).toBeUndefined();
		controller.abort();
		expect(bind(store, request)).toBeUndefined();
		expect(snapshot?.()).toBeUndefined();
	} finally {
		other.close();
	}
});

it.each([
	"current",
	"observer",
	"cancelled",
	"session",
	"checkout",
	"opt-out",
	"duplicate",
	"model",
	"pending",
	"rating",
	"sibling",
	"competing",
])("binds the ordinary workflow shadow to the Viewer attempt: %s", async (scenario) => {
	const { pin, commit, context, assemble, preflight, repository, controller } =
		await ordinaryWorkflowFixture();
	const observe = vi.fn(() => {
		if (scenario === "observer") throw new Error("Observer unavailable");
	});
	const snapshot = await prepareViewerWorkflowShadow(store, pin, observe);
	const history = vi.spyOn(branchSnapshots, "readLearningBranchHistory");
	const attemptId = randomUUID();
	const sessionID = context.hostSessionId;
	const record = snapshot?.()?.(store, { context, attemptId, sessionID, cwd: pin.root });
	if (!record) throw new Error("Missing shadow recorder");
	const pack = await assemble();
	const now = new Date().toISOString();
	const metadata = {
		attemptId,
		source: "opencode",
		sourceSessionId: scenario === "session" ? randomUUID() : sessionID,
		startedAt: now,
		completedAt: now,
	};
	const outcome = recordPromptPackArtifacts(store.db, metadata, "CI job shards true", {}, pack);
	expect(outcome).toMatchObject({ ok: true, value: { inserted: true } });
	if (scenario === "checkout") commit("true");
	if (scenario === "cancelled") controller.abort();
	if (scenario === "opt-out") toggleAdaptive();
	if (scenario === "model")
		store.db
			.prepare(
				"UPDATE project_learning_comparisons SET result_json=json_set(result_json,'$.reportedModel','other')",
			)
			.run();
	if (scenario === "pending")
		store.db.prepare("UPDATE project_learning_comparisons SET result_json=NULL").run();
	if (scenario === "rating") rateWorkflow(repository);
	if (scenario === "sibling" || scenario === "competing") addWorkflowDispute(pin, scenario);
	if (scenario === "duplicate")
		record(recordPromptPackArtifacts(store.db, metadata, "CI job shards true", {}, pack), pack);
	record(outcome, pack);
	record(outcome, pack);
	if (scenario === "current" || scenario === "rating" || scenario === "observer") {
		expect(observe).toHaveBeenCalledExactlyOnceWith({
			attemptId,
			comparisonId: expect.stringMatching(/^[a-f0-9]{64}$/),
			proofId: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
	} else expect(observe).not.toHaveBeenCalled();
	expect(pack.response.pack_text).toContain("continue-on-error to true");
	expect(history).not.toHaveBeenCalled();
	expect(preflight).toHaveBeenCalledOnce();
});

function rateWorkflow(repositoryIdentity: string) {
	for (const rating of ["accurate", "undo"] as const) {
		const page = reviewLearning(store, { repositoryIdentity, operation: { kind: "list" } });
		if (!page || !("comparisons" in page) || !page.comparisons) throw new Error("Missing proposal");
		const { id, token } = page.comparisons.proposals[0];
		expect(
			reviewLearning(store, {
				repositoryIdentity,
				operation: { kind: "rateComparison", id, token, rating },
			}),
		).toMatchObject({ rating: rating === "undo" ? null : rating });
	}
}

function addWorkflowDispute(pin: { repository: string; signal: AbortSignal }, scenario: string) {
	const records = beginComparisonStore(store, pin.repository, pin.signal);
	const id = store.db
		.prepare<[], string>("SELECT id FROM project_learning_comparisons")
		.pluck()
		.get();
	const pair = id && records.replay(id);
	if (!pair) throw new Error("Missing comparison");
	const other = memory({ repository: pin.repository, text: "A separate workflow observation." });
	const stamp = beginLearningAccess(store, pin.repository).useShadowReads((read) =>
		read.comparisonStamp(other.id),
	);
	if (!stamp) throw new Error("Missing comparison stamp");
	const endpoint = { id: other.id, rev: other.memoryRev, stamp };
	const to = scenario === "sibling" ? pair.input.from : pair.input.to;
	expect(records.reserve({ ...pair.input, from: endpoint, to })).toBeTruthy();
}

it.each([
	"opt-out",
	"edited",
	"reranked",
	"provider",
	"expired",
	"reverted",
	"disputed",
	"cancelled",
])("withdraws an ordinary workflow shadow after %s", async (scenario) => {
	const { pin, controller, commit, earlier, newer, repository, preflight, assemble } =
		await ordinaryWorkflowFixture();
	try {
		const baseline = await assemble();
		expect(baseline.response.items.map((item) => item.id)).toEqual([earlier.id]);
		const project = await prepareLocalWorkflowShadow(store, pin);
		if (!project) throw new Error("Missing shadow");
		const history = vi.spyOn(branchSnapshots, "readLearningBranchHistory");
		const result = project(baseline);
		expect(result?.candidate).toMatchObject({ action: "successor", successorId: newer.id });
		expect(result?.pack.pack_text).toContain("continue-on-error to false");
		expect(baseline.response.pack_text).toContain("continue-on-error to true");
		if (scenario === "opt-out") toggleAdaptive();
		if (scenario === "edited")
			store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(newer.id);
		if (scenario === "reranked")
			store.db
				.prepare("UPDATE local_learning_pending SET ranked=0 WHERE memory_id=?")
				.run(newer.id);
		if (scenario === "provider") vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
		if (scenario === "expired") await vi.advanceTimersByTimeAsync(60000);
		if (scenario === "reverted") commit("true");
		if (scenario === "cancelled") controller.abort();
		if (scenario === "disputed") {
			const page = reviewLearning(store, {
				repositoryIdentity: repository,
				operation: { kind: "list" },
			});
			if (!page || !("comparisons" in page) || !page.comparisons)
				throw new Error("Missing proposal");
			const { id, token } = page.comparisons.proposals[0];
			expect(
				reviewLearning(store, {
					repositoryIdentity: repository,
					operation: { kind: "rateComparison", id, token, rating: "inaccurate" },
				}),
			).toMatchObject({ rating: "inaccurate" });
		}
		expect(project(baseline)).toBeNull();
		expect(history).not.toHaveBeenCalled();
		expect(preflight).toHaveBeenCalledOnce();
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	}
});

const originalSetting = "CI job shards sets continue-on-error to true in .github/workflows/ci.yml.";
const changedSetting = originalSetting.replace("true", "false");
const rationale = "We allowed failures to measure flakes during rollout.";
const otherFact = "The report is retained for seven days.";

it("replaces a plain seed with only the verified statement from a mixed successor", async () => {
	const { pin, controller, earlier, newer, assemble } = await ordinaryWorkflowFixture("plain-seed");
	try {
		const baseline = await assemble();
		expect(baseline.response.items.map((item) => item.id)).toEqual([earlier.id]);
		const project = await prepareLocalWorkflowShadow(store, pin);
		if (!project) throw new Error("Missing projection");
		const result = project(baseline);
		expect(result?.pack.item_ids).toEqual([newer.id]);
		expect(result?.pack.pack_text).toContain(changedSetting);
		expect(result?.pack.pack_text).not.toContain(originalSetting);
		expect(result?.pack.pack_text).not.toContain("Unrelated successor details.");
		expect(store.get(newer.id)?.body_text).toContain("Unrelated successor details.");
		expect(baseline.response.pack_text).toContain(originalSetting);
	} finally {
		controller.abort();
	}
});

it.each(["fact", "narrative", "history", "ambiguous", "quoted", "both", "title"])(
	"projects only a verified statement from a structured observation: %s",
	async (mode) => {
		const { pin, controller, earlier, newer, assemble } = await ordinaryWorkflowFixture(mode);
		try {
			const original = store.get(earlier.id);
			const baseline = await assemble();
			expect(baseline.response.items.map((item) => item.id)).toEqual([earlier.id]);
			const text = baseline.response.pack_text;
			expect(text).toContain(rationale);
			expect(text).toContain(otherFact);
			const project = await prepareLocalWorkflowShadow(store, pin);
			if (!project) throw new Error("Missing projection");
			const result = project(baseline);
			if (["fact", "narrative", "quoted", "both"].includes(mode)) {
				if (mode === "both") expect(text).toContain(".nvmrc pins Node.js to 22.10.0.");
				expect(result?.pack.pack_text).not.toContain("Unrelated successor details.");
				expect(result?.pack.pack_text).toBe(
					text
						.replaceAll(`- ${originalSetting}`, `- Current [${newer.id}]: ${changedSetting}`)
						.replaceAll(`\n${originalSetting}`, `\nCurrent [${newer.id}]: ${changedSetting}`),
				);
				expect(result?.candidate.successorId).toBe(newer.id);
				if (mode === "quoted")
					expect(result?.pack.pack_text).toContain(`Last year: ${originalSetting}`);
				else expect(result?.pack.pack_text).not.toContain(originalSetting);
				const truncated = structuredClone(baseline);
				truncated.response.pack_text = text.replace(otherFact, "");
				expect(project(truncated)).toBeNull();
			} else expect(result).toBeNull();
			expect(store.get(earlier.id)?.body_text).toBe(original?.body_text);
			expect(baseline.response.pack_text).toBe(text);
		} finally {
			controller.abort();
		}
	},
);

function addRankingObservation(repository: string, mode: string) {
	const branch = mode === "branch" ? "release/1" : "main";
	const narrative = mode === "narrative" ? originalSetting : rationale;
	const facts = [originalSetting];
	if (mode === "narrative") facts[0] = rationale;
	if (mode === "history") facts[0] = `Last year: ${originalSetting}`;
	if (mode === "ambiguous") facts.push(changedSetting);
	if (mode === "both") facts.unshift(".nvmrc pins Node.js to 22.10.0.");
	if (mode === "quoted") facts.push(`Last year: ${originalSetting}`);
	if (["fact", "narrative", "history", "ambiguous", "quoted", "both", "title"].includes(mode))
		facts.push(otherFact);
	const text =
		mode === "plain"
			? originalSetting
			: [narrative, facts.map((f) => `- ${f}`).join("\n")].join("\n\n");
	let title = "Revisited shards setting";
	if (mode === "title") title = originalSetting;
	if (mode === "multiple settings") title = "Reverted shards setting";
	const item = memory({ repository, title, text });
	store.db
		.prepare(
			"UPDATE sessions SET git_branch=? WHERE id=(SELECT session_id FROM memory_items WHERE id=?)",
		)
		.run(branch, item.id);
	if (mode !== "plain")
		store.db
			.prepare("UPDATE memory_items SET narrative=?,facts=? WHERE id=?")
			.run(narrative, JSON.stringify(facts), item.id);
	return item;
}

async function verifiedRankingPair(mode: string) {
	const { root, commit } = createWorkflowRepository(directory);
	commit("false");
	if (mode === "reverted") commit("true");
	const repository = await gitIdentity(root, new AbortController().signal);
	if (!repository) throw new Error("Missing repository");
	const pair = await subscriptionPair(undefined, {
		directory: root,
		repository,
		observation: mode === "multiple settings" ? "both" : undefined,
	});
	store.db.prepare("UPDATE sessions SET git_branch='main'").run();
	const history = vi.spyOn(branchSnapshots, "readLaunchHistory");
	await vi.advanceTimersByTimeAsync(3000);
	await history.mock.results[0].value;
	expect(pair.run).toHaveBeenCalledOnce();
	return { ...pair, repository, commit, history };
}

function invalidateRanking(mode: string, repository: string, id: number) {
	if (mode === "expired") vi.setSystemTime(Date.now() + 60000);
	if (mode === "erased")
		store.db.prepare("DELETE FROM learning_source_refs WHERE memory_id=?").run(id);
	if (mode === "disputed") {
		const page = reviewLearning(store, {
			repositoryIdentity: repository,
			operation: { kind: "list" },
		});
		if (!page || !("comparisons" in page) || !page.comparisons) throw new Error("Missing check");
		const proposal = page.comparisons.proposals[0];
		expect(
			reviewLearning(store, {
				repositoryIdentity: repository,
				operation: {
					kind: "rateComparison",
					id: proposal.id,
					token: proposal.token,
					rating: "inaccurate",
				},
			}),
		).toMatchObject({ rating: "inaccurate" });
	}
}

it.each([
	"multiple settings",
	"mixed",
	"narrative",
	"plain",
	"history",
	"ambiguous",
	"branch",
	"expired",
	"disputed",
	"erased",
	"reverted",
])(
	"ranks the verified predecessor for a possible revert without changing history: %s",
	async (mode) => {
		const { repository, earlier, newer, worker, run, commit } = await verifiedRankingPair(mode);
		try {
			invalidateRanking(mode, repository, newer.id);
			const original = store.get(earlier.id)?.body_text;
			if (mode === "multiple settings")
				expect(original).toContain(".nvmrc pins Node.js to 22.10.0.");
			else expect(original).toBe(originalSetting);
			if (mode !== "reverted") commit("true");
			const latest = addRankingObservation(repository, mode);
			expect(latest.id).toBeGreaterThan(newer.id);
			await vi.advanceTimersByTimeAsync(3000);
			const preferred = ["mixed", "narrative", "plain", "multiple settings"].includes(mode)
				? newer
				: earlier;
			expect(localCandidates()).toContainEqual({ memory_id: latest.id, earlier_id: preferred.id });
			expect(run).toHaveBeenCalledTimes(2);
			expect(store.get(earlier.id)?.body_text).toBe(original);
			if (mode === "mixed") expect(store.get(latest.id)?.body_text).toContain(rationale);
		} finally {
			await worker.stop();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		}
	},
);

it("rejects a queued successor when a later observation disputes its predecessor", async () => {
	const { repository, worker, newer, preflight } = await verifiedRankingPair("plain");
	try {
		preflight.mockRejectedValue(new Error("offline"));
		const queued = addRankingObservation(repository, "plain");
		await vi.advanceTimersByTimeAsync(3000);
		const request = { repository, preferenceVersion: 1, memoryId: queued.id };
		const matches = () =>
			beginLearningAccess(store, repository).useShadowReads((read) =>
				matchesLocalRanking(store, read, request, newer.id),
			);
		expect(matches()).toBe(true);
		addWorkflowDispute({ repository, signal: new AbortController().signal }, "competing");
		expect(matches()).toBe(false);
		expect(readLocalCandidate(store, request)).toBeNull();
	} finally {
		await worker.stop();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	}
});

it("follows two verified changes within the window while retaining the rationale", async () => {
	const { repository, worker, run, commit, history } = await verifiedRankingPair("mixed");
	try {
		commit("true");
		const latest = addRankingObservation(repository, "mixed");
		await vi.advanceTimersByTimeAsync(3000);
		await history.mock.results[1].value;
		const next = memory({ repository, title: "Observe shards again", text: originalSetting });
		store.db.prepare("UPDATE sessions SET git_branch='main' WHERE git_branch IS NULL").run();
		await vi.advanceTimersByTimeAsync(3000);
		expect(localCandidates()).toContainEqual({ memory_id: next.id, earlier_id: latest.id });
		expect(run).toHaveBeenCalledTimes(3);
		expect(store.get(latest.id)?.narrative).toBe(rationale);
		expect(store.get(latest.id)?.body_text).toContain(originalSetting);
	} finally {
		await worker.stop();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	}
});

/** Links the author's device after their memory was rendered with the author label. */
function linkAuthorAfterRendering(packText: string) {
	expect(packText).toContain("[author not confirmed as the current user]");
	store.db
		.prepare(`INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at)
			VALUES ('teammate-device', ?, 1, ?)`)
		.run(store.actorId, CLOCK);
}

it.each(["fallback", "matched", "overlap", "truncated", "fuzzy", "fusion", "linked"])(
	"uses only confirmed unmatched recent context for Active review: %s",
	async (scenario) => {
		memory({
			title: scenario === "overlap" ? "Checklist" : "Printer",
			text: "Check printer settings.",
		});
		if (scenario === "linked")
			store.db.exec(`UPDATE memory_items SET visibility='shared', actor_id='teammate',
				origin_device_id='teammate-device'`);
		vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
		const api = beginTurnFeedback(store, REPO);
		const before = api.preferences();
		if (!before) throw new Error("Missing preference");
		const pref = api.preferences({ binding: before.binding, enabled: true, mode: "active" });
		if (!pref) throw new Error("Missing active preference");
		const turn = { location: "fixture", sessionId: randomUUID(), messageId: randomUUID() };
		const attempt = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
		const bind = beginSuppliedTurn(store, REPO, attempt);
		// Automatic recall permits unrelated recent fallback only for task browsing.
		const query = scenario === "matched" ? "printer" : "list tasks about xylophonist";
		const pack = await buildMemoryPackWithTraceAsync(
			store,
			query,
			1,
			4096,
			{},
			{ compressionMode: "off" },
			{ source: "opencode", hostSessionId: turn.sessionId },
		);
		expect(pack.response.metrics.fallback_used).toBe(scenario !== "matched");
		if (scenario === "linked") linkAuthorAfterRendering(pack.response.pack_text);
		const candidate = pack.trace.retrieval.candidates.find((c) => c.disposition === "selected");
		if (!candidate) throw new Error("No selected item");
		if (scenario === "overlap") expect(candidate.scores.text_overlap).toBeGreaterThan(0);
		// Inject conflicting evidence into an otherwise unmatched recent fallback.
		if (scenario === "fuzzy") pack.response.metrics.sources.fuzzy = 1;
		if (scenario === "fusion") {
			candidate.scores.fusion = {
				fts_score: null,
				fts_rank: null,
				semantic_score: 0.8,
				semantic_rank: 1,
				fused_score: 1 / 61,
				rank_constant: 60,
				fusion_rank: 1,
				secondary_score: 0,
			};
		}
		const metadata = {
			attemptId: attempt.attemptId,
			requestId: attempt.requestId,
			source: "opencode",
			sourceSessionId: turn.sessionId,
			startedAt: CLOCK,
			completedAt: CLOCK,
		};
		const receipt = bind?.(recordPromptPackArtifacts(store.db, metadata, query, {}, pack), pack);
		updateRetrievalDelivery(store.db, attempt.attemptId, "handed_off");
		const part = `[codemem context]\n${pack.response.pack_text.trim()}`;
		const digest = createHash("sha256")
			.update(scenario === "truncated" ? part.slice(0, -1) : part)
			.digest("hex");
		expect(receipt?.finish(digest)).toBe(true);
		const review = api.review(turn, pref.binding);
		const item = review.targets.find((t) => t.claim);
		if (scenario === "truncated") {
			expect(item).toBeUndefined();
			expect(review.suggested).toBeUndefined();
			return;
		}
		expect(item).toBeDefined();
		if (!["fallback", "linked"].includes(scenario)) {
			expect(item?.claim?.uncertainty).toBeUndefined();
			return;
		}
		expect(item?.claim?.uncertainty).toBe("recent_without_match");
		expect(review.suggested).toBe(item?.target);
		const row = store.db
			.prepare<[], { sample_json: string }>("SELECT sample_json FROM local_training_attempts")
			.get();
		expect(JSON.parse(row?.sample_json ?? "null")).toMatchObject({
			uncertain: true,
			reason: "priority",
			probability: 1,
		});
		expect(api.review(turn, pref.binding).suggested).toBeUndefined();
	},
);

/** With foreign keys off, old exposures stay attached to a restored copy of the memory. */
function eraseAndRestoreMemories() {
	store.db.pragma("foreign_keys = OFF");
	store.db.exec(`CREATE TEMP TABLE saved_memories AS SELECT * FROM memory_items;
		DELETE FROM memory_items;
		INSERT INTO memory_items SELECT * FROM saved_memories;`);
	store.db.pragma("foreign_keys = ON");
}

it.each(["kept", "erased", "erased with incomplete context"])(
	"records a captured turn and its retry only while the source is unerased: %s",
	async (scenario) => {
		memory({ title: "Printer", text: "Check printer settings." });
		store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
		vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
		const api = beginTurnFeedback(store, REPO);
		const capture = async () => {
			const turn = { location: "fixture", sessionId: randomUUID(), messageId: randomUUID() };
			const attempt = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
			const bind = beginSuppliedTurn(store, REPO, attempt);
			const pack = await buildMemoryPackWithTraceAsync(
				store,
				"printer",
				1,
				4096,
				{},
				{ compressionMode: "off" },
				{ source: "opencode", hostSessionId: turn.sessionId },
			);
			const metadata = {
				attemptId: attempt.attemptId,
				requestId: attempt.requestId,
				source: "opencode",
				sourceSessionId: turn.sessionId,
				startedAt: CLOCK,
				completedAt: CLOCK,
			};
			const saved = recordPromptPackArtifacts(store.db, metadata, "printer", {}, pack);
			const receipt = bind?.(saved, pack);
			const retry = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
			// Cloning first leaves the copy attached, as when a deletion interrupts a retry.
			const retried = receipt?.prepareRetry(retry)?.(
				clonePromptPackAttempt(store.db, attempt.attemptId, {
					...metadata,
					attemptId: retry.attemptId,
					requestId: retry.requestId,
				}),
			);
			if (!receipt || !retried) throw new Error("Missing capture");
			for (const id of [attempt.attemptId, retry.attemptId])
				updateRetrievalDelivery(store.db, id, "handed_off");
			const digest = createHash("sha256")
				.update(`[codemem context]\n${pack.response.pack_text.trim()}`)
				.digest("hex");
			return { turn, digest, finish: [receipt.finish, retried] };
		};
		const old = await capture();
		if (scenario !== "kept") eraseAndRestoreMemories();
		const digest = scenario === "erased with incomplete context" ? null : old.digest;

		const recorded = old.finish.map((finish) => finish(digest));

		expect(recorded).toEqual(scenario === "kept" ? [true, true] : [false, false]);
		expect(api.list(old.turn).length > 0).toBe(scenario === "kept");
		const fresh = await capture();
		expect(fresh.finish.map((finish) => finish(fresh.digest))).toEqual([true, true]);
		expect(api.list(fresh.turn).some((item) => item.claim)).toBe(true);
	},
);

it("anchors only the memories a turn shows, not ones compressed into them", async () => {
	memory({ title: "Printer label calibration settings for the workshop", text: "Check it." });
	memory({ title: "Printer label calibration settings added for the workshop", text: "Do it." });
	store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const turn = { location: "fixture", sessionId: randomUUID(), messageId: randomUUID() };
	const attempt = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
	const bind = beginSuppliedTurn(store, REPO, attempt);
	const pack = await buildMemoryPackWithTraceAsync(
		store,
		"printer",
		5,
		4096,
		{},
		{ compressionMode: "ids" },
		{ source: "opencode", hostSessionId: turn.sessionId },
	);
	const metadata = {
		attemptId: attempt.attemptId,
		requestId: attempt.requestId,
		source: "opencode",
		sourceSessionId: turn.sessionId,
		startedAt: CLOCK,
		completedAt: CLOCK,
	};
	bind?.(recordPromptPackArtifacts(store.db, metadata, "printer", {}, pack), pack);

	expect(pack.response.item_ids).toHaveLength(2);
	expect(
		store.db.prepare("SELECT DISTINCT memory_id FROM learning_source_refs").pluck().all(),
	).toEqual([pack.response.items[0]?.id]);
});

it.each([
	["only its narrative", "Printer setup happens over USB.", "Printer setup happens over USB."],
	["different wording", "Printer setup happens over USB.", "The printer was set up."],
	["no narrative", null, "The printer was set up."],
	["no text", "Printer setup happens over USB.", ""],
])("rates each statement of an older memory whose body has %s", async (_, narrative, body) => {
	const facts = ["The printer uses port 9100.", "The printer needs driver 4."];
	const source = memory({ title: "Printer setup", text: "Printer setup" });
	store.db
		.prepare("UPDATE memory_items SET narrative=?,facts=?,body_text=? WHERE id=?")
		.run(narrative, JSON.stringify(facts), body, source.id);
	store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
	const turn = { location: "fixture", sessionId: randomUUID(), messageId: randomUUID() };
	const attempt = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
	const bind = beginSuppliedTurn(store, REPO, attempt);
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const pack = await buildMemoryPackWithTraceAsync(
		store,
		"printer",
		1,
		4096,
		{},
		{ compressionMode: "off" },
		{ source: "opencode", hostSessionId: turn.sessionId },
	);
	const metadata = {
		attemptId: attempt.attemptId,
		requestId: attempt.requestId,
		source: "opencode",
		sourceSessionId: turn.sessionId,
		startedAt: CLOCK,
		completedAt: CLOCK,
	};
	const receipt = bind?.(recordPromptPackArtifacts(store.db, metadata, "printer", {}, pack), pack);
	updateRetrievalDelivery(store.db, attempt.attemptId, "handed_off");
	const part = `[codemem context]\n${pack.response.pack_text.trim()}`;
	receipt?.finish(createHash("sha256").update(part).digest("hex"));

	const api = beginTurnFeedback(store, REPO);
	const shown = () => api.list(turn).filter((t) => t.claim);
	const lines = facts.map((fact) => `- ${fact}`);
	expect(shown().map((t) => t.excerpt)).toEqual(narrative ? [narrative, ...lines] : lines);
	const last = shown().at(-1);
	if (!last) throw new Error("No statement to rate");
	expect(api.rate(turn, { target: last.target, version: last.version, action: "useful" })).toBe(
		true,
	);
	expect(shown().at(-1)?.rating).toBe("useful");

	// A statement that changed since the turn is no longer the one the model received.
	store.db
		.prepare("UPDATE memory_items SET facts=?,rev=rev+1 WHERE id=?")
		.run(JSON.stringify([facts[0], "The printer needs driver 5."]), source.id);
	expect(shown()).toEqual([]);
});

it("keeps the missing target and first hundred complete facts for large turns and retries", async () => {
	const facts = Array.from({ length: 105 }, (_, i) => `Checklist item ${i}`);
	const source = memory({ title: "Checklist", text: facts.map((f) => `- ${f}`).join("\n") });
	store.db
		.prepare("UPDATE memory_items SET facts=? WHERE id=?")
		.run(JSON.stringify(facts), source.id);
	store.db.exec("UPDATE local_training_preference SET enabled=1,version=1");
	const turn = { location: "fixture", sessionId: randomUUID(), messageId: randomUUID() };
	const attempt = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
	const bind = beginSuppliedTurn(store, REPO, attempt);
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const pack = await buildMemoryPackWithTraceAsync(
		store,
		"checklist",
		1,
		4096,
		{},
		{ compressionMode: "off" },
		{ source: "opencode", hostSessionId: turn.sessionId },
	);
	expect(pack.response.pack_text).toContain("Checklist item 104");
	const metadata = {
		attemptId: attempt.attemptId,
		requestId: attempt.requestId,
		source: "opencode",
		sourceSessionId: turn.sessionId,
		startedAt: CLOCK,
		completedAt: CLOCK,
	};
	const receipt = bind?.(
		recordPromptPackArtifacts(store.db, metadata, "checklist", {}, pack),
		pack,
	);
	if (!receipt) throw new Error("Missing capture");
	const retry = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
	const ready = receipt.prepareRetry(retry);
	const finish = ready?.(
		clonePromptPackAttempt(store.db, attempt.attemptId, {
			...metadata,
			attemptId: retry.attemptId,
			requestId: retry.requestId,
		}),
	);
	const digest = createHash("sha256")
		.update(`[codemem context]\n${pack.response.pack_text.trim()}`)
		.digest("hex");
	for (const [id, record] of [
		[attempt.attemptId, receipt.finish],
		[retry.attemptId, finish],
	] as const) {
		updateRetrievalDelivery(store.db, id, "handed_off");
		expect(record?.(digest)).toBe(true);
		const targets = beginTurnFeedback(store, REPO)
			.list(turn)
			.filter((t) => t.attemptId === id);
		expect(targets.filter((t) => !t.claim)).toHaveLength(1);
		expect(
			targets
				.filter((t) => t.claim)
				.map((t) => t.excerpt)
				.sort(),
		).toEqual(
			facts
				.slice(0, 100)
				.map((f) => `- ${f}`)
				.sort(),
		);
	}
});

type TrainingProject = NonNullable<Awaited<ReturnType<typeof prepareLocalWorkflowShadow>>>;
function checkSuppliedSchedule(
	repository: string,
	baseline: Parameters<TrainingProject>[0],
	projection: NonNullable<ReturnType<TrainingProject>>,
	sessionId: string,
) {
	const api = beginTurnFeedback(store, repository);
	const pref = api.preferences();
	if (!pref) throw new Error("Missing preferences");
	const turn = { location: "fixture", sessionId, messageId: randomUUID() };
	const input = { ...turn, attemptId: randomUUID(), requestId: randomUUID() };
	expect(beginSuppliedTurn(store, repository, input)).toBeUndefined();
	api.preferences({ binding: pref.binding, enabled: true });
	for (const scenario of ["corrected", "ordinary", "truncated", "foreign", "unreleased"]) {
		const attempt = { ...input, attemptId: randomUUID(), requestId: randomUUID() };
		const bind = beginSuppliedTurn(store, repository, attempt);
		const now = new Date().toISOString();
		const metadata = {
			attemptId: attempt.attemptId,
			requestId: attempt.requestId,
			sourceSessionId: sessionId,
			source: "opencode",
			startedAt: now,
			completedAt: now,
		};
		const outcome = recordPromptPackArtifacts(
			store.db,
			metadata,
			baseline.trace.inputs.query,
			{},
			baseline,
		);
		const receipt = bind?.(outcome, baseline);
		if (!receipt) throw new Error("Missing attempt binding");
		stageSchedule(receipt, projection, scenario);
		updateRetrievalDelivery(store.db, attempt.attemptId, "handed_off");
		// The release channel trims corrected text. Ordinary packs arrive unchanged.
		const text =
			scenario === "ordinary" ? baseline.response.pack_text : projection.pack.pack_text.trim();
		const part = `[codemem context]\n${text}`;
		const digest = createHash("sha256")
			.update(scenario === "truncated" ? part.slice(0, -1) : part)
			.digest("hex");
		expect(receipt.finish(digest)).toBe(true);
		expect(receipt.finish(digest)).toBe(false);
		const targets = api.list(turn).filter((t) => t.attemptId === attempt.attemptId);
		expect(targets.filter((t) => !t.claim)).toHaveLength(1);
		const claims = targets.filter((t) => t.claim);
		if (["truncated", "foreign", "unreleased"].includes(scenario)) {
			expect(claims).toEqual([]);
			continue;
		}
		if (scenario === "ordinary" || projection.candidate.action === "supplement") {
			expect(claims.some((t) => t.excerpt?.includes("ci:full"))).toBe(true);
			expect(claims.some((t) => t.claim?.replacement)).toBe(false);
			continue;
		}
		expect(claims.filter((t) => t.claim?.replacement)).toMatchObject([
			{
				excerpt: "TypeScript test shards run on ordinary pull requests.",
				claim: {
					selected: { id: projection.seedId },
					replacement: { id: projection.candidate.successorId },
				},
			},
		]);
		const retained = baseline.response.items.filter((item) => item.id !== projection.seedId);
		expect(claims.filter((t) => !t.claim?.replacement).map((t) => t.excerpt)).toEqual(
			retained.map((item) => item.body),
		);
		const retry = { ...attempt, attemptId: randomUUID(), requestId: randomUUID() };
		expect(receipt.prepareRetry({ ...retry, messageId: randomUUID() })).toBeUndefined();
		const clone = receipt.prepareRetry(retry);
		const retryOutcome = clonePromptPackAttempt(store.db, attempt.attemptId, {
			...metadata,
			attemptId: retry.attemptId,
			requestId: retry.requestId,
		});
		const finish = clone?.(retryOutcome);
		const ordinary = createHash("sha256")
			.update(`[codemem context]\n${baseline.response.pack_text}`)
			.digest("hex");
		expect(finish?.(ordinary)).toBe(false);
		updateRetrievalDelivery(store.db, retry.attemptId, "handed_off");
		expect(finish?.(ordinary)).toBe(true);
		const retried = api.list(turn).filter((t) => t.attemptId === retry.attemptId);
		expect(retried.some((t) => t.excerpt?.includes("ci:full"))).toBe(true);
		expect(retried.some((t) => t.claim?.replacement)).toBe(false);
		cycleTraining(api);
		expect(receipt.prepareRetry({ ...retry, attemptId: randomUUID() })).toBeUndefined();
	}
}

function cycleTraining(api: ReturnType<typeof beginTurnFeedback>) {
	const off = api.preferences();
	if (!off) throw new Error("Missing training state");
	const paused = api.preferences({ binding: off.binding, enabled: false });
	if (!paused) throw new Error("Training still active");
	api.preferences({ binding: paused.binding, enabled: true });
}

function stageSchedule(
	receipt: { released: (projection: NonNullable<ReturnType<TrainingProject>>) => void },
	projection: NonNullable<ReturnType<TrainingProject>>,
	scenario: string,
) {
	if (scenario === "unreleased") return;
	// Packs end with a line break when their last section is empty.
	const pack = { ...projection.pack, pack_text: `${projection.pack.pack_text}\n` };
	const seedId = scenario === "foreign" ? -1 : projection.seedId;
	receipt.released({ ...projection, pack, seedId });
}

function scheduleSources(repository: string, scenario: string, id: number) {
	if (scenario !== "changed" && scenario !== "narrative") return [id];
	const fact = "The release checklist includes a signed archive.";
	const retained = memory({
		repository,
		title: "Release checklist archive",
		text: scenario === "narrative" ? `- ${fact}` : fact,
	});
	if (scenario === "narrative")
		// A teammate's shared memory keeps its author label through replay and feedback.
		store.db
			.prepare(`UPDATE memory_items SET facts=?, narrative=NULL, visibility='shared',
				actor_id='teammate', origin_device_id='teammate-device' WHERE id=?`)
			.run(JSON.stringify([fact]), retained.id);
	return [id, retained.id];
}

function teammateSources(
	scenario: string,
	sources: number[],
	{ response }: Parameters<TrainingProject>[0],
) {
	const ids = new Set(scenario === "narrative" ? sources.slice(1) : []);
	expect(response.pack_text.includes("[author not confirmed")).toBe(ids.size > 0);
	return ids;
}

async function checkSupplementRelease(root: string) {
	const suppression = new AbortController();
	const host = await prepareLocalWorkflowRelease(store, root, {
		signal: new AbortController().signal,
		suppression: suppression.signal,
	});
	if (!host) throw new Error("Missing local release");
	for (const phase of ["allowed", "revoked"]) {
		const sessionID = randomUUID();
		const attemptId = randomUUID();
		const context = { source: "opencode", hostSessionId: sessionID } as const;
		const record = host.snapshot()?.(store, { sessionID, attemptId, context, cwd: root });
		if (!record) throw new Error("Missing release recorder");
		const query = "release checklist";
		const pack = await buildMemoryPackWithTraceAsync(
			store,
			query,
			1,
			512,
			{},
			{ compressionMode: "off" },
			context,
		);
		const now = new Date().toISOString();
		const metadata = {
			attemptId,
			source: "opencode",
			sourceSessionId: sessionID,
			startedAt: now,
			completedAt: now,
		};
		record(recordPromptPackArtifacts(store.db, metadata, query, {}, pack), pack);
		const pending = host.select(sessionID, attemptId);
		if (!pending) throw new Error("Missing pending release");
		const digest = createHash("sha256")
			.update(`[codemem context]\n${pack.response.pack_text.trim()}`)
			.digest("hex");
		if (phase === "revoked") suppression.abort();
		const result = pending.release(digest);
		if (phase === "allowed") expect(result).toContain("Current schedule:");
		else expect(result).toBeUndefined();
	}
}

function checkScheduleSupplement(
	project: TrainingProject | null,
	baseline: Parameters<TrainingProject>[0],
	newerId: number,
) {
	if (!project) throw new Error("Missing schedule projection");
	const result = project(baseline);
	expect(result?.candidate.action).toBe("supplement");
	expect(result?.pack.pack_text).toBe(
		`${baseline.response.pack_text}\n[${newerId}] (note) Current schedule: TypeScript test shards run on ordinary pull requests.`,
	);
	expect(result?.pack.pack_tokens).toBeLessThanOrEqual(512);
	const tight = structuredClone(baseline);
	tight.response.metrics.token_budget = baseline.response.metrics.pack_tokens;
	expect(project(tight)).toBeNull();
	tight.response.metrics.token_budget = null;
	expect(project(tight)).toBeNull();
	toggleAdaptive();
	expect(project(baseline)).toBeNull();
}

it.each(["changed", "narrative", "plain", "reverted", "compound", "compound reverted"])(
	"replaces standalone schedules and supplements compound claims only with current history: %s",
	async (scenario) => {
		onTestFinished(() => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		});
		const { root, git } = createWorkflowRepository(directory);
		const commit = (workflow: string) => {
			writeFileSync(join(root, ".github/workflows/ci.yml"), workflow);
			git("commit", "-qam", "Update shard schedule");
		};
		commit(restrictedShards);
		commit(regularShards);
		if (scenario.endsWith("reverted")) commit(restrictedShards);
		const head = git("rev-parse", "HEAD");
		const signal = new AbortController().signal;
		const repository = await gitIdentity(root, signal);
		if (!repository) throw new Error("Missing repository");
		const before = scenario.startsWith("compound")
			? `The shard job runs only for non-pull-request events or ci:full, invokes pnpm run test:ci:parallel --shard=\${{ matrix.shard }}/2.`
			: "TypeScript test shards run on pull requests only with the ci:full label.";
		const narrative =
			scenario === "plain" ? undefined : "The release checklist explains the shard job.";
		const narrativeFact =
			scenario === "narrative" ? "Release notes include the build number." : undefined;
		const { worker, earlier, newer, run } = await subscriptionPair(undefined, {
			directory: root,
			repository,
			statements: {
				before,
				narrative,
				narrativeFact,
				title: "Change the TypeScript test shards job for pull requests",
				after:
					"ci.yml invokes node scripts/ci-changed-tests.mjs test:ci:parallel for shard jobs on each event.",
			},
		});
		const history = vi.spyOn(branchSnapshots, "readLaunchHistory");
		try {
			await vi.advanceTimersByTimeAsync(3000);
			expect(history).toHaveBeenCalledOnce();
			const pin = await history.mock.results[0].value;
			expect(pin?.history.snapshots.at(-1)?.facts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						subject: ".github/workflows/ci.yml:jobs.ts-test-shards.pull_request",
					}),
					expect.objectContaining({
						body: "CI job ts-test-shards sets continue-on-error to false in .github/workflows/ci.yml.",
					}),
				]),
			);
			expect(
				reviewLearning(store, { repositoryIdentity: repository, operation: { kind: "list" } }),
			).toHaveProperty("comparisons.proposals.0.checkout", {
				branch: "main",
				commit: head.slice(0, 12),
				matched: !scenario.endsWith("reverted"),
			});
			vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
			const sessionId = randomUUID();
			const sources = scheduleSources(repository, scenario, earlier.id);
			const baseline = await buildMemoryPackWithTraceAsync(
				store,
				narrative ? "release checklist" : "ci full label",
				sources.length,
				512,
				{},
				{ compressionMode: "off" },
				{ source: "opencode", hostSessionId: sessionId },
			);
			expect(new Set(baseline.response.items.map((item) => item.id))).toEqual(new Set(sources));
			expect(baseline.response.pack_text).toContain(before);
			const project = await prepareLocalWorkflowShadow(store, {
				root,
				repository,
				branch: "main",
				head,
				signal,
			});
			const result = project?.(baseline, teammateSources(scenario, sources, baseline));
			if (result) checkSuppliedSchedule(repository, baseline, result, sessionId);
			if (scenario === "changed" || scenario === "narrative") {
				const current = `Current [${newer.id}]: TypeScript test shards run on ordinary pull requests.`;
				if (narrativeFact) {
					expect(baseline.response.pack_text).toContain(`\n${before}\n\n- ${narrativeFact}`);
					expect(result?.pack.pack_text).toContain(`\n${current}\n\n- ${narrativeFact}`);
				}
				expect(result?.pack.pack_text).toBe(
					baseline.response.pack_text.replaceAll(before, current),
				);
				expect(store.get(earlier.id)?.body_text).toContain(before);
				toggleAdaptive();
				expect(project?.(baseline)).toBeNull();
			} else if (scenario === "compound") {
				await checkSupplementRelease(root);
				checkScheduleSupplement(project, baseline, newer.id);
			} else if (scenario === "plain") {
				expect(result?.pack.item_ids).toEqual([newer.id]);
				expect(result?.pack.pack_text).toContain(
					"TypeScript test shards run on ordinary pull requests.",
				);
				expect(result?.pack.pack_text).not.toContain("ci-changed-tests");
				expect(result?.pack.pack_text).not.toContain("Change the TypeScript");
			} else {
				expect(result).toBeNull();
			}
			expect(run).toHaveBeenCalledOnce();
		} finally {
			await worker.stop();
		}
	},
);

it.each(["changed", "reverted", "foreign", "detached", "opt-out", "edited", "both", "history"])(
	"checks completed suggestions against the launch checkout: %s",
	async (scenario) => {
		const { root, git, commit } = createWorkflowRepository(directory);
		commit("false");
		if (scenario === "reverted") commit("true");
		if (scenario === "detached") git("switch", "--detach", "-q");
		const repository = await gitIdentity(root, new AbortController().signal);
		if (!repository) throw new Error("Missing repository");
		const { worker, preflight, earlier } = await subscriptionPair(undefined, {
			directory: root,
			repository: scenario === "foreign" ? `${OTHER}-checkout` : repository,
			observation: ["both", "history"].includes(scenario) ? scenario : undefined,
		});
		const original = branchSnapshots.readLaunchHistory;
		const history = vi
			.spyOn(branchSnapshots, "readLaunchHistory")
			.mockImplementation(async (...args) => {
				const pin = await original(...args);
				if (scenario === "opt-out") toggleAdaptive();
				if (scenario === "edited")
					store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(earlier.id);
				return pin;
			});
		try {
			await vi.advanceTimersByTimeAsync(3000);
			expect(history).toHaveBeenCalledOnce();
			const pin = await history.mock.results[0].value;
			if (scenario === "foreign" || scenario === "detached") expect(pin).toBeNull();
			else expect(pin?.head).toBe(git("rev-parse", "HEAD"));
			const outcome = () =>
				store.db
					.prepare(
						"SELECT checkout_outcome FROM project_learning_comparisons WHERE result_json IS NOT NULL",
					)
					.pluck()
					.get();
			if (scenario === "edited") {
				expect(outcome() ?? null).toBeNull();
				return;
			}
			if (!pin || scenario === "opt-out") {
				expect(outcome()).toBeNull();
				return;
			}
			const result = JSON.parse(String(outcome()));
			expect(result.head).toBe(git("rev-parse", "HEAD"));
			expect(result.branch).toBe("main");
			const matched = ["changed", "both"].includes(scenario);
			if (matched) expect(result.proofId).toMatch(/^[a-f0-9]{64}$/);
			else expect(result.proofId).toBeNull();
			const list = () =>
				reviewLearning(store, { repositoryIdentity: repository, operation: { kind: "list" } });
			expect(list()).toHaveProperty("comparisons.proposals.0.checkout", {
				branch: "main",
				commit: result.head.slice(0, 12),
				matched,
			});
			store.db.prepare("UPDATE project_learning_comparisons SET checkout_outcome=?").run("{");
			expect(list()).toMatchObject({ comparisons: { proposals: [{ kind: "supersedes" }] } });
			expect(list()).not.toHaveProperty("comparisons.proposals.0.checkout");
			store.db.prepare("DELETE FROM learning_source_refs WHERE memory_id=?").run(earlier.id);
			expect(outcome()).toBeUndefined();
			expect(list()).not.toHaveProperty("comparisons");
		} finally {
			await worker.stop();
			history.mockRestore();
			preflight.mockRestore();
			vi.unstubAllEnvs();
		}
	},
);

it.each(["input_json", "result_json"])(
	"isolates a damaged comparison %s from other suggestions",
	async (field) => {
		const { worker, preflight } = await subscriptionPair();
		try {
			await vi.advanceTimersByTimeAsync(3000);
			memory({ text: "Check cobalt compiler flags on Windows." });
			await vi.advanceTimersByTimeAsync(3000);
			const list = () => {
				const page = reviewLearning(store, {
					repositoryIdentity: REPO,
					operation: { kind: "list" },
				});
				if (!page || !("comparisons" in page) || !page.comparisons)
					throw new Error("Missing suggestions");
				return page.comparisons.proposals;
			};
			const suggestions = list();
			expect(suggestions).toHaveLength(2);
			const [{ id, token }, other] = suggestions;
			store.db.prepare(`UPDATE project_learning_comparisons SET ${field}='{}' WHERE id=?`).run(id);
			expect(list()).toEqual([other]);
			expect(
				reviewLearning(store, {
					repositoryIdentity: REPO,
					operation: { kind: "rateComparison", id, token, rating: "accurate" },
				}),
			).toBeNull();
		} finally {
			await worker.stop();
			preflight.mockRestore();
			vi.unstubAllEnvs();
		}
	},
);

it.each(["off", "erasure", "provider", "revision"])(
	"shows only current automatic evidence until %s",
	async (reason) => {
		const { worker, preflight, earlier } = await subscriptionPair();
		const list = (repositoryIdentity: string) =>
			reviewLearning(store, { repositoryIdentity, operation: { kind: "list" } });
		try {
			expect(list(REPO)).not.toHaveProperty("comparisons");
			await vi.advanceTimersByTimeAsync(3000);
			const binding = beginLearningDelivery(store).preferences({ kind: "preferences" })?.adaptive
				.binding;
			expect(list(REPO)).toMatchObject({
				items: [],
				comparisons: {
					binding,
					proposals: [
						{
							kind: "qualifies",
							rationale: "Different platforms.",
							provider: "codex",
							requestedModel: "gpt-6-luna",
							newer: { body: "Check cobalt compiler flags on macOS." },
							earlier: { body: "Check cobalt compiler flags on Linux." },
						},
					],
				},
			});
			expect(list(OTHER)).not.toHaveProperty("comparisons");
			if (reason === "off") toggleAdaptive();
			if (reason === "provider") vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "api_http");
			if (reason === "revision")
				store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(earlier.id);
			if (reason === "erasure")
				store.db
					.prepare(`INSERT INTO learning_erasure_markers(token)
			SELECT source_token FROM learning_source_refs WHERE memory_id=?`)
					.run(earlier.id);
			expect(list(REPO)).not.toHaveProperty("comparisons");
		} finally {
			await worker.stop();
			preflight.mockRestore();
			vi.unstubAllEnvs();
		}
	},
);

it.each([0, 1])(
	"keeps comparison feedback ordered, reversible and local with foreign_keys=%i",
	async (fk) => {
		const { worker, preflight, earlier } = await subscriptionPair();
		try {
			await vi.advanceTimersByTimeAsync(3000);
			await worker.stop();
			store.db.pragma(`foreign_keys=${fk}`);
			function current() {
				const page = reviewLearning(store, {
					repositoryIdentity: REPO,
					operation: { kind: "list" },
				});
				if (!page || !("comparisons" in page) || !page.comparisons)
					throw new Error("Missing proposal");
				return page.comparisons.proposals[0];
			}
			const first = current();
			expect(first.rating).toBeNull();
			function rate(
				token: string,
				rating: "accurate" | "inaccurate" | "unsure" | "undo",
				repositoryIdentity = REPO,
			) {
				return reviewLearning(store, {
					repositoryIdentity,
					operation: { kind: "rateComparison", id: first.id, token, rating },
				});
			}
			expect(rate(first.token, "accurate", OTHER)).toBeNull();
			expect(rate(first.token, "undo")).toBeNull();
			expect(rate(first.token, "accurate")).toMatchObject({ rating: "accurate" });
			expect(rate(first.token, "accurate")).toMatchObject({ rating: "accurate" });
			expect(rate(first.token, "inaccurate")).toBeNull();
			expect(current().rating).toBe("accurate");
			expect(rate(current().token, "unsure")).toMatchObject({ rating: "unsure" });
			expect(rate(current().token, "undo")).toMatchObject({ rating: null });
			expect(current().rating).toBeNull();
			expect(rate(first.token, "accurate")).toBeNull();
			const history = store.db
				.prepare("SELECT rating FROM project_learning_comparison_feedback ORDER BY version")
				.pluck();
			expect(history.all()).toEqual(["accurate", "unsure", "undo"]);
			const fresh = current();
			toggleAdaptive();
			expect(rate(fresh.token, "inaccurate")).toBeNull();
			expect(history.all()).toHaveLength(3);
			store.db.prepare("DELETE FROM learning_source_refs WHERE memory_id=?").run(earlier.id);
			expect(history.all()).toEqual([]);
		} finally {
			await worker.stop();
			preflight.mockRestore();
			vi.unstubAllEnvs();
		}
	},
);

it("compares only new local pairs after subscription recovery and persists the proposal once", async () => {
	const { worker, preflight, run, earlier, newer } = await subscriptionPair();
	try {
		preflight.mockRejectedValueOnce(new Error("offline"));
		await vi.advanceTimersByTimeAsync(3000);
		expect(preflight).toHaveBeenCalledOnce();
		expect(
			store.db.prepare("SELECT attempts FROM project_learning_comparisons").get(),
		).toBeUndefined();
		await vi.advanceTimersByTimeAsync(125000);
		expect(run).toHaveBeenCalledOnce();
		expect(preflight).toHaveBeenCalledTimes(2);
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				evidence: JSON.stringify({
					newer: {
						title: store.get(newer.id)?.title,
						body: "Check cobalt compiler flags on macOS.",
					},
					earlier: {
						title: store.get(earlier.id)?.title,
						body: "Check cobalt compiler flags on Linux.",
					},
				}),
			}),
		);
		const row = store.db
			.prepare<[], { input_json: string; result_json: string; attempts: number }>(
				"SELECT * FROM project_learning_comparisons",
			)
			.get();
		expect(row?.attempts).toBe(1);
		expect(JSON.parse(row?.input_json ?? "null")).toMatchObject({
			provider: "codex",
			requestedModel: "gpt-6-luna",
			from: { id: newer.id },
			to: { id: earlier.id },
		});
		expect(JSON.parse(row?.result_json ?? "null")).toMatchObject({
			proposal: { kind: "qualifies" },
			inputTokens: 10,
		});
	} finally {
		await worker.stop();
		preflight.mockRestore();
		vi.unstubAllEnvs();
	}
});

it("does not check subscriptions for a local-only opt-in even when pairs are ready", async () => {
	const preflight = vi
		.spyOn(subscriptions, "preflightComparison")
		.mockRejectedValue(new Error("unexpected subscription"));
	const worker = createProjectLearningMaintenance(store, { subscriptionComparisons: true });
	try {
		vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "codex_sidecar");
		await rankedPair();
		worker.start();
		await vi.advanceTimersByTimeAsync(3000);
		expect(preflight).not.toHaveBeenCalled();
	} finally {
		await worker.stop();
		preflight.mockRestore();
		vi.unstubAllEnvs();
	}
});

it("dispatches once when two workers preflight the same pair concurrently", async () => {
	const { worker, preflight, run } = await subscriptionPair();
	const peer = open();
	const second = createProjectLearningMaintenance(peer, { subscriptionComparisons: true });
	const pending = Promise.withResolvers<void>();
	try {
		preflight.mockImplementation(async () => {
			await pending.promise;
			return run;
		});
		second.start();
		await vi.advanceTimersByTimeAsync(3000);
		expect(preflight).toHaveBeenCalledTimes(2);
		pending.resolve();
		await vi.advanceTimersByTimeAsync(65000);
		expect(run).toHaveBeenCalledOnce();
		expect(preflight).toHaveBeenCalledTimes(2);
	} finally {
		pending.resolve();
		await worker.stop();
		await second.stop();
		peer.close();
		preflight.mockRestore();
		vi.unstubAllEnvs();
	}
});

it.each(["deadline", "identity"])(
	"distinguishes a comparison %s from provider unavailability",
	async (reason) => {
		const report = vi.fn();
		const { worker, preflight, run } = await subscriptionPair(report);
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		try {
			preflight.mockImplementationOnce(async () => {
				if (reason === "identity") throw new SemanticIdentityChangedError();
				deadline.abort();
				throw new Error("timed out");
			});
			await vi.advanceTimersByTimeAsync(3000);
			if (reason === "deadline") {
				expect(report).toHaveBeenCalledOnce();
				expect(preflight).toHaveBeenCalledOnce();
			} else {
				expect(report).not.toHaveBeenCalled();
				expect(run).toHaveBeenCalledOnce();
			}
		} finally {
			timeout.mockRestore();
			await worker.stop();
			preflight.mockRestore();
			vi.unstubAllEnvs();
		}
	},
);

it.each(["provider", "off", "access", "stop", "expiry", "late result", "running provider change"])(
	"withdraws ordinary comparison on %s",
	async (reason) => {
		const { worker, preflight, run, earlier } = await subscriptionPair();
		const pending = Promise.withResolvers<void>();
		try {
			const running = reason === "late result" || reason === "running provider change";
			preflight.mockImplementation(async () => {
				if (!running) await pending.promise;
				return async () => {
					const reply = run();
					await pending.promise;
					return reply;
				};
			});
			await vi.advanceTimersByTimeAsync(3000);
			expect(preflight).toHaveBeenCalledOnce();
			if (reason === "provider") vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
			if (reason === "running provider change") {
				vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
				await vi.advanceTimersByTimeAsync(1000);
				expect(preflight.mock.calls[0][1].aborted).toBe(true);
			}
			if (reason === "off" || reason === "late result") toggleAdaptive();
			if (reason === "access")
				store.db.prepare("UPDATE memory_items SET active=0 WHERE id=?").run(earlier.id);
			if (reason === "expiry") vi.setSystemTime(Date.now() + 61000);
			const stopped = reason === "stop" ? worker.stop() : undefined;
			pending.resolve();
			await stopped;
			await vi.advanceTimersByTimeAsync(0);
			expect(run).toHaveBeenCalledTimes(running ? 1 : 0);
			expect(
				store.db
					.prepare(
						"SELECT result_json FROM project_learning_comparisons WHERE result_json IS NOT NULL",
					)
					.get(),
			).toBeUndefined();
		} finally {
			pending.resolve();
			await worker.stop();
			preflight.mockRestore();
			vi.unstubAllEnvs();
		}
	},
);

async function rankedPair() {
	vi.useFakeTimers();
	toggleAdaptive();
	const earlier = memory({ text: "Check cobalt compiler flags on Linux." });
	await vi.advanceTimersByTimeAsync(1000);
	const newer = memory({ text: "Check cobalt compiler flags on macOS." });
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(2000);
	} finally {
		await worker.stop();
	}
	const request = { repository: REPO, preferenceVersion: 1, memoryId: newer.id };
	expect(localCandidates()).toContainEqual({ memory_id: newer.id, earlier_id: earlier.id });
	return { earlier, newer, request };
}

it.each(["earlier", "newer"] as const)(
	"rejects an erased %s source before using a local match",
	async (side) => {
		const pair = await rankedPair();
		const id = pair[side].id;
		beginLearningAccess(store, REPO).useShadowReads((read) => read.comparisonStamp(id));
		expect(
			store.db
				.prepare(`INSERT INTO learning_erasure_markers(token)
		SELECT source_token FROM learning_source_refs WHERE memory_id=?`)
				.run(id).changes,
		).toBe(1);
		expect(readLocalCandidate(store, pair.request)).toBeNull();
		const pending = store.db
			.prepare("SELECT ranked, earlier_id FROM local_learning_pending WHERE memory_id=?")
			.get(pair.newer.id);
		if (side === "newer") expect(pending).toBeUndefined();
		else expect(pending).toEqual({ ranked: 0, earlier_id: null });
	},
);

it("schedules another search rather than substituting a better match during a read", async () => {
	vi.useFakeTimers();
	toggleAdaptive();
	const weaker = memory({ text: "Check cobalt compiler flags on Linux." });
	const closer = memory({ text: "Check cobalt compiler flags on macOS." });
	await vi.advanceTimersByTimeAsync(1000);
	const newer = memory({ text: "Check cobalt compiler flags on macOS before release." });
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(3000);
	} finally {
		await worker.stop();
	}
	expect(localCandidates()).toContainEqual({ memory_id: newer.id, earlier_id: closer.id });
	// Simulate a stale ranking that predates admission of the closer source.
	store.db
		.prepare("UPDATE local_learning_pending SET earlier_id=? WHERE memory_id=?")
		.run(weaker.id, newer.id);
	expect(
		readLocalCandidate(store, { repository: REPO, preferenceVersion: 1, memoryId: newer.id }),
	).toBeNull();
	expect(
		store.db
			.prepare("SELECT ranked, earlier_id FROM local_learning_pending WHERE memory_id=?")
			.get(newer.id),
	).toEqual({ ranked: 0, earlier_id: null });
});

const comparisonRoute = {
	provider: "fixture",
	requestedModel: "fixture-model",
	policyVersion: "fixture-v1",
};

it("reserves a discovered pair once across workers and skips a completed comparison on restart", async () => {
	const { earlier, newer } = await rankedPair();
	const other = open();
	const onReserved = vi.fn();
	const onLocalWork = vi.fn();
	const runtime = {
		localComparison: { ...comparisonRoute, ready: () => true, onReserved },
		onLocalWork,
	};
	const first = createProjectLearningMaintenance(store, runtime);
	const second = createProjectLearningMaintenance(other, runtime);
	const restarted = createProjectLearningMaintenance(store, runtime);
	try {
		first.start();
		second.start();
		await vi.advanceTimersByTimeAsync(2000);
		expect(onLocalWork).toHaveBeenCalledWith(expect.objectContaining({ earlier: null }));
		expect(onReserved).toHaveBeenCalledTimes(1);
		const [work, lease] = onReserved.mock.calls[0];
		expect(work).toMatchObject({
			repository: REPO,
			newer: { id: newer.id },
			earlier: { id: earlier.id },
		});
		const records = beginComparisonStore(store, REPO, new AbortController().signal);
		expect(records.start(lease, async () => "forbidden")).toBeNull();
		expect(
			records.complete(lease, {
				proposal: { kind: "abstain", confidence: null, rationale: "Fixture" },
				reportedModel: null,
				elapsedMs: 1,
				inputTokens: null,
				outputTokens: null,
				costUsdMicros: null,
			}),
		).toBe(true);
		expect(records.replay(lease.id)?.input).toMatchObject({
			...comparisonRoute,
			preferenceVersion: 1,
		});
		await first.stop();
		await second.stop();
		restarted.start();
		await vi.advanceTimersByTimeAsync(2000);
		expect(onReserved).toHaveBeenCalledTimes(1);
	} finally {
		await first.stop();
		await second.stop();
		await restarted.stop();
		other.close();
	}
});

it.each(["cancel", "retire", "recover"])(
	"waits for a ready comparison consumer before %s",
	async (action) => {
		const { earlier } = await rankedPair();
		const controller = new AbortController();
		const onReserved = vi.fn();
		let ready = false;
		const worker = createProjectLearningMaintenance(store, {
			signal: controller.signal,
			localComparison: { ...comparisonRoute, ready: () => ready, onReserved },
		});
		try {
			worker.start();
			await vi.advanceTimersByTimeAsync(3000);
			const count = () =>
				store.db.prepare("SELECT COUNT(*) FROM project_learning_comparisons").pluck().get();
			expect(count()).toBe(0);
			if (action === "cancel") controller.abort();
			if (action === "retire")
				store.db.transaction(() =>
					recordForeignMemoryRevision(store.db, earlier.memoryImportKey, "import"),
				)();
			ready = true;
			await vi.advanceTimersByTimeAsync(3000);
			const expected = action === "recover" ? 1 : 0;
			expect(count()).toBe(expected);
			expect(onReserved).toHaveBeenCalledTimes(expected);
		} finally {
			await worker.stop();
		}
	},
);

it("recovers an abandoned comparison on a running peer and stops after three attempts", async () => {
	await rankedPair();
	const peer = open();
	const onReserved = vi.fn();
	const route = { ...comparisonRoute, ready: () => true };
	const first = createProjectLearningMaintenance(store, {
		localComparison: { ...route, onReserved },
	});
	const recovered = vi.fn();
	const second = createProjectLearningMaintenance(peer, {
		localComparison: { ...route, onReserved: recovered },
	});
	try {
		first.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(onReserved).toHaveBeenCalledTimes(1);
		second.start();
		await vi.advanceTimersByTimeAsync(0);
		await first.stop();
		await vi.advanceTimersByTimeAsync(59000);
		expect(recovered).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1000);
		expect(recovered).toHaveBeenCalledTimes(1);
		const original = onReserved.mock.calls[0][1];
		const successor = recovered.mock.calls[0][1];
		expect(successor.id).toBe(original.id);
		expect(successor.lease).not.toBe(original.lease);
		await vi.advanceTimersByTimeAsync(125000);
		expect(recovered).toHaveBeenCalledTimes(2);
	} finally {
		await first.stop();
		await second.stop();
		peer.close();
	}
});

it("alternates expired comparisons with fresh rankings when both are ready", async () => {
	const { newer } = await rankedPair();
	const seen: number[] = [];
	const worker = createProjectLearningMaintenance(store, {
		localComparison: {
			...comparisonRoute,
			ready: () => true,
			onReserved: (work) => {
				seen.push(work.newer.id);
			},
		},
	});
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		const second = memory({ text: "Check cobalt compiler flags on Windows." });
		await vi.advanceTimersByTimeAsync(58000);
		expect(seen).toEqual([newer.id, second.id]);
		const third = memory({ text: "Check cobalt compiler flags on FreeBSD." });
		const fourth = memory({ text: "Check cobalt compiler flags on NetBSD." });
		const fifth = memory({ text: "Check cobalt compiler flags on OpenBSD." });
		await vi.advanceTimersByTimeAsync(6000);
		expect(seen.slice(2)).toEqual([newer.id, third.id, second.id, fourth.id, fifth.id]);
	} finally {
		await worker.stop();
	}
});

it.each(["erasure", "opt-out"])("rechecks an abandoned pair after %s", async (action) => {
	const { earlier } = await rankedPair();
	const onReserved = vi.fn();
	const worker = createProjectLearningMaintenance(store, {
		localComparison: { ...comparisonRoute, ready: () => true, onReserved },
	});
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(onReserved).toHaveBeenCalledTimes(1);
		if (action === "opt-out") toggleAdaptive();
		else
			store.db
				.prepare(`INSERT INTO learning_erasure_markers(token)
			SELECT source_token FROM learning_source_refs WHERE memory_id=?`)
				.run(earlier.id);
		await vi.advanceTimersByTimeAsync(65000);
		expect(onReserved).toHaveBeenCalledTimes(1);
	} finally {
		await worker.stop();
	}
});

it("continues standalone work while the comparison consumer is unavailable", async () => {
	const { newer } = await rankedPair();
	const later = memory({ text: "Separate topic.", repository: OTHER });
	const previous = createProjectLearningMaintenance(store);
	previous.start();
	await vi.advanceTimersByTimeAsync(2000);
	await previous.stop();
	const onLocalWork = vi.fn();
	const onReserved = vi.fn();
	let ready = false;
	const worker = createProjectLearningMaintenance(store, {
		onLocalWork,
		localComparison: { ...comparisonRoute, ready: () => ready, onReserved },
	});
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(4000);
		expect(onLocalWork.mock.calls.map(([work]) => work.newer.id)).toContain(later.id);
		expect(onReserved).not.toHaveBeenCalled();
		ready = true;
		await vi.advanceTimersByTimeAsync(2000);
		expect(onReserved.mock.calls[0][0].newer.id).toBe(newer.id);
	} finally {
		await worker.stop();
	}
});

it("offers fresh work during restart replay and resumes the backlog", async () => {
	vi.useFakeTimers();
	toggleAdaptive();
	const backlog = Array.from({ length: 6 }, (_, i) => memory({ text: `Prior item ${i}.` }));
	const previous = createProjectLearningMaintenance(store);
	previous.start();
	await vi.advanceTimersByTimeAsync(6000);
	await previous.stop();
	const seen: number[] = [];
	const worker = createProjectLearningMaintenance(store, {
		onLocalWork: (work) => {
			seen.push(work.newer.id);
		},
	});
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		const fresh = memory({ text: "New since restart." });
		await vi.advanceTimersByTimeAsync(2000);
		expect(seen).toEqual([backlog[0].id, backlog[1].id, fresh.id]);
		await vi.advanceTimersByTimeAsync(5000);
		expect(seen.slice(3)).toEqual(backlog.slice(2).map((row) => row.id));
	} finally {
		await worker.stop();
	}
});

it("reports a failed offer without blocking the next ranking", async () => {
	const { newer } = await rankedPair();
	const onError = vi.fn();
	const onLocalWork = vi.fn().mockImplementationOnce(() => {
		throw new Error("Consumer unavailable");
	});
	const worker = createProjectLearningMaintenance(store, { onLocalWork, onError });
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(2000);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onLocalWork).toHaveBeenCalledTimes(2);
		expect(onLocalWork.mock.calls[1][0].newer.id).toBe(newer.id);
	} finally {
		await worker.stop();
	}
});

it("selects standalone and paired work once per ranking, including edits behind the cursor", async () => {
	const { earlier, newer } = await rankedPair();
	const onLocalWork = vi.fn();
	const worker = createProjectLearningMaintenance(store, { onLocalWork });
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(4000);
		const first = { id: earlier.id, rev: earlier.memoryRev };
		const second = { id: newer.id, rev: newer.memoryRev };
		expect(onLocalWork.mock.calls.map(([work]) => work)).toEqual([
			{ repository: REPO, preferenceVersion: 1, newer: first, earlier: null },
			{ repository: REPO, preferenceVersion: 1, newer: second, earlier: first },
		]);
		store.db
			.prepare("UPDATE memory_items SET rev=rev+1,updated_at=? WHERE id=?")
			.run(new Date().toISOString(), earlier.id);
		await vi.advanceTimersByTimeAsync(5000);
		expect(onLocalWork).toHaveBeenCalledTimes(4);
		expect(onLocalWork).toHaveBeenLastCalledWith({
			repository: REPO,
			preferenceVersion: 1,
			newer: { id: first.id, rev: first.rev + 1 },
			earlier: null,
		});
	} finally {
		await worker.stop();
	}
});

it("retries a busy selection, skips a stale pair and stops on opt-out", async () => {
	const { earlier, newer } = await rankedPair();
	const maintenance = open();
	maintenance.db.pragma("busy_timeout=0");
	const onLocalWork = vi.fn();
	const onError = vi.fn();
	const worker = createProjectLearningMaintenance(maintenance, { onLocalWork, onError });
	try {
		store.db.exec("BEGIN IMMEDIATE");
		worker.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect(onLocalWork).not.toHaveBeenCalled();
		store.db.exec("COMMIT");
		await vi.advanceTimersByTimeAsync(1000);
		expect(onLocalWork.mock.calls[0]?.[0].newer.id).toBe(earlier.id);
		store.db.transaction(() =>
			recordForeignMemoryRevision(store.db, earlier.memoryImportKey, "import"),
		)();
		await vi.advanceTimersByTimeAsync(1000);
		expect(onLocalWork).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(onLocalWork.mock.calls[1]?.[0]).toMatchObject({
			newer: { id: newer.id },
			earlier: null,
		});
		memory({ text: "Do not select after opt-out." });
		await vi.advanceTimersByTimeAsync(1000);
		toggleAdaptive();
		await vi.advanceTimersByTimeAsync(3000);
		expect(onLocalWork).toHaveBeenCalledTimes(2);
		expect(onError).not.toHaveBeenCalled();
	} finally {
		if (store.db.inTransaction) store.db.exec("ROLLBACK");
		await worker.stop();
		maintenance.close();
	}
});

it("requires the current repository, preference and visible sources to reuse a match", async () => {
	const { earlier, newer, request } = await rankedPair();
	expect(readLocalCandidate(store, { ...request, repository: OTHER })).toBeNull();
	expect(readLocalCandidate(store, { ...request, preferenceVersion: 2 })).toBeNull();
	expect(readLocalCandidate(store, request)).toEqual({
		newer: { id: newer.id, rev: newer.memoryRev },
		earlier: { id: earlier.id, rev: earlier.memoryRev },
	});
	store.db
		.prepare("UPDATE memory_items SET visibility='shared',scope_id='other' WHERE id=?")
		.run(earlier.id);
	expect(readLocalCandidate(store, request)).toBeNull();
	toggleAdaptive();
	expect(readLocalCandidate(store, request)).toBeNull();
});

it("does not reset later rankings for edits made after those observations", async () => {
	const { earlier, newer } = await rankedPair();
	store.db
		.prepare("UPDATE memory_items SET rev=rev+1,updated_at=? WHERE id=?")
		.run(new Date().toISOString(), earlier.id);
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(localCandidates()).toContainEqual({ memory_id: newer.id, earlier_id: null });
	} finally {
		await worker.stop();
	}
});

it("reports paused discovery across connections until the current identity opts in again", () => {
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(`INSERT OR REPLACE INTO local_identity_generation
		(id,actor_id,generation,updated_at) VALUES (1,?,1,?)`)
		.run(store.actorId, CLOCK);
	toggleAdaptive();
	const worker = open();
	const read = () => beginLearningDelivery(worker).preferences({ kind: "preferences" })?.adaptive;
	try {
		expect(read()).toEqual({ enabled: true, binding: expect.any(String) });
		store.db.exec("UPDATE local_identity_generation SET generation=2 WHERE id=1");
		expect(read()).toMatchObject({ enabled: true, discoveryPaused: true });
		toggleAdaptive();
		toggleAdaptive();
		expect(read()).toEqual({ enabled: true, binding: expect.any(String) });
	} finally {
		worker.close();
	}
});

it("resumes local discovery from the opt-in boundary and stops on an identity change", async () => {
	vi.useFakeTimers();
	ensureLocalIdentitySwitchSchema(store.db);
	store.db
		.prepare(`INSERT OR REPLACE INTO local_identity_generation
			(id,actor_id,generation,updated_at) VALUES (1,?,1,?)`)
		.run(store.actorId, CLOCK);
	memory({ text: "Before opt-in at the same timestamp." });
	toggleAdaptive();
	memory({ actor: "other-actor", text: "Other actor." });
	const first = memory({ text: "After opt-in, before worker startup." });
	store.close();
	store = open();
	const pending = () =>
		store.db.prepare("SELECT memory_id FROM local_learning_pending").pluck().all();
	const onError = vi.fn();
	const worker = createProjectLearningMaintenance(store, { onError });
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(pending()).toEqual([first.id]);
		store.db.prepare("DELETE FROM memory_items WHERE id=?").run(first.id);
		expect(pending()).toEqual([]);
		const next = memory({ text: "After the deletion." });
		expect(next.id).toBe(first.id + 1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(pending()).toEqual([next.id]);
		store.db.exec("UPDATE local_identity_generation SET generation=3 WHERE id=1");
		memory({ text: "New identity generation." });
		await vi.advanceTimersByTimeAsync(1000);
		expect(pending()).toEqual([next.id]);
		expect(localCandidates()).toEqual([]);
		expect(onError).not.toHaveBeenCalled();
	} finally {
		await worker.stop();
	}
});

it("leaves the Viewer writer lock alone when caught up and sweeps late confirmations", async () => {
	vi.useFakeTimers();
	const maintenance = open();
	const onError = vi.fn();
	const worker = createProjectLearningMaintenance(maintenance, { onError });
	try {
		maintenance.db.pragma("busy_timeout=0");
		toggleAdaptive();
		const older = input();
		confirm(input());
		confirmOther();
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(proposals()).toHaveLength(2);
		store.db.exec("BEGIN IMMEDIATE");
		await vi.advanceTimersByTimeAsync(2000);
		store.db.exec("COMMIT");
		expect(onError).not.toHaveBeenCalled();
		expect(localCandidates()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(localCandidates()).toContainEqual({ memory_id: older.memoryId, earlier_id: null });
		confirm(older);
		confirm(input());
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(57000);
		expect(proposals()).toHaveLength(4);
		expect(onError).not.toHaveBeenCalled();
	} finally {
		if (store.db.inTransaction) store.db.exec("ROLLBACK");
		await worker.stop();
		maintenance.close();
	}
});

it("backs off failed registrations independently and resets the delay after recovery", async () => {
	vi.useFakeTimers();
	const maintenance = open();
	const onError = vi.fn();
	const worker = createProjectLearningMaintenance(maintenance, { onError });
	try {
		toggleAdaptive();
		confirm(input());
		let failing = true;
		maintenance.db.function("failing", () => Number(failing));
		maintenance.db.exec(`CREATE TEMP TRIGGER interrupt_review BEFORE INSERT ON project_learning_review_proposals
			WHEN failing() AND NEW.owner_stamp = (SELECT owner_stamp FROM project_learning_confirmations ORDER BY rowid LIMIT 1)
			BEGIN SELECT RAISE(ABORT, 'registration failed'); END`);
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		confirm(input());
		confirmOther();
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(12000);
		expect(onError).toHaveBeenCalledTimes(3);
		failing = false;
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(3);
		failing = true;
		confirm(input());
		await vi.advanceTimersByTimeAsync(1000);
		expect(onError).toHaveBeenCalledTimes(4);
		failing = false;
		await vi.advanceTimersByTimeAsync(2000);
		expect(proposals()).toHaveLength(4);
	} finally {
		await worker.stop();
		maintenance.close();
	}
});

it("keeps unvisited projects in backoff when a transaction interrupts the pass", async () => {
	vi.useFakeTimers();
	const onError = vi.fn();
	let interrupt = false;
	const worker = createProjectLearningMaintenance(store, {
		onError,
		clock: {
			now() {
				// A transaction starts while checking the first project's retry time.
				if (interrupt) {
					interrupt = false;
					store.db.exec("BEGIN");
				}
				return Date.now();
			},
			schedule(delay, job) {
				const timer = setTimeout(job, delay);
				return () => clearTimeout(timer);
			},
		},
	});
	try {
		toggleAdaptive();
		confirm(input());
		confirmOther();
		store.db.exec(`CREATE TEMP TRIGGER interrupt_review BEFORE INSERT ON project_learning_review_proposals
			BEGIN SELECT RAISE(ABORT, 'registration failed'); END`);
		worker.start();
		await vi.advanceTimersByTimeAsync(2000);
		expect(onError).toHaveBeenCalledTimes(4);
		interrupt = true;
		await vi.advanceTimersByTimeAsync(1000);
		store.db.exec("COMMIT");
		store.db.exec("DROP TRIGGER temp.interrupt_review");
		await vi.advanceTimersByTimeAsync(2999);
		expect(proposals()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(proposals()).toHaveLength(2);
	} finally {
		if (store.db.inTransaction) store.db.exec("ROLLBACK");
		await worker.stop();
	}
});

it("honors Viewer opt-out during backoff and starts fresh on re-enable", async () => {
	vi.useFakeTimers();
	const maintenance = open();
	const onError = vi.fn();
	const worker = createProjectLearningMaintenance(maintenance, { onError });
	try {
		toggleAdaptive();
		confirm(input());
		maintenance.db.exec(`CREATE TEMP TRIGGER interrupt_review BEFORE INSERT ON project_learning_review_dependencies
			BEGIN SELECT RAISE(IGNORE); END`);
		worker.start();
		await vi.advanceTimersByTimeAsync(2000);
		expect(onError).toHaveBeenCalledTimes(2);
		toggleAdaptive();
		maintenance.db.exec("DROP TRIGGER temp.interrupt_review");
		confirmOther();
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(0);
		toggleAdaptive();
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(2);
		expect(onError).toHaveBeenCalledTimes(2);
	} finally {
		await worker.stop();
		maintenance.close();
	}
});

it("resumes global preparation with a fresh owner after a generation change", async () => {
	vi.useFakeTimers();
	ensureLocalIdentitySwitchSchema(store.db);
	const change =
		store.db.prepare(`INSERT INTO local_identity_generation(id,actor_id,generation,updated_at)
		VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,generation=excluded.generation`);
	change.run(store.actorId, 1, CLOCK);
	toggleAdaptive();
	confirm(input());
	const worker = createProjectLearningMaintenance(store);
	try {
		worker.start();
		change.run("other-actor", 2, CLOCK);
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toEqual([]);
		change.run(store.actorId, 3, CLOCK);
		confirm(input());
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(1);
	} finally {
		await worker.stop();
	}
});

it("retires an in-flight pass after off/on and retries under the new preference version", async () => {
	vi.useFakeTimers();
	toggleAdaptive();
	confirm(input());
	const onError = vi.fn();
	const worker = createProjectLearningMaintenance(store, { onError });
	const create = confirmations.learningConfirmationAdapter;
	const factory = vi
		.spyOn(confirmations, "learningConfirmationAdapter")
		.mockImplementationOnce((...args) => {
			const adapter = create(...args);
			const links = adapter.worker.trustedLinks;
			adapter.worker.trustedLinks = (revision) => {
				const result = links(revision);
				toggleAdaptive();
				toggleAdaptive();
				return result;
			};
			return adapter;
		});
	try {
		worker.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(factory).toHaveBeenCalledOnce();
		expect(proposals()).toEqual([]);
		expect(onError).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1000);
		expect(proposals()).toHaveLength(1);
	} finally {
		factory.mockRestore();
		await worker.stop();
	}
});

function correction(): PassageCorrection {
	const item = memory({ text: PREFIX + EXCERPT });
	return {
		memoryId: item.id,
		memoryRev: item.memoryRev,
		remove: PREFIX.trim(),
		retain: EXCERPT,
		action: "suppress",
		conditions: { taskKey: "configure", tool: "validation", toolVersion: "2" },
	};
}

function corrected(request: PassageCorrection, repository = REPO) {
	return beginLearningAccess(store, repository).useShadowReads((read) =>
		read.correctedBody(request.memoryId, request.conditions),
	);
}

const corrections = () => store.db.prepare("SELECT * FROM project_learning_corrections").all();

it("binds equal-offset previews and undo to the selected end across reopens", () => {
	const opening = correction();
	const trailing: PassageCorrection = {
		...opening,
		position: "trailing",
		retain: opening.remove,
		remove: opening.retain,
	};
	const access = beginLearningAccess(store, REPO);
	const { token } = access.previewPassageCorrection(trailing);
	expect(() => access.confirmPassageCorrection(opening, token)).toThrow();
	access.confirmPassageCorrection(trailing, token);
	store.close();
	store = open();
	expect(corrected(trailing)).toBe(trailing.retain);
	expect(
		corrected({ ...trailing, conditions: { ...trailing.conditions, toolVersion: "1" } }),
	).toBeNull();
	const current = beginLearningAccess(store, REPO);
	expect(() => current.previewPassageCorrection({ ...opening, action: "undo" })).toThrow();
	const undo = { ...trailing, action: "undo" as const };
	current.confirmPassageCorrection(undo, current.previewPassageCorrection(undo).token);
	expect(() => current.confirmPassageCorrection(trailing, token)).toThrow();
	expect(corrected(trailing)).toBeNull();
	current.confirmPassageCorrection(opening, current.previewPassageCorrection(opening).token);
	expect(corrected(opening)).toBe(opening.retain);
});

it("invalidates a trailing decision and its preview after editing and restoring the source", () => {
	const original = correction();
	const change: PassageCorrection = {
		...original,
		position: "trailing",
		retain: original.remove,
		remove: original.retain,
	};
	const access = beginLearningAccess(store, REPO);
	const { token } = access.previewPassageCorrection(change);
	access.confirmPassageCorrection(change, token);
	expect(corrected(change)).toBe(change.retain);
	expect(
		access.useShadowReads((read) =>
			read.correctedBody(change.memoryId, change.conditions, "opening"),
		),
	).toBeNull();
	const edit = store.db.prepare("UPDATE memory_items SET body_text=? WHERE id=?");
	edit.run("Changed", change.memoryId);
	edit.run(PREFIX + EXCERPT, change.memoryId);
	expect(corrected(change)).toBeNull();
	expect(() => access.confirmPassageCorrection(change, token)).toThrow();
});

it("binds suppression to the previewed split, source and exact checkout scope", () => {
	const change = correction();
	const access = beginLearningAccess(store, REPO);
	const preview = access.previewPassageCorrection(change);
	expect(corrected(change)).toBeNull();
	const split = { ...change, remove: "Unconfirmed", retain: `prefix. ${EXCERPT}` };
	expect(() => access.confirmPassageCorrection(split, preview.token)).toThrow();
	expect(() =>
		access.confirmPassageCorrection({ ...change, memoryRev: change.memoryRev + 1 }, preview.token),
	).toThrow();
	const ordinaryPreview = previewLearningConfirmation(store, {
		...input({ id: change.memoryId, memoryRev: change.memoryRev }),
		kind: "correction",
	});
	expect(() => access.confirmPassageCorrection(change, ordinaryPreview)).toThrow();
	expect(corrections()).toEqual([]);
	access.confirmPassageCorrection(change, preview.token);
	expect(corrected(change)).toBe(EXCERPT);
	expect(corrected(change, OTHER)).toBeNull();
	for (const mismatch of [
		{ toolVersion: null },
		{ toolVersion: "1" },
		{ taskKey: "other" },
		{ tool: "other" },
		{ branch: "release" },
		{ environment: "ci" },
	]) {
		expect(corrected({ ...change, conditions: { ...change.conditions, ...mismatch } })).toBeNull();
	}
	expect(receipts()).toEqual([]);
	expect(JSON.stringify(corrections())).not.toContain(EXCERPT);
	expect(store.get(change.memoryId)?.body_text).toBe(PREFIX + EXCERPT);
	store.db.exec("UPDATE project_learning_corrections SET retain_start=2");
	expect(() => corrected(change)).toThrow("learning_correction_unavailable");
});

it.each([
	["facts", '["new fact"]'],
	["kind", "discovery"],
	["confidence", 0.2],
	["created_at", "2026-05-01T00:00:00.000Z"],
	["metadata_json", '{"changed":true}'],
] as const)(
	"restoring %s without a revision bump cannot revive a preview or correction",
	(field, value) => {
		const change = correction();
		const access = beginLearningAccess(store, REPO);
		const raw = new Database(path);
		try {
			raw.pragma("recursive_triggers = OFF");
			const original = raw
				.prepare(`SELECT ${field} FROM memory_items WHERE id=?`)
				.pluck()
				.get(change.memoryId);
			const update = raw.prepare(`UPDATE memory_items SET ${field}=? WHERE id=?`);
			const restore = () => {
				update.run(value, change.memoryId);
				update.run(original, change.memoryId);
			};
			const stale = access.previewPassageCorrection(change);
			restore();
			expect(() => access.confirmPassageCorrection(change, stale.token)).toThrow(
				"learning_sources_unavailable",
			);
			access.confirmPassageCorrection(change, access.previewPassageCorrection(change).token);
			expect(corrected(change)).toBe(EXCERPT);
			restore();
			expect(corrected(change)).toBeNull();
			expect(corrections()).toEqual([]);
		} finally {
			raw.close();
		}
	},
);

it.each(["legacy", "converted"])(
	"erases scoped corrections on source edits and deletes in %s storage",
	(shape) => {
		const change = correction();
		const access = beginLearningAccess(store, REPO);
		const { token } = access.previewPassageCorrection(change);
		access.confirmPassageCorrection(change, token);
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(path, PREPARATION, []);
			store = open();
			expect(corrections()).toEqual([]);
			expect(corrected(change)).toBeNull();
			const converted = beginLearningAccess(store, REPO);
			expect(() => converted.confirmPassageCorrection(change, token)).toThrow();
			converted.confirmPassageCorrection(change, converted.previewPassageCorrection(change).token);
		}
		expect(corrected(change)).toBe(EXCERPT);
		const edit = store.db.prepare("UPDATE memory_items SET body_text=? WHERE id=?");
		edit.run("Changed", change.memoryId);
		edit.run(PREFIX + EXCERPT, change.memoryId);
		expect(corrections()).toEqual([]);
		expect(corrected(change)).toBeNull();
		const current = beginLearningAccess(store, REPO);
		expect(() => current.confirmPassageCorrection(change, token)).toThrow();
		current.confirmPassageCorrection(change, current.previewPassageCorrection(change).token);
		const erase = store.db.prepare("DELETE FROM memory_items WHERE id=?");
		store.db.exec("BEGIN IMMEDIATE");
		erase.run(change.memoryId);
		expect(corrections()).toEqual([]);
		store.db.exec("ROLLBACK");
		expect(corrected(change)).toBe(EXCERPT);
		erase.run(change.memoryId);
		expect(corrections()).toEqual([]);
	},
);

it("does not apply a correction after the same actor returns in a new generation", () => {
	ensureLocalIdentitySwitchSchema(store.db);
	const generation = store.db.prepare(`INSERT INTO local_identity_generation
		(id,actor_id,generation,updated_at) VALUES(1,?,?,?)
		ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,generation=excluded.generation`);
	generation.run(store.actorId, 1, CLOCK);
	const change = correction();
	const access = beginLearningAccess(store, REPO);
	access.confirmPassageCorrection(change, access.previewPassageCorrection(change).token);
	expect(corrected(change)).toBe(EXCERPT);
	generation.run("another", 2, CLOCK);
	generation.run(store.actorId, 3, CLOCK);
	expect(corrected(change)).toBeNull();
});

it("stores no passage or raw request key and keeps exact retries on one event and root", () => {
	const item = memory();
	const request = input(item);
	const spoofed = {
		...request,
		owner: "other-owner",
		eventId: "caller-event",
		rootInteractionId: "caller-root",
	};
	const ids = confirm(spoofed);
	expect(ids.eventId).toMatch(/^confirmation:[a-f0-9]{64}$/);
	expect(ids.rootInteractionId).toMatch(/^[a-f0-9]{64}$/);
	expect(ids.eventId).not.toBe(ids.rootInteractionId);
	store.close();
	store = open();
	expect(confirm(request)).toEqual(ids);
	expect(receipts()).toHaveLength(1);
	expect(JSON.stringify(receipts())).not.toContain(EXCERPT);
	expect(JSON.stringify(receipts())).not.toContain(request.requestKey);
	expect(JSON.stringify(receipts())).not.toContain(spoofed.owner);
	expect(() => confirm({ ...request, kind: "correction" })).toThrow(
		"learning_confirmation_conflict",
	);
	expect(() => confirm({ ...request, requestKey: "different-request" })).toThrow(
		"learning_confirmation_conflict",
	);
});

it.each([
	[
		"wrong repository",
		(request: LearningConfirmationInput) => ({
			...request,
			repositoryIdentity: OTHER,
			applicability: { ...SCOPE, projectKey: OTHER },
		}),
	],
	[
		"stale revision",
		(request: LearningConfirmationInput) => ({ ...request, memoryRev: request.memoryRev + 1 }),
	],
	[
		"wrong excerpt",
		(request: LearningConfirmationInput) => ({
			...request,
			expectedExcerpt: EXCERPT.toLowerCase(),
		}),
	],
	[
		"wrong offsets",
		(request: LearningConfirmationInput) => ({
			...request,
			start: request.start + 1,
			end: request.end + 1,
		}),
	],
	[
		"wrong scope",
		(request: LearningConfirmationInput) => ({
			...request,
			applicability: { ...SCOPE, projectKey: OTHER },
		}),
	],
])("rejects a confirmation with %s", (_label, change) => {
	expect(() => confirm(change(input()))).toThrow();
	expect(receipts()).toEqual([]);
});

it("does not confer access for an unavailable source or infer a confirmation from a copy or approval", async () => {
	const confirmed = memory();
	const copy = memory({ origin: "explicit_approval" });
	const unavailable = memory({ repository: OTHER });
	const otherOwner = memory({ actor: "different-actor" });
	expect(() => confirm(input(unavailable))).toThrow("learning_sources_unavailable");
	expect(() => confirm(input(otherOwner))).toThrow("learning_sources_unavailable");
	confirm({ ...input(confirmed), kind: "correction" });
	const { worker } = adapter();
	expect(worker.trustedLinks(copy)).toEqual([]);
	const provider = vi.fn(() => "record" as const);
	expect(
		await runLearningShadowBatch(store, {
			enabled: true,
			repositoryIdentity: REPO,
			provider,
			...worker,
		}),
	).toMatchObject({ coverage: { recorded: 1, verified: 1 } });
	expect(provider).toHaveBeenCalledExactlyOnceWith(EXCERPT, expect.any(AbortSignal));
	expect(store.db.prepare("SELECT origin FROM learning_claim_revisions").pluck().all()).toEqual([
		"correction",
	]);
});

it("revisits an unknown revision on the next forward pass after confirmation", async () => {
	const request = input();
	const provider = vi.fn(() => "record" as const);
	const scan = () =>
		runLearningShadowBatch(store, {
			enabled: true,
			repositoryIdentity: REPO,
			provider,
			...adapter().worker,
		});
	expect((await scan()).coverage.unknown).toBe(1);
	expect(provider).not.toHaveBeenCalled();
	const token = preview(request);
	confirm(request, token);
	store.close();
	store = open();
	expect((await scan()).coverage.recorded).toBe(1);
	confirm(request, token);
	expect((await scan()).coverage.recorded).toBe(0);
	expect(provider).toHaveBeenCalledExactlyOnceWith(EXCERPT, expect.any(AbortSignal));
});

it("invalidates a receipt on same-revision edits even when the passage is restored", () => {
	const item = memory();
	const request = input(item);
	confirm(request);
	const update = store.db.prepare("UPDATE memory_items SET body_text = ? WHERE id = ?");
	update.run(`${PREFIX}${EXCERPT.toLowerCase()}${SUFFIX}`, item.id);
	expect(receipts()).toEqual([]);
	update.run(`${PREFIX}${EXCERPT}${SUFFIX}`, item.id);
	expect(adapter().worker.trustedLinks(item)).toEqual([]);
	expect(() => confirm(request)).toThrow("learning_sources_unavailable");
});

it.each(["source", "shared root", "shared event"] as const)(
	"purges the receipt and bars old requests on raw %s erasure",
	(change) => {
		const item = memory();
		const request = input(item);
		const ids = confirm(request);
		const alias = memory({ repository: OTHER });
		beginLearningAccess(store, OTHER).readSource(
			{ ...alias, field: "body_text", start: request.start, end: request.end },
			{
				eventId: change === "shared event" ? ids.eventId : "alias-event",
				rootInteractionId: change === "shared root" ? ids.rootInteractionId : "alias-root",
			},
		);
		const raw = new Database(path, { fileMustExist: true });
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.pragma("trusted_schema = OFF");
			raw
				.prepare("DELETE FROM memory_items WHERE id = ?")
				.run(change === "source" ? item.id : alias.id);
		} finally {
			raw.close();
		}
		expect(receipts()).toEqual([]);
		expect(adapter().worker.trustedLinks(item)).toEqual([]);
		expect(() => confirm(request)).toThrow("learning_sources_unavailable");
	},
);

it("purges a withdrawn receipt and its replay guard in the same transaction", () => {
	const item = memory();
	const request = input(item);
	const original = confirm(request);
	const changeScope = store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?");
	expect(() =>
		store.db.transaction(() => {
			changeScope.run("withdrawn", item.id);
			expect(receipts()).toEqual([]);
			throw new Error("rollback withdrawal");
		})(),
	).toThrow("rollback withdrawal");
	expect(receipts()).toHaveLength(1);
	expect(confirm(request)).toEqual(original);
	changeScope.run("withdrawn", item.id);
	expect(receipts()).toEqual([]);
	changeScope.run("local-default", item.id);
	expect(() => confirm(request)).toThrow("learning_sources_unavailable");
	expect(() => confirm({ ...request, requestKey: "same-withdrawn-revision" })).toThrow(
		"learning_sources_unavailable",
	);
});

it("rejects a delayed request after the original actor returns in a new generation", () => {
	const request = input();
	ensureLocalIdentitySwitchSchema(store.db);
	const switchIdentity = store.db.prepare(`INSERT INTO local_identity_generation
		(id, actor_id, generation, updated_at) VALUES (1, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET actor_id = excluded.actor_id, generation = excluded.generation`);
	switchIdentity.run(store.actorId, 1, CLOCK);
	const token = preview(request);
	switchIdentity.run("other-actor", 2, CLOCK);
	switchIdentity.run(store.actorId, 3, CLOCK);
	expect(() => confirm(request, token)).toThrow("learning_sources_unavailable");
	expect(confirm(request).eventId).toBeTruthy();
});

it.each(["kind", "scope_json"])(
	"withholds a receipt with a tampered %s from the worker",
	async (column) => {
		confirm(input());
		const value = column === "kind" ? "correction" : JSON.stringify({ ...SCOPE, taskKey: null });
		store.db.prepare(`UPDATE project_learning_confirmations SET ${column} = ?`).run(value);
		const provider = vi.fn(() => "record" as const);
		await runConfirmation(provider);
		expect(provider).not.toHaveBeenCalled();
	},
);

const EXPIRY = "2026-06-01T00:00:01.000Z";

function pilotOptions(events: Set<string>, cli: subscriptions.Subscription["cli"] = "codex") {
	const controllers = new Map([...events].map((id) => [id, new AbortController()]));
	return {
		repositoryIdentity: REPO,
		standingEvents: new Map([...controllers].map(([id, controller]) => [id, controller.signal])),
		withdraw: (id: string) => controllers.get(id)?.abort(),
		subscription: { cli, emptyDirectory: join(directory, "unused") },
	};
}

function privatePilot() {
	store.close();
	store = openLearningPilotStore();
}

it.each(["disk", "ordinary memory"])("rejects a subscription pilot on %s", (kind) => {
	if (kind === "ordinary memory") {
		store.close();
		store = new MemoryStore(":memory:", { keysDir: join(directory, "keys") });
	}
	toggleAdaptive();
	const { eventId } = confirm(input());
	expect(createSubscriptionLearningPilot(store, pilotOptions(new Set([eventId])))).toBeUndefined();
});

it.each(["claude", "codex"] as const)(
	"preflights %s afresh for each selected pilot event and creates only shadow proposals",
	async (cli) => {
		privatePilot();
		const ignored = confirm(input());
		const a = confirm(input());
		const b = confirm(input());
		const options = pilotOptions(new Set([a.eventId, b.eventId]), cli);
		expect(createSubscriptionLearningPilot(store, options)).toBeUndefined();
		toggleAdaptive();
		expect(createSubscriptionLearningPilot(store, pilotOptions(new Set()))).toBeUndefined();
		expect(
			store.db.transaction(() => createSubscriptionLearningPilot(store, options))(),
		).toBeUndefined();
		const first = vi.fn(async () => exactLesson);
		const second = vi.fn(async () => exactLesson);
		const preflight = vi
			.spyOn(subscriptions, "preflightExtraction")
			.mockResolvedValueOnce(first)
			.mockResolvedValue(second);
		const runner = createSubscriptionLearningPilot(store, options);
		try {
			options.standingEvents.set(ignored.eventId, new AbortController().signal);
			await runner?.tick();
			expect(preflight).not.toHaveBeenCalled();
			expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
			expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
			await runner?.tick();
			expect(preflight).toHaveBeenCalledTimes(2);
			expect(preflight).toHaveBeenCalledWith(options.subscription, expect.any(AbortSignal));
			for (const extract of [first, second]) {
				expect(extract).toHaveBeenCalledOnce();
				expect(extract).toHaveBeenCalledWith(
					expect.objectContaining({
						observation: JSON.stringify({ text: EXCERPT }),
						reasoningEffort: "high",
					}),
				);
			}
			expect(
				store.db.prepare("SELECT channel FROM project_learning_review_proposals").pluck().all(),
			).toEqual(["shadow", "shadow"]);
		} finally {
			await runner?.stop();
			preflight.mockRestore();
		}
	},
);

it("rejects a padded pilot repository", async () => {
	privatePilot();
	toggleAdaptive();
	const { eventId } = confirm(input());
	const options = pilotOptions(new Set([eventId]));
	const runner = createSubscriptionLearningPilot(store, {
		...options,
		repositoryIdentity: ` ${REPO}`,
	});
	await runner?.stop();
	expect(runner).toBeUndefined();
});

it.each(["expire", "erase", "withdraw"])(
	"continues after a completed pilot event changes: %s",
	async (reason) => {
		privatePilot();
		toggleAdaptive();
		const a = confirm(expiring());
		const b = confirm(input());
		const events = new Set([a.eventId, b.eventId]);
		const extract = vi.fn(async () => exactLesson);
		const preflight = vi.spyOn(subscriptions, "preflightExtraction").mockResolvedValue(extract);
		const options = pilotOptions(events);
		const runner = createSubscriptionLearningPilot(store, options);
		try {
			expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
			if (reason === "expire") expire();
			if (reason === "erase")
				store.db
					.prepare("DELETE FROM project_learning_confirmations WHERE event_id=?")
					.run(a.eventId);
			if (reason === "withdraw") options.withdraw(a.eventId);
			expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
			await runner?.tick();
			expect(extract).toHaveBeenCalledTimes(2);
		} finally {
			await runner?.stop();
			preflight.mockRestore();
		}
	},
);

it("does not accept a pilot regrant during inference and still processes the next event", async () => {
	privatePilot();
	toggleAdaptive();
	const a = confirm(input());
	const b = confirm(input());
	const events = new Set([a.eventId, b.eventId]);
	const options = pilotOptions(events);
	const extract = vi
		.fn(async () => exactLesson)
		.mockImplementationOnce(async () => {
			options.withdraw(a.eventId);
			options.standingEvents.set(a.eventId, new AbortController().signal);
			return exactLesson;
		});
	const preflight = vi.spyOn(subscriptions, "preflightExtraction").mockResolvedValue(extract);
	const runner = createSubscriptionLearningPilot(store, options);
	try {
		await runner?.tick();
		expect(proposals()).toEqual([]);
		expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
		expect(extract).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() + 61_000);
		await runner?.tick();
		await runner?.tick();
		expect(extract).toHaveBeenCalledTimes(2);
		await runner?.stop();
		const fresh = createSubscriptionLearningPilot(store, options);
		try {
			// Finish the old sweep, then revisit the withdrawn act under the fresh grant.
			await fresh?.tick();
			vi.setSystemTime(Date.now() + 61_000);
			await fresh?.tick();
			await fresh?.tick();
			expect(extract).toHaveBeenCalledTimes(3);
			expect(proposals()).toHaveLength(2);
		} finally {
			await fresh?.stop();
		}
	} finally {
		await runner?.stop();
		preflight.mockRestore();
	}
});

it("rolls back a pilot grant withdrawn during registration without blocking the next event", async () => {
	privatePilot();
	toggleAdaptive();
	const a = confirm(input());
	const b = confirm(input());
	const options = pilotOptions(new Set([a.eventId, b.eventId]));
	store.db.function("withdraw_first", () => {
		options.withdraw(a.eventId);
		return 1;
	});
	store.db.exec(`CREATE TEMP TRIGGER withdraw_during_save AFTER INSERT ON project_learning_review_proposals
		BEGIN SELECT withdraw_first(); END`);
	const extract = vi.fn(async () => exactLesson);
	const preflight = vi.spyOn(subscriptions, "preflightExtraction").mockResolvedValue(extract);
	const runner = createSubscriptionLearningPilot(store, options);
	try {
		await runner?.tick();
		expect(proposals()).toEqual([]);
		expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
		expect(proposals()).toHaveLength(1);
		expect(extract).toHaveBeenCalledTimes(2);
	} finally {
		await runner?.stop();
		preflight.mockRestore();
	}
});

it("sends no pilot evidence on failed preflight and checks the subscription again on retry", async () => {
	privatePilot();
	toggleAdaptive();
	const { eventId } = confirm(input());
	const extract = vi.fn(async () => exactLesson);
	const preflight = vi
		.spyOn(subscriptions, "preflightExtraction")
		.mockRejectedValueOnce(new Error("offline"))
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValue(extract);
	const runner = createSubscriptionLearningPilot(store, pilotOptions(new Set([eventId])));
	try {
		for (const attempts of [1, 2]) {
			expect((await runner?.tick())?.batch.status).toBe("provider_pending");
			vi.setSystemTime(Date.now() + 59_999);
			await runner?.tick();
			expect(preflight).toHaveBeenCalledTimes(attempts);
			expect(extractionProgress().retry).toBeUndefined();
			expect(extract).not.toHaveBeenCalled();
			expect(proposals()).toEqual([]);
			vi.setSystemTime(Date.now() + 1);
		}
		expect((await runner?.tick())?.batch.coverage.recorded).toBe(1);
		expect(preflight).toHaveBeenCalledTimes(3);
		expect(extract).toHaveBeenCalledOnce();
	} finally {
		await runner?.stop();
		preflight.mockRestore();
	}
});

it.each(
	["preflight", "inference"].flatMap((phase) =>
		["withdraw", "erase", "expire", "off/on", "stop"].map((reason) => ({ phase, reason })),
	),
)("rechecks pilot permissions on $reason during $phase", async ({ phase, reason }) => {
	privatePilot();
	toggleAdaptive();
	const { eventId } = confirm(expiring());
	const events = new Set([eventId]);
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const pause = async () => {
		paused.resolve();
		await resume.promise;
	};
	const extract = vi.fn(async () => {
		if (phase === "inference") await pause();
		return exactLesson;
	});
	const preflight = vi.spyOn(subscriptions, "preflightExtraction").mockImplementation(async () => {
		if (phase === "preflight") await pause();
		return extract;
	});
	const options = pilotOptions(events);
	const runner = createSubscriptionLearningPilot(store, options);
	try {
		const work = runner?.tick();
		await paused.promise;
		expect(store.db.inTransaction).toBe(false);
		if (reason === "withdraw") options.withdraw(eventId);
		if (reason === "erase")
			store.db.prepare("DELETE FROM project_learning_confirmations WHERE event_id=?").run(eventId);
		if (reason === "expire") vi.setSystemTime(new Date(EXPIRY));
		if (reason === "off/on") {
			toggleAdaptive();
			toggleAdaptive();
		}
		if (reason === "stop") await runner?.stop();
		resume.resolve();
		await work;
		expect(extract).toHaveBeenCalledTimes(phase === "preflight" ? 0 : 1);
		expect(proposals()).toEqual([]);
		expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
	} finally {
		resume.resolve();
		await runner?.stop();
		preflight.mockRestore();
	}
});

const expiring = () => ({ ...input(), applicability: { ...SCOPE, validUntil: EXPIRY } });
const expire = () => vi.setSystemTime(new Date(EXPIRY));

function runConfirmation(
	provider: LearningShadowOptions["provider"],
	overrides: Partial<LearningShadowOptions> = {},
) {
	return runLearningShadowBatch(store, {
		enabled: true,
		repositoryIdentity: REPO,
		provider,
		...adapter().worker,
		...overrides,
	});
}

it("displays a confirmed worker passage once while retaining its stored support", async () => {
	const request = input();
	const applicability = { ...SCOPE, tool: "runner", toolVersion: "2", environment: "ci" };
	confirm({ ...request, applicability });
	await runConfirmation(undefined, { confirmedReceiptsOnly: true });
	const [displayRevision] = proposals();
	if (typeof displayRevision !== "string") throw new Error("Missing confirmed proposal");
	expect(
		beginLearningReview(store, REPO).recordDecision({
			displayRevision,
			expectedVersion: 0,
			requestToken: "a".repeat(64),
			decision: { action: "approve" },
		}),
	).toMatchObject({ status: "approved" });
	const detail = reviewLearning(store, {
		repositoryIdentity: REPO,
		operation: { kind: "detail", displayRevision },
	});
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_evidence").pluck().get()).toBe(1);
	expect(detail).toMatchObject({
		channel: "review",
		state: { status: "approved" },
		approvalToken: expect.any(String),
		claims: [
			{
				generatedFromConfirmation: true,
				role: "supports",
				scope: applicability,
				source: { memoryId: request.memoryId, excerpt: EXCERPT, origin: request.kind },
				evidence: [],
			},
		],
	});
});

it("keeps support from another event or memory, objections and ordinary self-support", async () => {
	confirm(input());
	confirm(input());
	await runConfirmation(undefined, { confirmedReceiptsOnly: true });
	const access = beginLearningAccess(store, REPO);
	const review = beginLearningReview(store, REPO);
	const sources = proposals().map((display) => {
		const id = review.getCurrent(String(display))?.dependencies[0]?.claimRevisionId;
		if (!id) throw new Error("Missing worker claim");
		const revision = access.useShadowReads((read) => read.revision(id, 64));
		if (!revision) throw new Error("Missing worker source");
		const { source, memoryId } = revision;
		const proof = access.readSource(source.span, source, EXCERPT, SCOPE)?.proof;
		if (!proof) throw new Error("Missing source proof");
		return { source, memoryId, proof };
	});
	const [primary, copy] = sources;
	if (!primary || !copy) throw new Error("Missing confirmed sources");
	const otherEvent = {
		...primary.source,
		eventId: "another-event",
		rootInteractionId: "another-root",
	};
	const otherProof = access.readSource(otherEvent.span, otherEvent, EXCERPT)?.proof;
	if (!otherProof) throw new Error("Missing independent source proof");
	expect(otherProof).not.toBe(primary.proof);
	const claimRevisionId = access.write({
		claim: { claimKey: "mixed", claimRev: 1, source: primary.source },
		evidence: [
			{ stance: "supports", source: primary.source },
			{ stance: "supports", source: otherEvent },
			{ stance: "opposes", source: primary.source },
			{ stance: "supports", source: copy.source },
		],
		sourceProofs: [primary.proof, copy.proof, otherProof],
		applicability: [SCOPE],
	});
	function evidence(lessonKey: string) {
		const proposal = review.register({
			lessonKey,
			presentationKey: "mixed",
			channel: "review",
			dependencies: [{ claimRevisionId, applicabilityVersion: 1, role: "supports" }],
		});
		if (!proposal) throw new Error("Missing review");
		return readLearningReviewDetail(store, REPO, proposal.displayRevision)?.claims[0]?.evidence;
	}
	const generated = evidence(confirmedLessonKey(claimRevisionId));
	expect(generated).toHaveLength(3);
	expect(generated).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ memoryId: primary.memoryId, role: "supports" }),
			expect.objectContaining({ memoryId: primary.memoryId, role: "opposes" }),
			expect.objectContaining({ memoryId: copy.memoryId, role: "supports" }),
		]),
	);
	for (const item of generated ?? []) {
		expect(item).not.toHaveProperty("eventId");
		expect(item).not.toHaveProperty("rootInteractionId");
	}
	expect(evidence("ordinary")).toHaveLength(4);
});

it("stops recognizing a standing grant when its confirmation expires", () => {
	toggleAdaptive();
	const item = memory();
	confirm({ ...input(item), applicability: { ...SCOPE, validUntil: EXPIRY } });
	const source = learningStandingIntent(store);
	const grant = source.preview(REPO, item);
	if (!grant) throw new Error("Missing standing preview");
	expect(grant.confirm("standing_project")).toBe(true);
	expect(source.standingGeneration(grant.display.act)).toBe(1);
	expire();
	expect(source.standingGeneration(grant.display.act)).toBeUndefined();
	expect(source.preview(REPO, item)).toBeUndefined();
});

it("rejects an expired exact retry", () => {
	const request = expiring();
	const token = preview(request);
	confirm(request, token);
	expire();
	expect(() => confirm(request, token)).toThrow("learning_sources_unavailable");
});

it("rejects an exact retry that expires during confirmation's final identity check", () => {
	const request = expiring();
	const token = preview(request);
	confirm(request, token);
	const access = beginLearningAccess(store, REPO);
	const original = store.hasCurrentIdentity.bind(store);
	let checks = 0;
	const identity = vi.spyOn(store, "hasCurrentIdentity").mockImplementation(() => {
		const current = original();
		if (++checks === 2) expire();
		return current;
	});
	try {
		expect(() => access.confirmPassage(request, token)).toThrow("learning_sources_unavailable");
		expect(new Date().toISOString()).toBe(EXPIRY);
	} finally {
		identity.mockRestore();
	}
});

it.each(["links", "applicability"])(
	"does not call the provider if the receipt expires after %s are read",
	async (stage) => {
		confirm(expiring());
		const worker = adapter().worker;
		const provider = vi.fn(() => "record" as const);
		await runConfirmation(provider, {
			trustedLinks(revision) {
				const links = worker.trustedLinks(revision);
				if (stage === "links") expire();
				return links;
			},
			trustedApplicability(act) {
				const scope = worker.trustedApplicability(act);
				if (stage === "applicability") expire();
				return scope;
			},
		});
		expect(provider).not.toHaveBeenCalled();
	},
);

it("binds a preview to the exact request and invalidates it on edit and restoration", () => {
	const item = memory();
	const request = input(item);
	const token = preview(request);
	expect(() => confirm({ ...request, kind: "correction" }, token)).toThrow(
		"learning_sources_unavailable",
	);
	expect(
		beginLearningAccess(store, REPO).useShadowReads((read) => read.memory(item.id)?.tracked),
	).toBe(false);
	const edit = store.db.prepare("UPDATE memory_items SET body_text = ? WHERE id = ?");
	edit.run(`${PREFIX}${EXCERPT.toLowerCase()}${SUFFIX}`, item.id);
	edit.run(`${PREFIX}${EXCERPT}${SUFFIX}`, item.id);
	expect(() => confirm(request, token)).toThrow("learning_sources_unavailable");
	expect(receipts()).toEqual([]);
	expect(confirm(request).eventId).toBeTruthy();
});

it.each(["record", "skip", "unavailable"] as const)(
	"does not save %s from a provider when the receipt expired in flight",
	async (decision) => {
		confirm(expiring());
		const deferred = Promise.withResolvers<typeof decision>();
		const provider = vi.fn(() => deferred.promise);
		const pending = runConfirmation(provider);
		expect(provider).toHaveBeenCalledTimes(1);
		expire();
		deferred.resolve(decision);
		expect(await pending).toMatchObject({
			status: "caught_up",
			coverage: { recorded: 0, skipped: 0 },
		});
		expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_retry_slots").pluck().get(),
		).toBe(0);
	},
);

it("does not hand off a receipt that expires during the last identity check before provider start", async () => {
	confirm(expiring());
	const worker = adapter().worker;
	const provider = vi.fn(() => "record" as const);
	const original = store.hasCurrentIdentity.bind(store);
	let checks: number | undefined;
	const identity = vi.spyOn(store, "hasCurrentIdentity").mockImplementation(() => {
		const current = original();
		if (checks !== undefined && ++checks === 4) expire();
		return current;
	});
	try {
		await runConfirmation(provider, {
			trustedApplicability(act) {
				const scope = worker.trustedApplicability(act);
				// After applicability: the outer lock check, both source-read
				// checks, then the identity check immediately before handoff.
				checks = 0;
				return scope;
			},
		});
		expect(new Date().toISOString()).toBe(EXPIRY);
		expect(provider).not.toHaveBeenCalled();
	} finally {
		identity.mockRestore();
	}
});

it("does not reload source text if the receipt expires just after handoff validation", async () => {
	const request = expiring();
	confirm(request);
	const access = beginLearningAccess(store, REPO);
	const prototype = Object.getPrototypeOf(access) as typeof access;
	const original = prototype.readSource;
	const queries = vi.spyOn(store.db, "prepare");
	let reloadAt: number | undefined;
	const reload = vi.spyOn(prototype, "readSource").mockImplementation(function (
		this: typeof access,
		...args
	) {
		reloadAt = queries.mock.calls.length;
		expire();
		return original.apply(this, args);
	});
	const { runner } = localMaintenance();
	try {
		expect(await runner.tick()).toMatchObject({ batch: { coverage: { recorded: 0, unknown: 0 } } });
		expect(reload).toHaveBeenCalledOnce();
		expect(reloadAt).toBeDefined();
		expect(
			queries.mock.calls.slice(reloadAt).filter(([sql]) => sql.includes("memory_items.body_text")),
		).toEqual([]);
		expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
	} finally {
		reload.mockRestore();
		queries.mockRestore();
		await runner.stop();
	}
});

it.each(["write", "writeRetryCheckpoint"] as const)(
	"does not reload source text if the receipt expires between commit validation and %s",
	async (method) => {
		confirm(expiring());
		const access = beginLearningAccess(store, REPO);
		const prototype = Object.getPrototypeOf(access) as typeof access;
		const original = prototype[method];
		const queries = vi.spyOn(store.db, "prepare");
		let reloadAt: number | undefined;
		const write = vi.spyOn(prototype, method).mockImplementation(function (
			this: typeof access,
			...args: never[]
		) {
			reloadAt = queries.mock.calls.length;
			expire();
			return Reflect.apply(original, this, args);
		});
		try {
			const result = await runConfirmation(() => (method === "write" ? "record" : "unavailable"));
			expect(result).toMatchObject({ status: "caught_up", coverage: { recorded: 0 } });
			expect(write).toHaveBeenCalledOnce();
			expect(reloadAt).toBeDefined();
			expect(
				queries.mock.calls
					.slice(reloadAt)
					.filter(([sql]) => sql.includes("memory_items.body_text")),
			).toEqual([]);
			expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(
				0,
			);
			expect(
				store.db.prepare("SELECT count(*) FROM project_learning_retry_slots").pluck().get(),
			).toBe(0);
		} finally {
			write.mockRestore();
			queries.mockRestore();
		}
	},
);

it.each([
	["record", "SELECT count(*) FROM learning_claim_revisions"],
	["skip", "SELECT count(*) FROM learning_source_refs WHERE revision_id GLOB 'shadow-progress:*'"],
	["unavailable", "SELECT count(*) FROM project_learning_retry_slots"],
] as const)(
	"rolls back %s if the receipt expires during the final transaction identity check",
	async (decision, sql) => {
		confirm(expiring());
		const count = store.db.prepare(sql).pluck();
		const original = store.hasCurrentIdentity.bind(store);
		let checksWithWrite = 0;
		let sawWriteAfterExpiry = false;
		const identity = vi.spyOn(store, "hasCurrentIdentity").mockImplementation(() => {
			const current = original();
			// The nested write and then the outer authorization transaction
			// each check identity with the provisional result still visible.
			if (Number(count.get()) > 0) {
				if (checksWithWrite >= 2) sawWriteAfterExpiry = true;
				if (store.db.inTransaction && ++checksWithWrite === 2) expire();
			}
			return current;
		});
		try {
			const provider = vi.fn(() => decision);
			const result = await runConfirmation(provider);
			expect(provider).toHaveBeenCalledTimes(1);
			expect(new Date().toISOString()).toBe(EXPIRY);
			expect(sawWriteAfterExpiry).toBe(false);
			expect(count.get()).toBe(0);
			expect(result).toMatchObject({ status: "caught_up", coverage: { recorded: 0, skipped: 0 } });
		} finally {
			identity.mockRestore();
		}
	},
);

it("purges confirmed evidence on conversion and requires a new revision and act afterward", () => {
	const item = memory();
	const request = input(item);
	const original = confirm(request);
	store.close();
	prepareOfflineScopeServingStore(path, PREPARATION, []);
	store = open();
	expect(receipts()).toEqual([]);
	expect(adapter().worker.trustedLinks(item)).toEqual([]);
	expect(() => confirm(request)).toThrow("learning_sources_unavailable");
	expect(() => confirm({ ...request, requestKey: "same-converted-revision" })).toThrow(
		"learning_sources_unavailable",
	);
	store.db.prepare("UPDATE memory_items SET rev = rev + 1 WHERE id = ?").run(item.id);
	const newRevision = { ...item, memoryRev: item.memoryRev + 1 };
	const fresh = confirm({ ...input(newRevision), requestKey: "fresh-after-conversion" });
	expect(fresh.eventId).not.toBe(original.eventId);
	expect(adapter().worker.trustedLinks(newRevision)).toMatchObject([
		{ ...fresh, excerpt: EXCERPT },
	]);
});

function localMaintenance(signal?: AbortSignal) {
	const jobs = new Set<() => Promise<void>>();
	const runner = createLearningConfirmationMaintenance(
		store,
		{ enabled: true, repositoryIdentity: REPO },
		{
			signal,
			clock: {
				now: Date.now,
				schedule(_delay, job) {
					jobs.add(job);
					return () => jobs.delete(job);
				},
			},
		},
	);
	if (!runner) throw new Error("expected explicit local maintenance runner");
	return { runner, jobs };
}

async function replacementFixture(
	originalTool = "runner",
	conditions = { taskKey: SCOPE.taskKey, tool: "runner", toolVersion: "2" },
	expires?: "original" | "replacement",
	originalInput = input(),
	text = "Use the new wrapper.",
) {
	const scope = { ...SCOPE, ...conditions };
	confirm({
		...originalInput,
		applicability: {
			...scope,
			tool: originalTool,
			validUntil: expires === "original" ? EXPIRY : null,
		},
	});
	confirm({
		...input(memory({ text })),
		kind: "correction",
		applicability: { ...scope, validUntil: expires === "replacement" ? EXPIRY : null },
		expectedExcerpt: text,
		start: 0,
		end: text.length,
	});
	await runConfirmation(undefined, { confirmedReceiptsOnly: true });
	const [original, replacement] = proposals() as string[];
	if (!original || !replacement) throw new Error("Missing replacement fixture");
	const selection = { original, replacement };
	const inspect = () =>
		reviewReplacement(store, REPO, { kind: "previewReplacement", ...selection });
	for (const [index, displayRevision] of [original, replacement].entries()) {
		expect(inspect()).toBeNull();
		expect(
			beginLearningReview(store, REPO).recordDecision({
				displayRevision,
				expectedVersion: 0,
				requestToken: String(index + 1).repeat(64),
				decision: { action: "approve" },
			}),
		).toMatchObject({ status: "approved" });
	}
	function token() {
		const result = inspect();
		if (!result?.previewToken) throw new Error("Missing replacement preview");
		return result.previewToken;
	}
	const save = (action: "replace" | "withdraw", previewToken: string) =>
		reviewReplacement(store, REPO, {
			kind: "confirmReplacement",
			...selection,
			action,
			previewToken,
		});
	return { inspect, token, save, ...selection };
}

async function viewerAttempt(
	mismatch?: "context" | "session",
	purpose: "shadow" | "release" | "default" = "shadow",
) {
	const conditions = { taskKey: "configure", tool: "vitest", toolVersion: "2" };
	const pair = await replacementFixture(conditions.tool, conditions, undefined, {
		...input(memory({ text: EXCERPT })),
		start: 0,
		end: EXCERPT.length,
	});
	expect(pair.save("replace", pair.token())).toMatchObject({ saved: true });
	const retain = "Keep the fixture configuration.";
	const item = memory({ text: `${EXCERPT} ${retain}` });
	const change: PassageCorrection = {
		memoryId: item.id,
		memoryRev: item.memoryRev,
		remove: EXCERPT,
		retain,
		action: "suppress",
		conditions,
	};
	const access = beginLearningAccess(store, REPO);
	access.confirmPassageCorrection(change, access.previewPassageCorrection(change).token);
	const attemptId = randomUUID();
	const sessionID = randomUUID();
	const context = { source: "opencode", hostSessionId: sessionID } as const;
	const compare =
		purpose === "default"
			? beginCheckoutComparison(store, context, attemptId)
			: beginCheckoutComparison(store, context, attemptId, purpose);
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const pack = await buildMemoryPackWithTraceAsync(
		store,
		"fixture",
		10,
		512,
		{},
		{ compressionMode: "compact" },
		mismatch === "context" ? { ...context } : context,
	);
	const metadata = {
		attemptId,
		source: "opencode",
		sourceSessionId: mismatch === "session" ? randomUUID() : sessionID,
		startedAt: CLOCK,
		completedAt: CLOCK,
	};
	expect(recordPromptPackArtifacts(store.db, metadata, "fixture", {}, pack)).toMatchObject({
		ok: true,
		value: { inserted: true },
	});
	const facts = { repositoryIdentity: REPO, version: conditions.toolVersion };
	return {
		sessionID,
		attemptId,
		pack,
		evaluate: (current = () => true) => compare(pack, facts, current),
	};
}

it("compares a recorded Viewer pack once without writing or changing ordinary delivery", async () => {
	const { pack, evaluate, sessionID, attemptId } = await viewerAttempt();
	const ordinary = structuredClone(pack);
	const changes = () => store.db.prepare("SELECT total_changes()").pluck().get();
	const before = changes();
	const result = evaluate();
	const { pack_text, item_ids } = ordinary.response;
	expect(pack_text).toContain(EXCERPT);
	expect(result).toMatchObject({ sessionID, attemptId, baseline: { pack_text, item_ids } });
	expect(result?.candidate.pack_text).toContain("For configure on vitest 2: Use the new wrapper.");
	expect(result?.candidate.pack_text).not.toContain(EXCERPT);
	expect(result?.candidate.item_ids.length).toBeGreaterThan(0);
	expect(evaluate()).toBeNull();
	expect(pack).toEqual(ordinary);
	expect(changes()).toBe(before);
});

it.each(["context", "session"] as const)("rejects a different Viewer %s", async (mismatch) => {
	const attempt = await viewerAttempt(mismatch);
	expect(attempt.evaluate()).toBeNull();
});

it("rejects a Viewer session changed in the ledger after capture", async () => {
	const { attemptId, evaluate } = await viewerAttempt();
	store.db
		.prepare("UPDATE retrieval_attempts SET source_session_id=? WHERE attempt_id=?")
		.run(randomUUID(), attemptId);
	expect(evaluate()).toBeNull();
});

it("rejects a Viewer comparison at the end of the attempt window", async () => {
	const { evaluate } = await viewerAttempt();
	vi.setSystemTime(Date.now() + 60_000);
	expect(evaluate()).toBeNull();
});

it("consumes the Viewer proof even if the recorded text was altered", async () => {
	const { pack, evaluate } = await viewerAttempt();
	const original = pack.response.pack_text;
	pack.response.pack_text += "changed";
	expect(evaluate()).toBeNull();
	pack.response.pack_text = original;
	expect(evaluate()).toBeNull();
});

it.each([1, 2])("rejects stale checkout evidence at Viewer check %i", async (staleAt) => {
	const { evaluate } = await viewerAttempt();
	let checks = 0;
	expect(evaluate(() => ++checks !== staleAt)).toBeNull();
	expect(checks).toBe(staleAt);
	expect(evaluate()).toBeNull();
});

async function offlineAttempt(
	expires?: "original" | "replacement",
	compressionMode: "compact" | "ids" = "compact",
) {
	const conditions = { taskKey: "enable-check", tool: "validation", toolVersion: "2" };
	const pair = await replacementFixture(conditions.tool, conditions, expires);
	const root = realpathSync(directory);
	const tool = join(root, "node_modules", conditions.tool);
	mkdirSync(tool, { recursive: true });
	writeFileSync(
		join(tool, "package.json"),
		JSON.stringify({ name: conditions.tool, version: "2.0.0" }),
	);
	const runner = new OfflineTaskRunner();
	const session = runner.start(store, { root, repositoryIdentity: REPO }, "configure-validation");
	if (!session) throw new Error("Missing offline session");
	const attemptId = randomUUID();
	const request = {
		repositoryIdentity: REPO,
		conditions,
		workingSetPaths: [],
		rendering: { compressionMode },
	};
	beginAttemptCapture(store.db, attemptId, session);
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const pack = await buildMemoryPackWithTraceAsync(
		store,
		"fixture",
		10,
		512,
		{},
		request.rendering,
		{ source: "opencode", hostSessionId: session },
	);
	const metadata = {
		attemptId,
		source: "opencode",
		sourceSessionId: session,
		startedAt: CLOCK,
		completedAt: CLOCK,
	};
	expect(recordPromptPackArtifacts(store.db, metadata, "fixture", {}, pack)).toMatchObject({
		ok: true,
		value: { inserted: true },
	});
	expect(pack.response.pack_text).toContain(EXCERPT);
	return {
		replace: () => expect(pair.save("replace", pair.token())).toMatchObject({ saved: true }),
		withdraw: () => expect(pair.save("withdraw", pair.token())).toMatchObject({ saved: true }),
		evaluate: (baseline = pack) => evaluateOfflineTask(store, attemptId, baseline, runner),
		preview: () => previewAttemptScope(store, attemptId, pack, request),
		request,
		pack,
		attemptId,
	};
}

function historicalSibling(repository: string, text: string) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, metadata_json) VALUES (?, ?)")
		.run(CLOCK, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository })).lastInsertRowid;
	return Number(
		store.db
			.prepare(`INSERT INTO memory_items
		(session_id, kind, title, body_text, created_at, updated_at, import_key,
		scope_id, actor_id, origin_device_id, rev, visibility)
		VALUES (?, 'decision', ?, ?, ?, ?, ?, 'local-default', ?, ?, 1, 'private')`)
			.run(session, text, text, CLOCK, CLOCK, randomUUID(), store.actorId, store.deviceId)
			.lastInsertRowid,
	);
}

function shareSibling(id: number) {
	store.db
		.prepare(`INSERT INTO replication_scopes
		(scope_id,label,kind,authority_type,membership_epoch,status,created_at,updated_at)
		VALUES ('team-fixture','Fixture','team','manual',1,'active',?,?)`)
		.run(CLOCK, CLOCK);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
		VALUES ('team-fixture',?,'member','active',1,?)`)
		.run(store.deviceId, CLOCK);
	store.db
		.prepare(`UPDATE memory_items SET actor_id='peer', origin_device_id='peer',
		visibility='shared',scope_id='team-fixture' WHERE id=?`)
		.run(id);
	return () =>
		store.db.exec("UPDATE scope_memberships SET status='revoked' WHERE scope_id='team-fixture'");
}

it.each(["default", "release", "shadow"] as const)(
	"retains a historical sibling only in explicit shadow comparisons: %s",
	async (purpose) => {
		const text = "Fixture setup needs a clean directory.";
		const id = historicalSibling(REPO, text);
		const attempt = await viewerAttempt(undefined, purpose);
		expect(attempt.pack.response.item_ids).toContain(id);
		expect(attempt.pack.response.pack_text).toContain(text);
		const result = attempt.evaluate();
		if (purpose !== "shadow") {
			expect(result).toBeNull();
			return;
		}
		expect(result?.candidate.item_ids).toContain(id);
		expect(result?.candidate.pack_text).toContain(text);
		expect(result?.candidate.pack_text).toContain("Use the new wrapper.");
	},
);

it("keeps historical and shared context at the recorded budget without granting inference", async () => {
	const legacy = historicalSibling(REPO, "Fixture setup needs a clean directory.");
	const team = historicalSibling(REPO, "Fixture logs go to the build report.");
	const revoke = shareSibling(team);
	const attempt = await offlineAttempt();
	attempt.replace();
	const shadow = attempt.evaluate();
	expect(shadow?.pack_tokens).toBeLessThanOrEqual(512);
	expect(shadow?.pack_text).toContain("Use the new wrapper.");
	for (const id of [legacy, team]) {
		const baseline = attempt.pack.response.rendered_items?.find((item) => item.id === id);
		expect(baseline).toBeDefined();
		expect(shadow?.rendered_items.find((item) => item.id === id)?.fingerprint).toEqual(
			baseline?.fingerprint,
		);
		expect(beginLearningAccess(store, REPO).useShadowReads((read) => read.memory(id))).toBeNull();
	}
	const pending = attempt.preview();
	if (!pending) throw new Error("Missing mixed preview");
	revoke();
	expect(pending.confirmAndEvaluate(pending.token, attempt.attemptId, attempt.request)).toBeNull();
	expect(attempt.evaluate()).toBeNull();
});

it("keeps a keyless sibling without creating provenance or bypassing a learning reference", async () => {
	const id = historicalSibling(REPO, "Fixture setup needs a clean directory.");
	store.db.prepare("UPDATE memory_items SET import_key=NULL WHERE id=?").run(id);
	const attempt = await offlineAttempt();
	attempt.replace();
	expect(attempt.evaluate()?.item_ids).toContain(id);
	expect(
		store.db.prepare("SELECT import_key FROM memory_items WHERE id=?").pluck().get(id),
	).toBeNull();
	const stamp = "a".repeat(64);
	store.db
		.prepare(`INSERT INTO learning_source_refs
		(memory_id,revision_id,owner_stamp,source_stamp,source_token,event_token)
		VALUES (?, '', ?, ?, ?, '')`)
		.run(id, stamp, stamp, stamp);
	expect(attempt.evaluate()).toBeNull();
});

it.each(["revision", "repository"] as const)(
	"rejects a historical sibling with a changed %s",
	async (change) => {
		const id = historicalSibling(REPO, "Fixture setup needs a clean directory.");
		const attempt = await offlineAttempt();
		attempt.replace();
		expect(attempt.evaluate()?.item_ids).toContain(id);
		if (change === "revision")
			store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(id);
		else
			store.db
				.prepare(
					`UPDATE sessions SET metadata_json=? WHERE id=(SELECT session_id FROM memory_items WHERE id=?)`,
				)
				.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: OTHER }), id);
		expect(attempt.evaluate()).toBeNull();
	},
);

it("retains a historical sibling only for a recorded Viewer workflow shadow", async () => {
	const { pin, context, assemble, earlier, preflight } = await ordinaryWorkflowFixture();
	const id = historicalSibling(pin.repository, "CI job shards true needs a report.");
	const observe = vi.fn();
	const snapshot = await prepareViewerWorkflowShadow(store, pin, observe);
	const attemptId = randomUUID();
	const sessionID = context.hostSessionId;
	const record = snapshot?.()?.(store, { context, attemptId, sessionID, cwd: pin.root });
	if (!record) throw new Error("Missing shadow recorder");
	const pack = await assemble(2);
	expect(new Set(pack.response.item_ids)).toEqual(new Set([earlier.id, id]));
	const project = await prepareLocalWorkflowShadow(store, pin);
	expect(project?.(pack)).toBeNull();
	const now = new Date().toISOString();
	const metadata = {
		attemptId,
		source: "opencode",
		sourceSessionId: sessionID,
		startedAt: now,
		completedAt: now,
	};
	const outcome = recordPromptPackArtifacts(store.db, metadata, "CI job shards true", {}, pack);
	preflight.mockClear();
	record(outcome, pack);
	expect(observe).toHaveBeenCalledOnce();
	expect(preflight).not.toHaveBeenCalled();
});

it("suppresses the verified passage only in the offline shadow pack", async () => {
	const attempt = await offlineAttempt();
	expect(attempt.evaluate()).toBeNull();
	attempt.replace();
	const baseline = structuredClone(attempt.pack);
	const changes = () => store.db.prepare("SELECT total_changes()").pluck().get();
	const before = changes();
	const shadow = attempt.evaluate();
	expect(shadow?.pack_text).toContain("Use the new wrapper.");
	expect(shadow?.pack_text).not.toContain(EXCERPT);
	const scope = attempt.preview();
	if (!scope) throw new Error("Missing scope preview");
	const replay = () => scope.confirmAndEvaluate(scope.token, attempt.attemptId, attempt.request);
	expect(replay()).toEqual(shadow);
	expect(replay()).toBeNull();
	expect(attempt.pack).toEqual(baseline);
	expect(changes()).toBe(before);
});

it("rejects altered pack bytes and a changed scope even with a valid decision", async () => {
	const attempt = await offlineAttempt();
	attempt.replace();
	const changed = structuredClone(attempt.pack);
	changed.response.pack_text += "changed";
	expect(attempt.evaluate(changed)).toBeNull();
	const scope = attempt.preview();
	if (!scope) throw new Error("Missing scope preview");
	attempt.request.conditions.toolVersion = "3";
	expect(scope.confirmAndEvaluate(scope.token, attempt.attemptId, attempt.request)).toBeNull();
});

it("replays a recorded compressed group only while its members match the ledger", async () => {
	const first = memory({ text: "Added structured output support for legacy memories." });
	const second = memory({ text: "Structured output support now covers legacy memories too." });
	const rename = store.db.prepare("UPDATE memory_items SET title=? WHERE id=?");
	rename.run("Fixture structured output support for legacy memories", first.id);
	rename.run("Fixture structured output support added for legacy memories", second.id);
	const attempt = await offlineAttempt(undefined, "ids");
	attempt.replace();
	const [member] = attempt.pack.response.items.flatMap((item) => item.compressed_ids ?? []);
	if (!member) throw new Error("Missing compressed member");
	expect(
		attempt.pack.trace.retrieval.candidates.find((row) => row.id === member)?.disposition,
	).toBe("compressed");
	const scope = attempt.preview();
	if (!scope) throw new Error("Missing compressed preview");
	expect(
		scope.confirmAndEvaluate(scope.token, attempt.attemptId, attempt.request)?.pack_text,
	).toContain("Use the new wrapper.");
	store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(member);
	expect(attempt.preview()).toBeNull();
});

it("rejects a duplicate added after the attempt was recorded", async () => {
	const attempt = await offlineAttempt();
	attempt.replace();
	const extra = memory({ text: "Additional fixture guidance." });
	const changed = structuredClone(attempt.pack);
	const item = changed.response.items[0];
	if (!item) throw new Error("Missing baseline item");
	item.duplicate_ids = [extra.id];
	expect(attempt.evaluate(changed)).toBeNull();
});

it("checks the recorded revision of an exact duplicate before replay", async () => {
	const text = "Additional fixture guidance.";
	const first = memory({ text });
	const second = memory({ text: "Separate fixture." });
	store.db
		.prepare("UPDATE memory_items SET title=?, body_text=? WHERE id=?")
		.run(store.get(first.id)?.title, text, second.id);
	const attempt = await offlineAttempt();
	attempt.replace();
	const [duplicate] = attempt.pack.response.items.flatMap((item) => item.duplicate_ids ?? []);
	if (!duplicate) throw new Error("Missing duplicate");
	expect(attempt.evaluate()).not.toBeNull();
	store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(duplicate);
	expect(attempt.evaluate()).toBeNull();
});

it.each(["original", "replacement"] as const)(
	"rejects both replay paths when the %s expires inside the attempt window",
	async (endpoint) => {
		const attempt = await offlineAttempt(endpoint);
		attempt.replace();
		expect(attempt.evaluate()?.pack_text).toContain("Use the new wrapper.");
		const scope = attempt.preview();
		if (!scope) throw new Error("Missing scope preview");
		expire();
		expect(attempt.preview()).not.toBeNull();
		expect(scope.confirmAndEvaluate(scope.token, attempt.attemptId, attempt.request)).toBeNull();
		expect(attempt.evaluate()).toBeNull();
	},
);

it.each(["attempt expired", "withdrawn", "tampered"])(
	"rejects fresh and pending replay: %s",
	async (reason) => {
		const attempt = await offlineAttempt();
		attempt.replace();
		const scope = attempt.preview();
		if (!scope) throw new Error("Missing scope preview");
		if (reason === "attempt expired") vi.setSystemTime(Date.now() + 60_000);
		if (reason === "withdrawn") attempt.withdraw();
		if (reason === "tampered")
			store.db.exec("UPDATE project_learning_replacements SET proof = lower(hex(zeroblob(32)))");
		expect(scope.confirmAndEvaluate(scope.token, attempt.attemptId, attempt.request)).toBeNull();
		expect(attempt.evaluate()).toBeNull();
	},
);

it("requires a directed decision and a fresh withdrawal after approvals change", async () => {
	const pair = await replacementFixture();
	const edges = () =>
		store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get();
	expect(pair.inspect()).toMatchObject({
		action: "replace",
		replacement: { excerpt: "Use the new wrapper." },
		original: { excerpt: EXCERPT },
	});
	expect(
		reviewReplacement(store, REPO, {
			kind: "previewReplacement",
			replacement: pair.original,
			original: pair.replacement,
		}),
	).toBeNull();
	expect(
		reviewReplacement(store, REPO, {
			kind: "previewReplacement",
			replacement: pair.replacement,
			original: pair.replacement,
		}),
	).toBeNull();
	const replace = pair.token();
	expect(pair.save("withdraw", replace)).toBeNull();
	expect(edges()).toBe(0);
	expect(pair.save("replace", replace)).toMatchObject({ saved: true });
	expect(edges()).toBe(1);
	store.close();
	store = open();
	expect(pair.save("replace", replace)).toBeNull();
	const withdraw = pair.token();
	expect(
		beginLearningReview(store, REPO).recordDecision({
			displayRevision: pair.original,
			expectedVersion: 1,
			requestToken: "c".repeat(64),
			decision: { action: "undo" },
		}),
	).not.toBeNull();
	expect(pair.save("withdraw", withdraw)).toBeNull();
	expect(pair.save("withdraw", pair.token())).toMatchObject({ saved: true });
	expect(pair.inspect()).toBeNull();
	expect(
		store.db.prepare("SELECT generation,active FROM project_learning_replacements").get(),
	).toEqual({ generation: 2, active: 0 });
});

const CONVENTION = "In this repo, use pnpm as the package manager.";
const PREFERENCE = "I prefer npm as the package manager.";

function statement(text: string): LearningConfirmationInput {
	return { ...input(memory({ text })), start: 0, end: text.length, expectedExcerpt: text };
}

it.each([
	[CONVENTION, PREFERENCE],
	[PREFERENCE, CONVENTION],
])("keeps a preference and a convention from replacing each other: %s", async (before, after) => {
	const pair = await replacementFixture(undefined, undefined, undefined, statement(before), after);
	expect(pair.inspect()).toBeNull();
});

it.each([
	["project_convention", CONVENTION, "In this repo, use npm as the package manager."],
	["personal_preference", "I prefer pnpm as the package manager.", PREFERENCE],
	["unknown", EXCERPT, "Use the new wrapper."],
])("names the subject when both lessons describe a %s", async (subject, before, after) => {
	const pair = await replacementFixture(undefined, undefined, undefined, statement(before), after);
	expect(pair.inspect()).toMatchObject({ original: { subject }, replacement: { subject } });
	expect(pair.save("replace", pair.token())).toMatchObject({ saved: true });
});

it("lets the owner withdraw, but not recreate, a mixed pair saved by an earlier version", async () => {
	const classify = vi.mocked(interpretLesson);
	onTestFinished(() => void classify.mockReset());
	classify.mockReturnValue({ subject: "unknown", guidance: undefined });
	const pair = await replacementFixture(
		undefined,
		undefined,
		undefined,
		statement(CONVENTION),
		PREFERENCE,
	);
	expect(pair.save("replace", pair.token())).toMatchObject({ saved: true });
	classify.mockReset();
	expect(pair.inspect()).toMatchObject({
		action: "withdraw",
		original: { subject: "project_convention" },
		replacement: { subject: "personal_preference" },
	});
	expect(pair.save("withdraw", pair.token())).toMatchObject({ saved: true });
	expect(pair.inspect()).toBeNull();
});

it.each(["original", "replacement"] as const)(
	"never pairs unknown wording with someone else's preference as the %s",
	async (side) => {
		const pair = await replacementFixture();
		expect(pair.inspect()).toMatchObject({ action: "replace" });
		const described = side === "original" ? EXCERPT : "Use the new wrapper.";
		const classify = vi.mocked(interpretLesson);
		onTestFinished(() => void classify.mockReset());
		classify.mockImplementation(({ excerpt }) => ({
			subject: excerpt === described ? "other_preference" : "unknown",
			guidance: undefined,
		}));
		expect(pair.inspect()).toBeNull();
	},
);

it.each(["replace", "withdraw"] as const)("rejects a stale owner's %s preview", async (action) => {
	ensureLocalIdentitySwitchSchema(store.db);
	const generation = store.db.prepare(`INSERT INTO local_identity_generation
		(id,actor_id,generation,updated_at) VALUES(1,?,?,?)
		ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,generation=excluded.generation`);
	generation.run(store.actorId, 1, CLOCK);
	const pair = await replacementFixture();
	if (action === "withdraw")
		expect(pair.save("replace", pair.token())).toMatchObject({ saved: true });
	const token = pair.token();
	generation.run("another", 2, CLOCK);
	generation.run(store.actorId, 3, CLOCK);
	expect(pair.save(action, token)).toBeNull();
	expect(pair.inspect()).toBeNull();
	expect(
		store.db.prepare("SELECT generation,active FROM project_learning_replacements").all(),
	).toEqual(action === "withdraw" ? [{ generation: 1, active: 1 }] : []);
});

it("rejects replacement across incompatible tools", async () => {
	const pair = await replacementFixture("other");
	expect(pair.inspect()).toBeNull();
});

it.each(["ignore", "invalidate"])("rolls back the entire replacement on %s", async (failure) => {
	const pair = await replacementFixture();
	const token = pair.token();
	if (failure === "ignore") {
		store.db.exec(`CREATE TEMP TRIGGER interrupt_decision BEFORE INSERT ON project_learning_replacements
			BEGIN SELECT RAISE(IGNORE); END`);
	} else {
		store.db.exec(`CREATE TEMP TRIGGER invalidate_decision AFTER INSERT ON project_learning_replacements
			BEGIN DELETE FROM learning_claim_relationships WHERE from_revision_id=NEW.from_revision_id; END`);
	}
	expect(() => pair.save("replace", token)).toThrow("learning_replacement_conflict");
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get()).toBe(
		0,
	);
	expect(store.db.prepare("SELECT count(*) FROM project_learning_replacements").pluck().get()).toBe(
		0,
	);
	store.close();
	store = open();
	expect(pair.save("replace", token)).toMatchObject({ saved: true });
});

it("rolls back the claim and checkpoint when a review dependency cannot be stored", async () => {
	confirm(input());
	store.db.exec(`CREATE TEMP TRIGGER interrupt_review BEFORE INSERT ON project_learning_review_dependencies
		BEGIN SELECT RAISE(IGNORE); END`);
	await expect(runConfirmation(undefined, { confirmedReceiptsOnly: true })).rejects.toThrow(
		"learning_confirmation_review_unavailable",
	);
	expect(
		beginLearningAccess(store, REPO).readCheckpoint("shadow-confirmed-revisions-v1"),
	).toBeNull();
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
	expect(proposals()).toEqual([]);
	store.close();
	store = open();
	const { runner } = localMaintenance();
	try {
		await runner.tick();
		const original = proposals();
		expect(original).toHaveLength(1);
		vi.setSystemTime(Date.now() + 60000);
		await runner.tick();
		expect(proposals()).toEqual(original);
	} finally {
		await runner.stop();
	}
});

it.each(["expired", "tampered", "withdrawn", "owner"] as const)(
	"does not propose %s confirmations",
	async (reason) => {
		const request = expiring();
		confirm(request);
		const { runner } = localMaintenance();
		try {
			if (reason === "expired") expire();
			if (reason === "tampered")
				store.db.exec("UPDATE project_learning_confirmations SET kind='correction'");
			if (reason === "withdrawn")
				store.db
					.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE id=?")
					.run(request.memoryId);
			if (reason === "owner") {
				ensureLocalIdentitySwitchSchema(store.db);
				store.db
					.prepare(
						"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
					)
					.run("other-owner", CLOCK);
			}
			await runner.tick();
			expect(proposals()).toEqual([]);
		} finally {
			await runner.stop();
		}
	},
);

it("withholds recorded passages from review and replay when confirmation expires", async () => {
	confirm(expiring());
	const { runner } = localMaintenance();
	await runner.tick();
	await runner.stop();
	const id = store.db.prepare("SELECT revision_id FROM learning_claim_revisions").pluck().get();
	const access = beginLearningAccess(store, REPO);
	const read = () =>
		access.useShadowReads(({ reviewClaim, revision }) => [reviewClaim(id), revision(id, 64)]);
	expect(read()).toEqual([expect.anything(), expect.anything()]);
	expire();
	expect(read()).toEqual([null, null]);
});

it("only visits confirmed revisions and picks up later receipts on older rows", async () => {
	const older = memory();
	const newer = memory();
	const other = memory({ repository: OTHER });
	memory();
	store.db
		.prepare("UPDATE memory_items SET updated_at = ? WHERE id = ?")
		.run("2026-05-31T00:00:00.000Z", older.id);
	confirm(input(newer));
	confirm({
		...input(other),
		repositoryIdentity: OTHER,
		applicability: { ...SCOPE, projectKey: OTHER },
	});
	const access = beginLearningAccess(store, REPO);
	const selection = { confirmedReceiptsOnly: true } as const;
	expect(access.findRetryRevision(older.id, older.memoryRev, selection)).toBeUndefined();
	expect(access.findRetryRevision(other.id, other.memoryRev, selection)).toBeUndefined();
	expect(access.findRetryRevision(newer.id, newer.memoryRev, selection)).toMatchObject({
		id: newer.id,
	});
	const { runner, jobs } = localMaintenance();
	expect(jobs.size).toBe(0);
	expect(await runner.tick()).toMatchObject({
		batch: { coverage: { recorded: 1, unknown: 0 } },
		decisions: [],
	});
	expect(access.readCheckpoint("shadow-revisions-v1")).toBeNull();
	confirm(input(older));
	vi.setSystemTime(new Date(Date.now() + 60_000));
	expect(await runner.tick()).toMatchObject({ batch: { coverage: { recorded: 1, unknown: 0 } } });
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(2);
	expect(
		store.db
			.prepare(
				"SELECT count(*) FROM learning_source_refs WHERE revision_id GLOB 'shadow-progress:*'",
			)
			.pluck()
			.get(),
	).toBe(0);
	await runner.stop();
});

it("is inert without injection and abort cancels scheduled receipt processing", async () => {
	confirm(input());
	expect(createLearningConfirmationMaintenance(store, undefined)).toBeUndefined();
	const abort = new AbortController();
	const { runner, jobs } = localMaintenance(abort.signal);
	runner.start();
	expect(jobs.size).toBe(1);
	abort.abort();
	expect(jobs.size).toBe(0);
	expect(await runner.tick()).toBeUndefined();
	await runner.stop();
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
});

it("uses the receipt index to find work and does not consult a supplied provider in receipt-only mode", async () => {
	const item = memory();
	confirm(input(item));
	memory();
	const prepare = store.db.prepare.bind(store.db);
	const queries = vi.spyOn(store.db, "prepare");
	const provider = vi.fn(() => "unavailable" as const);
	try {
		expect(await runConfirmation(provider, { confirmedReceiptsOnly: true })).toMatchObject({
			coverage: { recorded: 1, unknown: 0 },
		});
		expect(provider).not.toHaveBeenCalled();
		const scan = queries.mock.calls.find(([sql]) => sql.includes("c CROSS JOIN memory_items"))?.[0];
		if (!scan) throw new Error("expected a receipt query");
		const plan = prepare(`EXPLAIN QUERY PLAN ${scan}`).all({ owner: "fixture", now: CLOCK });
		expect(plan).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					detail: expect.stringMatching(/SEARCH c USING INDEX .+owner_stamp=/),
				}),
				expect.objectContaining({
					detail: expect.stringMatching(/SEARCH m USING INTEGER PRIMARY KEY/),
				}),
			]),
		);
	} finally {
		queries.mockRestore();
	}
});

it.each(["expiry", "withdrawal", "stop"] as const)(
	"does not commit an in-flight local decision after %s",
	async (change) => {
		const request = expiring();
		confirm(request);
		const { runner } = localMaintenance();
		const pending = runner.tick();
		if (change === "expiry") expire();
		if (change === "withdrawal")
			store.db
				.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?")
				.run(request.memoryId);
		if (change === "stop") await runner.stop();
		const report = await pending;
		if (change !== "stop") expect(report?.batch.coverage.recorded).toBe(0);
		await runner.stop();
		expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(0);
		expect(
			store.db.prepare("SELECT count(*) FROM project_learning_retry_slots").pluck().get(),
		).toBe(0);
	},
);

it.each(["before first tick", "after empty tick", "after populated tick"] as const)(
	"retires the injected owner permanently on identity mismatch %s",
	async (when) => {
		ensureLocalIdentitySwitchSchema(store.db);
		const actor = store.actorId;
		const setGeneration = store.db.prepare(`INSERT INTO local_identity_generation
			(id, actor_id, generation, updated_at) VALUES (1, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET actor_id = excluded.actor_id, generation = excluded.generation`);
		setGeneration.run(actor, 1, CLOCK);
		if (when === "after populated tick") confirm(input());
		const { runner, jobs } = localMaintenance();
		if (when !== "before first tick") await runner.tick();
		runner.start();
		expect(jobs.size).toBe(1);
		setGeneration.run("other-actor", 2, CLOCK);
		if (when === "before first tick") setGeneration.run(actor, 3, CLOCK);
		const queries = vi.spyOn(store.db, "prepare");
		try {
			expect(await runner.tick()).toBeUndefined();
			expect(queries.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(
				/learning_|memory_items/,
			);
		} finally {
			queries.mockRestore();
		}
		expect(jobs.size).toBe(0);
		if (when !== "before first tick") setGeneration.run(actor, 3, CLOCK);
		confirm(input());
		runner.start();
		expect(await runner.tick()).toBeUndefined();
		expect(jobs.size).toBe(0);
		const freshRunner = localMaintenance().runner;
		expect(await freshRunner.tick()).toMatchObject({ batch: { coverage: { recorded: 1 } } });
		await freshRunner.stop();
		await runner.stop();
	},
);

it("keeps a provider-recorded shadow claim out of the review queue", async () => {
	confirm(input());
	expect(await runConfirmation(() => "record")).toMatchObject({ coverage: { recorded: 1 } });
	expect(proposals()).toEqual([]);
});

it("records a valid confirmation even if the synthetic worker previously skipped it", async () => {
	confirm(input());
	expect(await runConfirmation(() => "skip")).toMatchObject({ coverage: { skipped: 1 } });
	const { runner } = localMaintenance();
	expect(await runner.tick()).toMatchObject({ batch: { coverage: { recorded: 1, unknown: 0 } } });
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(1);
	await runner.stop();
});

it.each(["scan", "retry"] as const)(
	"does not load source text when a selected %s receipt expires",
	async (selection) => {
		const request = expiring();
		const ids = confirm(request);
		const access = beginLearningAccess(store, REPO);
		const target = store.get(request.memoryId);
		if (!target?.import_key) throw new Error("missing fixture source");
		const span = {
			memoryImportKey: target.import_key,
			memoryRev: request.memoryRev,
			field: request.field,
			start: request.start,
			end: request.end,
		};
		if (selection === "retry") {
			const binding = access.startAttestedSource(
				{ span, ...ids, origin: request.kind },
				EXCERPT,
				(_text, proof) => proof,
			);
			if (!binding) throw new Error("missing fixture proof");
			const after = [target.updated_at, target.id] as const;
			access.writeRetryCheckpoint(
				{
					processorKey: "shadow-confirmed-revisions-v1",
					expectedGeneration: 0,
					cursorKey: JSON.stringify({ after }),
				},
				{
					id: target.id,
					rev: target.rev,
					failures: 1,
					at: Date.now(),
					bindingStamp: access.retryBindingStamp(binding),
				},
				binding,
			);
		}
		const method = selection === "scan" ? "nextRevision" : "findRetryRevision";
		const prototype = Object.getPrototypeOf(access) as typeof access;
		const original = prototype[method];
		const select = vi.spyOn(prototype, method).mockImplementation(function (
			this: typeof access,
			...args: never[]
		) {
			const row = Reflect.apply(original, this, args);
			if (row) expire();
			return row;
		});
		const queries = vi.spyOn(store.db, "prepare");
		const { runner } = localMaintenance();
		try {
			expect(await runner.tick()).toMatchObject({
				batch: { coverage: { recorded: 0, unknown: 0 } },
			});
			expect(new Date().toISOString()).toBe(EXPIRY);
			expect(queries.mock.calls.filter(([sql]) => sql.includes("memory_items.body_text"))).toEqual(
				[],
			);
			expect(store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get()).toBe(
				0,
			);
			expect(
				store.db
					.prepare(
						"SELECT count(*) FROM learning_source_refs WHERE revision_id GLOB 'shadow-progress:*'",
					)
					.pluck()
					.get(),
			).toBe(0);
		} finally {
			select.mockRestore();
			queries.mockRestore();
			await runner.stop();
		}
	},
);
