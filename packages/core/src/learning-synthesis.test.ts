import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import { recordLearningClaimEvidence } from "./learning-claim-store.js";
import {
	learningConfirmationAdapter,
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "./learning-confirmation.js";
import {
	createLearningConfirmationMaintenance,
	createProjectLearningMaintenance,
} from "./learning-confirmation-maintenance.js";
import type { LearningConfirmationInput } from "./learning-confirmation-store.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import { interpretGuidance, interpretLesson } from "./learning-meaning.js";
import { isLearningPilotStore, openLearningPilotStore } from "./learning-pilot-store.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import * as reviews from "./learning-review-repository.js";
import { beginLearningReview, confirmedLessonKey } from "./learning-review-repository.js";
import { runLearningShadowBatch } from "./learning-shadow-worker.js";
import { learningStandingIntent } from "./learning-standing-intent.js";
import {
	prepareSupervisedReconciliation,
	previewAutomaticReconciliation,
	previewGuidanceReconciliation,
	previewLearningSynthesis,
	previewModelReconciliation,
} from "./learning-synthesis.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";
import { MemoryStore } from "./store.js";

const REPO = "fixture/synthesis";
const CLOCK = "2026-06-01T00:00:00.000Z";
const EXPIRY = "2026-06-02T00:00:00.000Z";
const PERSONAL = "Everywhere, give brief progress updates.";
const LOCAL = "In this repo, keep status reports concise.";
const EXCEPTION = "In this repo on branch Release, send detailed status reports.";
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

it.each([
	[PERSONAL, "personal", "progress_detail", "brief"],
	[LOCAL, "project", "progress_detail", "brief"],
	[EXCEPTION, "project", "progress_detail", "detailed"],
	["I prefer short API timeouts.", "personal", "api_timeout", "short"],
	["In this repo, use long API timeouts.", "project", "api_timeout", "long"],
	["For this project, run focused tests first.", "project", "test_order", "targeted"],
	["Across all my projects, start with all tests.", "personal", "test_order", "full"],
	[
		"In this repository, prefer pnpm for package management instead.",
		"project",
		"package_manager",
		"pnpm",
	],
])("interprets a complete instruction: %s", (text, intent, decision, alternative) => {
	expect(interpretGuidance(text, { ...SCOPE, branch: "Release" })).toEqual({
		intent,
		decision,
		alternative,
	});
});

it.each([
	EXCEPTION,
	"In this repo, run focused tests.",
	"In this repo, do not run focused tests first.",
	"In this repo, run focused tests first just this time.",
	"In this repo, use npm.",
	"Everywhere, give brief progress updates?",
	"Give brief progress updates.",
	`${LOCAL}\n${PERSONAL}`,
])("abstains on incomplete, qualified or out-of-scope guidance: %s", (text) => {
	expect(interpretGuidance(text, { ...SCOPE, branch: "release" })).toBeUndefined();
});

let store: MemoryStore | undefined;
let directory: string | undefined;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(CLOCK));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
	if (store?.db.open) store.close();
	store = undefined;
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
});

function toggle(store: MemoryStore) {
	const delivery = beginLearningDelivery(store);
	const previous = delivery.preferences({ kind: "preferences" })?.adaptive;
	if (!previous) throw new Error("Missing preferences");
	expect(
		delivery.preferences({
			kind: "setAdaptive",
			binding: previous.binding,
			enabled: !previous.enabled,
		})?.adaptive.enabled,
	).toBe(!previous.enabled);
}

function fixture(mode: "pilot" | "disk" | "ordinary memory") {
	if (mode === "pilot") store = openLearningPilotStore();
	else {
		directory = mkdtempSync(join(tmpdir(), "synthesis-"));
		store = new MemoryStore(mode === "disk" ? join(directory, "fixture.sqlite") : ":memory:", {
			keysDir: join(directory, "keys"),
		});
	}
	toggle(store);
	return store;
}

function session(store: MemoryStore, repository = REPO) {
	return Number(
		store.db
			.prepare("INSERT INTO sessions(started_at, metadata_json) VALUES (?,?)")
			.run(CLOCK, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }))
			.lastInsertRowid,
	);
}

function confirm(
	store: MemoryStore,
	text: string,
	options: {
		branch?: string;
		sessionId?: number;
		validUntil?: string;
		suffix?: string;
		prefix?: string;
		repository?: string;
	},
) {
	const { repository = REPO, prefix = "" } = options;
	const sessionId = options.sessionId ?? session(store, repository);
	const ordinal = store.db
		.prepare("SELECT count(*) FROM project_learning_confirmations")
		.pluck()
		.get();
	const id = store.remember(
		sessionId,
		"decision",
		`Fixture ${ordinal}`,
		`${prefix}${text}${options.suffix ?? ""}`,
		0.8,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
	const item = store.get(id);
	if (!item?.import_key) throw new Error("Missing source");
	const input: LearningConfirmationInput = {
		repositoryIdentity: repository,
		memoryId: id,
		memoryRev: item.rev,
		field: "body_text",
		start: prefix.length,
		end: prefix.length + text.length,
		expectedExcerpt: text,
		kind: "explicit_request",
		applicability: {
			...SCOPE,
			projectKey: repository,
			branch: options.branch ?? null,
			validUntil: options.validUntil ?? null,
		},
		requestKey: `request-${id}`,
	};
	const token = previewLearningConfirmation(store, input);
	const { eventId } = recordLearningConfirmation(store, input, token);
	return { eventId, sessionId, memoryImportKey: item.import_key, memoryRev: item.rev };
}

async function passage(
	store: MemoryStore,
	text: string,
	options: Parameters<typeof confirm>[2] = {},
) {
	const item = confirm(store, text, options);
	const repository = options.repository ?? REPO;
	const pilot = isLearningPilotStore(store);
	const batch = await runLearningShadowBatch(store, {
		enabled: true,
		repositoryIdentity: repository,
		confirmedReceiptsOnly: true,
		confirmedExtraction: pilot ? () => "record" : undefined,
		...learningConfirmationAdapter(store, repository).worker,
	});
	expect(batch.coverage.recorded).toBe(1);
	const displayRevision = store.db
		.prepare(
			"SELECT display_revision FROM project_learning_review_proposals ORDER BY rowid DESC LIMIT 1",
		)
		.pluck()
		.get();
	if (typeof displayRevision !== "string") throw new Error("Missing display");
	if (pilot) {
		expect(beginLearningReview(store, repository).getCurrent(displayRevision)?.channel).toBe(
			"shadow",
		);
		return { ...item, displayRevision };
	}
	// The disk receipt worker creates a review. Register a separate shadow display
	// from its proven dependency without starting supervised extraction.
	const review = beginLearningReview(store, repository);
	const dependencies = review.getCurrent(displayRevision)?.dependencies;
	const claim = dependencies?.[0];
	if (!dependencies || !claim) throw new Error("Missing confirmed claim");
	const shadow = review.register({
		lessonKey: confirmedLessonKey(claim.claimRevisionId),
		presentationKey: "confirmed-passage-v1",
		channel: "shadow",
		dependencies,
	});
	if (!shadow) throw new Error("Missing shadow display");
	return { ...item, displayRevision: shadow.displayRevision };
}

it("blocks ordinary workers and both confirmation schedulers on the private pilot", async () => {
	const store = fixture("pilot");
	confirm(store, LOCAL, {});
	const options = { enabled: true, repositoryIdentity: REPO } as const;
	expect(createLearningConfirmationMaintenance(store, options)).toBeUndefined();
	const schedule = vi.fn(() => () => {});
	const supervisor = createProjectLearningMaintenance(store, {
		clock: { now: Date.now, schedule },
	});
	supervisor.start();
	await supervisor.stop();
	expect(schedule).not.toHaveBeenCalled();
	const provider = vi.fn(() => "record" as const);
	const worker = { ...options, ...learningConfirmationAdapter(store, REPO).worker, provider };
	for (const mode of [
		{},
		{ confirmedReceiptsOnly: true } as const,
		{ confirmedExtraction: provider },
	]) {
		expect((await runLearningShadowBatch(store, { ...worker, ...mode })).status).toBe("disabled");
	}
	expect(provider).not.toHaveBeenCalled();
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_review_proposals").pluck().get(),
	).toBe(0);
});

it.each(["disk", "ordinary memory"] as const)("rejects pilot extraction on %s", async (mode) => {
	const target = fixture(mode);
	confirm(target, LOCAL, {});
	const confirmedExtraction = vi.fn(() => "record" as const);
	const result = await runLearningShadowBatch(target, {
		enabled: true,
		repositoryIdentity: REPO,
		confirmedReceiptsOnly: true,
		confirmedExtraction,
		...learningConfirmationAdapter(target, REPO).worker,
	});
	expect(result.status).toBe("disabled");
	expect(confirmedExtraction).not.toHaveBeenCalled();
	expect(
		target.db.prepare("SELECT count(*) FROM project_learning_review_proposals").pluck().get(),
	).toBe(0);
});

it("uses only the injected pilot extractor and does not replay an abstention on sweep", async () => {
	const store = fixture("pilot");
	confirm(store, LOCAL, {});
	const provider = vi.fn(() => "record" as const);
	const confirmedExtraction = vi.fn(() => "skip" as const);
	const run = () =>
		runLearningShadowBatch(store, {
			enabled: true,
			repositoryIdentity: REPO,
			confirmedReceiptsOnly: true,
			confirmedExtraction,
			provider,
			rescanEveryMs: 1000,
			...learningConfirmationAdapter(store, REPO).worker,
		});
	expect((await run()).coverage.skipped).toBe(1);
	vi.setSystemTime(Date.now() + 1001);
	expect((await run()).coverage.skipped).toBe(0);
	expect(confirmedExtraction).toHaveBeenCalledOnce();
	expect(provider).not.toHaveBeenCalled();
});

it("refuses a real review even for a valid pilot shadow dependency", async () => {
	const store = fixture("pilot");
	const { displayRevision } = await passage(store, LOCAL);
	const review = beginLearningReview(store, REPO);
	const dependencies = review.getCurrent(displayRevision)?.dependencies;
	const claim = dependencies?.[0];
	if (!dependencies || !claim) throw new Error("Missing shadow dependency");
	expect(
		review.register({
			lessonKey: confirmedLessonKey(claim.claimRevisionId),
			presentationKey: "confirmed-passage-v1",
			channel: "review",
			dependencies,
		}),
	).toBeNull();
	expect(
		store.db.prepare("SELECT channel FROM project_learning_review_proposals").pluck().all(),
	).toEqual(["shadow"]);
});

it("keeps the confirmed scope and all opposing evidence when reordering a comparison", async () => {
	const store = fixture("pilot");
	const exception = await passage(store, EXCEPTION, { branch: "Release" });
	const personal = await passage(store, PERSONAL);
	const local = await passage(store, LOCAL);
	const ids = [exception.displayRevision, personal.displayRevision, local.displayRevision];
	const result = previewAutomaticReconciliation(store, REPO, ids);
	expect(result).toMatchObject({
		anchor: { intent: "personal", displayRevision: personal.displayRevision, scope: SCOPE },
		comparisons: [
			{ relation: "possible_project_exception", scope: { ...SCOPE, branch: "Release" } },
			{ relation: "project_support", scope: SCOPE },
		],
	});
	expect(previewAutomaticReconciliation(store, REPO, ids.toReversed())).toEqual(result);
	expect(previewLearningSynthesis(store, REPO, ids)).toBeNull();
	expect(previewAutomaticReconciliation(store, "fixture/other", ids)).toBeNull();
	const unrelated = await passage(store, "In this repo, run all tests first.");
	expect(
		previewAutomaticReconciliation(store, REPO, [...ids, unrelated.displayRevision]),
	).toBeNull();
});

it("withholds a one-off limit outside the selected passage before comparison", async () => {
	const store = fixture("pilot");
	const a = await passage(store, PERSONAL);
	const b = await passage(store, LOCAL, { suffix: " For this task only." });
	const ids = [a.displayRevision, b.displayRevision];
	const provider = vi.fn(async () => '{"choices":null}');
	expect(await previewModelReconciliation(store, REPO, ids, provider)).toBeNull();
	expect(provider).not.toHaveBeenCalled();
	expect(previewAutomaticReconciliation(store, REPO, ids)).toBeNull();
});

it("rejects duplicate display selections even with two independent roots", async () => {
	const store = fixture("pilot");
	const a = await passage(store, PERSONAL);
	const b = await passage(store, LOCAL);
	const ids = [a.displayRevision, a.displayRevision, b.displayRevision];
	expect(previewLearningSynthesis(store, REPO, ids)).toBeNull();
	expect(previewAutomaticReconciliation(store, REPO, ids)).toBeNull();
});

it("requires distinct sessions and rejects disjoint conditions and repeated roots", async () => {
	const store = fixture("pilot");
	const a = await passage(store, PERSONAL);
	const b = await passage(store, LOCAL, { sessionId: a.sessionId });
	const c = await passage(store, LOCAL, { branch: "release" });
	const d = await passage(store, LOCAL, { branch: "legacy" });
	for (const pair of [
		[a, a],
		[a, b],
		[c, d],
	]) {
		const ids = pair.map((item) => item.displayRevision);
		expect(previewLearningSynthesis(store, REPO, ids)).toBeNull();
		expect(previewAutomaticReconciliation(store, REPO, ids)).toBeNull();
	}
});

it("rejects a current compound claim even when the opposing evidence quotes the same act", async () => {
	const store = fixture("pilot");
	const a = await passage(store, LOCAL);
	const b = await passage(store, PERSONAL);
	const review = beginLearningReview(store, REPO);
	const dependencies = review.getCurrent(a.displayRevision)?.dependencies;
	const claim = dependencies?.[0];
	if (!dependencies || !claim) throw new Error("Missing confirmed claim");
	const { claimRevisionId } = claim;
	const source = beginLearningAccess(store, REPO).useShadowReads(
		(read) => read.revision(claimRevisionId, 64)?.source,
	);
	if (!source) throw new Error("Missing confirmed source");
	recordLearningClaimEvidence(store.db, claimRevisionId, { source, stance: "opposes" });
	const compound = review.register({
		lessonKey: confirmedLessonKey(claimRevisionId),
		presentationKey: "confirmed-passage-v1",
		channel: "shadow",
		dependencies,
	});
	if (!compound) throw new Error("Missing compound review");
	expect(review.getCurrent(compound.displayRevision)).not.toBeNull();
	expect(
		previewLearningSynthesis(store, REPO, [compound.displayRevision, b.displayRevision]),
	).toBeNull();
});

it("compares only live windows, broadest first", async () => {
	const store = fixture("pilot");
	const a = await passage(store, LOCAL);
	const b = await passage(store, LOCAL, { validUntil: EXPIRY });
	const ids = [a.displayRevision, b.displayRevision];
	// Simulate an otherwise valid review-channel proposal without writing one into the pilot.
	const review = beginLearningReview(store, REPO);
	const factory = vi.spyOn(reviews, "beginLearningReview").mockReturnValue({
		...review,
		getCurrent(id) {
			const current = review.getCurrent(id);
			return current && id === a.displayRevision ? { ...current, channel: "review" } : current;
		},
	});
	try {
		expect(previewLearningSynthesis(store, REPO, ids)).toBeNull();
	} finally {
		factory.mockRestore();
	}
	expect(previewLearningSynthesis(store, REPO, ids)?.comparisons[0]?.relation).toBe(
		"scoped_support",
	);
	expect(previewLearningSynthesis(store, REPO, ids.toReversed())).toBeNull();
	vi.setSystemTime(new Date(EXPIRY));
	expect(previewLearningSynthesis(store, REPO, ids)).toBeNull();
});

it("keeps a preference personal even when its conditions name a project", async () => {
	const store = fixture("pilot");
	const other = "fixture/other";
	const a = await passage(store, "In this repo, I prefer brief progress updates.");
	const b = await passage(store, LOCAL);
	const c = await passage(store, "I prefer detailed progress updates.", { repository: other });
	const d = await passage(store, LOCAL, { repository: other });
	const first = [a.displayRevision, b.displayRevision];
	const second = [c.displayRevision, d.displayRevision];
	expect(previewAutomaticReconciliation(store, REPO, first)).toMatchObject({
		anchor: { subject: "personal_preference", scope: { projectKey: REPO } },
		comparisons: [{ subject: "project_convention", relation: "project_support" }],
	});
	expect(previewAutomaticReconciliation(store, other, second)).toMatchObject({
		anchor: { subject: "personal_preference", scope: { projectKey: other } },
		comparisons: [{ subject: "project_convention", relation: "possible_project_exception" }],
	});
	for (const repository of [REPO, other]) {
		expect(
			previewAutomaticReconciliation(store, repository, [a.displayRevision, d.displayRevision]),
		).toBeNull();
	}
});

it("does not reuse one speaker's confirmed preference under a different identity", async () => {
	vi.stubEnv("CODEMEM_ACTOR_ID", "fixture-first");
	const first = fixture("pilot");
	const a = await passage(first, "I prefer brief status updates.");
	const b = await passage(first, LOCAL);
	const ids = [a.displayRevision, b.displayRevision];
	expect(previewAutomaticReconciliation(first, REPO, ids)?.comparisons[0]?.relation).toBe(
		"project_support",
	);
	vi.stubEnv("CODEMEM_ACTOR_ID", "fixture-second");
	try {
		expect(() => previewAutomaticReconciliation(first, REPO, ids)).toThrow(
			SemanticIdentityChangedError,
		);
	} finally {
		first.close();
	}
	const second = fixture("pilot");
	const c = await passage(second, "I prefer detailed status updates.");
	const d = await passage(second, LOCAL);
	expect(previewAutomaticReconciliation(second, REPO, ids)).toBeNull();
	expect(
		previewAutomaticReconciliation(second, REPO, [c.displayRevision, d.displayRevision])
			?.comparisons[0]?.relation,
	).toBe("possible_project_exception");
});

it.each([
	{ prefix: "Alex wrote the following. ", suffix: "" },
	{ prefix: "", suffix: " That is what Alex said." },
	{ prefix: "", suffix: " Only while debugging." },
])("requires a standalone personal statement: %j", async (surrounding) => {
	const store = fixture("pilot");
	const a = await passage(store, "I prefer brief progress updates.", surrounding);
	const b = await passage(store, LOCAL);
	expect(readLearningReviewDetail(store, REPO, a.displayRevision)?.claims[0]?.subject).toBe(
		"unknown",
	);
	expect(
		previewAutomaticReconciliation(store, REPO, [a.displayRevision, b.displayRevision]),
	).toBeNull();
});

it("retains a complete project instruction between separate sentences", async () => {
	const store = fixture("pilot");
	const a = await passage(store, LOCAL, { prefix: "Context. ", suffix: " More context." });
	expect(readLearningReviewDetail(store, REPO, a.displayRevision)?.claims[0]?.subject).toBe(
		"project_convention",
	);
});

it.each([".", " ", "\n"])("retains project guidance before %j", (suffix) => {
	const excerpt = LOCAL.slice(0, -1);
	expect(
		interpretLesson(
			{ excerpt, start: 0, end: excerpt.length },
			{
				field: excerpt + suffix,
				repository: REPO,
				confirmedScope: SCOPE,
			},
		).subject,
	).toBe("project_convention");
});

it("compares unfamiliar wording offline without adopting the annotated intent", async () => {
	const store = fixture("pilot");
	const a = await passage(store, "Keep updates punchy.");
	const b = await passage(store, "Avoid long progress reports.");
	const labels = [a, b].map(({ displayRevision, eventId }, i) => ({
		displayRevision,
		eventId,
		intent: i === 0 ? "personal" : "project",
		decision: "detail",
		alternative: "short",
	}));
	const result = previewGuidanceReconciliation(store, REPO, labels);
	expect(result).toMatchObject({
		anchor: { subject: "unknown", intent: undefined },
		comparisons: [{ subject: "unknown", intent: undefined, relation: "reinforcement" }],
	});
	expect(
		previewAutomaticReconciliation(store, REPO, [a.displayRevision, b.displayRevision]),
	).toBeNull();
});

it.each([
	["José prefers tabs.", "other_preference", ""],
	["Alex Smith prefers tabs.", "other_preference", ""],
	["Alex prefers short API timeouts.", "other_preference", ""],
	["My teammate Alex prefers tabs.", "other_preference", ""],
	["Our teammate prefers brief progress updates.", "other_preference", ""],
	["@alex prefers brief progress updates.", "other_preference", ""],
	["My teammate Alex prefers short API timeouts.", "other_preference", ""],
	["Nobody prefers short API timeouts.", "unknown", ""],
	["My teammate prefers detailed status reports.", "other_preference", ""],
	["The API timeout is 30 seconds.", "fact", ""],
	["This repo uses pnpm as its package manager.", "fact", ""],
	["The user prefers brief progress updates.", "unknown", ""],
	["I prefer brief progress updates.", "unknown", "Alex said: "],
	[LOCAL, "unknown", "Their suggestion: "],
	["In this repo on branch Release, give brief progress updates.", "unknown", ""],
])(
	"keeps %s as review evidence without assigning it as guidance",
	async (text, subject, prefix) => {
		const store = fixture("pilot");
		const a = await passage(store, text, { prefix });
		const b = await passage(store, PERSONAL);
		const ids = [a.displayRevision, b.displayRevision];
		const detail = readLearningReviewDetail(store, REPO, a.displayRevision);
		expect(detail?.claims).toMatchObject([{ subject, source: { excerpt: text } }]);
		expect(previewLearningSynthesis(store, REPO, ids)).toBeNull();
		expect(previewAutomaticReconciliation(store, REPO, ids)).toBeNull();
		const labels = [a, b].map(({ displayRevision, eventId }) => ({
			displayRevision,
			eventId,
			intent: "personal",
			decision: "detail",
			alternative: "short",
		}));
		const comparison = previewGuidanceReconciliation(store, REPO, labels);
		if (subject === "unknown") {
			expect(comparison?.anchor).toMatchObject({ subject: "unknown", intent: undefined });
			expect(comparison?.comparisons[0]?.intent).toBe("personal");
			return;
		}
		expect(comparison).toBeNull();
		const provider = vi.fn(async () => "{}");
		expect(await previewModelReconciliation(store, REPO, ids, provider)).toBeNull();
		expect(provider).not.toHaveBeenCalled();
	},
);

it("binds human judgements to current events without accepting scope edits", async () => {
	const store = fixture("pilot");
	const a = await passage(store, PERSONAL);
	const b = await passage(store, LOCAL);
	const labels = [a, b].map(({ eventId, displayRevision }) => ({
		eventId,
		displayRevision,
		decision: "detail",
		alternative: "short",
		intent: displayRevision === a.displayRevision ? "personal" : "project",
	}));
	expect(previewGuidanceReconciliation(store, REPO, labels)?.comparisons[0]?.relation).toBe(
		"project_support",
	);
	for (const change of [
		{ eventId: a.eventId },
		{ scope: {} },
		{ decision: "order" },
		{ intent: "personal" },
	]) {
		expect(
			previewGuidanceReconciliation(store, REPO, [labels[0], { ...labels[1], ...change }]),
		).toBeNull();
	}
	store.db.prepare("DELETE FROM project_learning_confirmations WHERE event_id=?").run(a.eventId);
	expect(previewGuidanceReconciliation(store, REPO, labels)).toBeNull();
});

it("limits synthetic choices to comparisons and rejects a stale response", async () => {
	const store = fixture("pilot");
	const a = await passage(store, PERSONAL);
	const b = await passage(store, EXCEPTION, { branch: "Release" });
	const ids = [b.displayRevision, a.displayRevision];
	const choices = [PERSONAL, EXCEPTION].map((excerpt, index) => ({
		excerpt,
		index,
		choice: index,
	}));
	const reply = JSON.stringify({ choices });
	const preview = (answer: string) =>
		previewModelReconciliation(store, REPO, ids, async () => answer);
	expect((await preview(reply))?.comparisons).toMatchObject([
		{ relation: "possible_exception", scope: { ...SCOPE, branch: "Release" } },
	]);
	expect(await preview(JSON.stringify({ choices, approve: true }))).toBeNull();
	const pending = preview(reply);
	toggle(store);
	toggle(store);
	expect(await pending).toBeNull();
	expect(
		store.db.prepare("SELECT count(*) FROM project_learning_review_decisions").pluck().get(),
	).toBe(0);
});

async function supervised() {
	const store = fixture("disk");
	const a = await passage(store, PERSONAL);
	const b = await passage(store, LOCAL);
	const standing = learningStandingIntent(store);
	const first = standing.preview(REPO, a);
	if (!first) throw new Error("Missing standing preview");
	expect(first.confirm("standing_project")).toBe(true);
	const project = {
		repository: REPO,
		owner: first.display.act.ownerStamp,
		version: Number(
			store.db.prepare("SELECT version FROM local_adaptive_learning WHERE id=1").pluck().get(),
		),
	};
	const controller = new AbortController();
	const prepare = (overrides = {}) =>
		prepareSupervisedReconciliation(store, { ...project, ...overrides }, controller.signal);
	expect(prepare()).toBeUndefined();
	expect(standing.preview(REPO, b)?.confirm("standing_project")).toBe(true);
	const read = prepare();
	if (!read) throw new Error("Missing supervised reader");
	expect(read()?.comparisons[0]?.relation).toBe("project_support");
	return { store, a, standing, controller, prepare, read };
}

it("invalidates a supervised reader after withdrawal even if permission returns", async () => {
	const { a, standing, prepare, read } = await supervised();
	expect(prepare({ owner: "unrelated" })).toBeUndefined();
	expect(prepare({ version: -1 })).toBeUndefined();
	expect(standing.preview(REPO, a)?.confirm("withdraw")).toBe(true);
	expect(read()).toBeNull();
	expect(standing.preview(REPO, a)?.confirm("standing_project")).toBe(true);
	expect(read()).toBeNull();
	expect(prepare()?.()?.comparisons).toHaveLength(1);
});

it("rechecks all supervised displays and does not expose disk data through pilot previews", async () => {
	const { store, controller, prepare, read } = await supervised();
	const ids = store.db
		.prepare(
			"SELECT display_revision FROM project_learning_review_proposals WHERE channel='shadow'",
		)
		.pluck()
		.all()
		.map(String);
	expect(previewAutomaticReconciliation(store, REPO, ids)).toBeNull();
	expect(store.db.transaction(() => read())()).toBeNull();
	expect(read()).not.toBeNull();
	const c = await passage(store, EXCEPTION, { branch: "Release" });
	expect(read()).toBeNull();
	expect(learningStandingIntent(store).preview(REPO, c)?.confirm("standing_project")).toBe(true);
	expect(read()).toBeNull();
	const fresh = prepare();
	expect(fresh?.()?.comparisons).toHaveLength(2);
	controller.abort();
	expect(fresh?.()).toBeNull();
});
