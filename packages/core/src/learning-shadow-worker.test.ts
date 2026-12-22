import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import { rewindCaptureCheck } from "./learning-capture-fixtures.js";
import { learningExtraction } from "./learning-extraction.js";
import { type LearningShadowOptions, runLearningShadowBatch } from "./learning-shadow-worker.js";
import type { LearningEventLink } from "./learning-signals.js";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { prepareOfflineScopeServingStore } from "./offline-serving-preparation.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	applySchemaMigrations,
	assertStoreUsableByThisCodemem,
	SCHEMA_MIGRATIONS,
} from "./schema-migrations.js";
import { MemoryStore } from "./store.js";

const REPO = "fixture/repository";
const OTHER = "other/repository";
const TIME = "2026-01-01T00:00:00.000Z";
const NEXT = "2026-01-02T00:00:00.000Z";
const PROCESSOR = "shadow-revisions-v1";
const RECORD = () => "record" as const;
type Provider = NonNullable<LearningShadowOptions["provider"]>;

const links = new Map<string, LearningEventLink>();
let dir: string;
let store: MemoryStore;
const open = (name = "shadow") =>
	new MemoryStore(join(dir, `${name}.sqlite`), { keysDir: join(dir, "keys") });
const saved = () => beginLearningAccess(store, REPO).readCheckpoint(PROCESSOR);
const retry = () => beginLearningAccess(store, REPO).readShadowProgress(PROCESSOR).retry;
const claims = () => store.db.prepare("SELECT * FROM learning_claim_revisions").all();
const evidenceCount = () =>
	store.db.prepare("SELECT COUNT(*) FROM learning_claim_evidence").pluck().get();
const erase = (id: number) => store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
const withdraw = (id: number) =>
	store.db.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?").run(id);

const options = {
	enabled: true,
	repositoryIdentity: REPO,
	provider: RECORD,
	trustedLinks: ({ memoryImportKey }: { memoryImportKey: string }) => {
		const link = links.get(memoryImportKey);
		return link ? [link] : [];
	},
};
const run = (overrides: Partial<LearningShadowOptions> = {}, target = store) =>
	runLearningShadowBatch(target, { ...options, ...overrides });

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "learning-shadow-"));
	links.clear();
	store = open();
});
afterEach(() => {
	vi.useRealTimers();
	if (store.db.open) store.close();
	rmSync(dir, { recursive: true, force: true });
});

it("persists the first rescan deadline for a legacy cursor across idle restart", async () => {
	const late = add("Late on a legacy cursor");
	links.clear();
	await run();
	let now = Date.parse(TIME);
	const schedule = { now: () => now, rescanEveryMs: 100 };
	expect((await run(schedule)).status).toBe("caught_up");
	store.close();
	store = open();
	links.set(late.link.span.memoryImportKey, late.link);
	now += 100;
	expect((await run(schedule)).coverage.recorded).toBe(1);
});

it("visits new evidence after the sweep boundary consumes the final visit", async () => {
	for (const text of ["One", "Two", "Three"]) add(text);
	let now = Date.parse(TIME);
	const schedule = { now: () => now, rescanEveryMs: 100 };
	await run(schedule);
	add("Fourth");
	now += 100;
	expect((await run({ ...schedule, batchSize: 1 })).status).toBe("budget_exhausted");
	store.close();
	store = open();
	now += 100;
	expect((await run({ ...schedule, batchSize: 1 })).coverage.recorded).toBe(1);
	expect(claims()).toHaveLength(4);
});

it("waits a full interval after a forward batch finishes an interrupted sweep", async () => {
	const late = add("Late evidence");
	links.clear();
	let now = Date.parse(TIME);
	const schedule = { now: () => now, rescanEveryMs: 100 };
	await run(schedule);
	links.set(late.link.span.memoryImportKey, late.link);
	now += 100;
	expect((await run({ ...schedule, batchSize: 1 })).status).toBe("budget_exhausted");
	expect((await run({ now: schedule.now })).status).toBe("caught_up");
	const trustedApplicability = vi.fn(() => reviewScope);
	await run({ ...schedule, trustedApplicability });
	expect(trustedApplicability).not.toHaveBeenCalled();
	now += 100;
	await run({ ...schedule, trustedApplicability });
	expect(trustedApplicability).toHaveBeenCalledTimes(1);
});

it("adds a newly active condition to the original claim without repeating inference", async () => {
	add("Evidence with a late condition");
	let now = Date.parse(TIME);
	const provider = vi.fn<Provider>(RECORD);
	const schedule = { provider, now: () => now, rescanEveryMs: 100 };
	await run(schedule);
	const count = () =>
		store.db.prepare("SELECT count(*) FROM learning_claim_applicability").pluck().get();
	now += 100;
	await run({ ...schedule, trustedApplicability: () => ({ ...reviewScope, validFrom: NEXT }) });
	expect(count()).toBe(0);
	now += 100;
	await run({ ...schedule, trustedApplicability: () => reviewScope });
	expect(count()).toBe(1);
	expect(claims()).toHaveLength(1);
	expect(provider).toHaveBeenCalledTimes(1);
});

it.each(["backoff", "exhausted"] as const)(
	"preserves %s when a retry moves beyond the sweep fence",
	async (mode) => {
		const moved = add("Will be retried");
		links.clear();
		let now = Date.parse(TIME);
		const provider = vi.fn<Provider>(() => "unavailable");
		const settings = { now: () => now, rescanEveryMs: 100, provider };
		await run(settings);
		links.set(moved.link.span.memoryImportKey, moved.link);
		now += 100;
		let pending = await run(settings);
		for (const delay of mode === "exhausted"
			? [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]
			: []) {
			now += delay;
			pending = await run(settings);
		}
		expect(pending.status).toBe(mode === "exhausted" ? "retry_exhausted" : "provider_pending");
		const attempts = provider.mock.calls.length;
		store.db.prepare("UPDATE memory_items SET updated_at = ? WHERE id = ?").run(NEXT, moved.id);
		expect(await run(settings)).toEqual(pending);
		expect(provider).toHaveBeenCalledTimes(attempts);
	},
);

const reviewScope = {
	version: 1,
	projectKey: REPO,
	taskKey: "build",
	branch: null,
	tool: null,
	toolVersion: null,
	environment: null,
	validFrom: TIME,
	validUntil: NEXT,
};

it("never replaces an exhausted sweep retry with an intervening failure", async () => {
	const a = add("A");
	links.clear();
	let now = Date.parse(TIME);
	let ready = false;
	const provider = vi.fn<Provider>(() => (ready ? "record" : "unavailable"));
	const settings = { now: () => now, rescanEveryMs: 100, provider };
	await run(settings);
	add("B");
	links.set(a.link.span.memoryImportKey, a.link);
	now += 100;
	await run(settings);
	for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]) {
		now += delay;
		await run(settings);
	}
	store.db.prepare("UPDATE memory_items SET updated_at = ? WHERE id = ?").run(NEXT, a.id);
	await run(settings);
	now += 1_000;
	ready = true;
	await run(settings);
	expect(provider.mock.calls.filter(([text]) => text === "A")).toHaveLength(8);
	await run({ ...settings, resumeExhausted: true });
	expect(claims()).toHaveLength(2);
});

it.each(["backward move", "removal", "edit"] as const)(
	"resolves a retry after %s without losing intervening forward work",
	async (change) => {
		add("Prior");
		const a = add("A");
		add("Later");
		let now = Date.parse(TIME);
		const provider = vi.fn<Provider>((text) => (text === "A" ? "unavailable" : "record"));
		const settings = { now: () => now, provider };
		await run(settings);
		if (change === "removal") erase(a.id);
		else if (change === "backward move")
			store.db
				.prepare("UPDATE memory_items SET updated_at = '2025-12-31T00:00:00.000Z' WHERE id = ?")
				.run(a.id);
		else {
			store.db
				.prepare("UPDATE memory_items SET rev = rev + 1, body_text = 'Edited' WHERE id = ?")
				.run(a.id);
			links.set(a.link.span.memoryImportKey, {
				...a.link,
				excerpt: "Edited",
				span: { ...a.link.span, memoryRev: a.link.span.memoryRev + 1, end: 6 },
			});
		}
		if (change !== "backward move") expect(retry()).toBeUndefined();
		now += 1_000;
		provider.mockImplementation(RECORD);
		expect((await run(settings)).status).toBe("caught_up");
		const expected =
			change === "removal"
				? ["Prior", "A", "Later"]
				: ["Prior", "A", change === "edit" ? "Edited" : "A", "Later"];
		expect(provider.mock.calls.map(([text]) => text)).toEqual(expected);
	},
);

it("does not resubmit a still-valid source merely because its last stored scope expired", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(TIME));
	add("An already recorded claim");
	const provider = vi.fn<Provider>(RECORD);
	const settings = { provider, rescanEveryMs: 100, trustedApplicability: () => reviewScope };
	expect((await run(settings)).coverage.recorded).toBe(1);
	vi.setSystemTime(new Date(NEXT));
	expect((await run(settings)).coverage.recorded).toBe(0);
	expect(provider).toHaveBeenCalledTimes(1);
});

it("uses the supplied clock after the applicability input rather than the wall clock", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(TIME));
	let now = Date.parse(TIME);
	add("Still eligible as an ordinary claim");
	await run({
		now: () => now,
		trustedApplicability: () => {
			now = Date.parse(NEXT);
			return reviewScope;
		},
	});
	expect(claims()).toHaveLength(1);
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_applicability").pluck().get()).toBe(
		0,
	);
});

function add(body: string, repository = REPO) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'same-name', ?)")
		.run(TIME, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository })).lastInsertRowid;
	const id = store.remember(
		Number(session),
		"decision",
		`Decision ${session}`,
		body,
		0.5,
		[],
		{
			actor_id: store.actorId,
			visibility: "private",
			origin_kind: "explicit_approval",
		},
		{ replicate: false },
	);
	store.db.prepare("UPDATE memory_items SET updated_at = ? WHERE id = ?").run(TIME, id);
	const revision = store.db
		.prepare<[number], { memoryImportKey: string; memoryRev: number }>(
			"SELECT import_key AS memoryImportKey, rev AS memoryRev FROM memory_items WHERE id = ?",
		)
		.get(id);
	if (!revision) throw new Error("Missing synthetic memory");
	const link: LearningEventLink = {
		actor: "user",
		kind: "correction",
		excerpt: body,
		eventId: `event-${id}`,
		rootInteractionId: `root-${id}`,
		span: { ...revision, field: "body_text", start: 0, end: body.length },
	};
	links.set(revision.memoryImportKey, link);
	return { id, link };
}

function extraction(extract: Parameters<typeof learningExtraction>[1]) {
	return learningExtraction(
		(revision) =>
			options.trustedLinks(revision).map((link) => ({
				link,
				intent: "standing_project" as const,
			})),
		extract,
	);
}

it("extracts only a verified project passage and resumes after the row budget without repeating it", async () => {
	const excerpt = "For migrations only, run the full suite first.";
	const { link } = add(`Private note. ${excerpt}`);
	links.set(link.span.memoryImportKey, {
		...link,
		excerpt,
		span: { ...link.span, start: "Private note. ".length },
	});
	add("Skip the legacy formatter.");
	add("Other project", OTHER);
	const extract = vi.fn(async ({ observation }: { observation: string }) =>
		JSON.stringify({ lesson: { excerpt: JSON.parse(observation).text } }),
	);
	const settings = { ...extraction(extract), batchSize: 1 };
	expect((await run(settings)).coverage.recorded).toBe(1);
	expect(extract).toHaveBeenCalledExactlyOnceWith({
		instructions: expect.any(String),
		observation: JSON.stringify({ text: excerpt }),
		reasoningEffort: "high",
		signal: expect.any(AbortSignal),
	});
	store.close();
	store = open();
	expect((await run(settings)).coverage.recorded).toBe(1);
	expect((await run(settings)).status).toBe("caught_up");
	expect(extract).toHaveBeenCalledTimes(2);
	expect(claims()).toHaveLength(2);
	expect(claims()).toContainEqual(
		expect.objectContaining({ origin: "correction", event_id: link.eventId }),
	);
});

it("withholds one-off, uncertain and conflicting acts even if the model would promote them", async () => {
	const once = add("Just for this one run, skip the slow suite.");
	const uncertain = add("Try the formatter.");
	add("Run targeted tests first.");
	const extract = vi.fn(async () => JSON.stringify({ lesson: { excerpt: once.link.excerpt } }));
	const settings = learningExtraction((revision) => {
		const [link] = options.trustedLinks(revision);
		if (!link) return [];
		if (link === once.link) return [{ link, intent: "one_off" }];
		if (link === uncertain.link) return [{ link, intent: "unknown" }];
		return [
			{ link, intent: "standing_project" },
			{ link, intent: "one_off" },
		];
	}, extract);
	await run(settings);
	expect(extract).not.toHaveBeenCalled();
	expect(claims()).toEqual([]);
});

it.each([
	"My teammate Alex prefers short API timeouts.",
	"The service timeout is 30 seconds.",
	"Alex prefers short API timeouts.",
	"José prefers tabs.",
	"Alex Smith prefers tabs.",
	"My teammate Alex prefers tabs.",
	"Our teammate prefers brief progress updates.",
])("does not extract a project instruction from a description: %s", async (text) => {
	add(text);
	const extract = vi.fn(async () => JSON.stringify({ lesson: { excerpt: text } }));
	await run(extraction(extract));
	expect(extract).not.toHaveBeenCalled();
	expect(claims()).toEqual([]);
});

it.each([null, { excerpt: "Run the full suite first." }])(
	"skips abstentions and missing conditions: %j",
	async (lesson) => {
		add("For migrations only, run the full suite first.");
		const settings = extraction(async () => JSON.stringify({ lesson }));
		expect((await run(settings)).coverage.skipped).toBe(1);
		expect(claims()).toEqual([]);
		expect(retry()).toBeUndefined();
	},
);

it("retries invalid extraction after restart and rejects a model-supplied replacement", async () => {
	const excerpt = "Use the repo formatter instead.";
	add(excerpt);
	const extract = vi
		.fn(async () => JSON.stringify({ lesson: { excerpt } }))
		.mockResolvedValueOnce("invalid JSON")
		.mockResolvedValueOnce(JSON.stringify({ lesson: { excerpt, replaces: "another-claim" } }));
	let now = 0;
	const settings = { ...extraction(extract), now: () => now };
	expect((await run(settings)).status).toBe("provider_pending");
	store.close();
	store = open();
	await run(settings);
	expect(extract).toHaveBeenCalledOnce();
	now = 1000;
	expect((await run(settings)).status).toBe("provider_pending");
	expect(claims()).toEqual([]);
	now = 3000;
	expect((await run(settings)).coverage.recorded).toBe(1);
	expect(extract).toHaveBeenCalledTimes(3);
});

it("discards an exact model answer when the source loses access during extraction", async () => {
	const { id, link } = add("Use the project wrapper.");
	const deferred = Promise.withResolvers<string>();
	const extract = vi.fn(() => deferred.promise);
	const pending = run(extraction(extract));
	expect(extract).toHaveBeenCalledOnce();
	withdraw(id);
	deferred.resolve(JSON.stringify({ lesson: { excerpt: link.excerpt } }));
	await pending;
	expect(claims()).toEqual([]);
});

it("defaults off and sends only the separately attested excerpt when enabled", async () => {
	const item = add("Summary: Run the check first.");
	const excerpt = "Run the check first.";
	links.set(item.link.span.memoryImportKey, {
		...item.link,
		excerpt,
		span: { ...item.link.span, start: "Summary: ".length },
	});
	links.delete(add("The user approved this.").link.span.memoryImportKey);
	add("Other project", OTHER);
	const provider = vi.fn<Provider>(RECORD);
	expect(await run({ enabled: undefined, provider })).toMatchObject({ status: "disabled" });
	expect(saved()).toBeNull();
	const result = await run({ provider });
	expect(result).toEqual({
		status: "caught_up",
		coverage: { recorded: 1, skipped: 0, unknown: 1, verified: 1 },
	});
	expect(provider).toHaveBeenCalledExactlyOnceWith(excerpt, expect.any(AbortSignal));
	expect(claims()).toEqual([
		expect.objectContaining({ origin: "correction", event_id: item.link.eventId }),
	]);
	expect(evidenceCount()).toBe(1);
});

it.each([
	"stale",
	"ambiguous",
	"oversized",
	"out-of-range",
	"rootless",
	"eventless",
	"indirect",
] as const)("never sends or records a %s attestation", async (kind) => {
	const { link } = add(kind === "oversized" ? "x".repeat(16_385) : "A correction");
	const invalid: Record<typeof kind, LearningEventLink[]> = {
		stale: [{ ...link, span: { ...link.span, memoryRev: link.span.memoryRev + 1 } }],
		ambiguous: [link, { ...link, eventId: "competing-event" }],
		oversized: [link],
		"out-of-range": [{ ...link, span: { ...link.span, end: link.span.end + 1 } }],
		rootless: [{ ...link, rootInteractionId: null }],
		eventless: [{ ...link, eventId: "" }],
		indirect: [{ ...link, actor: "indirect", kind: "echo" }],
	};
	const provider = vi.fn<Provider>(RECORD);
	expect(await run({ provider, trustedLinks: () => invalid[kind] })).toMatchObject({
		status: "caught_up",
		coverage: { recorded: 0, verified: 0, unknown: 1 },
	});
	expect(provider).not.toHaveBeenCalled();
	expect(claims()).toEqual([]);
});

it.each(["foreign", "erased"] as const)(
	"does not spend a slot on a local-scope %s row",
	async (kind) => {
		const pass = async ({ hidden }: { hidden: boolean }) => {
			if (hidden && kind === "foreign") {
				const { link } = add("Foreign");
				store.db
					.transaction(() =>
						recordForeignMemoryRevision(store.db, link.span.memoryImportKey, "import"),
					)
					.immediate();
			}
			if (hidden && kind === "erased") {
				const first = add("Erased");
				beginLearningAccess(store, REPO).readSource(first.link.span, first.link);
				erase(first.id);
				const copy = add("Erased");
				links.set(copy.link.span.memoryImportKey, { ...first.link, span: copy.link.span });
			}
			add("Visible");
			const provider = vi.fn<Provider>(RECORD);
			const settings = { batchSize: 1, provider };
			const results = [await run(settings), await run(settings)];
			expect(provider).toHaveBeenCalledExactlyOnceWith("Visible", expect.any(AbortSignal));
			return results;
		};
		const baseline = await pass({ hidden: false });
		store.close();
		store = open("with-hidden");
		expect(await pass({ hidden: true })).toEqual(baseline);
		expect(baseline[1]?.status).toBe("caught_up");
	},
);

it.each(["deadline", "cancel"] as const)(
	"ends on %s without advancing or charging retry",
	async (mode) => {
		add("Waiting for the provider");
		const controller = new AbortController();
		const provider = vi.fn<Provider>(
			(_, signal) =>
				new Promise((resolve) => {
					signal.addEventListener("abort", () => resolve("unavailable"), { once: true });
				}),
		);
		const batch = run({
			provider,
			signal: controller.signal,
			maxRuntimeMs: mode === "deadline" ? 150 : 5_000,
		});
		if (mode === "cancel") controller.abort();
		const result = await batch;
		expect(result).toMatchObject({
			status: mode === "deadline" ? "budget_exhausted" : "cancelled",
		});
		expect(result).not.toHaveProperty("retryAt");
		expect(provider).toHaveBeenCalledTimes(1);
		expect(saved()).toBeNull();
	},
);

it("checks after the retry clock and starts the provider under authorization without waiting under lock", async () => {
	const item = add("Retry subject");
	await run({ provider: () => "unavailable", now: () => 0 });
	const provider = vi.fn<Provider>(RECORD);
	const result = await run({
		provider,
		now: () => {
			withdraw(item.id);
			return 2_000;
		},
	});
	expect(result.status).toBe("caught_up");
	expect(provider).not.toHaveBeenCalled();
	add("Permitted source");
	let locked = false;
	const deferred = Promise.withResolvers<"record">();
	const batch = run({
		provider: () => {
			locked = store.db.inTransaction;
			return deferred.promise;
		},
	});
	expect(locked).toBe(true);
	expect(store.db.inTransaction).toBe(false);
	deferred.resolve("record");
	await batch;
});

it.each(["record", "skip", "unavailable"] as const)(
	"drops revoked contributions after %s",
	async (decision) => {
		const earlier = add("Earlier");
		if (decision === "skip") links.delete(earlier.link.span.memoryImportKey);
		const later = add("Later");
		add("Survivor");
		const result = await run({
			provider: (text) => {
				if (text === "Earlier" && decision === "unavailable") return "skip";
				if (text !== "Later") return "record";
				withdraw(earlier.id);
				withdraw(later.id);
				return decision;
			},
		});
		expect(result).toEqual({
			status: "caught_up",
			coverage: { recorded: 1, verified: 1, skipped: 0, unknown: 0 },
		});
		expect(claims()).toHaveLength(1);
	},
);

it.each([REPO, OTHER])(
	"restarts after erasure in %s without recounting skipped or unknown rows",
	async (repo) => {
		add("Skipped");
		links.delete(add("Unknown").link.span.memoryImportKey);
		await run({ batchSize: 2, provider: () => "skip" });
		const erased = add("Erase", repo);
		beginLearningAccess(store, repo).readSource(erased.link.span, erased.link);
		add("Visible");
		const deferred = Promise.withResolvers<"record">();
		const provider = vi.fn<Provider>(() => deferred.promise);
		const pending = run({ provider });
		erase(erased.id);
		expect(saved()).toEqual({ generation: 3, cursorKey: null });
		deferred.resolve("record");
		expect(await pending).toEqual({
			status: "caught_up",
			coverage: { recorded: 1, skipped: 0, unknown: 0, verified: 1 },
		});
		expect(provider.mock.calls.map(([text]) => text)).toEqual(
			repo === REPO ? ["Erase", "Visible"] : ["Visible"],
		);
		expect(saved()?.generation).toBeGreaterThan(3);
	},
);

it("rolls back on interruption, resumes across ties and ignores timestamp-only changes", async () => {
	const a = add("First");
	add("Second");
	const provider = vi.fn<Provider>(RECORD);
	store.db.exec(`CREATE TEMP TRIGGER interrupt_learning BEFORE INSERT ON learning_claim_revisions
		BEGIN SELECT RAISE(ABORT, 'interrupted write'); END`);
	await expect(run()).rejects.toThrow("interrupted write");
	expect(saved()).toBeNull();
	store.close();
	store = open();
	expect(await run({ batchSize: 1, provider })).toMatchObject({ status: "budget_exhausted" });
	store.close();
	store = open();
	expect(await run({ batchSize: 1, provider })).toMatchObject({ status: "budget_exhausted" });
	store.db.prepare("UPDATE memory_items SET updated_at = ? WHERE id = ?").run(NEXT, a.id);
	expect(await run({ batchSize: 1, provider })).toMatchObject({
		status: "caught_up",
		coverage: { recorded: 0 },
	});
	expect(provider.mock.calls.map(([text]) => text)).toEqual(["First", "Second"]);
});

it("keeps an in-flight edit at the same key pending and processes the new revision", async () => {
	const { id, link } = add("Before");
	const deferred = Promise.withResolvers<"record">();
	const pending = run({ provider: () => deferred.promise });
	store.db
		.prepare("UPDATE memory_items SET rev = rev + 1, body_text = 'After' WHERE id = ?")
		.run(id);
	deferred.resolve("record");
	expect(await pending).toMatchObject({ status: "conflict" });
	expect(saved()).toBeNull();
	links.set(link.span.memoryImportKey, {
		...link,
		excerpt: "After",
		span: { ...link.span, memoryRev: link.span.memoryRev + 1, end: 5 },
	});
	const provider = vi.fn<Provider>(RECORD);
	expect(await run({ provider })).toMatchObject({ coverage: { recorded: 1 } });
	expect(provider).toHaveBeenCalledExactlyOnceWith("After", expect.any(AbortSignal));
});

it.each(["skip", "record"] as const)(
	"rolls back the loser when another worker commits %s",
	async (decision) => {
		add("First");
		add("Next");
		const deferred = Promise.withResolvers<"record">();
		const pending = run({ provider: () => deferred.promise });
		const other = open();
		try {
			await run({ batchSize: 1, provider: () => decision }, other);
			deferred.resolve("record");
			expect(await pending).toMatchObject({ status: "conflict", coverage: { recorded: 0 } });
			const initial = decision === "skip" ? 0 : 1;
			expect(claims()).toHaveLength(initial);
			expect(await run()).toMatchObject({ coverage: { recorded: 1 } });
			expect(claims()).toHaveLength(initial + 1);
		} finally {
			other.close();
		}
	},
);

it("persists provider failures across restart and caps backoff before requiring a rearm", async () => {
	add("Retry");
	let clock = 0;
	const provider = vi.fn<Provider>(() => {
		throw new Error("provider diagnostic");
	});
	const settings = { now: () => clock, provider };
	expect(await run(settings)).toMatchObject({ status: "provider_pending", retryAt: 1_000 });
	expect(saved()?.cursorKey).not.toContain("provider diagnostic");
	store.close();
	store = open();
	expect(await run(settings)).toMatchObject({ status: "provider_pending", retryAt: 1_000 });
	expect(provider).toHaveBeenCalledTimes(1);
	clock = 1_000;
	for (const delay of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000]) {
		expect(await run(settings)).toMatchObject({
			status: "provider_pending",
			retryAt: clock + delay,
		});
		clock += delay;
	}
	expect(await run(settings)).toMatchObject({ status: "retry_exhausted" });
	provider.mockImplementation(RECORD);
	expect(await run(settings)).toMatchObject({ status: "retry_exhausted" });
	expect(provider).toHaveBeenCalledTimes(8);
	expect(await run({ ...settings, resumeExhausted: true })).toMatchObject({
		coverage: { recorded: 1 },
	});
	expect(retry()).toBeUndefined();
});

it.each(["provider_pending", "retry_exhausted"] as const)(
	"preserves %s across unrelated erasure and reopening",
	async (status) => {
		add("Retry subject");
		const unrelated = add("Unrelated", OTHER);
		beginLearningAccess(store, OTHER).readSource(unrelated.link.span, unrelated.link);
		let clock = 0;
		const provider = vi.fn<Provider>(() => "unavailable");
		const settings = { now: () => clock, provider };
		let before = await run(settings);
		if (status === "retry_exhausted") {
			for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]) {
				clock += delay;
				before = await run(settings);
			}
		}
		expect(before.status).toBe(status);
		const calls = provider.mock.calls.length;
		const slot = retry();
		if (status === "provider_pending") clock += 250;
		erase(unrelated.id);
		expect(saved()?.cursorKey).toBeNull();
		store.close();
		store = open();
		expect(await run(settings)).toEqual(before);
		expect(provider).toHaveBeenCalledTimes(calls);
		expect(retry()).toEqual(slot);
		if (status === "retry_exhausted") {
			expect(await run({ ...settings, resumeExhausted: true })).toMatchObject({
				status: "provider_pending",
				retryAt: clock + 1_000,
			});
			expect(retry()?.failures).toBe(1);
		}
	},
);

it.each(["eventId", "rootInteractionId"] as const)(
	"purges the retry when a raw erasure removes a shared %s receipt",
	async (field) => {
		const pending = add("Pending");
		const alias = add("Alias", OTHER);
		beginLearningAccess(store, OTHER).readSource(alias.link.span, {
			...alias.link,
			[field]: pending.link[field],
		});
		const provider = vi.fn<Provider>(() => "unavailable");
		await run({ provider });
		expect(retry()?.id).toBe(pending.id);
		const raw = new Database(join(dir, "shadow.sqlite"), { fileMustExist: true });
		try {
			raw.pragma("foreign_keys = OFF");
			raw.pragma("recursive_triggers = OFF");
			raw.prepare("DELETE FROM memory_items WHERE id = ?").run(alias.id);
		} finally {
			raw.close();
		}
		expect(retry()).toBeUndefined();
		expect(await run({ provider })).toMatchObject({ status: "caught_up" });
		expect(provider).toHaveBeenCalledTimes(1);
	},
);

it("starts a separate retry budget for a newly attested act on the same revision", async () => {
	const item = add("Reattested");
	const provider = vi.fn<Provider>(() => "unavailable");
	const settings = { provider, now: () => 0 };
	await run(settings);
	await run(settings);
	expect(provider).toHaveBeenCalledTimes(1);
	links.set(item.link.span.memoryImportKey, {
		...item.link,
		eventId: "new-event",
		rootInteractionId: "new-root",
	});
	await run(settings);
	expect(provider).toHaveBeenCalledTimes(2);
	expect(retry()).toMatchObject({ id: item.id, failures: 1, at: 1000 });
});

it.each(["event_token", "root_token"])(
	"stops a bound wait when its %s disappears after progress is read",
	async (token) => {
		const item = add("Waiting retry");
		await run({ provider: () => "unavailable", now: () => 0 });
		const provider = vi.fn<Provider>(RECORD);
		const settings = { provider, now: () => 100, batchSize: 1, rescanEveryMs: 1000 };
		const pending = run(settings);
		store.db
			.prepare(`DELETE FROM learning_source_refs WHERE memory_id = ?
				AND event_token = (SELECT ${token} FROM project_learning_retry_slots)`)
			.run(item.id);
		expect(retry()).toBeUndefined();
		expect((await pending).status).toBe("conflict");
		expect(provider).not.toHaveBeenCalled();
		expect((await run(settings)).coverage.recorded).toBe(1);
	},
);

it("reports a conflict when a staged wait loses its source proof during promotion", async () => {
	const item = add("Staged");
	beginLearningAccess(store, REPO).writeCheckpoint({
		processorKey: PROCESSOR,
		expectedGeneration: 0,
		cursorKey: JSON.stringify({
			after: null,
			retry: { id: item.id, rev: item.link.span.memoryRev, failures: 8 },
		}),
	});
	store.db.exec(`CREATE TEMP TRIGGER rotate_wait_proof AFTER UPDATE OF generation ON learning_checkpoints
		BEGIN UPDATE learning_source_refs SET source_stamp = lower(hex(randomblob(32)))
		WHERE revision_id = '' AND event_token = ''; END`);
	const provider = vi.fn<Provider>(RECORD);
	expect((await run({ provider })).status).toBe("conflict");
	expect(provider).not.toHaveBeenCalled();
	expect(saved()?.generation).toBe(1);
});

it("promotes an exhausted inline retry only after refreshing its source proof", async () => {
	const item = add("Inline retry");
	beginLearningAccess(store, REPO).writeCheckpoint({
		processorKey: PROCESSOR,
		expectedGeneration: 0,
		cursorKey: JSON.stringify({
			after: null,
			retry: { id: item.id, rev: item.link.span.memoryRev, failures: 8 },
		}),
	});
	const provider = vi.fn<Provider>(RECORD);
	expect(await run({ provider })).toMatchObject({ status: "retry_exhausted" });
	expect(provider).not.toHaveBeenCalled();
	expect(retry()).toMatchObject({ id: item.id, failures: 8 });
	expect(saved()?.cursorKey).toBe('{"after":null}');
});

it("purges a retry on offline conversion and can save another in the converted store", async () => {
	const item = add("Retry before conversion");
	const settings = { now: () => 0, provider: () => "unavailable" as const };
	await run(settings);
	expect(retry()?.id).toBe(item.id);
	store.close();
	prepareOfflineScopeServingStore(
		join(dir, "shadow.sqlite"),
		{
			coordinatorId: "fixture",
			groupId: "team",
			generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
		},
		[],
	);
	store = open();
	expect(retry()).toBeUndefined();
	expect(await run(settings)).toMatchObject({ status: "provider_pending", retryAt: 1_000 });
	expect(retry()?.id).toBe(item.id);
});

it.each(["first attempt", "existing retry"])(
	"keeps the winning state for a %s when a stale worker finishes after an erasure reset",
	async (mode) => {
		const item = add("Concurrent retry");
		const unrelated = add("Unrelated", OTHER);
		beginLearningAccess(store, OTHER).readSource(unrelated.link.span, unrelated.link);
		if (mode === "existing retry") await run({ provider: () => "unavailable", now: () => 0 });
		const failures = mode === "existing retry" ? 2 : 1;
		const now = mode === "existing retry" ? 1_000 : 0;
		const retryAt = mode === "existing retry" ? 3_000 : 1_000;
		const deferred = Promise.withResolvers<"unavailable">();
		const pending = run({ provider: () => deferred.promise, now: () => 10_000 });
		const other = open();
		try {
			expect(await run({ provider: () => "unavailable", now: () => now }, other)).toMatchObject({
				status: "provider_pending",
				retryAt,
			});
			erase(unrelated.id);
			deferred.resolve("unavailable");
			expect(await pending).toMatchObject({ status: "conflict" });
			expect(retry()).toMatchObject({ id: item.id, failures, at: retryAt });
			expect(saved()?.cursorKey).toBeNull();
		} finally {
			other.close();
		}
	},
);

it("commits the next backoff after two unrelated resets during an in-flight retry", async () => {
	const item = add("In-flight retry");
	const unrelated = [add("Unrelated one", OTHER), add("Unrelated two", OTHER)];
	for (const source of unrelated)
		beginLearningAccess(store, OTHER).readSource(source.link.span, source.link);
	await run({ provider: () => "unavailable", now: () => 0 });
	const deferred = Promise.withResolvers<"unavailable">();
	const provider = vi.fn<Provider>(() => deferred.promise);
	const pending = run({ provider, now: () => 1_000 });
	expect(provider).toHaveBeenCalledTimes(1);
	for (const source of unrelated) erase(source.id);
	deferred.resolve("unavailable");
	expect(await pending).toMatchObject({ status: "provider_pending", retryAt: 3_000 });
	expect(retry()).toMatchObject({ id: item.id, failures: 2, at: 3_000 });
	expect(await run({ provider, now: () => 1_001 })).toMatchObject({ retryAt: 3_000 });
	expect(provider).toHaveBeenCalledTimes(1);
});

function rewindRetryMigration() {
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
		DELETE FROM schema_migrations WHERE id >= 4;
	`);
}

function writeLegacyRetry(item: ReturnType<typeof add>, state: { failures: number; at?: number }) {
	const access = beginLearningAccess(store, REPO);
	access.readSource(item.link.span, item.link);
	access.writeCheckpoint({
		processorKey: PROCESSOR,
		expectedGeneration: 0,
		cursorKey: JSON.stringify({
			after: null,
			retry: { id: item.id, rev: item.link.span.memoryRev, ...state },
		}),
	});
}

it.each(["legacy", "converted"])(
	"preserves an inline retry if erasure follows upgrade before the first worker pass (%s)",
	async (shape) => {
		if (shape === "converted") {
			store.close();
			prepareOfflineScopeServingStore(
				join(dir, "shadow.sqlite"),
				{
					coordinatorId: "fixture",
					groupId: "team",
					generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
				},
				[],
			);
			store = open();
		}
		const item = add("Inline retry before upgrade");
		const unrelated = add("Unrelated", OTHER);
		beginLearningAccess(store, OTHER).readSource(unrelated.link.span, unrelated.link);
		rewindRetryMigration();
		writeLegacyRetry(item, { failures: 8 });
		store.close();
		store = open();
		// Refusing an older client must leave the staged slot intact.
		const previous = SCHEMA_MIGRATIONS.slice(0, 3);
		expect(() => assertStoreUsableByThisCodemem(store.db, previous)).toThrow("schema step 33");
		expect(() => applySchemaMigrations(store.db, previous)).toThrow("schema step 33");
		expect(saved()?.cursorKey).toBe('{"after":null}');
		expect(retry()).toEqual({ id: item.id, rev: item.link.span.memoryRev, failures: 8 });
		erase(unrelated.id);
		const provider = vi.fn<Provider>(RECORD);
		expect(await run({ provider })).toMatchObject({ status: "retry_exhausted" });
		expect(provider).not.toHaveBeenCalled();
		expect(retry()).toMatchObject({ id: item.id, failures: 8 });
		expect(retry()?.bindingStamp).toMatch(/^[a-f0-9]{64}$/);
	},
);

it.each(["shared root", "single source receipt"])(
	"discards staged legacy metadata when erasure or receipt loss affects its %s",
	(change) => {
		const item = add("Legacy pending");
		const alias = add("Alias", OTHER);
		beginLearningAccess(store, OTHER).readSource(alias.link.span, {
			...alias.link,
			rootInteractionId: item.link.rootInteractionId,
		});
		rewindRetryMigration();
		writeLegacyRetry(item, { failures: 3, at: 5_000 });
		store.close();
		store = open();
		expect(retry()).toEqual({ id: item.id, rev: item.link.span.memoryRev, failures: 3, at: 5_000 });
		if (change === "shared root") erase(alias.id);
		else
			store.db
				.prepare(`
			DELETE FROM learning_source_refs
			WHERE memory_id = ? AND revision_id = '' AND event_token <> ''
		`)
				.run(item.id);
		expect(retry()).toBeUndefined();
	},
);

it.each(["event_token", "root_token"])(
	"does not inherit seven failures after losing the bound %s during a retry",
	async (token) => {
		const item = add("Bound retry");
		let now = 0;
		for (let count = 0; count < 7; count++) {
			await run({ provider: () => "unavailable", now: () => now });
			now = retry()?.at ?? 0;
		}
		expect(retry()).toMatchObject({ failures: 7, at: now });
		const deferred = Promise.withResolvers<"unavailable">();
		const provider = vi.fn<Provider>(() => deferred.promise);
		const pending = run({ provider, now: () => now });
		expect(provider).toHaveBeenCalledOnce();
		store.db
			.prepare(`DELETE FROM learning_source_refs WHERE memory_id = ?
			AND event_token = (SELECT ${token} FROM project_learning_retry_slots)`)
			.run(item.id);
		expect(retry()).toBeUndefined();
		deferred.resolve("unavailable");
		expect(await pending).toMatchObject({ status: "provider_pending", retryAt: now + 1000 });
		expect(retry()).toMatchObject({ failures: 1, at: now + 1000 });
	},
);

it("does not restore a retry when a shared root is erased during an in-flight retry", async () => {
	const item = add("In-flight");
	const alias = add("Alias", OTHER);
	const unrelated = add("Unrelated", OTHER);
	const other = beginLearningAccess(store, OTHER);
	other.readSource(alias.link.span, {
		...alias.link,
		rootInteractionId: item.link.rootInteractionId,
	});
	other.readSource(unrelated.link.span, unrelated.link);
	await run({ provider: () => "unavailable", now: () => 0 });
	const deferred = Promise.withResolvers<"unavailable">();
	const provider = vi.fn<Provider>(() => deferred.promise);
	const pending = run({ provider, now: () => 1_000 });
	expect(provider).toHaveBeenCalledTimes(1);
	erase(unrelated.id);
	erase(alias.id);
	expect(retry()).toBeUndefined();
	deferred.resolve("unavailable");
	expect(await pending).toMatchObject({ status: "caught_up" });
	expect(retry()).toBeUndefined();
	expect(provider).toHaveBeenCalledTimes(1);
});

it.each([{ failures: 8 }, { failures: 3, at: 5000 }])(
	"does not restore a staged wait after receipt loss at $failures failures",
	async (state) => {
		const item = add("Staged wait");
		rewindRetryMigration();
		writeLegacyRetry(item, state);
		store.close();
		store = open();
		const receipt = store.db
			.prepare(`SELECT event_token FROM learning_source_refs
			WHERE memory_id = ? AND revision_id = '' AND event_token <> '' LIMIT 1`)
			.pluck()
			.get(item.id);
		links.set(item.link.span.memoryImportKey, {
			...item.link,
			eventId: "replacement-event",
			rootInteractionId: "replacement-root",
		});
		const provider = vi.fn<Provider>(RECORD);
		const settings = { provider, now: () => 1000 };
		const pending = run(settings);
		store.db
			.prepare("DELETE FROM learning_source_refs WHERE memory_id = ? AND event_token = ?")
			.run(item.id, receipt);
		expect(retry()).toBeUndefined();
		expect((await pending).status).toBe("conflict");
		expect(retry()).toBeUndefined();
		expect(provider).not.toHaveBeenCalled();
		expect((await run(settings)).coverage.recorded).toBe(1);
	},
);

it.each([
	{ change: "shared root erasure", failures: 1, retryAt: 6_000 },
	{ change: "receipt loss without reset", failures: 1, retryAt: 6_000 },
	{ change: "staged slot retained", failures: 4, retryAt: 13_000 },
])("uses only live staged history after $change", async ({ change, failures, retryAt }) => {
	const item = add("Staged retry");
	const alias = add("Original root alias", OTHER);
	beginLearningAccess(store, OTHER).readSource(alias.link.span, {
		...alias.link,
		rootInteractionId: item.link.rootInteractionId,
	});
	rewindRetryMigration();
	writeLegacyRetry(item, { failures: 3, at: 5_000 });
	store.close();
	store = open();
	const originalToken = store.db
		.prepare(`SELECT event_token FROM learning_source_refs
				WHERE memory_id = ? AND revision_id = '' AND event_token <> '' LIMIT 1`)
		.pluck()
		.get(item.id);
	links.set(item.link.span.memoryImportKey, {
		...item.link,
		eventId: "new-attested-event",
		rootInteractionId: "new-attested-root",
	});
	const deferred = Promise.withResolvers<"unavailable">();
	const provider = vi.fn<Provider>(() => deferred.promise);
	const pending = run({ provider, now: () => 5_000 });
	expect(provider).toHaveBeenCalledTimes(1);
	if (change === "shared root erasure") erase(alias.id);
	if (change === "receipt loss without reset")
		store.db
			.prepare("DELETE FROM learning_source_refs WHERE memory_id = ? AND event_token = ?")
			.run(item.id, originalToken);
	if (change !== "staged slot retained") expect(retry()).toBeUndefined();
	deferred.resolve("unavailable");
	expect(await pending).toMatchObject({ status: "provider_pending", retryAt });
	expect(retry()).toMatchObject({ id: item.id, failures, at: retryAt });
});

it("fails before provider access if the retry schema has not been wired", async () => {
	add("Eligible but not wired");
	store.db.exec("DROP TABLE project_learning_retry_slots");
	const provider = vi.fn<Provider>(RECORD);
	expect(await run({ enabled: false, provider })).toMatchObject({ status: "disabled" });
	await expect(run({ provider })).rejects.toThrow("no such table: project_learning_retry_slots");
	expect(provider).not.toHaveBeenCalled();
});

it("rolls back cursor advancement if saving the retry fails", async () => {
	add("Interrupted retry");
	store.db.exec(`CREATE TEMP TRIGGER interrupt_retry BEFORE INSERT ON project_learning_retry_slots
		BEGIN SELECT RAISE(ABORT, 'interrupted retry'); END`);
	await expect(run({ provider: () => "unavailable" })).rejects.toThrow("interrupted retry");
	expect(saved()).toBeNull();
	expect(retry()).toBeUndefined();
});
