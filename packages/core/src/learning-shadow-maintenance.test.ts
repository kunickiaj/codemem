import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LearningApplicability } from "./learning-claim-store.js";
import type { LearningComparisonGroup } from "./learning-shadow-comparison.js";
import {
	createLearningShadowMaintenance,
	type LearningMaintenanceClock,
	type LearningShadowMaintenanceOptions,
} from "./learning-shadow-maintenance.js";
import type { LearningEventLink } from "./learning-signals.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { MemoryStore } from "./store.js";

const PROJECT = "fixture/repository";
const ELSEWHERE = "fixture/another-repository";
const TIME = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse(TIME);
const CONDITIONS: LearningApplicability = {
	version: 2,
	projectKey: PROJECT,
	taskKey: "build",
	branch: "stable",
	tool: "builder",
	toolVersion: "3.0",
	environment: null,
	validFrom: "2020-01-01T00:00:00.000Z",
	validUntil: "2099-01-01T00:00:00.000Z",
};

class Clock implements LearningMaintenanceClock {
	value = NOW;
	jobs = new Map<() => Promise<void>, number>();
	now() {
		return this.value;
	}
	schedule(delay: number, job: () => Promise<void>) {
		this.jobs.set(job, this.value + delay);
		return () => {
			this.jobs.delete(job);
		};
	}
	async next() {
		const [entry] = [...this.jobs].sort((a, b) => a[1] - b[1]);
		if (!entry) throw new Error("Expected scheduled maintenance");
		const [job, at] = entry;
		this.value = at;
		this.jobs.delete(job);
		await job();
	}
}

const acts = new Map<string, LearningEventLink>();
type Provider = NonNullable<LearningShadowMaintenanceOptions["provider"]>;
let directory: string;
let store: MemoryStore;
let clock: Clock;

function open() {
	return new MemoryStore(join(directory, "maintenance.sqlite"), {
		keysDir: join(directory, "keys"),
	});
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "learning-maintenance-"));
	store = open();
	clock = new Clock();
	acts.clear();
});
afterEach(() => {
	if (store.db.open) store.close();
	rmSync(directory, { recursive: true, force: true });
});

function runner(overrides: Partial<LearningShadowMaintenanceOptions> = {}, target = store) {
	return createLearningShadowMaintenance(target, {
		comparisonTrustGeneration: () => 0,
		enabled: true,
		repositoryIdentity: PROJECT,
		clock,
		pollEveryMs: 10,
		rescanEveryMs: 100,
		provider: () => "record",
		trustedLinks: ({ memoryImportKey }) => {
			const act = acts.get(memoryImportKey);
			return act ? [act] : [];
		},
		...overrides,
	});
}

function metadata(project: string) {
	return JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: project });
}

function seed(body: string, project = PROJECT) {
	const sessionId = Number(
		store.db
			.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'fixture', ?)")
			.run(TIME, metadata(project)).lastInsertRowid,
	);
	const id = store.remember(
		sessionId,
		"decision",
		`Decision ${sessionId}`,
		body,
		0.5,
		[],
		{
			actor_id: store.actorId,
			visibility: "private",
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
		eventId: `event-${id}`,
		rootInteractionId: `root-${id}`,
		excerpt: body,
		span: { ...revision, field: "body_text", start: 0, end: body.length },
	};
	acts.set(revision.memoryImportKey, link);
	return { id, sessionId, revision, link };
}

const calls = (provider: ReturnType<typeof vi.fn<Provider>>) =>
	provider.mock.calls.map(([text]) => text);
const claimCount = () =>
	store.db.prepare("SELECT count(*) FROM learning_claim_revisions").pluck().get();

it("rewinds durably across restart to find a same-key edit, a historical repo remap and a late attestation", async () => {
	const edited = seed("Before");
	const moved = seed("Remapped", ELSEWHERE);
	const late = seed("Late evidence");
	acts.delete(late.revision.memoryImportKey);
	const provider = vi.fn<Provider>(() => "record");
	expect((await runner({ provider }).tick())?.batch).toMatchObject({
		status: "caught_up",
		coverage: { recorded: 1, unknown: 1 },
	});
	store.db
		.prepare("UPDATE memory_items SET rev = rev + 1, body_text = 'After' WHERE id = ?")
		.run(edited.id);
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run(metadata(PROJECT), moved.sessionId);
	acts.set(late.revision.memoryImportKey, late.link);
	acts.set(edited.revision.memoryImportKey, {
		...edited.link,
		excerpt: "After",
		span: { ...edited.link.span, memoryRev: edited.revision.memoryRev + 1, end: 5 },
	});

	store.close();
	store = open();
	const resumed = runner({ provider, batchSize: 1 });
	clock.value = NOW + 99;
	expect((await resumed.tick())?.batch.status).toBe("caught_up");
	expect(calls(provider)).toEqual(["Before"]);
	clock.value = NOW + 100;
	for (const text of ["After", "Remapped", "Late evidence"]) {
		expect((await resumed.tick())?.batch.status).toBe("budget_exhausted");
		expect(provider).toHaveBeenLastCalledWith(text, expect.any(AbortSignal));
	}
	expect((await resumed.tick())?.batch.status).toBe("caught_up");
	expect(claimCount()).toBe(3);
});

it("sweeps behind the cursor even when forward work never reached caught_up", async () => {
	const edited = seed("Before");
	seed("First forward row");
	seed("Second forward row");
	const provider = vi.fn<Provider>(() => "record");
	const comparison = vi.fn(() => undefined);
	const job = runner({ batchSize: 1, provider, comparison });
	await job.tick();
	store.db
		.prepare("UPDATE memory_items SET rev = rev + 1, body_text = 'After' WHERE id = ?")
		.run(edited.id);
	acts.set(edited.revision.memoryImportKey, {
		...edited.link,
		excerpt: "After",
		span: { ...edited.link.span, memoryRev: edited.revision.memoryRev + 1, end: 5 },
	});
	clock.value = NOW + 100;
	await job.tick();
	await job.tick();
	expect(calls(provider)).toEqual(["Before", "After", "First forward row"]);
	expect(comparison).toHaveBeenCalledTimes(2);
});

it("compares stored claims only in a trusted condition with a current act and relationship proof", async () => {
	const older = seed("Use the older build command");
	const newer = seed("Use the replacement build command");
	const ordinary = seed("No independent condition");
	const span = { validFrom: TIME, validUntil: new Date(NOW + 50).toISOString() };
	const relation = {
		...span,
		from: newer.revision,
		to: older.revision,
		kind: "supersedes",
		evidenceEventId: newer.link.eventId,
		proof: {
			proofId: "revision-check",
			basis: "explicit_revision",
			fromApplicabilityVersion: 2,
			toApplicabilityVersion: 2,
		},
	} as const;
	let group: LearningComparisonGroup = {
		decisionKey: "build-command",
		context: {
			projectKey: PROJECT,
			taskKey: "build",
			branch: "stable",
			tool: "builder",
			toolVersion: "3.0",
		},
		members: [older, newer, ordinary].map(({ revision }) => ({
			...revision,
			applicabilityVersion: 2,
			incidentKey: null,
		})),
		relations: [relation],
	};
	const job = runner({
		trustedApplicability: ({ span }) =>
			span.memoryImportKey === ordinary.revision.memoryImportKey ? undefined : CONDITIONS,
		comparison: () => group,
	});
	const result = await job.tick();
	expect(result?.batch.coverage.recorded).toBe(3);
	expect(result?.decisions).toEqual([
		expect.objectContaining({ action: "suppress", reason: "verified_replacement" }),
	]);
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_applicability").pluck().get()).toBe(
		2,
	);
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get()).toBe(
		0,
	);

	group = { ...group, relations: [{ ...relation, to: ordinary.revision }] };
	expect((await job.tick())?.decisions).toEqual([]);
	group = { ...group, relations: [relation], context: { ...group.context, branch: null } };
	expect((await job.tick())?.decisions).toEqual([
		expect.objectContaining({ action: "review", reason: "unknown_context" }),
	]);
	group = { ...group, context: { ...group.context, branch: "stable" } };
	group = {
		...group,
		relations: [{ ...relation, proof: { ...relation.proof, toApplicabilityVersion: 1 } }],
	};
	expect((await job.tick())?.decisions).toEqual([
		expect.objectContaining({ action: "review", reason: "unverified_link" }),
	]);
	group = { ...group, relations: [relation, relation] };
	expect((await job.tick())?.decisions).toEqual([]);
	group = { ...group, relations: [relation] };
	acts.delete(newer.revision.memoryImportKey);
	expect((await job.tick())?.decisions).toEqual([]);
	acts.set(newer.revision.memoryImportKey, newer.link);
	clock.value = NOW + 50;
	expect((await job.tick())?.decisions).toEqual([]);
	expect(claimCount()).toBe(3);
});

it("can attach newly available trusted conditions without treating the claim as new evidence", async () => {
	seed("Existing attested claim");
	let scoped = false;
	const provider = vi.fn<Provider>(() => "record");
	const job = runner({ provider, trustedApplicability: () => (scoped ? CONDITIONS : undefined) });
	await job.tick();
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_applicability").pluck().get()).toBe(
		0,
	);
	scoped = true;
	clock.value = NOW + 100;
	expect((await job.tick())?.batch.coverage.recorded).toBe(0);
	expect(provider).toHaveBeenCalledTimes(1);
	expect(store.db.prepare("SELECT version FROM learning_claim_applicability").pluck().get()).toBe(
		2,
	);
});

it.each([
	"competing",
	"extra proof fields",
	"scope withdrawn",
	"scope changed",
	"proof expires",
	"proof expires while acquiring the report transaction",
	"later scope lookup withdraws the first scope",
	"missing trust generation",
] as const)("uses only current, complete comparison input: %s", async (mode) => {
	const older = seed("Older");
	const newer = seed("Newer");
	const rival = mode === "competing" ? seed("Competing replacement") : undefined;
	let comparing = false;
	let generation = 0;
	let firstScope = true;
	const now = clock.now.bind(clock);
	clock.now = () =>
		comparing &&
		mode === "proof expires while acquiring the report transaction" &&
		store.db.inTransaction
			? NOW + 10
			: now();
	const proof = {
		proofId: "proof",
		basis: "explicit_revision",
		fromApplicabilityVersion: 2,
		toApplicabilityVersion: 2,
		...(mode === "extra proof fields" && {
			fromRevisionId: "injected",
			toRevisionId: "injected",
			evidenceId: "injected",
		}),
	} as const;
	const relation = {
		from: newer.revision,
		to: older.revision,
		evidenceEventId: newer.link.eventId,
		kind: "supersedes",
		proof,
		validFrom: TIME,
		validUntil: new Date(NOW + 10).toISOString(),
	} as const;
	const job = runner({
		comparisonTrustGeneration: mode === "missing trust generation" ? undefined : () => generation,
		trustedLinks: ({ memoryImportKey }) => {
			if (comparing && mode === "proof expires") clock.value = NOW + 10;
			const act = acts.get(memoryImportKey);
			return act ? [act] : [];
		},
		trustedApplicability: ({ span }) => {
			if (!comparing) return CONDITIONS;
			if (mode === "scope withdrawn") return;
			if (mode === "scope changed") return { ...CONDITIONS, branch: "other" };
			if (mode !== "later scope lookup withdraws the first scope") return CONDITIONS;
			if (span.memoryImportKey === older.revision.memoryImportKey && !firstScope) return;
			if (span.memoryImportKey === newer.revision.memoryImportKey) {
				firstScope = false;
				generation++;
			}
			return CONDITIONS;
		},
		comparison: () =>
			comparing
				? {
						decisionKey: "build",
						context: {
							projectKey: PROJECT,
							taskKey: "build",
							branch: "stable",
							tool: "builder",
							toolVersion: "3.0",
						},
						members: [older, newer, ...(rival ? [rival] : [])].map(({ revision }) => ({
							...revision,
							applicabilityVersion: 2,
							incidentKey: null,
						})),
						relations: [
							relation,
							...(rival
								? [{ ...relation, from: rival.revision, evidenceEventId: rival.link.eventId }]
								: []),
						],
					}
				: undefined,
	});
	await job.tick();
	if (rival) acts.delete(rival.revision.memoryImportKey);
	comparing = true;
	const result = await job.tick();
	if (mode === "extra proof fields") {
		expect(result?.decisions).toEqual([expect.objectContaining({ action: "suppress" })]);
	} else expect(result?.decisions).toEqual([]);
});

it.each(["record", "unavailable"] as const)(
	"revalidates a %s batch after the comparison callback",
	async (decision) => {
		const source = seed("Revoked before reporting");
		const onResult = vi.fn(() => expect(store.db.inTransaction).toBe(true));
		const job = runner({
			provider: () => decision,
			onResult,
			comparison: () => {
				store.db
					.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?")
					.run(source.id);
				return undefined;
			},
		});
		const report = await job.tick();
		expect(report?.batch.coverage).toEqual({ recorded: 0, skipped: 0, unknown: 0, verified: 0 });
		expect(report?.batch.status).not.toBe("provider_pending");
		expect(report?.batch).not.toHaveProperty("retryAt");
		expect(onResult).toHaveBeenCalledExactlyOnceWith(report);
	},
);

it("is inert without opt-in and cancels an active provider and the next scheduled job", async () => {
	seed("Waiting");
	const deferred = Promise.withResolvers<"record">();
	const provider = vi.fn<Provider>(() => deferred.promise);
	const off = runner({ enabled: undefined, provider });
	off.start();
	expect(await off.tick()).toBeUndefined();
	expect(clock.jobs.size).toBe(0);
	const onResult = vi.fn();
	const job = runner({ provider, onResult });
	job.start();
	job.start();
	expect(clock.jobs.size).toBe(1);
	const scheduled = clock.next();
	const signal = provider.mock.calls[0]?.[1];
	expect(signal?.aborted).toBe(false);
	await job.stop();
	await scheduled;
	deferred.resolve("record");
	expect(signal?.aborted).toBe(true);
	expect(onResult).not.toHaveBeenCalled();
	expect(claimCount()).toBe(0);
	expect(clock.jobs.size).toBe(0);
});

it("schedules provider backoff, picks up durable retry state on restart and waits for explicit rearm", async () => {
	seed("Retry");
	const provider = vi.fn<Provider>(() => "unavailable");
	const onResult = vi.fn();
	const settings = { provider, onResult };
	const first = runner(settings);
	first.start();
	await clock.next();
	expect([...clock.jobs.values()]).toEqual([NOW + 1_000]);
	await first.stop();
	store.close();
	store = open();

	const resumed = runner(settings);
	resumed.start();
	await clock.next();
	expect(provider).toHaveBeenCalledTimes(1);
	for (let n = 2; n <= 8; n++) {
		await clock.next();
		expect(provider).toHaveBeenCalledTimes(n);
	}
	expect(onResult).toHaveBeenLastCalledWith(
		expect.objectContaining({
			batch: expect.objectContaining({ status: "retry_exhausted" }),
		}),
	);
	await clock.next();
	expect(provider).toHaveBeenCalledTimes(8);
	provider.mockReturnValue("record");
	const pending = clock.next();
	expect((await resumed.tick({ resumeExhausted: true }))?.batch.coverage.recorded).toBe(1);
	await pending;
	expect(provider).toHaveBeenCalledTimes(9);
	await resumed.stop();
});

it("keeps polling when the host error callback throws", async () => {
	const onResult = vi.fn().mockImplementationOnce(() => {
		throw new Error("report failed");
	});
	const job = runner({
		onResult,
		onError: () => {
			throw new Error("notification failed");
		},
	});
	job.start();
	await clock.next();
	expect([...clock.jobs.values()]).toEqual([NOW + 10]);
	await clock.next();
	expect(onResult).toHaveBeenCalledTimes(2);
	await job.stop();
});

it("removes a queued job when the host aborts before a tick starts", async () => {
	const abort = new AbortController();
	const job = runner({ signal: abort.signal });
	job.start();
	expect(clock.jobs.size).toBe(1);
	abort.abort();
	expect(clock.jobs.size).toBe(0);
	expect(await job.tick()).toBeUndefined();
	await job.stop();
});

it("coalesces overlapping ticks and leaves concurrent handles with one recorded claim", async () => {
	seed("Contended");
	const other = open();
	const deferred = Promise.withResolvers<"record">();
	const provider = vi.fn<Provider>(() => deferred.promise);
	const slow = runner({ provider });
	try {
		const first = slow.tick();
		expect(slow.tick()).toBe(first);
		expect((await runner({}, other).tick())?.batch.coverage.recorded).toBe(1);
		deferred.resolve("record");
		expect((await first)?.batch.status).toBe("conflict");
		expect((await slow.tick())?.batch.status).toBe("caught_up");
		expect(provider).toHaveBeenCalledTimes(1);
		expect(claimCount()).toBe(1);
	} finally {
		await slow.stop();
		other.close();
	}
});
