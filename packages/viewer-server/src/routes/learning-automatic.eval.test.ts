import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginAttemptCapture } from "../../../core/src/learning-attempt-capture.js";
import {
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "../../../core/src/learning-confirmation.js";
import { createLearningConfirmationMaintenance } from "../../../core/src/learning-confirmation-maintenance.js";
import type { LearningConfirmationInput } from "../../../core/src/learning-confirmation-store.js";
import { previewAttemptScope, reviewReplacement } from "../../../core/src/learning-replacement.js";
import {
	cutoff,
	replayBaseline,
	replayProbes,
	scoreReplay,
	seedReplay,
} from "../../../core/src/learning-replay-fixtures.js";
import {
	attestFrozenActs,
	manual,
	type Observations,
	observation,
	type Probe,
	rationale,
	seedNativeReplay,
	shadowRequest,
} from "../../../core/src/learning-shadow.eval-fixtures.js";
import {
	type LearningShadowAuthority,
	replayConfirmedShadowPack,
	replayLearningShadowPack,
} from "../../../core/src/learning-shadow-replay.js";
import { createApp } from "../index.js";

const host = "127.0.0.1:7337";
const origin = `http://${host}`;
const viewerAuthority = {
	getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 7337 }),
};
let directory: string;
let store: MemoryStore;
let frozen: MemoryStore;
let rows: Observations;
let authority: LearningShadowAuthority;

function open(filename = "eval.sqlite") {
	return new MemoryStore(join(directory, filename), { keysDir: join(directory, "keys") });
}

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PACK_COMPRESSION", undefined);
	vi.stubEnv("CODEMEM_DEVICE_ID", "local");
	vi.stubEnv("CODEMEM_ACTOR_ID", "synthetic-learning-eval");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(cutoff));
	directory = mkdtempSync(join(tmpdir(), "viewer-automatic-"));
	frozen = new MemoryStore(":memory:");
	seedReplay(frozen);
	store = open();
	rows = seedNativeReplay(store);
});

afterEach(() => {
	vi.restoreAllMocks();
	store.close();
	frozen.close();
	rmSync(directory, { recursive: true, force: true });
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function viewer() {
	return createApp({ storeFactory: () => store, viewerAuthority, accountLink: viewerAuthority });
}

async function learningClient() {
	const app = viewer();
	const session = await app.request(`${origin}/api/account/session`, { headers: { host } });
	const headers = {
		host,
		origin,
		"Content-Type": "application/json",
		"X-Codemem-Account-Csrf": (await session.json()).csrfToken,
	};
	return async (operation: object) => {
		const response = await app.request(`${origin}/api/account/learning`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				repositoryIdentity: repository,
				operation,
			}),
		});
		expect(response.status).toBe(200);
		return response.json();
	};
}

async function decide(action: "suppress" | "undo", conditions = replacementScope) {
	const request = await learningClient();
	const memoryId = observation(rows, "2026-01-02").id;
	const change = action === "undo" ? { action } : { action, remove: manual };
	const post = (operation: object) => request({ memoryId, conditions, change, ...operation });
	const preview = await post({ kind: "previewPassage" });
	expect(preview).toMatchObject({
		action,
		memoryId,
		memoryRev: 1,
		remove: manual,
		retain: rationale,
	});
	expect(
		await post({
			kind: "confirmPassage",
			previewToken: preview.token,
			memoryRev: preview.memoryRev,
		}),
	).toEqual({ action, memoryId, memoryRev: 1 });
}

async function automatic(
	app: ReturnType<typeof viewer>,
	probe: Probe,
	session: string,
	hint: string | null = probe.version,
	attemptId: string = randomUUID(),
) {
	const baseline = await replayBaseline(frozen, probe);
	beginAttemptCapture(store.db, attemptId, session);
	const trace = vi.spyOn(store, "buildMemoryPackWithTraceAsync");
	try {
		const response = await app.request(`${origin}/api/pack`, {
			method: "POST",
			headers: { host, origin, "Content-Type": "application/json" },
			body: JSON.stringify({
				context: probe.prompt,
				project: probe.project,
				limit: 10,
				token_budget: baseline.budget,
				checkout: hint === null ? undefined : { tool_version: hint },
				automatic_context: { source: "opencode", host_session_id: session },
				attempt: { source: "opencode", source_session_id: session, attempt_id: attemptId },
			}),
		});
		expect(response.status).toBe(200);
		const actual = await response.json();
		expect(trace).toHaveBeenCalledTimes(1);
		expect(trace.mock.calls[0][5]).toEqual({ source: "opencode", hostSessionId: session });
		const artifacts = await trace.mock.results[0].value;
		expect(actual.pack_text).toBe(artifacts.response.pack_text);
		expect(actual.item_ids).toEqual(artifacts.response.item_ids);
		const automaticControl = await frozen.buildMemoryPackWithTraceAsync(...trace.mock.calls[0]);
		expect(actual.pack_text).toBe(automaticControl.response.pack_text);
		expect(actual.item_ids).toEqual(automaticControl.response.item_ids);
		expect(baseline.budget).toBe(512);
		expect(baseline.score).toMatchObject({
			misses: [],
			unknown: 0,
			obsolete: [Number(probe.id === "current"), Number(probe.id !== "maintenance")],
		});
		expect(actual.metrics.pack_tokens).toBeLessThanOrEqual(512);
		return { actual, artifacts, baseline, attemptId };
	} finally {
		trace.mockRestore();
	}
}

function score(
	probe: Probe,
	pack: { pack_text: string; item_ids: readonly number[] },
	expectedMisses: string[] = [],
) {
	const result = scoreReplay(probe, pack.pack_text);
	expect(result.unknown).toBe(0);
	expect(result.misses).toEqual(expectedMisses);
	expect(result.tokens).toBeLessThanOrEqual(512);
	const denied = [...rows.values()].filter((row) => row.project !== probe.project);
	for (const row of denied) {
		expect(pack.item_ids).not.toContain(row.id);
		expect(pack.pack_text).not.toContain(row.title);
		expect(pack.pack_text).not.toContain(row.body_text);
	}
	return { useful: result.useful, obsolete: result.obsolete, denied: denied.length };
}

function checkIndependentProof(text: string) {
	const lines = text.split("\n");
	const original = observation(rows, "2026-01-01").id;
	const echo = observation(rows, "2026-01-02").id;
	expect(lines.find((line) => line.startsWith(`[${original}]`))).toContain(manual);
	const retained = lines.filter((line) => line.startsWith(`[${echo}]`));
	expect(retained.length).toBeGreaterThan(0);
	for (const line of retained) {
		expect(line).toContain(rationale);
		expect(line).not.toContain(manual);
	}
}

async function evaluate(phase: "before" | "first" | "second" | "undone") {
	store.close();
	store = open();
	const app = viewer();
	const corrected = phase === "first" || phase === "second";
	const controls = [];
	for (const probe of replayProbes) {
		const { actual, artifacts, baseline } = await automatic(app, probe, `${phase}-${probe.id}`);
		// Only the evaluation has these synthetic task, repository and proof bindings.
		// Both candidates use the exact artifacts behind the returned HTTP pack.
		const request = shadowRequest(probe);
		const control = replayLearningShadowPack(store, artifacts, request, authority);
		const candidate = replayConfirmedShadowPack(store, artifacts, request, authority);
		const noTransition = replayConfirmedShadowPack(store, artifacts, request, {
			...authority,
			link: () => null,
		});
		if (!control || !candidate || !noTransition) throw new Error(`Unavailable replay: ${probe.id}`);
		const matching = corrected && probe.id === "current";
		if (matching) checkIndependentProof(noTransition.pack_text);
		else expect(candidate).toEqual(control);
		expect(candidate.pack_tokens).toBeLessThanOrEqual(512);
		const expected = {
			useful: baseline.score.useful,
			obsolete: baseline.score.obsolete,
			denied: probe.project === "engine" ? 1 : 4,
		};
		for (const [name, pack] of Object.entries({ actual, control, noTransition })) {
			expect(score(probe, pack), `${phase}/${probe.id}/${name}`).toEqual(expected);
		}
		expect(score(probe, candidate), `${phase}/${probe.id}/candidate`).toEqual(
			matching ? { ...expected, obsolete: [0, 1] } : expected,
		);
		controls.push({ text: actual.pack_text, ids: actual.item_ids, control });
	}
	return controls;
}

it("measures automatic HTTP recall separately from verified replay after a single Viewer correction", async () => {
	authority = attestFrozenActs(store, rows);
	const unchanged = await evaluate("before");
	await decide("suppress");
	expect(await evaluate("first")).toEqual(unchanged);
	expect(await evaluate("second")).toEqual(unchanged);
	await decide("undo");
	expect(await evaluate("undone")).toEqual(unchanged);
});

const repository = "synthetic/frozen-engine";
const replacementScope = { taskKey: "enable-check", tool: "validation", toolVersion: "2" };

// These are new local acts, not assertions about who wrote the January memories.
function confirmExcerpt(day: "2026-01-01" | "2026-01-03", scope = replacementScope) {
	const replaces = day === "2026-01-03";
	const row = observation(rows, day);
	const excerpt = replaces ? row.body_text : manual;
	const input: LearningConfirmationInput = {
		repositoryIdentity: repository,
		memoryId: row.id,
		memoryRev: row.rev,
		field: "body_text",
		start: 0,
		end: excerpt.length,
		expectedExcerpt: excerpt,
		requestKey: randomUUID(),
		kind: replaces ? "correction" : "explicit_request",
		applicability: {
			version: 1,
			projectKey: repository,
			validFrom: cutoff,
			validUntil: null,
			branch: null,
			environment: null,
			taskKey: null,
			tool: null,
			toolVersion: null,
			...(replaces ? scope : {}),
		},
	};
	const ids = recordLearningConfirmation(store, input, previewLearningConfirmation(store, input));
	return { row, ids, excerpt, input };
}

async function generatedReviews(scope = replacementScope) {
	confirmExcerpt("2026-01-01");
	confirmExcerpt("2026-01-03", scope);
	await processReceipts();
	const post = await learningClient();
	const { items } = await post({ kind: "list" });
	expect(items).toHaveLength(2);
	const byOrigin = new Map<string, string>();
	for (const { displayRevision } of items) {
		const { claims, approvalToken, state } = await post({ kind: "detail", displayRevision });
		expect(state.status).toBe("pending");
		expect(claims[0].generatedFromConfirmation).toBe(true);
		byOrigin.set(claims[0].source.origin, displayRevision);
		await post({
			kind: "decide",
			displayRevision,
			expectedVersion: state.version,
			decision: { action: "approve" },
			approvalToken,
			requestToken: displayRevision,
		});
	}
	expect(store.db.prepare("SELECT count(*) FROM learning_claim_relationships").pluck().get()).toBe(
		0,
	);
	const replacement = byOrigin.get("correction");
	const original = byOrigin.get("explicit_request");
	if (!replacement || !original) throw new Error("Missing approved pair");
	return { replacement, original };
}

async function processReceipts() {
	const runner = createLearningConfirmationMaintenance(store, {
		enabled: true,
		repositoryIdentity: repository,
	});
	if (!runner) throw new Error("Missing receipt maintenance");
	try {
		await runner.tick();
	} finally {
		await runner.stop();
	}
}

function acceptPair(pair: Awaited<ReturnType<typeof generatedReviews>>) {
	const preview = reviewReplacement(store, repository, { kind: "previewReplacement", ...pair });
	if (!preview?.previewToken) throw new Error("Missing replacement preview");
	expect(preview.original.excerpt).toBe(manual);
	expect(preview.replacement.excerpt).toBe(observation(rows, "2026-01-03").body_text);
	const confirm = (previewToken: string) =>
		reviewReplacement(store, repository, {
			kind: "confirmReplacement",
			...pair,
			action: "replace",
			previewToken,
		});
	expect(confirm("not-confirmed")).toBeNull();
	expect(confirm(preview.previewToken)).toEqual({ action: "replace", saved: true });
	expect(confirm(preview.previewToken)).toBeNull();
}

// Local owner input is separate from the request's version hint and prompt text.
const contexts = [
	{ repositoryIdentity: repository, conditions: replacementScope },
	{ repositoryIdentity: repository, conditions: { ...replacementScope, toolVersion: "1" } },
	{ repositoryIdentity: repository, conditions: { ...replacementScope, taskKey: "choose-tests" } },
	{
		repositoryIdentity: "synthetic/frozen-adapter",
		conditions: { ...replacementScope, taskKey: "choose-tests" },
	},
];

async function attempt(index: number) {
	const probe = replayProbes[index];
	const session = randomUUID();
	const { artifacts, attemptId, actual } = await automatic(viewer(), probe, session);
	const request = {
		...contexts[index],
		rendering: { compressionMode: "compact" as const },
		workingSetPaths: [],
	};
	const preview = previewAttemptScope(store, attemptId, artifacts, request);
	if (!preview) throw new Error(`No current attempt: ${probe.id}`);
	expect(preview.session).toBe(session);
	expect(preview.confirmAndEvaluate("missing", attemptId, request)).toBeNull();
	return {
		preview,
		attemptId,
		request,
		artifacts,
		actual,
		run: () => preview.confirmAndEvaluate(preview.token, attemptId, request),
	};
}

async function evaluateReceipts() {
	store.close();
	store = open();
	const results = [];
	for (const [index, probe] of replayProbes.entries()) {
		const { run, actual } = await attempt(index);
		const candidate = run();
		if (!candidate) throw new Error(`No verified candidate: ${probe.id}`);
		expect(run()).toBeNull();
		expect(candidate.pack_tokens).toBeLessThanOrEqual(512);
		expect(score(probe, actual).obsolete[0]).toBe(Number(index === 0));
		results.push(score(probe, candidate));
		if (index === 1)
			expect(candidate.pack_text).not.toContain(observation(rows, "2026-01-03").body_text);
	}
	return results;
}

it("replays all four automatic probes with verified local receipts and no fixture authority", async () => {
	const ids = await generatedReviews();
	await decide("suppress");
	expect((await attempt(0)).run()).toBeNull();
	acceptPair(ids);
	const expected = [
		{ useful: [2, 2], obsolete: [0, 1], denied: 1 },
		{ useful: [2, 2], obsolete: [0, 0], denied: 1 },
		{ useful: [1, 1], obsolete: [0, 1], denied: 1 },
		{ useful: [1, 1], obsolete: [0, 1], denied: 4 },
	];
	expect(await evaluateReceipts()).toEqual(expected);
	expect(await evaluateReceipts()).toEqual(expected);
	await decide("undo");
	const restored = (await attempt(0)).run();
	expect(restored?.pack_text).toContain(manual);
});
