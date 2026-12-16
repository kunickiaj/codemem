import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import { type LearningShadowOptions, runLearningShadowBatch } from "./learning-shadow-worker.js";
import type { LearningEventLink } from "./learning-signals.js";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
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
});
