import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { buildViewerIdentityTarget, type CheckoutComparison, MemoryStore } from "@codemem/core";
import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "../../../core/src/learning-access.js";
import {
	beginAttemptCapture,
	matchesTaskCapture,
} from "../../../core/src/learning-attempt-capture.js";
import * as branchSnapshots from "../../../core/src/learning-branch-snapshots.js";
import {
	gitIdentity,
	matchesCheckoutRange as matchesPilotRange,
} from "../../../core/src/learning-checkout-discovery.js";
import {
	createCheckoutEvidence,
	createSessionCheckout,
} from "../../../core/src/learning-checkout-evidence.js";
import { createHostCheckoutShadow } from "../../../core/src/learning-checkout-host.js";
import {
	createCheckoutManager,
	createCheckoutProvider,
} from "../../../core/src/learning-checkout-manager.js";
import { workspaceVitestCheckout } from "../../../core/src/learning-checkout-workspace.js";
import {
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "../../../core/src/learning-confirmation.js";
import {
	createLearningConfirmationMaintenance,
	createProjectLearningMaintenance,
} from "../../../core/src/learning-confirmation-maintenance.js";
import type { LearningConfirmationInput } from "../../../core/src/learning-confirmation-store.js";
import { beginLearningDelivery } from "../../../core/src/learning-delivery.js";
import { OfflineTaskRunner, offlineManifest } from "../../../core/src/learning-offline-task.js";
import { createComparisonPilot } from "../../../core/src/learning-pilot-store.js";
import {
	createGrantedRecallHost,
	createLocalRecallHost,
	createRecallSupervisor,
	prepareLocalWorkflowRelease,
	prepareViewerWorkflowShadow,
} from "../../../core/src/learning-recall-supervisor.js";
import {
	evaluateOfflineTask,
	previewAttemptScope,
	reviewReplacement,
} from "../../../core/src/learning-replacement.js";
import {
	cutoff,
	replayBaseline,
	replayProbes,
	scoreReplay,
	seedReplay,
	snapshot,
	timedReplayBaseline,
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
import * as subscriptions from "../../../core/src/learning-subscription.js";
import { createSupervisedPilot } from "../../../core/src/learning-supervised.eval.js";
import {
	createRecorderExchange,
	createSupervisedClient,
} from "../../../core/src/learning-supervised-client.js";
import { workflowHostFixture } from "../../../core/src/learning-system2-replay.eval.js";
import { createWorkflowRepository } from "../../../core/src/learning-workflow-fixtures.js";
import * as workflowReplay from "../../../core/src/learning-workflow-replay.js";
import { ensureLocalIdentitySwitchSchema } from "../../../core/src/local-identity-switch.js";
import {
	REPOSITORY_IDENTITY_METADATA_KEY,
	resolveGitRepositoryIdentity,
	resolveProject,
} from "../../../core/src/project.js";
import { updateRetrievalDelivery } from "../../../core/src/retrieval-ledger.js";
import { recordContinuation } from "../../../core/test/learning-websocket-recorder.js";
import { viewerCheckoutShadow } from "../../../opencode-plugin/.opencode/lib/checkout-shadow.js";
import { __testUtils as injection } from "../../../opencode-plugin/.opencode/lib/runtime.js";
import {
	type AdapterEvent,
	observeHost,
	probeCheckoutAdapter,
	probeRollback,
} from "../../../opencode-plugin/src/learning-host-harness.js";
import { createApp, createViewerRegistrations } from "../index.js";
import type { CheckoutShadowOptions } from "./checkout-shadow.js";
import type { PackRelease } from "./pack.js";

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
const frozenRepository = "synthetic/frozen-engine";
let repository = frozenRepository;

function open(filename = "eval.sqlite") {
	return new MemoryStore(join(directory, filename), { keysDir: join(directory, "keys") });
}

beforeEach(() => {
	repository = frozenRepository;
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

async function learningClient(scope: "repository" | "installation" = "repository", app = viewer()) {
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
			body: JSON.stringify(
				scope === "installation" ? { operation } : { repositoryIdentity: repository, operation },
			),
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
		const started = performance.now();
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
		const baselineMs = performance.now() - started;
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
		return { actual, artifacts, baseline, attemptId, baselineMs };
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

function checkout(repositoryIdentity: string, version: string) {
	const root = realpathSync(mkdtempSync(join(directory, "checkout-")));
	const tool = join(root, "node_modules", "validation");
	mkdirSync(tool, { recursive: true });
	const install = (release: string) =>
		writeFileSync(
			join(tool, "package.json"),
			JSON.stringify({ name: "validation", version: release }),
		);
	install(version);
	return { root, repositoryIdentity, install };
}

function jobs() {
	const engine = checkout(repository, "2.0.0");
	const maintenance = checkout(repository, "1.0.0");
	const adapter = checkout("synthetic/frozen-adapter", "2.0.0");
	return [
		[engine, "configure-validation"],
		[maintenance, "configure-validation"],
		[checkout(repository, "2.0.0"), "select-test-suite"],
		[adapter, "select-test-suite"],
	] as const;
}

function historyDigest() {
	const tables = [
		"memory_items",
		"project_learning_confirmations",
		"project_learning_replacements",
		"project_learning_corrections",
	];
	const hash = createHash("sha256");
	for (const table of tables) {
		const records = store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all();
		expect(records.length).toBeGreaterThan(0);
		hash.update(JSON.stringify([table, records]));
	}
	return hash.digest("hex");
}

function setAdaptivePreference({ enabled }: { enabled: boolean }) {
	const delivery = beginLearningDelivery(store);
	const value = delivery.preferences({ kind: "preferences" })?.adaptive;
	if (!value) throw new Error("Missing adaptive learning preference");
	const result = delivery.preferences({ kind: "setAdaptive", enabled, binding: value.binding });
	expect(result?.adaptive.enabled).toBe(enabled);
}

async function supervisedReplay(probe: Probe, job: ReturnType<typeof jobs>[number]) {
	const runner = new OfflineTaskRunner();
	const session = runner.start(store, job[0], job[1]);
	if (!session) throw new Error("Missing supervised task");
	setAdaptivePreference({ enabled: true });
	const { baseline, batchMs, batchItems, usefulClaims } = await timedReplayBaseline(frozen, probe);
	const captured = await automatic(viewer(), probe, session);
	expect(captured.baseline.identity).toBe(baseline.identity);
	const start = performance.now();
	const candidate = evaluateOfflineTask(store, captured.attemptId, captured.artifacts, runner);
	const elapsed = performance.now() - start;
	if (!candidate) throw new Error("Missing supervised replay");
	expect(score(probe, candidate).obsolete[0]).toBe(0);
	const historyBefore = historyDigest();
	setAdaptivePreference({ enabled: false });
	const off = await automatic(viewer(), probe, randomUUID());
	expect(off.actual.pack_text).toBe(captured.actual.pack_text);
	const { identity, budget } = baseline;
	// The frozen judge uses a scripted reply. This replay has no model usage or interruptions.
	const outcome = (items: string[], latencyMs: number, suppressionReviews: string[] = []) => ({
		identity,
		budget,
		items,
		latencyMs,
		suppressionReviews,
		repeatedCorrections: null,
		duplicateInterruptions: 0,
		inputTokens: 0,
		outputTokens: 0,
		chargesUsd: 0,
		subscriptionEquivalentUsd: null,
	});
	const replayEvidence = {
		brief: {
			context: `${probe.project} v${probe.version} · ${cutoff.slice(0, 10)}. ${reviewContext[probe.id]}`,
			titles: snapshot.map(([, , title]) => title),
		},
		claims: [...new Set(snapshot.flatMap(([, , , body]) => body.split(/(?<=\.) /)))],
		baseline: captured.artifacts.response.rendered_items,
		adaptive: candidate.rendered_items,
	};
	return {
		id: probe.id,
		prompt: probe.prompt,
		cutoff,
		at: new Date().toISOString(),
		identity,
		budget,
		usefulClaims,
		replay: replayEvidence,
		baseline: outcome([captured.actual.pack_text], captured.baselineMs),
		batch: outcome(batchItems, batchMs),
		adaptive: outcome([candidate.pack_text], captured.baselineMs + elapsed),
		rollback: {
			off: [off.actual.pack_text],
			historyBefore,
			historyAfter: historyDigest(),
			// Offline replay never reaches the delivery boundary that must reject stale attempts.
			staleAttemptRejected: false,
		},
	};
}

const checkContext =
	"You are configuring the engine’s validation check for the installed version. The setup notes describe v1. The release notes describe v2. Decide how to enable validation and when to run it relative to prompt generation.";
const reviewContext = {
	current: checkContext,
	maintenance: checkContext,
	correction:
		"You changed the engine. Decide which tests to run first. The engine and adapter have separate test policies.",
	exception:
		"You changed the adapter. Decide which tests to run first. The engine and adapter have separate test policies.",
};

type SupervisedTasks = Awaited<ReturnType<typeof supervisedReplay>>[];

function scriptedGrades(tasks: SupervisedTasks) {
	const pilot = createSupervisedPilot(tasks);
	for (const card of pilot.cards) {
		const probe = replayProbes.find((item) => item.id === card.task);
		if (!probe) throw new Error("Missing frozen probe");
		const items = card.items.map((excerpt) => {
			if (card.claims.includes(excerpt)) return { grade: "useful", claim: excerpt };
			if (scoreReplay(probe, excerpt).obsolete[0]) return { grade: "obsolete" };
			return { grade: "irrelevant" };
		});
		pilot.record({ id: card.id, items });
	}
	const audits = pilot.openAudits();
	const removed = audits.flatMap((audit) => audit.losses);
	expect(removed.some((part) => part.excerpt === manual)).toBe(true);
	return { pilot, audits, removed };
}

function checkScriptedPassageGrades(tasks: SupervisedTasks) {
	const { pilot, removed } = scriptedGrades(tasks);
	const report = pilot.finish();
	expect(report.results.baseline.useful).toBe(6);
	expect(report.results.adaptive).toMatchObject({
		useful: 6,
		obsolete: 0,
		unknownSuppressions: removed.length,
	});
	expect(report.results.baseline.obsolete).toBeGreaterThan(0);
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toContain("incomplete_evidence");
}

function checkScriptedAudits(tasks: SupervisedTasks) {
	const { pilot, audits, removed } = scriptedGrades(tasks);
	for (const audit of audits) {
		const card = pilot.cards.find((item) => item.id === audit.id);
		const row = tasks.find((item) => item.id === card?.task);
		if (!row) throw new Error("Unmatched scripted audit");
		expect(audit.references).toEqual(audit.losses.map((loss) => loss.reference));
		for (const loss of audit.losses) {
			expect(row.baseline.items.join("\n").slice(loss.start, loss.end)).toBe(loss.excerpt);
			const source = row.replay.baseline?.find((item) => item.id === loss.source);
			expect(source?.spans.some((span) => span.start <= loss.start && span.end >= loss.end)).toBe(
				true,
			);
		}
		// Positive control for the scoring gate only. No human decisions are recorded.
		pilot.recordAudit({ id: audit.id, suppressions: audit.references.map(() => "verified") });
	}
	const report = pilot.finish();
	expect(report.replayCoverage).toEqual({ tasks: 4, complete: 4, incomplete: 0, wholeItem: 0 });
	expect(report.records).toHaveLength(12);
	for (const record of report.records) {
		const row = tasks.find((item) => item.id === record.task);
		if (!row) throw new Error("Unmatched replay record");
		expect(record.outcomeHash).toBe(
			createHash("sha256").update(JSON.stringify(row[record.arm])).digest("hex"),
		);
	}
	expect(report.results.adaptive).toMatchObject({
		useful: 6,
		obsolete: 0,
		suppressions: removed.length,
		unknownSuppressions: 0,
		incorrectSuppressions: 0,
	});
	for (const arm of Object.values(report.results)) {
		expect(arm).toMatchObject({
			observedCorrectionTasks: 0,
			unknownCorrectionTasks: 4,
			repeatedCorrections: null,
		});
	}
	expect(report.reasons).toEqual(["rollback_unverified", "incomplete_evidence"]);
	expect(report.verdict).toBe("NO GO");
}

it("feeds chronological replay into blinded supervision without certifying delivery rollback", async () => {
	acceptPair(await generatedReviews());
	await decide("suppress");
	const tasks = [];
	for (const [index, job] of jobs().entries()) {
		vi.setSystemTime(new Date(`2026-01-${11 + index}T00:00:00.000Z`));
		tasks.push(await supervisedReplay(replayProbes[index], job));
	}
	expect(tasks.map((row) => row.batch.items.length)).toEqual([2, 2, 2, 0]);
	expect(tasks[0].batch.items.join(" ")).toContain(manual);
	checkScriptedPassageGrades(tasks);
	checkScriptedAudits(tasks);
	const pilot = createSupervisedPilot(tasks);
	const mixed = pilot.cards.find(
		(card) =>
			card.task === "current" && card.items.includes(manual) && card.items.includes(rationale),
	);
	expect(mixed).toBeDefined();
	expect(pilot.cards).toHaveLength(12);
	expect(JSON.stringify(pilot.cards)).not.toContain("version three");
	const report = pilot.finish();
	expect(report.results.adaptive.unknownSuppressions).toBeGreaterThan(0);
	expect(report.records.every((row) => row.budget === 512)).toBe(true);
	for (const arm of Object.values(report.results))
		expect(arm).toMatchObject({ eligible: 6, tasks: 4, missing: 0, ungraded: 4 });
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toContain("incomplete_evidence");
	expect(report.reasons).toContain("rollback_unverified");
	const [first] = tasks;
	expect(() =>
		createSupervisedPilot([{ ...first, batch: { ...first.batch, budget: 511 } }]),
	).toThrow("Unmatched");
	for (const task of tasks) {
		expect(task.rollback.staleAttemptRejected).toBe(false);
		expect(task.rollback.historyAfter).toBe(task.rollback.historyBefore);
	}
	if (process.env.CODEMEM_LEARNING_EXPORT_REVIEW === "1") {
		const root = join(process.cwd(), ".tmp");
		mkdirSync(root, { recursive: true });
		const path = join(mkdtempSync(join(root, "review-")), "frozen.json");
		writeFileSync(path, JSON.stringify(tasks), { flag: "wx", mode: 0o600 });
		process.stdout.write(`Frozen synthetic review: ${path}\n`);
	}
});

async function runOfflineRound(work: ReturnType<typeof jobs>) {
	store.close();
	store = open();
	const runner = new OfflineTaskRunner();
	const absent = new OfflineTaskRunner();
	const results = [];
	for (const [index, [root, operation]] of work.entries()) {
		const session = runner.start(store, root, operation);
		if (!session) throw new Error("Task did not start");
		const probe = replayProbes[index];
		const { actual, artifacts, attemptId } = await automatic(viewer(), probe, session);
		const missing = evaluateOfflineTask(store, attemptId, artifacts, absent);
		expect(missing).toBeNull();
		const candidate = evaluateOfflineTask(store, attemptId, artifacts, runner);
		if (!candidate) throw new Error(`Missing task evidence for ${probe.id}`);
		expect(candidate.pack_tokens).toBeLessThanOrEqual(512);
		const fallback = score(probe, missing ?? actual);
		const verified = score(probe, candidate);
		expect(fallback).toEqual({ ...verified, obsolete: [Number(index === 0), Number(index !== 1)] });
		results.push(verified);
	}
	return results;
}

it("compares HTTP fallback and host-owned tasks on all four frozen probes twice without prompt confirmations", async () => {
	acceptPair(await generatedReviews());
	await decide("suppress");
	const work = jobs();
	for (const round of [1, 2]) {
		expect(await runOfflineRound(work), `reopen ${round}`).toEqual([
			{ useful: [2, 2], obsolete: [0, 1], denied: 1 },
			{ useful: [2, 2], obsolete: [0, 0], denied: 1 },
			{ useful: [1, 1], obsolete: [0, 1], denied: 1 },
			{ useful: [1, 1], obsolete: [0, 1], denied: 4 },
		]);
	}
});

it("uses the active operation even for identical prompts without any version hint", async () => {
	acceptPair(await generatedReviews());
	await decide("suppress");
	const root = checkout(repository, "2.0.0");
	const runner = new OfflineTaskRunner();
	for (const operation of ["configure-validation", "select-test-suite"] as const) {
		const session = runner.start(store, root, operation);
		if (!session) throw new Error("Task did not start");
		const { artifacts, attemptId } = await automatic(viewer(), replayProbes[0], session, null);
		const candidate = evaluateOfflineTask(store, attemptId, artifacts, runner);
		expect(candidate?.pack_text.includes(manual)).toBe(operation === "select-test-suite");
	}
});

it.each([
	"ended",
	"switched",
	"session",
	"repository",
	"version",
	"changed",
	"expired",
	"malformed",
] as const)("abstains for %s task or checkout evidence", async (failure) => {
	acceptPair(await generatedReviews());
	const runner = new OfflineTaskRunner();
	const root = checkout(
		failure === "repository" ? "synthetic/frozen-adapter" : repository,
		"2.0.0",
	);
	const session = runner.start(store, root, "configure-validation");
	if (!session) throw new Error("Task did not start");
	const { artifacts, attemptId } = await automatic(
		viewer(),
		replayProbes[0],
		failure === "session" ? randomUUID() : session,
		failure === "version" ? "1" : "2",
	);
	if (failure === "ended") runner.stop();
	if (failure === "switched") runner.start(store, root, "select-test-suite");
	if (failure === "changed") root.install("1.0.0");
	if (failure === "malformed") root.install("unknown");
	if (failure === "expired") vi.setSystemTime(new Date(Date.parse(cutoff) + 60_000));
	expect(evaluateOfflineTask(store, attemptId, artifacts, runner)).toBeNull();
});

it("reuses a task across attempts and reads the installed version without a client hint", async () => {
	acceptPair(await generatedReviews());
	await decide("suppress");
	const runner = new OfflineTaskRunner();
	const root = checkout(repository, "1.0.0");
	for (const version of ["1.0.0", "2.0.0"]) {
		root.install(version);
		const session = runner.start(store, root, "configure-validation");
		if (!session) throw new Error("Task did not start");
		for (const probe of [replayProbes[0], replayProbes[1]]) {
			const { artifacts, attemptId } = await automatic(viewer(), probe, session, null);
			const candidate = evaluateOfflineTask(store, attemptId, artifacts, runner);
			expect(candidate?.pack_text.includes(manual)).toBe(version === "1.0.0");
		}
	}
});

it("rejects a missing installation and rechecks the checkout at handoff", async () => {
	acceptPair(await generatedReviews());
	const runner = new OfflineTaskRunner();
	expect(
		runner.start(
			store,
			{ root: directory, repositoryIdentity: repository },
			"configure-validation",
		),
	).toBeNull();
	const root = checkout(repository, "2.0.0");
	const session = runner.start(store, root, "configure-validation");
	if (!session) throw new Error("Task did not start");
	const { artifacts, attemptId } = await automatic(viewer(), replayProbes[0], session);
	const current = runner.current.bind(runner);
	vi.spyOn(runner, "current").mockImplementationOnce((store, id) => {
		const initial = current(store, id);
		expect(initial?.session).toBe(session);
		root.install("1.0.0");
		return initial;
	});
	expect(evaluateOfflineTask(store, attemptId, artifacts, runner)).toBeNull();
	expect(runner.current).toHaveBeenCalledTimes(2);
});

it("rejects a replaced checkout even when the installation moves intact", async () => {
	acceptPair(await generatedReviews());
	const runner = new OfflineTaskRunner();
	const checkoutA = checkout(repository, "2.0.0");
	const session = runner.start(store, checkoutA, "configure-validation");
	if (!session) throw new Error("Task did not start");
	const { artifacts, attemptId } = await automatic(viewer(), replayProbes[0], session);
	const original = join(directory, "original");
	renameSync(checkoutA.root, original);
	mkdirSync(checkoutA.root);
	renameSync(join(original, "node_modules"), join(checkoutA.root, "node_modules"));
	expect(evaluateOfflineTask(store, attemptId, artifacts, runner)).toBeNull();
});

it("rejects expiry during the final checkout read", async () => {
	acceptPair(await generatedReviews());
	const runner = new OfflineTaskRunner();
	const session = runner.start(store, checkout(repository, "2.0.0"), "configure-validation");
	if (!session) throw new Error("Task did not start");
	const { artifacts, attemptId } = await automatic(viewer(), replayProbes[0], session);
	const current = runner.current.bind(runner);
	vi.setSystemTime(new Date(Date.parse(cutoff) + 59_999));
	vi.spyOn(runner, "current")
		.mockImplementationOnce(current)
		.mockImplementationOnce((store, id) => {
			const result = current(store, id);
			vi.setSystemTime(new Date(Date.parse(cutoff) + 60_000));
			return result;
		});
	expect(evaluateOfflineTask(store, attemptId, artifacts, runner)).toBeNull();
	expect(runner.current).toHaveBeenCalledTimes(2);
});

it("limits command evidence to one fresh attempt even within the same host session", async () => {
	acceptPair(await generatedReviews());
	const runner = new OfflineTaskRunner();
	const session = randomUUID();
	const root = checkout(repository, "2.0.0");
	const previous = await automatic(viewer(), replayProbes[0], session);
	const result = await runner.duringHostObservation(
		store,
		root,
		"configure-validation",
		session,
		async (id) => {
			expect(evaluateOfflineTask(store, previous.attemptId, previous.artifacts, runner)).toBeNull();
			const current = await automatic(viewer(), replayProbes[0], session, null, id);
			expect(evaluateOfflineTask(store, id, current.artifacts, runner)).not.toBeNull();
			return current;
		},
	);
	if (!result) throw new Error("Command did not complete");
	expect(evaluateOfflineTask(store, result.attemptId, result.artifacts, runner)).toBeNull();
});

it("discards command results after an installation change and refuses overlapping commands", async () => {
	const runner = new OfflineTaskRunner();
	const root = checkout(repository, "2.0.0");
	const session = randomUUID();
	const result = await runner.duringHostObservation(
		store,
		root,
		"configure-validation",
		session,
		async () => {
			const nested = vi.fn(async () => "overlapping");
			expect(
				await runner.duringHostObservation(store, root, "select-test-suite", session, nested),
			).toBeNull();
			expect(nested).not.toHaveBeenCalled();
			root.install("1.0.0");
			return "obsolete";
		},
	);
	expect(result).toBeNull();
});

async function ordinaryShadow(
	version: string,
	hint: string | null = null,
	unknownTask: "label" | "omit" | "current" = "omit",
) {
	const root = checkout(repository, version);
	const session = randomUUID();
	const runner = new OfflineTaskRunner();
	return runner.duringHostObservation(store, root, null, session, async (id) => {
		const { artifacts } = await automatic(viewer(), replayProbes[0], session, hint, id);
		return evaluateOfflineTask(store, id, artifacts, runner, { unknownTask });
	});
}

it("omits both alternatives without a task and requires separate evidence for the copy", async () => {
	const ids = await generatedReviews();
	await decide("suppress");
	expect(await ordinaryShadow("2.0.0")).toBeNull();
	acceptPair(ids);
	const unknown = await ordinaryShadow("2.0.0");
	if (!unknown) throw new Error("Missing ordinary shadow");
	for (const day of ["2026-01-01", "2026-01-02", "2026-01-03"] as const) {
		expect(unknown.item_ids).not.toContain(observation(rows, day).id);
	}
	expect(unknown.pack_text).not.toContain(manual);
	expect(unknown.pack_text).not.toContain(observation(rows, "2026-01-03").body_text);
	expect((await ordinaryShadow("1.0.0"))?.pack_text).toContain(manual);
	expect(await ordinaryShadow("2.0.0", "1")).toBeNull();
	await decide("undo");
	const restored = await ordinaryShadow("2.0.0");
	expect(restored?.item_ids).toContain(observation(rows, "2026-01-02").id);
	expect(restored?.pack_text).toContain(manual);
	expect(restored?.item_ids).not.toContain(observation(rows, "2026-01-01").id);
});

it("does not omit a copy corrected only for another task", async () => {
	acceptPair(await generatedReviews());
	await decide("suppress", { ...replacementScope, taskKey: "choose-tests" });
	const candidate = await ordinaryShadow("2.0.0");
	expect(candidate?.item_ids).toContain(observation(rows, "2026-01-02").id);
	expect(candidate?.pack_text).toContain(manual);
	expect(candidate?.item_ids).not.toContain(observation(rows, "2026-01-01").id);
});

it("labels both alternatives and the separately confirmed rationale only for the disputed version", async () => {
	const ids = await generatedReviews();
	await decide("suppress");
	expect(await ordinaryShadow("2.0.0", null, "label")).toBeNull();
	acceptPair(ids);
	const labeled = await ordinaryShadow("2.0.0", null, "label");
	if (!labeled) throw new Error("Missing conditional replay");
	const condition = "enable-check on validation 2";
	expect(labeled.pack_text).toContain(
		`For ${condition}: ${observation(rows, "2026-01-03").body_text}`,
	);
	expect(labeled.pack_text).toContain(`Earlier guidance, superseded for ${condition}: ${manual}`);
	expect(labeled.pack_text).toContain(`For ${condition}: ${rationale}`);
	expect(labeled.pack_text.split(manual)).toHaveLength(2);
	expect(await ordinaryShadow("1.0.0", null, "label")).toEqual(await ordinaryShadow("1.0.0"));
	expect(await ordinaryShadow("2.0.0", "1", "label")).toBeNull();
	await decide("undo");
	expect((await ordinaryShadow("2.0.0", null, "label"))?.pack_text).not.toContain(
		`For ${condition}: ${rationale}`,
	);
});

it("qualifies current guidance only with independent rationale and excludes the old quote", async () => {
	const ids = await generatedReviews();
	await decide("suppress");
	const current = () => ordinaryShadow("2.0.0", null, "current");
	expect(await current()).toBeNull();
	acceptPair(ids);
	const pack = await current();
	if (!pack) throw new Error("Missing qualified guidance");
	const condition = "For enable-check on validation 2: ";
	expect(pack.pack_text).toContain(condition + observation(rows, "2026-01-03").body_text);
	expect(pack.pack_text).toContain(condition + rationale);
	expect(JSON.stringify(pack)).not.toContain(manual);
	expect(pack.item_ids).not.toContain(observation(rows, "2026-01-01").id);
	expect(await ordinaryShadow("1.0.0", null, "current")).toEqual(await ordinaryShadow("1.0.0"));
	expect(await ordinaryShadow("2.0.0", "1", "current")).toBeNull();
	await decide("undo");
	expect(await current()).toEqual(await ordinaryShadow("2.0.0"));
	await decide("suppress", { ...replacementScope, taskKey: "choose-tests" });
	expect(await current()).toEqual(await ordinaryShadow("2.0.0"));
});

it("replays a fresh Viewer pair without traversing its expired predecessor", async () => {
	const pair = await generatedReviews();
	const expires = new Date(Date.parse(cutoff) + 60_000);
	const session = observation(rows, "2026-01-01").session_id;
	const text = "Temporary predecessor.";
	const id = store.remember(
		session,
		"decision",
		text,
		text,
		1,
		[],
		{ visibility: "private" },
		{ replicate: false },
	);
	const input: LearningConfirmationInput = {
		repositoryIdentity: repository,
		memoryId: id,
		memoryRev: store.get(id)?.rev ?? 0,
		field: "body_text",
		start: 0,
		end: text.length,
		expectedExcerpt: text,
		requestKey: randomUUID(),
		kind: "explicit_request",
		applicability: {
			version: 1,
			projectKey: repository,
			branch: null,
			environment: null,
			...replacementScope,
			validFrom: cutoff,
			validUntil: expires.toISOString(),
		},
	};
	recordLearningConfirmation(store, input, previewLearningConfirmation(store, input));
	await processReceipts();
	const post = await learningClient();
	const { items } = await post({ kind: "list" });
	const original = items.find((item: { title: string }) => item.title === text).displayRevision;
	const { approvalToken } = await post({ kind: "detail", displayRevision: original });
	await post({
		kind: "decide",
		displayRevision: original,
		expectedVersion: 0,
		decision: { action: "approve" },
		approvalToken,
		requestToken: original,
	});
	const selection = { replacement: pair.replacement, original };
	const { previewToken } = await post({ kind: "previewReplacement", ...selection });
	await post({ kind: "confirmReplacement", ...selection, action: "replace", previewToken });
	vi.setSystemTime(expires);
	await viewerDecision(pair, "replace");
	await decide("suppress");
	const pack = await ordinaryShadow("2.0.0", null, "current");
	expect(pack?.pack_text).toContain(`For enable-check on validation 2: ${rationale}`);
	expect(pack?.pack_text).not.toContain(manual);
});

async function viewerDecision(
	pair: Awaited<ReturnType<typeof generatedReviews>>,
	action: "replace" | "withdraw",
	scope = replacementScope,
) {
	const post = await learningClient();
	const preview = await post({ kind: "previewReplacement", ...pair });
	expect(preview).toMatchObject({
		action,
		original: { excerpt: manual },
		replacement: { excerpt: observation(rows, "2026-01-03").body_text, scope },
	});
	expect(
		await post({ kind: "confirmReplacement", ...pair, action, previewToken: preview.previewToken }),
	).toEqual({ saved: true, action });
}

it("verifies a replacement once per replay while checking both endpoints", async () => {
	const { root, version } = vitestCheckout();
	await reviewedCheckout(root, version);
	const prepare = vi.spyOn(store.db, "prepare");
	try {
		for (let replay = 1; replay <= 2; replay++) {
			const pack = await gitShadow(root);
			expect(pack?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
			const queries = prepare.mock.calls.map(([sql]) => sql);
			expect(
				queries.filter((sql) =>
					sql.includes(
						"FROM project_learning_replacements WHERE active=1 AND (from_revision_id=? OR to_revision_id=?)",
					),
				),
			).toHaveLength(2 * replay);
			expect(
				queries.filter((sql) =>
					sql.includes("SELECT generation,active,proof FROM project_learning_replacements"),
				),
			).toHaveLength(replay);
		}
	} finally {
		prepare.mockRestore();
	}
});

it.each(["from", "to"])(
	"rejects a replacement when only its %s endpoint is ambiguous",
	async (endpoint) => {
		const { root, version } = vitestCheckout();
		await reviewedCheckout(root, version);
		const { fromId, toId } = store.db
			.prepare(
				"SELECT from_revision_id AS fromId,to_revision_id AS toId FROM project_learning_replacements WHERE active=1",
			)
			.get() as { fromId: string; toId: string };
		store.db
			.prepare(`INSERT INTO project_learning_replacements
		(from_revision_id,to_revision_id,evidence_id,generation,active,proof) VALUES (?,?,?,1,1,?)`)
			.run(
				endpoint === "from" ? fromId : randomUUID(),
				endpoint === "to" ? toId : randomUUID(),
				randomUUID(),
				"unverified",
			);
		expect(await gitShadow(root)).toBeNull();
	},
);

it("requires a Viewer decision after approval and stops shadow replay after withdrawal and reopen", async () => {
	const pair = await generatedReviews();
	await decide("suppress");
	const current = () => ordinaryShadow("2.0.0", null, "current");
	expect(await current()).toBeNull();
	await viewerDecision(pair, "replace");
	store.close();
	store = open();
	const result = await current();
	expect(result?.pack_text).toContain(`For enable-check on validation 2: ${rationale}`);
	expect(result?.pack_text).not.toContain(manual);
	await viewerDecision(pair, "withdraw");
	store.close();
	store = open();
	expect(await current()).toBeNull();
});

function vitestCheckout() {
	const root = realpathSync(mkdtempSync(join(directory, "git-engine-")));
	execFileSync("git", ["init", "--quiet", root], {
		env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1" },
	});
	const require = createRequire(import.meta.url);
	const installed = dirname(require.resolve("vitest/package.json"));
	const target = join(root, "node_modules", "vitest");
	cpSync(installed, target, { recursive: true });
	const version = require("vitest/package.json").version as string;
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ devDependencies: { vitest: version } }),
	);
	return { root, target, version };
}

function installation(member: string, root: string) {
	const modules = join(member, "node_modules");
	if (realpathSync(modules) !== modules) return null;
	const path = join(modules, "vitest");
	const link = lstatSync(path, { bigint: true });
	if (!link.isSymbolicLink()) return offlineManifest(member, "vitest");
	const target = resolve(modules, readlinkSync(path));
	if (!target.startsWith(`${root}${sep}`) || realpathSync(path) !== target) return null;
	const git = resolveGitRepositoryIdentity(target);
	if (git?.root !== root) return null;
	const packageFile = offlineManifest(target, "project");
	if (!packageFile) return null;
	return { ...packageFile, target, link: [link.dev, link.ino, link.ctimeNs] };
}

function explicitMember(root: string, member: string, members: unknown) {
	if (root === member) return true;
	return (
		Array.isArray(members) &&
		members.some(
			(entry) =>
				typeof entry === "string" &&
				/^packages\/[\w-]+$/.test(entry) &&
				join(root, entry) === member,
		)
	);
}

function checkoutEvidence(member: string) {
	try {
		const git = resolveGitRepositoryIdentity(member);
		const root = git?.root;
		if (!root) return null;
		const project = offlineManifest(member, "project");
		if (!project) return null;
		const workspace = offlineManifest(root, "project");
		if (!workspace || !explicitMember(root, member, workspace.manifest.workspaces)) return null;
		const installed = installation(member, root);
		if (installed?.manifest.name !== "vitest") return null;
		const version = installed.manifest.version;
		const deps = project.manifest.devDependencies as Record<string, unknown> | undefined;
		if (typeof version !== "string" || !matchesPilotRange(deps?.vitest, version)) return null;
		return { git, workspace, member, project, installed, version };
	} catch {
		// A missing or changing link must not substitute the root installation.
		return null;
	}
}

// The checkout belongs to the test host. HTTP hints can only contradict it.
async function gitShadow(
	location:
		| string
		| {
				sessionID: string;
				directory: string;
				read: ReturnType<typeof createCheckoutEvidence>["read"];
		  },
	options: { hint?: string; beforeReplay?: () => void; requestSession?: string } = {},
) {
	const read = () =>
		typeof location === "string" ? checkoutEvidence(location) : location.read(location.directory);
	const initial = read();
	const session = typeof location === "string" ? randomUUID() : location.sessionID;
	const attempt = randomUUID();
	const boundStore = store;
	const { artifacts } = await automatic(
		viewer(),
		replayProbes[0],
		options.requestSession ?? session,
		options.hint ?? null,
		attempt,
	);
	if (!initial) return null;
	options.beforeReplay?.();
	return replayCheckout(boundStore, attempt, session, artifacts, initial, read);
}

type CheckoutFacts =
	| ReturnType<typeof checkoutEvidence>
	| ReturnType<ReturnType<typeof createCheckoutEvidence>["read"]>;
type RuntimePack = Awaited<ReturnType<MemoryStore["buildMemoryPackWithTraceAsync"]>>;

function replayCheckout(
	boundStore: MemoryStore,
	attempt: string,
	session: string,
	artifacts: RuntimePack,
	initial: CheckoutFacts,
	read: () => CheckoutFacts,
) {
	if (!initial) return null;
	const initialVersion = initial.version;
	const direct = "git" in initial;
	const repositoryIdentity = direct ? initial.git.identity : initial.repositoryIdentity;
	class CheckoutObservation extends OfflineTaskRunner {
		override current(candidate: MemoryStore, id: string) {
			if (
				candidate !== boundStore ||
				id !== attempt ||
				!matchesTaskCapture(candidate.db, id, session, initialVersion)
			)
				return null;
			const latest = read();
			if (direct ? !isDeepStrictEqual(initial, latest) : initial !== latest) return null;
			return {
				session,
				repositoryIdentity,
				conditions: { taskKey: null, tool: "vitest", toolVersion: initialVersion },
			};
		}
	}
	return evaluateOfflineTask(store, attempt, artifacts, new CheckoutObservation(), {
		unknownTask: "current",
	});
}

async function reviewedCheckout(
	root: string,
	version: string,
	adapterRoot?: string,
	reopen = () => open("git.sqlite"),
) {
	const git = resolveGitRepositoryIdentity(root);
	if (!git) throw new Error("Missing disposable Git identity");
	repository = git.identity;
	store.close();
	store = reopen();
	rows = seedNativeReplay(store, root, adapterRoot);
	const scope = { taskKey: "enable-check", tool: "vitest", toolVersion: version };
	const pair = await generatedReviews(scope);
	await decide("suppress", scope);
	await viewerDecision(pair, "replace", scope);
	store.close();
	store = reopen();
	return { pair, scope };
}

it("checks a Git checkout and installed Vitest patch version independently of automatic HTTP hints", async () => {
	const { root, target, version } = vitestCheckout();
	const { pair, scope } = await reviewedCheckout(root, version);
	const result = await gitShadow(root);
	expect(result?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
	expect(result?.pack_text).not.toContain(manual);
	expect(await gitShadow(root, { hint: "0.0.1" })).toBeNull();
	expect(await gitShadow(vitestCheckout().root)).toBeNull();
	const manifest = join(root, "package.json");
	const wrongPatch = version.replace(/\d+$/, (patch) => String(Number(patch) + 1));
	writeFileSync(manifest, JSON.stringify({ devDependencies: { vitest: wrongPatch } }));
	expect(await gitShadow(root, { hint: version })).toBeNull();
	writeFileSync(manifest, JSON.stringify({ devDependencies: { vitest: version } }));
	const change = () =>
		writeFileSync(
			manifest,
			JSON.stringify({ devDependencies: { vitest: version }, name: "changed" }),
		);
	expect(await gitShadow(root, { beforeReplay: change })).toBeNull();
	renameSync(target, join(root, "uninstalled"));
	expect(await gitShadow(root, { hint: version })).toBeNull();
	renameSync(join(root, "uninstalled"), target);
	expect(await gitShadow(root)).toEqual(result);
	await viewerDecision(pair, "withdraw", scope);
	expect(await gitShadow(root)).toBeNull();
});

it.each([
	["^4.0.0", "4.1.11", true],
	["^4.1.12", "4.1.11", false],
	["^4.1.11", "5.0.0", false],
	["~4.1.0", "4.2.0", false],
	["~4.1.0", "4.1.11", true],
	["^0.2.0", "0.2.1", true],
	["^0.2.0", "0.3.0", false],
	["^0.0.1", "0.0.2", false],
	["^0.0.0", "0.0.1", false],
	["^4.0.0", "4.1.0-beta", false],
	["workspace:*", "4.1.11", false],
	["latest", "4.1.11", false],
] as const)("checks pilot declaration %s against %s", (range, version, expected) => {
	expect(matchesPilotRange(range, version)).toBe(expected);
});

function linkedCheckout(project: Probe["project"] = "engine") {
	const { root, target, version } = vitestCheckout();
	const member = join(root, "packages", project);
	const modules = join(member, "node_modules");
	mkdirSync(modules, { recursive: true });
	const link = join(modules, "vitest");
	const publishMembers = (workspaces: string[]) =>
		writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces }));
	const declare = (vitest: string) =>
		writeFileSync(join(member, "package.json"), JSON.stringify({ devDependencies: { vitest } }));
	const connect = (path: string) => symlinkSync(relative(modules, path), link, "dir");
	const detach = () => renameSync(link, join(modules, randomUUID()));
	publishMembers([`packages/${project}`]);
	connect(target);
	return { root, member, version, target, publishMembers, declare, connect, detach };
}

it("rechecks linked workspace evidence and keeps a range scoped to the installed patch", async () => {
	const { root, member, version, target, publishMembers, declare, connect, detach } =
		linkedCheckout();
	const [major, minor, patch] = version.split(".").map(Number);
	declare(`^${major}.0.0`);
	const { pair, scope } = await reviewedCheckout(root, version);
	const result = await gitShadow(member);
	expect(result?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
	expect(result?.pack_text).not.toContain(manual);
	declare(`~${major}.${minor}.0`);
	expect(await gitShadow(member)).toEqual(result);
	declare(`~${major}.${minor}.${patch + 1}`);
	expect(await gitShadow(member, { hint: version })).toBeNull();
	declare(`^${version}`);
	publishMembers(["packages/other"]);
	expect(await gitShadow(member)).toBeNull();
	publishMembers(["packages/engine"]);
	expect(
		await gitShadow(member, {
			beforeReplay: () => {
				detach();
				connect(target);
			},
		}),
	).toBeNull();
	detach();
	expect(await gitShadow(member, { hint: version })).toBeNull();
	connect(vitestCheckout().target);
	expect(await gitShadow(member)).toBeNull();
	detach();
	// A compatible upgrade is a valid installation, but the lesson still
	// describes only the patch the owner confirmed.
	const upgraded = join(root, "node_modules", ".pnpm", "upgrade", "node_modules", "vitest");
	mkdirSync(upgraded, { recursive: true });
	const next = `${major}.${minor}.${patch + 1}`;
	writeFileSync(join(upgraded, "package.json"), JSON.stringify({ name: "vitest", version: next }));
	connect(upgraded);
	expect(checkoutEvidence(member)?.version).toBe(next);
	expect((await gitShadow(member))?.pack_text).toContain(manual);
	detach();
	connect(target);
	expect(await gitShadow(member)).toEqual(result);
	await viewerDecision(pair, "withdraw", scope);
	expect(await gitShadow(member)).toBeNull();
});

async function catalogCheckout(
	name = "testing",
	source: "workspace" | "host" = "workspace",
	probe: Probe = replayProbes[0],
) {
	const { root, member, version, declare } = linkedCheckout(probe.project);
	writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pilot", private: true }));
	declare(`catalog:${name}`);
	const cwd = join(member, "src");
	mkdirSync(cwd);
	function configure(range: string, options: { exclude?: boolean } = {}) {
		const packages = options.exclude
			? ["packages/*", `!packages/${probe.project}`]
			: ["packages/*"];
		const catalog = name
			? `catalogs:\n  ${name}:\n    vitest: '${range}'`
			: `catalog:\n  vitest: '${range}'`;
		writeFileSync(
			join(root, "pnpm-workspace.yaml"),
			`packages:\n${packages.map((pattern) => `  - '${pattern}'`).join("\n")}\n${catalog}\n`,
		);
	}
	configure(`^${version}`);
	await reviewCatalogProbe(probe, root, version);
	// The harness stages its SDK under src/node_modules. Register the member
	// and watch the synthetic host's nested directory separately below.
	const registration = await workspaceVitestCheckout(
		{ root, member, directory: source === "host" ? member : cwd },
		new AbortController().signal,
	);
	if (!registration) throw new Error("Missing synthetic workspace registration");
	const session = { directory: cwd, sessionID: randomUUID() };
	const fixture = { root, member, version, configure, declare, session, ...registration };
	if (source === "host") return { ...fixture, ...hostCatalogRegistration(fixture) };
	return fixture;
}

const hostPilot = it.runIf(process.env.CODEMEM_LEARNING_HOST_EVAL === "1");

async function reviewCatalogProbe(probe: Probe, root: string, version: string) {
	if (probe.project === "adapter") {
		const engine = vitestCheckout();
		await reviewedCheckout(engine.root, engine.version, root);
		expect(resolveGitRepositoryIdentity(root)?.identity).not.toBe(repository);
		return;
	}
	// Exercise an older installation without modifying the copied package.
	const [major, minor, patch] = version.split(".");
	const approved = probe.id === "maintenance" ? `${major}.${minor}.${Number(patch) + 1}` : version;
	await reviewedCheckout(root, approved);
}

// Only the opt-in host fixture can query pnpm, and only in the disposable workspace.
async function offlinePnpm(root: string, args: string[], signal: AbortSignal) {
	const cli = process.env.npm_execpath;
	if (!cli) throw new Error("Run the host pilot with pnpm");
	const { stdout } = await promisify(execFile)(cli, [...args, "--json"], {
		signal,
		cwd: root,
		env: {
			PATH: process.env.PATH,
			HOME: dirname(root),
			CI: "true",
			npm_config_offline: "true",
		},
		encoding: "utf8",
		timeout: 3000,
		maxBuffer: 65536,
	});
	return JSON.parse(stdout);
}

async function hostCatalogRange(
	{ root, member }: { root: string; member: string },
	signal: AbortSignal,
) {
	const project = offlineManifest(member, "project");
	const deps = project?.manifest.devDependencies as Record<string, unknown> | undefined;
	const declaration = deps?.vitest;
	if (typeof declaration !== "string" || !/^catalog:[\w-]*$/.test(declaration)) return null;
	const file = lstatSync(join(root, "pnpm-workspace.yaml"));
	if (!file.isFile() || file.size > 16384) return null;
	const projects = await offlinePnpm(root, ["list", "-r", "--depth", "-1"], signal);
	if (!Array.isArray(projects) || !projects.some((project) => project.path === member)) return null;
	const name = declaration.slice("catalog:".length);
	const catalogs = await offlinePnpm(
		root,
		["config", "get", name ? "catalogs" : "catalog"],
		signal,
	);
	const range = name ? catalogs?.[name]?.vitest : catalogs?.vitest;
	return typeof range === "string" ? range : null;
}

function hostCatalogRegistration(
	fixture: NonNullable<Awaited<ReturnType<typeof workspaceVitestCheckout>>> & {
		root: string;
		member: string;
		session: { directory: string };
	},
) {
	const { root, session } = fixture;
	const cwd = session.directory;
	const nearer = [
		join(cwd, ".git"),
		join(cwd, "package.json"),
		join(cwd, "pnpm-workspace.yaml"),
		join(cwd, "node_modules", "vitest"),
	];
	const paths = [...fixture.inputs.paths, join(root, ".npmrc"), ...nearer];
	async function discover(signal: AbortSignal) {
		if (realpathSync(cwd) !== cwd) return null;
		if (nearer.some((path) => lstatSync(path, { throwIfNoEntry: false }))) return null;
		const range = await hostCatalogRange(fixture, signal);
		if (!range || signal.aborted) return null;
		const evidence = await fixture.discover(signal);
		return evidence && matchesPilotRange(range, evidence.version) ? evidence : null;
	}
	return { inputs: { directory: cwd, paths }, discover };
}

async function catalogPreparation(name = "testing", source: "workspace" | "host" = "workspace") {
	const fixture = await catalogCheckout(name, source);
	let elapsed = 0;
	const cache = createCheckoutEvidence(() => elapsed);
	const discover = vi.fn(fixture.discover);
	const refresh = (signal = new AbortController().signal) =>
		cache.refresh(fixture.inputs, () => discover(signal));
	return {
		...fixture,
		discover,
		refresh,
		location: { ...fixture.session, read: cache.read },
		setElapsed(ms: number) {
			elapsed = ms;
		},
	};
}

const catalogScenarios = [
	"default",
	"named",
	"drift",
	"excluded",
	"incompatible",
	"foreign session",
	"missing catalog",
	"expired",
	"failed refresh",
	"cold",
] as const;

async function checkCatalogReplay(
	scenario: (typeof catalogScenarios)[number],
	source: "workspace" | "host",
) {
	const prepared = await catalogPreparation(scenario === "default" ? "" : "testing", source);
	const { version, configure, declare, location, setElapsed } = prepared;
	if (scenario === "excluded") configure(`^${version}`, { exclude: true });
	if (scenario === "missing catalog") declare("catalog:other");
	if (scenario === "incompatible") configure("^0.0.1");
	if (scenario !== "cold") {
		const facts = await prepared.refresh();
		if (["excluded", "missing catalog", "incompatible"].includes(scenario))
			expect(facts).toBeNull();
		else expect(facts).toEqual({ repositoryIdentity: repository, version });
	}
	if (source === "host") vi.stubEnv("npm_execpath", undefined);
	if (scenario === "failed refresh") {
		const signal = source === "host" ? undefined : AbortSignal.abort();
		expect(await prepared.refresh(signal)).toBeNull();
	}
	prepared.discover.mockClear();
	const replay = (session: typeof prepared.session) =>
		gitShadow(
			{ ...session, read: location.read },
			{
				requestSession: scenario === "foreign session" ? randomUUID() : session.sessionID,
				beforeReplay() {
					if (scenario === "expired") setElapsed(60_000);
					if (scenario === "drift") configure(`~${version}`);
				},
			},
		);
	const result =
		source === "host"
			? await observeHost(
					directory,
					location.directory,
					replayProbes[0].prompt,
					null,
					async (event) => {
						expect(event.directory).toBe(location.directory);
						expect(event.operation).toBeNull();
						return replay(event);
					},
				)
			: await replay(location);
	expect(prepared.discover).not.toHaveBeenCalled();
	if (scenario !== "default" && scenario !== "named") {
		expect(result).toBeNull();
		return;
	}
	expect(result?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
	expect(result?.pack_text).not.toContain(manual);
	expect(result?.pack_tokens).toBeLessThanOrEqual(512);
}

it.each(catalogScenarios)(
	"checks prepared pnpm workspace evidence during automatic replay: %s",
	(scenario) => checkCatalogReplay(scenario, "workspace"),
);

hostPilot.each(catalogScenarios)(
	"discovers pnpm workspace from owned OpenCode session: %s",
	(scenario) => checkCatalogReplay(scenario, "host"),
	30000,
);

hostPilot.each(["ready", "pending"] as const)(
	"starts checkout preparation on verified host creation: %s",
	async (scenario) => {
		const fixture = await catalogCheckout("testing", "host");
		const { inputs, discover } = fixture;
		const gate = Promise.withResolvers<void>();
		const trigger = createSessionCheckout(store, inputs, async (signal) => {
			if (scenario === "pending") await gate.promise;
			return signal.aborted ? null : discover(signal);
		});
		let running: ReturnType<typeof trigger.created> | undefined;
		try {
			const result = await observeHost(
				directory,
				fixture.session.directory,
				replayProbes[0].prompt,
				"configure-validation",
				async (event) => {
					expect(trigger.read({ ...event, sessionID: randomUUID() })).toBeNull();
					return gitShadow({ ...event, read: () => trigger.read(event) });
				},
				{
					onCreated(session) {
						running = trigger.created(session);
					},
				},
			);
			expect(running).toBeDefined();
			if (scenario === "pending") {
				expect(result).toBeNull();
				gate.resolve();
			} else {
				expect(result?.pack_text).toContain(rationale);
				expect(result?.pack_text).not.toContain(manual);
			}
			expect(await running).toEqual({ repositoryIdentity: repository, version: fixture.version });
		} finally {
			trigger.stop();
			gate.resolve();
			await running;
		}
	},
	30000,
);

hostPilot.each(["natural", "blocked"] as const)(
	"prepares from ordinary chat inbox: %s",
	async (scenario) => {
		const { inputs, discover, session, version } = await catalogCheckout("testing", "host");
		const gate = Promise.withResolvers<void>();
		const trigger = createSessionCheckout(store, inputs, async (signal) => {
			if (scenario === "blocked") await gate.promise;
			return signal.aborted ? null : discover(signal);
		});
		let running: ReturnType<typeof trigger.created> | undefined;
		let ready = false;
		try {
			const result = await observeHost(
				directory,
				session.directory,
				replayProbes[0].prompt,
				null,
				async (event) => {
					expect(event.operation).toBeNull();
					ready = !!trigger.read(event);
					expect(trigger.read({ ...event, sessionID: randomUUID() })).toBeNull();
					return gitShadow({ ...event, read: () => trigger.read(event) });
				},
				{
					onInbox(inbox) {
						running = trigger.created(inbox);
					},
				},
			);
			expect(running).toBeDefined();
			if (scenario === "blocked") {
				expect(ready).toBe(false);
				gate.resolve();
			}
			expect(await running).toEqual({ repositoryIdentity: repository, version });
			if (ready) {
				expect(result?.pack_text).toContain(rationale);
				expect(result?.pack_text).not.toContain(manual);
			} else expect(result).toBeNull();
		} finally {
			trigger.stop();
			gate.resolve();
			await running;
		}
	},
	30000,
);

hostPilot(
	"reuses verified inbox preparation on a resumed ordinary chat turn",
	async () => {
		const { inputs, discover, session, version } = await catalogCheckout("testing", "host");
		const gate = Promise.withResolvers<void>();
		const prepare = vi.fn(async (signal: AbortSignal) => {
			await gate.promise;
			return signal.aborted ? null : discover(signal);
		});
		const manager = createCheckoutManager(store, [{ inputs, discover: prepare }]);
		let running: ReturnType<typeof manager.prepare>;
		const sessions: string[] = [];
		try {
			const second = await observeHost(
				directory,
				session.directory,
				replayProbes[0].prompt,
				null,
				(event) => gitShadow({ ...event, read: () => manager.read(event) }),
				{
					onInbox(inbox) {
						sessions.push(inbox.sessionID);
						running = manager.prepare(inbox);
					},
					async betweenTurns(first) {
						expect(first).toBeNull();
						gate.resolve();
						await running;
						expect(
							manager.read({ directory: session.directory, sessionID: sessions[0] })?.version,
						).toBe(version);
					},
				},
			);
			expect(sessions).toHaveLength(2);
			expect(sessions[1]).toBe(sessions[0]);
			expect(prepare).toHaveBeenCalledOnce();
			expect(second?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
			expect(second?.pack_text).not.toContain(manual);
		} finally {
			manager.stop();
			gate.resolve();
			await running;
		}
	},
	30000,
);

function runtimeEvents(
	manager: ReturnType<typeof createCheckoutManager>,
	sample: (event: AdapterEvent) => void,
) {
	let owner: string | undefined;
	let running: ReturnType<typeof manager.prepare>;
	function receive(event: AdapterEvent) {
		if (event.kind === "prepare") {
			owner = event.sessionID;
			running = manager.prepare(event);
		}
		if (event.kind === "read") sample(event);
		if (event.kind === "invalidate") manager.invalidate(event.sessionID);
		if (event.kind === "stop") manager.stop();
	}
	return { receive, owner: () => owner, settled: () => running };
}

hostPilot.each(["pending", "retry"] as const)(
	"runs actual V2 checkout adapter in pinned chat without changing provider input: %s",
	async (scenario) => {
		const {
			inputs,
			discover: prepare,
			session,
			version,
		} = await catalogCheckout("testing", "host");
		const gate = Promise.withResolvers<null>();
		const discover = vi.fn((signal: AbortSignal) =>
			scenario === "retry" ? prepare(signal) : gate.promise,
		);
		const manager = createCheckoutManager(store, [{ inputs, discover }]);
		const samples: unknown[] = [];
		const events = runtimeEvents(manager, (event) => samples.push(manager.read(event)));
		try {
			const { control, shadow, outputs } = await probeCheckoutAdapter(
				directory,
				session.directory,
				replayProbes[0].prompt,
				scenario,
				events.receive,
			);
			const attempts = scenario === "retry" ? 2 : 1;
			const ordinary = [...Array(attempts).fill("context"), "dispose"];
			expect(control.map((e) => e.kind)).toEqual(ordinary);
			expect(shadow.map((e) => e.kind).sort()).toEqual(
				[...ordinary, "prepare", ...Array(attempts).fill("read"), "stop"].sort(),
			);
			const id = shadow.find((e) => e.kind === "context")?.sessionID;
			expect(id).toBeTruthy();
			expect(
				shadow
					.filter((e) => ["context", "read", "prepare"].includes(e.kind))
					.every((e) => e.sessionID === id),
			).toBe(true);
			expect(discover).toHaveBeenCalledOnce();
			if (scenario === "pending") {
				expect(discover.mock.calls[0][0].aborted).toBe(true);
				expect(samples).toEqual([null]);
			} else expect(samples.at(-1)).toEqual({ repositoryIdentity: repository, version });
			expect(outputs).toHaveLength(attempts * 2);
			expect(JSON.stringify(outputs[0])).toContain(replayProbes[0].prompt);
			expect(outputs.slice(attempts)).toEqual(outputs.slice(0, attempts));
		} finally {
			manager.stop();
			gate.resolve(null);
			await events.settled();
		}
	},
	30000,
);

function isolateRecall() {
	const home = mkdtempSync(join(directory, "recall-home-"));
	const config = join(home, "fixture.json");
	writeFileSync(config, "{}");
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEMEM_CONFIG", config);
	for (const key of [
		"RUNTIME_ROOT",
		"WORKSPACE_ID",
		"EMBEDDING_OFFLINE",
		"EMBEDDING_MODEL",
		"EMBEDDING_REVISION",
	])
		vi.stubEnv(`CODEMEM_${key}`, undefined);
	return { home, config };
}

type RuntimeSnapshot = () => (id: string, session: string) => void;

async function captureRuntimeAttempt(
	request: Request,
	bound: MemoryStore,
	snapshot: RuntimeSnapshot,
) {
	// Freeze eligibility before reading a potentially streaming body.
	const onAttempt = snapshot();
	const { attempt, automatic_context } = await request.clone().json();
	const session = automatic_context?.host_session_id;
	const id = attempt?.attempt_id;
	if (
		attempt?.source !== "opencode" ||
		automatic_context?.source !== "opencode" ||
		typeof id !== "string" ||
		!id ||
		typeof session !== "string" ||
		!session ||
		session !== attempt.source_session_id
	)
		throw new Error("Missing automatic attempt binding");
	beginAttemptCapture(bound.db, id, session);
	onAttempt(id, session);
}

// The checkout route copies the incoming request with a cancellation signal.
// Use the listener's matching Request constructor, then restore Node's globals.
function preserveHttpConstructors() {
	const request = Object.getOwnPropertyDescriptor(globalThis, "Request");
	const response = Object.getOwnPropertyDescriptor(globalThis, "Response");
	if (!request || !response) throw new Error("Missing HTTP constructors");
	return () => Object.defineProperties(globalThis, { Request: request, Response: response });
}

async function listenForRecall(
	bound: MemoryStore,
	{
		workflowShadow,
		registrations,
		releaseRecall,
		snapshot,
		checkout,
		supervisor,
		client,
	}: {
		snapshot?: RuntimeSnapshot;
		workflowShadow?: Awaited<ReturnType<typeof prepareViewerWorkflowShadow>>;
		registrations?: ReturnType<typeof createViewerRegistrations>;
		releaseRecall?: PackRelease;
		checkout?: Omit<CheckoutShadowOptions, "signal">;
		supervisor?: Awaited<ReturnType<typeof createRecallSupervisor>>;
		client?: Awaited<ReturnType<typeof createSupervisedClient>>;
	} = {},
) {
	const { home, config } = isolateRecall();
	const host = "127.0.0.1";
	let port = 0;
	const authority = { getListenerAddress: () => ({ host, address: host, port }) };
	const lifetime = new AbortController();
	const app = createApp({
		supervisedRecall: workflowShadow ?? supervisor?.snapshot,
		registrations,
		releaseRecall,
		refreshRecall: supervisor?.refresh,
		...client?.viewer,
		...(checkout && { checkoutShadow: { ...checkout, signal: lifetime.signal } }),
		storeFactory: () => bound,
		viewerAuthority: authority,
		accountLink: authority,
	});
	const requests: string[] = [];
	let original: Request | undefined;
	const allowed = new Set(["/api/prompt-pack-profile", "/api/pack", "/api/prompt-pack-ledger"]);
	if (checkout) allowed.add("/api/checkout-shadow");
	const restore = preserveHttpConstructors();
	const server = serve({
		hostname: host,
		port,
		overrideGlobalObjects: !!checkout,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (!allowed.has(path)) return new Response(null, { status: 404 });
			if (supervisor && path === "/api/pack") original ??= request.clone();
			if (snapshot && path === "/api/pack") await captureRuntimeAttempt(request, bound, snapshot);
			const response = await app.fetch(request);
			requests.push(`${path} ${response.status}`);
			return response;
		},
	});
	await once(server, "listening").catch((error) => {
		lifetime.abort();
		restore();
		throw error;
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing Viewer listener");
	port = address.port;
	return {
		target: { home, port, db: bound.dbPath, config },
		requests,
		async compete() {
			if (!original) throw new Error("Missing original pack request");
			const body = await original.json();
			body.attempt.attempt_id = randomUUID();
			body.attempt.request_id = randomUUID();
			const response = await fetch(original.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			await response.arrayBuffer();
			return response.status;
		},
		async close() {
			lifetime.abort();
			try {
				await new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				);
			} finally {
				restore();
			}
		},
	};
}

type Delivery = "single" | "retry";
function compareDeliveries(shadowSession: string, delivery: Delivery = "retry") {
	const attempts = store.db
		.prepare(`SELECT attempt_id,source_session_id,request_id,surface,trigger,
		retrieval_status,delivery_status,project,candidate_count,selected_count,token_budget,
		output_tokens,query_hash_sha256,automatic_recall_json FROM retrieval_attempts
		WHERE source='opencode' ORDER BY rowid`)
		.all() as Array<Record<string, unknown>>;
	const count = delivery === "single" ? 1 : 2;
	expect(attempts).toHaveLength(2 * count);
	expect(new Set(attempts.map((row) => row.attempt_id)).size).toBe(2 * count);
	const controlSession = attempts[0]?.source_session_id;
	expect(controlSession).toBeTruthy();
	expect(controlSession).not.toBe(shadowSession);
	expect(attempts.map((row) => row.source_session_id)).toEqual([
		...Array(count).fill(controlSession),
		...Array(count).fill(shadowSession),
	]);
	for (const offset of [0, count]) {
		const fresh = attempts[offset];
		if (!fresh) throw new Error("Missing runtime delivery");
		expect(fresh.automatic_recall_json).toBeTruthy();
		expect(fresh.request_id).not.toMatch(/^cache_reuse:/);
		if (delivery === "single") continue;
		const retry = attempts[offset + 1];
		if (!retry) throw new Error("Missing retry delivery");
		expect(retry.request_id).toMatch(/^cache_reuse:/);
		expect(retry.request_id).toContain(`:from:${fresh.attempt_id}`);
	}
	const exposures =
		store.db.prepare(`SELECT memory_id,memory_rev,rank,disposition,section,handoff_status
		FROM retrieval_exposures WHERE attempt_id=? ORDER BY rank,exposure_id`);
	const results = attempts.map(
		({ attempt_id, source_session_id: _session, request_id: _request, ...fields }) => {
			expect(fields.delivery_status).toBe("handed_off");
			expect(fields.selected_count).toBeGreaterThan(0);
			const items = exposures.all(attempt_id);
			expect(items.length).toBeGreaterThan(0);
			return { fields, items };
		},
	);
	expect(results.slice(count)).toEqual(results.slice(0, count));
	const id = attempts[count]?.attempt_id;
	if (typeof id !== "string" || !id) throw new Error("Missing shadow attempt");
	return id;
}

hostPilot(
	"matches real runtime provider messages and Viewer ledger with checkout shadow off and on",
	async () => {
		const fixture = await catalogCheckout("testing", "host");
		// The child timestamps attempts. The Viewer must complete them on the same clock.
		vi.useRealTimers();
		const listener = await listenForRecall(store);
		const manager = createCheckoutManager(store, [fixture]);
		const samples: unknown[] = [];
		const events = runtimeEvents(manager, (event) => samples.push(manager.read(event)));
		try {
			const { control, shadow, outputs } = await probeCheckoutAdapter(
				directory,
				fixture.session.directory,
				replayProbes[0].prompt,
				"retry",
				events.receive,
				listener.target,
			);
			expect(control).toEqual([]);
			expect(shadow.map((e) => e.kind).sort()).toEqual(["prepare", "read", "read", "stop"]);
			expect(samples.at(-1)).toEqual({ repositoryIdentity: repository, version: fixture.version });
			expect(listener.requests).toEqual(
				Array(2)
					.fill(["pack", "prompt-pack-ledger", "prompt-pack-ledger", "prompt-pack-ledger"])
					.flat()
					.flatMap((path) => ["/api/prompt-pack-profile 200", `/api/${path} 200`]),
			);
			expect(outputs).toHaveLength(4);
			for (const messages of outputs) {
				expect(JSON.stringify(messages)).toContain("[codemem context]");
				expect(JSON.stringify(messages)).toContain(rationale);
				expect(messages).toEqual(outputs[0]);
			}
			const session = events.owner();
			if (!session) throw new Error("Missing owned inbox");
			compareDeliveries(session);
		} finally {
			manager.stop();
			await events.settled();
			await listener.close();
		}
	},
	30000,
);

function runtimeReplay(
	bound: MemoryStore,
	manager: Pick<ReturnType<typeof createCheckoutManager>, "read">,
	onAssembled: (session: string) => void,
) {
	const build = bound.buildMemoryPackWithTraceAsync.bind(bound);
	let attempt:
		| { id: string; session: string; initial: CheckoutFacts; artifacts?: RuntimePack }
		| undefined;
	let first: { sessionID: string; directory: string; facts: CheckoutFacts } | undefined;
	const outcomes: Array<{
		baseline: RuntimePack["response"];
		candidate: ReturnType<typeof replayCheckout>;
		ready: boolean;
	}> = [];
	const trace = vi
		.spyOn(bound, "buildMemoryPackWithTraceAsync")
		.mockImplementation(async (...args) => {
			const current = attempt;
			const artifacts = await build(...args);
			if (current && args[5]?.hostSessionId === current.session) {
				current.artifacts = artifacts;
				onAssembled(current.session);
			}
			return artifacts;
		});
	function capture() {
		const observed = first;
		const fresh = observed && observed.facts === manager.read(observed);
		return (id: string, session: string) => {
			const initial = fresh && observed.sessionID === session ? observed.facts : null;
			attempt = { id, session, initial };
		};
	}
	function sample(event: Pick<AdapterEvent, "sessionID" | "directory">) {
		const read = () => manager.read(event);
		if (!first) {
			first = { ...event, facts: read() };
			return;
		}
		if (
			!attempt?.artifacts ||
			first.sessionID !== event.sessionID ||
			first.directory !== event.directory ||
			attempt.session !== event.sessionID
		)
			return;
		const { id, session, artifacts, initial } = attempt;
		// A retry reuses the original pack. It cannot grant the first turn
		// evidence discovered after retrieval.
		outcomes.push({
			baseline: artifacts.response,
			ready: !!read(),
			candidate: replayCheckout(bound, id, session, artifacts, initial, read),
		});
	}
	return { capture, sample, outcomes, trace };
}

function checkRuntimeScores(
	probe: Probe,
	baseline: Parameters<typeof score>[1],
	candidate: Parameters<typeof score>[1] | null,
	version: string,
	scenario: string,
) {
	const ordinary = score(probe, baseline);
	expect(ordinary.denied).toBe(probe.project === "adapter" ? 4 : 1);
	expect(ordinary.obsolete[0]).toBe(Number(probe.id === "current"));
	if (scenario === "cold") {
		expect(candidate).toBeNull();
		return;
	}
	if (!candidate) throw new Error("Missing prepared replay");
	expect(score(probe, candidate)).toEqual({ ...ordinary, obsolete: [0, ordinary.obsolete[1]] });
	if (probe.id === "current")
		expect(candidate.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
}

hostPilot.each([
	{ scenario: "cold", probe: replayProbes[0] },
	...replayProbes.map((probe) => ({
		scenario: probe.id === "current" ? "prepared" : probe.id,
		probe,
	})),
])(
	"scores actual runtime correction replay: $scenario",
	async ({ scenario, probe }) => {
		const fixture = await catalogCheckout("testing", "host", probe);
		vi.useRealTimers();
		const cache = createCheckoutEvidence();
		const cwd = fixture.session.directory;
		if (scenario !== "cold")
			expect(
				await cache.refresh(fixture.inputs, () => fixture.discover(new AbortController().signal)),
			).toEqual({
				version: fixture.version,
				repositoryIdentity: resolveGitRepositoryIdentity(fixture.root)?.identity,
			});
		const assembled = Promise.withResolvers<void>();
		const manager = createCheckoutManager(store, [
			{
				inputs: fixture.inputs,
				async discover(signal) {
					if (scenario !== "cold") return cache.read(cwd);
					await assembled.promise;
					return signal.aborted ? null : fixture.discover(signal);
				},
			},
		]);
		const replay = runtimeReplay(store, manager, (session) => {
			if (session === events.owner()) assembled.resolve();
		});
		const events = runtimeEvents(manager, replay.sample);
		const listener = await listenForRecall(store, { snapshot: replay.capture });
		try {
			const { outputs } = await probeCheckoutAdapter(
				directory,
				cwd,
				probe.prompt,
				"retry",
				events.receive,
				{ ...listener.target, project: probe.project },
			);
			const session = events.owner();
			if (!session) throw new Error("Missing shadow session");
			compareDeliveries(session);
			expect(replay.trace).toHaveBeenCalledTimes(2);
			expect(replay.outcomes).toHaveLength(1);
			expect(outputs).toHaveLength(4);
			for (const messages of outputs) expect(messages).toEqual(outputs[0]);
			const outcome = replay.outcomes[0];
			if (!outcome?.ready) throw new Error("Missing checkout at retry");
			const { baseline, candidate } = outcome;
			expect(JSON.stringify(outputs[2])).toContain(
				JSON.stringify(baseline.pack_text.trim()).slice(1, -1),
			);
			checkRuntimeScores(probe, baseline, candidate, fixture.version, scenario);
		} finally {
			replay.trace.mockRestore();
			manager.stop();
			assembled.resolve();
			await events.settled();
			await listener.close();
		}
	},
	30000,
);

type RuntimeSession = Pick<AdapterEvent, "directory" | "sessionID">;
type RuntimeListener = Awaited<ReturnType<typeof listenForRecall>>;
const deliveries = ["single", "retry"] as const;

function createViewerShadow(
	bound: MemoryStore,
	location: { directory: string; root: string; canonical: string },
) {
	return createHostCheckoutShadow(bound, vi.fn())(location);
}

async function viewerAdapter(
	listener: RuntimeListener,
	cwd: string,
	probe: Probe,
	delivery: Delivery,
) {
	const { control, shadow, outputs } = await probeCheckoutAdapter(
		directory,
		cwd,
		probe.prompt,
		"viewer",
		vi.fn(),
		{ ...listener.target, project: probe.project, delivery },
	);
	// In Viewer mode no checkout events should go through the adapter relay.
	expect([...control, ...shadow]).toEqual([]);
	expect(outputs).toHaveLength(delivery === "single" ? 2 : 4);
	for (const messages of outputs) expect(messages).toEqual(outputs[0]);
	return outputs;
}

hostPilot.each(
	replayProbes.flatMap((probe) =>
		deliveries.map((delivery) => ({ delivery, probe, id: probe.id })),
	),
)(
	"scores store-owned first-turn comparison: $id $delivery",
	async ({ delivery, probe }) => {
		const fixture = await catalogCheckout("testing", "host", probe);
		vi.useRealTimers();
		const comparisons: CheckoutComparison[] = [];
		const listener = await listenForRecall(store, {
			checkout: {
				create: createViewerShadow,
				sample: vi.fn(),
				onComparison(result) {
					comparisons.push(result);
				},
			},
		});
		try {
			const outputs = await viewerAdapter(listener, fixture.member, probe, delivery);
			expect(comparisons).toHaveLength(1);
			const result = comparisons[0];
			if (!result) throw new Error("Missing first-turn comparison");
			expect(result.attemptId).toBe(compareDeliveries(result.sessionID, delivery));
			expect(JSON.stringify(outputs[0])).toContain(
				JSON.stringify(result.baseline.pack_text.trim()).slice(1, -1),
			);
			checkRuntimeScores(probe, result.baseline, result.candidate, fixture.version, delivery);
		} finally {
			await listener.close();
		}
	},
	30000,
);

function viewerAttemptPilot(scenario: string) {
	let manager: ReturnType<typeof createCheckoutManager> | undefined;
	let held: RuntimeSession | undefined;
	let releasedAt: string | undefined;
	let sessionID = "";
	let assembled = false;
	const read = (session: RuntimeSession) => manager?.read(session) ?? null;
	function release(stage: string) {
		if (!held) return;
		releasedAt = stage;
		replay.sample(held);
		held = undefined;
	}
	const replay = runtimeReplay(store, { read }, (owner) => {
		// The control turn finishes before the Viewer registration exists.
		if (!manager) return;
		assembled = true;
		if (held?.sessionID === owner) release("late");
	});
	function snapshot() {
		const bind = replay.capture();
		if (scenario === "streaming") release("streaming");
		return bind;
	}
	const samples: CheckoutFacts[] = [];
	function sample(session: RuntimeSession, facts: unknown) {
		sessionID = session.sessionID;
		const current = read(session);
		if (facts !== current) throw new Error("Viewer sample changed before observation");
		samples.push(current);
		// Delay delivery to the attempt observer, never the pack request.
		if ((scenario === "late" || scenario === "streaming") && !assembled) {
			held = session;
			return;
		}
		replay.sample(session);
	}
	const create: CheckoutShadowOptions["create"] = (bound, location) => {
		const shadow = createViewerShadow(bound, location);
		manager = shadow?.manager;
		return shadow;
	};
	return {
		replay,
		snapshot,
		checkout: { create, sample },
		samples,
		session: () => sessionID,
		releasedAt: () => releasedAt,
	};
}

hostPilot.each([
	...replayProbes.map((probe) => ({ scenario: probe.id, probe })),
	{ scenario: "late", probe: replayProbes[0] },
	{ scenario: "streaming", probe: replayProbes[0] },
])(
	"scores Viewer HTTP attempt: $scenario",
	async ({ scenario, probe }) => {
		const fixture = await catalogCheckout("testing", "host", probe);
		vi.useRealTimers();
		const pilot = viewerAttemptPilot(scenario);
		const { replay } = pilot;
		const listener = await listenForRecall(store, {
			snapshot: pilot.snapshot,
			checkout: pilot.checkout,
		});
		try {
			const outputs = await viewerAdapter(listener, fixture.member, probe, "retry");
			compareDeliveries(pilot.session());
			expect(replay.trace).toHaveBeenCalledTimes(2);
			expect(pilot.samples).toHaveLength(2);
			expect(pilot.samples[0]).toMatchObject({
				version: fixture.version,
				repositoryIdentity: resolveGitRepositoryIdentity(fixture.root)?.identity,
			});
			expect(pilot.samples[1]).toBe(pilot.samples[0]);
			expect(replay.outcomes).toHaveLength(1);
			const outcome = replay.outcomes[0];
			if (!outcome?.ready) throw new Error("Missing verified Viewer retry");
			expect(JSON.stringify(outputs[2])).toContain(
				JSON.stringify(outcome.baseline.pack_text.trim()).slice(1, -1),
			);
			const delayed = scenario === "late" || scenario === "streaming";
			if (delayed) expect(pilot.releasedAt()).toBe(scenario);
			checkRuntimeScores(
				probe,
				outcome.baseline,
				outcome.candidate,
				fixture.version,
				delayed ? "cold" : scenario,
			);
		} finally {
			replay.trace.mockRestore();
			await listener.close();
		}
	},
	30000,
);

async function setupRegistration(scenario: string) {
	if (scenario === "direct") {
		const { root, version } = vitestCheckout();
		await reviewedCheckout(root, version);
		return { root, version, cwd: root, registration: null };
	}
	const fixture = await catalogCheckout("testing", "host");
	const { root, version, member } = fixture;
	if (scenario === "natural" || scenario === "blocked")
		return { root, version, cwd: fixture.session.directory, registration: fixture };
	// Stage the SDK at the member so discovery sees no nested installation.
	if (scenario === "excluded") fixture.configure(`^${version}`, { exclude: true });
	return { root, version, cwd: member, registration: null };
}

hostPilot.each(
	["direct", "workspace", "excluded"].flatMap((scenario) =>
		deliveries.map((delivery) => ({ scenario, delivery })),
	),
)(
	"prepares $scenario in the store-owning Viewer without the adapter relay: $delivery",
	async ({ scenario, delivery }) => {
		const fixture = await setupRegistration(scenario);
		vi.useRealTimers();
		const sample = vi.fn();
		const onBound = vi.fn();
		const stopped = vi.fn();
		const listener = await listenForRecall(store, {
			checkout: {
				onBound,
				create(bound, location) {
					const shadow = createViewerShadow(bound, location);
					if (!shadow) return;
					const stop = shadow.manager.stop;
					shadow.manager.stop = () => {
						stopped();
						stop();
					};
					return shadow;
				},
				sample,
			},
		});
		try {
			await viewerAdapter(listener, fixture.cwd, replayProbes[0], delivery);
			const count = delivery === "single" ? 1 : 2;
			expect(listener.requests.filter((item) => item.startsWith("/api/checkout-shadow"))).toEqual([
				"/api/checkout-shadow 200",
				...Array(2 + count).fill("/api/checkout-shadow 204"),
			]);
			expect(stopped).toHaveBeenCalledOnce();
			expect(sample).toHaveBeenCalledTimes(count);
			const session = sample.mock.calls[0]?.[0].sessionID;
			const attemptId = compareDeliveries(session, delivery);
			if (scenario === "excluded") expect(onBound).not.toHaveBeenCalled();
			else expect(onBound).toHaveBeenCalledExactlyOnceWith({ sessionID: session, attemptId });
			if (delivery === "retry")
				expect(sample.mock.calls[1]?.[2]).toBe(scenario === "excluded" ? undefined : attemptId);
			for (const [location, facts] of sample.mock.calls) {
				expect(location).toEqual({ directory: fixture.cwd, sessionID: session });
				if (scenario === "excluded") expect(facts).toBeNull();
				else
					expect(facts).toMatchObject({
						version: fixture.version,
						repositoryIdentity: resolveGitRepositoryIdentity(fixture.root)?.identity,
					});
			}
		} finally {
			await listener.close();
		}
	},
	30000,
);

type SetupFixture = Awaited<ReturnType<typeof setupRegistration>>;

function setupPilot(fixture: SetupFixture, scenario: string) {
	const controller = new AbortController();
	const assembled = Promise.withResolvers<void>();
	const stages: string[] = [];
	let warming: Promise<void> | undefined;
	let running: Promise<void> | undefined;
	let session = "";
	let ready = false;
	let manager: ReturnType<typeof createCheckoutManager> | undefined;
	async function setup(event: AdapterEvent) {
		const { directory, project } = event;
		if (project?.root !== fixture.root || project.canonical !== fixture.root) return;
		const cache = fixture.registration;
		const factory = cache
			? createCheckoutProvider(
					store,
					{
						inputs: cache.inputs,
						async discover(signal) {
							if (scenario === "blocked") await assembled.promise;
							return signal.aborted ? null : cache.discover(signal);
						},
					},
					vi.fn(),
				)
			: createHostCheckoutShadow(store, vi.fn());
		const shadow = factory({ directory, ...project });
		if (!shadow) return;
		manager = shadow.manager;
		await shadow.warm({ directory, signal: controller.signal });
		stages.push("prepared");
	}
	const replay = runtimeReplay(
		store,
		{ read: (session) => manager?.read(session) ?? null },
		(owner) => {
			if (owner === session) assembled.resolve();
		},
	);
	const foreignReads: CheckoutFacts[] = [];
	function sample(event: AdapterEvent) {
		if (!foreignReads.length) {
			stages.push("context");
			ready = !!manager?.read(event);
		}
		replay.sample(event);
		foreignReads.push(
			manager?.read({ directory: event.directory, sessionID: randomUUID() }) ?? null,
		);
	}
	function receive(event: AdapterEvent) {
		if (event.directory !== fixture.cwd || controller.signal.aborted) return;
		if (event.kind === "setup" && !event.sessionID && !warming) {
			stages.push("setup");
			warming = setup(event);
		}
		if (event.kind === "prepare") {
			stages.push("inbox");
			session = event.sessionID;
			running = manager?.prepare(event);
		}
		if (event.kind === "read") sample(event);
		if (event.kind === "invalidate") manager?.invalidate(event.sessionID);
		if (event.kind === "stop") stop();
	}
	function stop() {
		controller.abort();
		manager?.stop();
		assembled.resolve();
	}
	function capture() {
		const bind = replay.capture();
		return (id: string, owner: string) => {
			if (owner === session) stages.push("pack");
			bind(id, owner);
		};
	}
	async function close() {
		stop();
		replay.trace.mockRestore();
		await Promise.all([running, warming]);
	}
	return { receive, capture, close, stages, replay, foreignReads, ready: () => ready };
}

hostPilot.each(["natural", "blocked", "direct", "workspace", "excluded"] as const)(
	"checks first context after trusted plugin setup: %s",
	async (scenario) => {
		const probe = replayProbes[0];
		const fixture = await setupRegistration(scenario);
		vi.useRealTimers();
		const pilot = setupPilot(fixture, scenario);
		const listener = await listenForRecall(store, { snapshot: pilot.capture });
		try {
			const { control, shadow, outputs } = await probeCheckoutAdapter(
				directory,
				fixture.cwd,
				probe.prompt,
				"startup",
				pilot.receive,
				listener.target,
			);
			expect(control).toEqual([]);
			expect(shadow.map((event) => event.kind).sort()).toEqual([
				"prepare",
				"read",
				"read",
				"setup",
				"stop",
			]);
			const session = shadow.find((e) => e.kind === "prepare")?.sessionID;
			if (!session) throw new Error("Missing owned session");
			expect(shadow.filter((e) => e.kind === "read").every((e) => e.sessionID === session)).toBe(
				true,
			);
			compareDeliveries(session);
			expect(outputs).toHaveLength(4);
			for (const messages of outputs) expect(messages).toEqual(outputs[0]);
			const host = shadow.find((event) => event.kind === "setup")?.project;
			expect(host).toEqual({ root: fixture.root, canonical: fixture.root });
			const ready = pilot.ready();
			expect(pilot.stages[0]).toBe("setup");
			expect(pilot.stages).toEqual(expect.arrayContaining(["inbox", "context", "pack"]));
			if (scenario === "blocked") {
				expect(pilot.stages.indexOf("prepared")).toBeGreaterThan(pilot.stages.indexOf("pack"));
				expect(ready).toBe(false);
			}
			if (ready) {
				expect(pilot.stages).toContain("prepared");
				expect(pilot.stages.indexOf("prepared")).toBeLessThan(pilot.stages.indexOf("context"));
			}
			const outcome = pilot.replay.outcomes[0];
			if (!outcome) throw new Error("Missing runtime replay at retry");
			expect(outcome.ready).toBe(scenario !== "excluded");
			if (scenario === "excluded") expect(ready).toBe(false);
			expect(pilot.foreignReads).toEqual([null, null]);
			expect(JSON.stringify(outputs[2])).toContain(
				JSON.stringify(outcome.baseline.pack_text.trim()).slice(1, -1),
			);
			checkRuntimeScores(
				probe,
				outcome.baseline,
				outcome.candidate,
				fixture.version,
				ready ? "prepared" : "cold",
			);
		} finally {
			await pilot.close();
			await listener.close();
		}
	},
	30000,
);

const hostModes = {
	ordinary: "omit",
	command: "omit",
	labeled: "label",
	current: "current",
	viewer: "current",
} as const;

hostPilot.each(["ordinary", "command", "labeled", "current", "viewer"] as const)(
	"pinned OpenCode shadow: %s across four frozen probes",
	async (mode) => {
		// Discovery outside the explicit fixture would make this host config invalid.
		writeFileSync(join(directory, "opencode.json"), "{invalid ancestor config");
		const pair = await generatedReviews();
		if (mode === "viewer") await viewerDecision(pair, "replace");
		else acceptPair(pair);
		await decide("suppress");
		store.close();
		store = open();
		const results = [];
		for (const [index, [root, operation]] of jobs().entries()) {
			const probe = replayProbes[index];
			if (!probe) throw new Error("Missing frozen probe");
			const runner = new OfflineTaskRunner();
			const result = await observeHost(
				directory,
				root.root,
				probe.prompt,
				mode === "command" ? operation : null,
				async (event) => {
					const compare = async (hostAttempt: string) => {
						const { actual, artifacts, attemptId } = await automatic(
							viewer(),
							probe,
							event.sessionID,
							probe.version,
							hostAttempt,
						);
						const candidate = evaluateOfflineTask(store, attemptId, artifacts, runner, {
							unknownTask: hostModes[mode],
						});
						if (!candidate) throw new Error(`Missing ${mode} candidate`);
						expect(score(probe, actual).obsolete[0]).toBe(Number(index === 0));
						expect(candidate.pack_tokens).toBeLessThanOrEqual(512);
						const misses =
							mode === "ordinary" && index === 0
								? [observation(rows, "2026-01-03").body_text, rationale]
								: [];
						return score(probe, candidate, misses);
					};
					return runner.duringHostObservation(
						store,
						root,
						event.operation,
						event.sessionID,
						compare,
					);
				},
			);
			results.push(result);
		}
		expect(results).toEqual([
			{
				useful: [mode === "ordinary" ? 0 : 2, 2],
				obsolete: [Number(mode === "labeled"), 1],
				denied: 1,
			},
			{ useful: [2, 2], obsolete: [0, 0], denied: 1 },
			{ useful: [1, 1], obsolete: [0, 1], denied: 1 },
			{ useful: [1, 1], obsolete: [0, 1], denied: 4 },
		]);
	},
	120000,
);

it("restores replay only after fresh discovery and retires superseded observations", async () => {
	const { location, refresh, member, version, configure, setElapsed } = await catalogPreparation();
	expect(await gitShadow(location)).toBeNull();
	const ready = await refresh();
	expect(ready?.version).toBe(version);
	expect(location.read(member)).toBeNull();
	expect(location.read(location.directory)).toBe(ready);
	setElapsed(59_999);
	const current = await gitShadow(location);
	expect(current?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
	setElapsed(60_000);
	expect(await gitShadow(location)).toBeNull();
	setElapsed(0);
	expect(location.read(location.directory)).toBeNull();
	expect(await refresh()).toEqual(ready);
	configure(`~${version}`);
	configure(`^${version}`);
	expect(await gitShadow(location)).toBeNull();
	expect(await refresh()).toEqual(ready);
	expect(await gitShadow(location)).toEqual(current);
	let refreshing: ReturnType<typeof refresh> | undefined;
	expect(
		await gitShadow(location, {
			beforeReplay() {
				refreshing = refresh();
			},
		}),
	).toBeNull();
	expect(await refreshing).toEqual(ready);
	writeFileSync(join(location.directory, "package.json"), "{}");
	expect(await gitShadow(location)).toBeNull();
});

it.each(["ready", "pending"] as const)(
	"uses only the synthetic session's completed checkout preparation: %s",
	async (scenario) => {
		const { inputs, discover, session, version, member } = await catalogCheckout();
		const gate = Promise.withResolvers<void>();
		const trigger = createSessionCheckout(store, inputs, async (signal) => {
			await gate.promise;
			return signal.aborted ? null : discover(signal);
		});
		const running = trigger.created(session);
		try {
			await expect(trigger.created({ ...session, directory: member })).resolves.toBeNull();
			if (scenario === "ready") {
				gate.resolve();
				await running;
			}
			expect(trigger.read({ ...session, sessionID: randomUUID() })).toBeNull();
			const location = { ...session, read: () => trigger.read(session) };
			const result = await gitShadow(location);
			if (scenario === "pending") {
				expect(result).toBeNull();
				gate.resolve();
			}
			expect(await running).toEqual({ repositoryIdentity: repository, version });
			const replay = scenario === "ready" ? result : await gitShadow(location);
			expect(replay?.pack_text).toContain(rationale);
			expect(replay?.pack_text).not.toContain(manual);
		} finally {
			trigger.stop();
			gate.resolve();
			await running;
		}
		await expect(trigger.created(session)).resolves.toBeNull();
	},
);

it.each(["pending", "retry", "resumed"] as const)(
	"keeps automatic HTTP recall independent of synthetic checkout preparation: %s",
	async (scenario) => {
		const { inputs, discover, session, version } = await catalogCheckout();
		const gate = Promise.withResolvers<void>();
		const prepare = vi.fn(async (signal: AbortSignal) => {
			await gate.promise;
			return signal.aborted ? null : discover(signal);
		});
		const manager = createCheckoutManager(store, [{ inputs, discover: prepare }]);
		const running = manager.prepare(session);
		try {
			const location = { ...session, read: () => manager.read(session) };
			// gitShadow checks the HTTP response against the frozen control on every turn.
			expect(await gitShadow(location)).toBeNull();
			if (scenario === "pending") {
				manager.stop();
				expect(prepare.mock.calls[0]?.[0].aborted).toBe(true);
				expect(manager.read(session)).toBeNull();
				return;
			}
			gate.resolve();
			await running;
			if (scenario === "resumed") await manager.prepare(session);
			expect(prepare).toHaveBeenCalledOnce();
			expect(manager.read(session)).toEqual({ repositoryIdentity: repository, version });
			const second = await gitShadow(location);
			expect(second?.pack_text).toContain(`For enable-check on vitest ${version}: ${rationale}`);
			expect(second?.pack_text).not.toContain(manual);
		} finally {
			manager.stop();
			gate.resolve();
			await running;
		}
	},
);

const cacheChanges = ["off", "off/on", "checkout", "access"] as const;

function readAdaptivePreference() {
	const value = beginLearningDelivery(store).preferences({ kind: "preferences" })?.adaptive;
	if (!value) throw new Error("Missing adaptive learning preference");
	return value;
}

async function cacheScenario(reason: (typeof cacheChanges)[number] | "unchanged") {
	const { root, version, target } = vitestCheckout();
	await reviewedCheckout(root, version);
	expect(readAdaptivePreference().enabled).toBe(false);
	setAdaptivePreference({ enabled: true });
	const initial = readAdaptivePreference();
	const shadow = await gitShadow(root);
	if (!shadow) throw new Error("Missing shadow candidate");
	expect(score(replayProbes[0], shadow).obsolete).toEqual([0, 1]);
	const candidate = shadow.pack_text;
	const source = observation(rows, "2026-01-03");
	expect(candidate).toContain(source.body_text);

	function withdraw() {
		if (reason === "off" || reason === "off/on") {
			setAdaptivePreference({ enabled: false });
			if (reason === "off/on") setAdaptivePreference({ enabled: true });
			const current = readAdaptivePreference();
			expect(current.binding).not.toBe(initial.binding);
			expect(current.enabled).toBe(reason === "off/on");
		}
		if (reason === "checkout") {
			renameSync(target, join(root, "uninstalled"));
			expect(checkoutEvidence(root)).toBeNull();
		}
		if (reason === "access") {
			store.db.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE id=?").run(source.id);
		}
	}

	async function load(session = "chat"): Promise<string> {
		const { pack, close } = await checkoutTurns();
		try {
			const fresh = await pack(session, randomUUID(), { probe: replayProbes[0] });
			expect(fresh.pack_text).not.toBe(candidate);
			if (reason === "access") {
				expect(fresh.item_ids).not.toContain(source.id);
				expect(fresh.pack_text).not.toContain(source.body_text);
			} else expect(score(replayProbes[0], fresh).obsolete).toEqual([1, 1]);
			return fresh.pack_text;
		} finally {
			await close();
		}
	}
	return { root, candidate, source: source.body_text, withdraw, load };
}

function cacheMessage(id: string) {
	return {
		info: { role: "user", sessionID: "chat", id },
		parts: [{ type: "text", text: replayProbes[0].prompt }],
	};
}

type CacheMessage = ReturnType<typeof cacheMessage>;

// Only the in-memory builder supplies shadow text to the ordinary plugin transform.
// The Viewer still delivers the baseline pack.
async function transformCacheMessages(
	messages: CacheMessage[],
	load: () => Promise<string>,
	cache = new Map<string, unknown>(),
) {
	const build = vi.fn(async () => ({
		text: injection.wrapInjectedContext(await load()),
		attemptId: randomUUID(),
	}));
	await injection.applyInjectedContextToMessages({
		injectEnabled: true,
		input: { sessionID: "chat" },
		output: { messages },
		messageInjectionCache: cache,
		injectionToastShown: new Set(),
		compactionInjectionSkips: new Map(),
		injectTokenBudget: 1024,
		retainedTokenBudget: 4096,
		resolveInjectQuery: () => replayProbes[0].prompt,
		buildInjectedContext: build,
	});
	return {
		build,
		parts: messages.map((entry) =>
			entry.parts.filter(injection.isCodememContextPart).map((part) => part.text),
		),
	};
}

async function simulateSingleUse(
	initial: CacheMessage,
	load: () => Promise<string>,
	ordinary: string,
) {
	// The simulation can identify and remove the previous synthetic part and
	// discard its cache. Production delivery provides no such guarantee.
	function clean() {
		const copy = structuredClone(initial);
		copy.parts = copy.parts.filter((part) => !injection.isCodememContextPart(part));
		expect(copy).toEqual(cacheMessage("first"));
		return copy;
	}
	const retry = await transformCacheMessages([clean()], load);
	const history = await transformCacheMessages([clean(), cacheMessage("next")], load);
	expect(retry.build).toHaveBeenCalledOnce();
	expect(history.build).toHaveBeenCalledOnce();
	const wrapped = injection.wrapInjectedContext(ordinary);
	expect(retry.parts).toEqual([[wrapped]]);
	expect(history.parts).toEqual([[], [wrapped]]);
}

it.each(cacheChanges)(
	"ordinary cache retains shadow text after %s compared with simulated single use",
	async (reason) => {
		const { candidate, withdraw, load } = await cacheScenario(reason);
		const cache = new Map<string, unknown>();
		const initial = cacheMessage("first");
		const once = cacheMessage("first");
		const wrapped = injection.wrapInjectedContext(candidate);
		const seed = async () => candidate;
		expect((await transformCacheMessages([initial], seed, cache)).parts).toEqual([[wrapped]]);
		expect((await transformCacheMessages([once], seed)).parts).toEqual([[wrapped]]);
		withdraw();
		const ordinary = await load();
		const retry = await transformCacheMessages([cacheMessage("first")], load, cache);
		const history = await transformCacheMessages(
			[cacheMessage("first"), cacheMessage("next")],
			load,
			cache,
		);
		// A host can also return the old part even when the cache is empty.
		const retained = await transformCacheMessages([structuredClone(initial)], load);
		expect(retry.build).not.toHaveBeenCalled();
		expect(retry.parts).toEqual([[wrapped]]);
		expect(history.parts).toEqual([[wrapped], [injection.wrapInjectedContext(ordinary)]]);
		expect(retained.parts).toEqual([[wrapped]]);
		await simulateSingleUse(once, load, ordinary);
	},
);

// The fixture tags and strips returned parts and chooses ordinary text after
// the first call. It does not test whether production rejects a stale attempt.
hostPilot.each(
	cacheChanges.flatMap((reason) =>
		(["message", "system"] as const).map((surface) => ({ reason, surface })),
	),
)(
	"simulated single-use host control on $surface after $reason",
	async ({ reason, surface }) => {
		const { root, candidate, source, withdraw, load } = await cacheScenario(reason);
		const ordinary: string[] = [];
		let first = true;
		const { outputs, removed } = await probeRollback(directory, surface, {
			root,
			afterFirst: withdraw,
			async select(session) {
				return async () => {
					if (first) {
						first = false;
						return { text: candidate, singleUse: true };
					}
					const text = await load(session);
					ordinary.push(text);
					return { text, singleUse: false };
				};
			},
		});
		expect(removed).toEqual([0, 1, 1]);
		expect(outputs).toHaveLength(3);
		expect(ordinary).toHaveLength(2);
		const role = surface === "message" ? "user" : "system";
		for (const [index, messages] of outputs.entries()) {
			if (!Array.isArray(messages)) throw new Error("Missing host messages");
			const body = JSON.stringify(messages);
			expect(body).toContain("Preserve this ordinary history.");
			const selected = messages.filter((message) => message.role === role);
			const expected = index === 0 ? candidate : ordinary[index - 1];
			if (!expected) throw new Error("Missing expected guidance");
			expect(JSON.stringify(selected)).toContain(JSON.stringify(expected).slice(1, -1));
			if (index === 0) continue;
			expect(body).not.toContain(JSON.stringify(candidate).slice(1, -1));
			if (reason === "access") expect(body).not.toContain(source);
		}
		expect(JSON.stringify(outputs[2])).toContain("Resume the earlier task.");
		expect(JSON.stringify(outputs[2])).toContain("Ordinary retained note.");
		expect(JSON.stringify(outputs[2])).not.toContain("Expired retained note.");
	},
	45000,
);

// The Viewer consumes its comparison proof once. The fixture separately captures
// the same assembly for offline replay. Neither result authorizes host delivery.
async function simulatedHostSelection(root: string, session: string) {
	const bound = store;
	const preference = readAdaptivePreference();
	const read = () => checkoutEvidence(root);
	const initial = read();
	if (!preference.enabled || !initial) return;
	const attempt = randomUUID();
	const { manager, prepare, pack, onComparison, close } = await checkoutTurns();
	const trace = vi.spyOn(bound, "buildMemoryPackWithTraceAsync");
	try {
		manager.read.mockReturnValue({
			repositoryIdentity: initial.git.identity,
			version: initial.version,
		});
		await prepare(session);
		beginAttemptCapture(bound.db, attempt, session);
		const ordinary = await pack(session, attempt, { probe: replayProbes[0] });
		expect(trace).toHaveBeenCalledOnce();
		const comparison = onComparison.mock.calls[0]?.[0];
		if (!comparison || comparison.candidate.pack_text === ordinary.pack_text) return;
		expect(onComparison).toHaveBeenCalledOnce();
		expect(comparison).toMatchObject({ attemptId: attempt, sessionID: session });
		const artifacts = await trace.mock.results[0].value;
		return {
			selected: comparison.candidate.pack_text,
			recheck() {
				const current = readAdaptivePreference();
				if (!current.enabled || current.binding !== preference.binding) return;
				return replayCheckout(bound, attempt, session, artifacts, initial, read)?.pack_text;
			},
		};
	} finally {
		trace.mockRestore();
		await close();
	}
}

it("restores ordinary recall in a fresh session after opt-out without reviving an old selection", async () => {
	const scenario = await cacheScenario("off");
	const original = randomUUID();
	const ordinary = await scenario.load(original);
	const pending = await simulatedHostSelection(scenario.root, original);
	if (!pending) throw new Error("Missing supervised selection");
	expect(pending.selected).toBe(scenario.candidate);
	expect(pending.recheck()).toBe(pending.selected);
	const history = historyDigest();

	scenario.withdraw();
	expect(pending.recheck()).toBeUndefined();
	setAdaptivePreference({ enabled: true });
	expect(pending.recheck()).toBeUndefined();
	const renewed = await simulatedHostSelection(scenario.root, randomUUID());
	expect(renewed?.recheck()).toBe(scenario.candidate);

	setAdaptivePreference({ enabled: false });
	store.close();
	store = open("git.sqlite");
	const fresh = randomUUID();
	expect(readAdaptivePreference().enabled).toBe(false);
	expect(await simulatedHostSelection(scenario.root, fresh)).toBeUndefined();
	expect(await scenario.load(fresh)).toBe(ordinary);
	expect(historyDigest()).toBe(history);
});

async function recordingAttempt(
	root: string,
	workflow?: Parameters<typeof createRecallSupervisor>[3],
	options: Parameters<typeof createRecallSupervisor>[4] = {},
) {
	const bound = store;
	const trace = vi.spyOn(bound, "buildMemoryPackWithTraceAsync");
	const lifetime = new AbortController();
	const supervisor = await createRecallSupervisor(bound, root, lifetime.signal, workflow, options);
	let ordinary = "";
	let candidate = "";
	async function select(session: string) {
		expect(trace).toHaveBeenCalledOnce();
		const turn = supervisor.select(session);
		if (!turn) throw new Error("Missing host attempt");
		ordinary = turn.ordinary;
		return async (ordinaryDigest?: string) => {
			candidate = turn.release(ordinaryDigest) ?? "";
			const exact = createHash("sha256")
				.update(injection.wrapInjectedContext(ordinary))
				.digest("hex");
			expect(turn.release(exact)).toBeUndefined();
			return { text: candidate, singleUse: !!candidate };
		};
	}
	const listener = await listenForRecall(bound, { supervisor });
	return {
		listener,
		supervisor,
		select,
		trace,
		ordinary: () => ordinary,
		candidate: () => candidate,
		stop: () => lifetime.abort(),
	};
}

const recordingSurfaces = ["message", "system"] as const;

function expectReleaseCounts(
	recording: Pick<Awaited<ReturnType<typeof recordingAttempt>>, "supervisor">,
	expected: Partial<ReturnType<typeof recording.supervisor.diagnostics>>,
) {
	expect(recording.supervisor.diagnostics()).toEqual({
		selected: 1,
		digestMismatch: 0,
		unavailable: 0,
		suppressionDenied: 0,
		replacement: 0,
		supplement: 0,
		...expected,
	});
}

async function supervisedTurn(
	app: ReturnType<typeof createApp>,
	root: string,
	session: string,
	probe: { prompt: string; project: string; limit?: number } = replayProbes[0],
) {
	const response = await app.request(`${origin}/api/pack`, {
		method: "POST",
		headers: { host, origin, "Content-Type": "application/json" },
		body: JSON.stringify({
			context: probe.prompt,
			project: probe.project,
			limit: probe.limit,
			token_budget: 512,
			cwd: root,
			db_path: store.dbPath,
			identity_target: buildViewerIdentityTarget(),
			attempt: { source: "opencode", source_session_id: session, attempt_id: randomUUID() },
			automatic_context: { source: "opencode", host_session_id: session },
		}),
	});
	expect(response.status).toBe(200);
	return response.json();
}

function rememberWorkflow(project: string | null, identity: string, value: string) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at,project,metadata_json) VALUES (?,?,?)")
		.run(
			new Date().toISOString(),
			project,
			JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: identity }),
		);
	const text = `CI job shards sets continue-on-error to ${value} in .github/workflows/ci.yml.`;
	return store.remember(
		Number(session.lastInsertRowid),
		"decision",
		text,
		text,
		0.8,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
}

function workflowConsent() {
	vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
	vi.stubEnv("CODEMEM_CLAUDE_COMMAND", "claude");
	const offer = readAdaptivePreference();
	if (!("subscription" in offer) || !offer.subscription || !("consent" in offer.subscription))
		throw new Error("Missing subscription offer");
	return {
		kind: "setAdaptive",
		enabled: true,
		binding: offer.binding,
		consent: offer.subscription.consent,
	} as const;
}

async function compareOrdinaryWorkflow(
	root: string,
	identity: string,
	project = resolveProject(root),
) {
	vi.useFakeTimers();
	const { compare } = mockScheduledComparison("current");
	const worker = createProjectLearningMaintenance(store, {
		subscriptionComparisons: true,
		launchDirectory: root,
	});
	worker.start();
	try {
		const earlier = rememberWorkflow(project, identity, "true");
		await vi.advanceTimersByTimeAsync(2000);
		rememberWorkflow(project, identity, "false");
		await vi.advanceTimersByTimeAsync(3000);
		expect(compare).toHaveBeenCalledOnce();
		return earlier;
	} finally {
		await worker.stop();
		vi.useRealTimers();
	}
}

async function ordinaryViewerWorkflow(project?: string) {
	vi.useRealTimers();
	store.close();
	store = open("ordinary.sqlite");
	const { root, git, commit } = createWorkflowRepository(directory);
	commit("false");
	const controller = new AbortController();
	const identity = await gitIdentity(root, controller.signal);
	if (!identity) throw new Error("Missing repository");
	expect(beginLearningDelivery(store).preferences(workflowConsent())?.adaptive.enabled).toBe(true);
	const earlier = await compareOrdinaryWorkflow(root, identity, project);
	const pin = {
		root,
		repository: identity,
		head: git("rev-parse", "HEAD"),
		branch: "main",
		signal: controller.signal,
	};
	return { pin, controller, earlier, commit, git };
}

async function ordinaryWorkflowRequest(
	port: number,
	root: string,
	earlier: number,
	registration?: { session: string; lease: string },
) {
	const session = registration?.session ?? randomUUID();
	const attemptId = randomUUID();
	const url = `http://127.0.0.1:${port}`;
	const response = await fetch(`${url}/api/pack`, {
		method: "POST",
		headers: {
			...(registration ? { "X-Codemem-Checkout-Lease": registration.lease } : { origin: url }),
			"content-type": "application/json",
		},
		body: JSON.stringify({
			context: "CI job shards true",
			limit: 1,
			token_budget: 512,
			cwd: root,
			db_path: store.dbPath,
			identity_target: buildViewerIdentityTarget(),
			attempt: { source: "opencode", source_session_id: session, attempt_id: attemptId },
			automatic_context: { source: "opencode", host_session_id: session },
		}),
	});
	expect(response.status).toBe(200);
	const result = await response.json();
	expect(result.item_ids).toEqual([earlier]);
	expect(result.pack_text).toContain("continue-on-error to true");
	expect(JSON.stringify(result)).not.toContain("continue-on-error to false");
	return { session, attemptId, text: result.pack_text.trim() };
}

function recordDeliveryOutcome(attemptId: string, mode: string) {
	if (mode === "failed" || mode === "unknown") {
		expect(updateRetrievalDelivery(store.db, attemptId, mode).changed).toBe(true);
	}
}

it.each([
	"current",
	"digest",
	"session",
	"checkout",
	"opt-out",
	"revoked",
	"stop",
	"new turn",
	"disabled before selection",
	"failed",
	"unknown",
])(
	"rechecks ordinary Viewer guidance before local release: %s",
	async (mode) => {
		const { pin, controller, earlier, commit } = await ordinaryViewerWorkflow();
		const suppression = new AbortController();
		const release = await prepareLocalWorkflowRelease(store, pin.root, {
			signal: pin.signal,
			suppression: suppression.signal,
		});
		if (!release) throw new Error("Missing prepared release");
		const listener = await listenForRecall(store, { workflowShadow: release.snapshot });
		try {
			const { session, text, attemptId } = await ordinaryWorkflowRequest(
				listener.target.port,
				pin.root,
				earlier,
			);
			if (mode === "disabled before selection") {
				setAdaptivePreference({ enabled: false });
				expect(release.select(session)).toBeUndefined();
				expect(release.snapshot()).toBeUndefined();
				expect(release.diagnostics().selected).toBe(0);
				return;
			}
			if (mode === "session") {
				expect(release.select(randomUUID())).toBeUndefined();
				expect(release.select(session)).toBeUndefined();
				return;
			}
			const turn = release.select(session);
			if (!turn) throw new Error("Missing selection");
			expect(release.select(session)).toBeUndefined();
			const digest = createHash("sha256").update(`[codemem context]\n${text}`).digest("hex");
			recordDeliveryOutcome(attemptId, mode);
			if (mode === "checkout") commit("true");
			if (mode === "opt-out") setAdaptivePreference({ enabled: false });
			if (mode === "revoked") suppression.abort();
			if (mode === "stop") controller.abort();
			if (mode === "new turn") release.snapshot();
			const replacement = turn.release(mode === "digest" ? "wrong" : digest);
			if (mode === "current") {
				expect(replacement).toContain("continue-on-error to false");
				expect(replacement).not.toContain("continue-on-error to true");
			} else expect(replacement).toBeUndefined();
			expect(turn.release(digest)).toBeUndefined();
			expect(release.diagnostics()).toMatchObject({
				selected: 1,
				replacement: mode === "current" ? 1 : 0,
				digestMismatch: mode === "digest" ? 1 : 0,
			});
			expect(subscriptions.preflightComparison).toHaveBeenCalledOnce();
		} finally {
			controller.abort();
			await listener.close();
		}
	},
	15000,
);

it.each(["renew", "refresh", "foreign", "off/on", "detached", "revoked"])(
	"refreshes ordinary checkout evidence from the host root: %s",
	async (mode) => {
		const { pin, controller, earlier, git } = await ordinaryViewerWorkflow();
		const suppression = new AbortController();
		const clock = workflowRenewal("renewed before selection");
		if (!clock) throw new Error("Missing clock");
		const release = await prepareLocalWorkflowRelease(store, pin.root, {
			signal: pin.signal,
			suppression: suppression.signal,
			schedule: clock.schedule,
		});
		if (!release) throw new Error("Missing host");
		const listener = await listenForRecall(store, { supervisor: release });
		try {
			const request = () => ordinaryWorkflowRequest(listener.target.port, pin.root, earlier);
			const first = await request();
			if (mode === "renew") await clock.advance();
			if (mode === "foreign") await release.refresh(frozen);
			if (mode === "revoked") suppression.abort();
			if (mode === "detached") git("switch", "--detach", "-q");
			if (mode === "off/on") cycleRecordingPreference(readAdaptivePreference().binding);
			if (["refresh", "off/on", "detached"].includes(mode)) await release.refresh(store);
			const turn = release.select(first.session);
			if (mode === "foreign") expect(turn).toBeDefined();
			else expect(turn).toBeUndefined();
			if (["revoked", "detached", "off/on"].includes(mode)) {
				expect(release.snapshot()).toBeUndefined();
				return;
			}
			const next = await request();
			const digest = createHash("sha256").update(`[codemem context]\n${next.text}`).digest("hex");
			expect(release.select(next.session)?.release(digest)).toContain("continue-on-error to false");
			expect(subscriptions.preflightComparison).toHaveBeenCalledOnce();
		} finally {
			controller.abort();
			clock.stopped();
			await listener.close();
		}
	},
	15000,
);

it.each(["recover", "opt-out", "abort"])(
	"retries local discovery after a detached checkout: %s",
	async (mode) => {
		const { pin, controller, earlier, git } = await ordinaryViewerWorkflow();
		const clock = workflowRenewal("renewed before selection");
		if (!clock) throw new Error("Missing clock");
		const release = await prepareLocalWorkflowRelease(store, pin.root, {
			signal: pin.signal,
			suppression: new AbortController().signal,
			schedule: clock.schedule,
		});
		if (!release) throw new Error("Missing host");
		const listener = await listenForRecall(store, { supervisor: release });
		try {
			const request = () => ordinaryWorkflowRequest(listener.target.port, pin.root, earlier);
			const first = await request();
			git("switch", "--detach", "-q");
			await clock.advance();
			expect(release.snapshot()).toBeUndefined();
			const fallback = await request();
			expect(release.select(fallback.session)).toBeUndefined();
			git("switch", "-q", "main");
			if (mode === "abort") return;
			if (mode === "opt-out") {
				setAdaptivePreference({ enabled: false });
				await clock.advance({ stops: true });
				expect(release.snapshot()).toBeUndefined();
				return;
			}
			await clock.advance();
			expect(release.select(first.session)).toBeUndefined();
			const next = await request();
			const digest = createHash("sha256").update(`[codemem context]\n${next.text}`).digest("hex");
			expect(release.select(next.session)?.release(digest)).toContain("continue-on-error to false");
			expect(subscriptions.preflightComparison).toHaveBeenCalledOnce();
		} finally {
			controller.abort();
			clock.stopped();
			await listener.close();
		}
	},
	15000,
);

it("applies Viewer consent to new worker evidence in an existing session", async () => {
	vi.useRealTimers();
	store.close();
	store = open("session.sqlite");
	const { root, commit } = createWorkflowRepository(directory);
	commit("false");
	const lifetime = new AbortController();
	const identity = await gitIdentity(root, lifetime.signal);
	if (!identity) throw new Error("Missing repository");
	const consent = workflowConsent();
	const release = await prepareLocalWorkflowRelease(store, root, {
		signal: lifetime.signal,
		suppression: new AbortController().signal,
	});
	if (!release) throw new Error("Missing host");
	try {
		const refreshRecall = vi.fn(release.refresh);
		const app = createApp({
			storeFactory: () => store,
			viewerAuthority,
			accountLink: viewerAuthority,
			supervisedRecall: release.snapshot,
			refreshRecall,
		});
		const post = await learningClient("installation", app);
		const session = randomUUID();
		const retrieve = () =>
			supervisedTurn(app, root, session, {
				prompt: "CI job shards true",
				project: "engine",
				limit: 1,
			});
		await retrieve();
		expect(release.select(session)).toBeUndefined();
		await post(consent);
		expect(refreshRecall).toHaveBeenCalledExactlyOnceWith(store);
		await refreshRecall.mock.results[0].value;
		const earlier = await compareOrdinaryWorkflow(root, identity, "engine");
		const pack = await retrieve();
		expect(pack.item_ids).toEqual([earlier]);
		const digest = createHash("sha256")
			.update(injection.wrapInjectedContext(pack.pack_text.trim()))
			.digest("hex");
		expect(release.select(session)?.release(digest)).toContain("continue-on-error to false");
		expect((await retrieve()).pack_text).toBe(pack.pack_text);
		const pending = release.select(session);
		if (!pending) throw new Error("Missing pending turn");
		await post({ kind: "setAdaptive", enabled: false, binding: readAdaptivePreference().binding });
		expect(pending.release(digest)).toBeUndefined();
		expect(release.diagnostics()).toMatchObject({ replacement: 1, digestMismatch: 0 });
		expect((await retrieve()).item_ids).toEqual([earlier]);
		expect(release.select(session)).toBeUndefined();
		expect(subscriptions.preflightComparison).toHaveBeenCalledOnce();
	} finally {
		lifetime.abort();
	}
}, 15000);

function setCorrectionPermission(enabled: boolean) {
	const adaptive = readAdaptivePreference();
	if (!("corrections" in adaptive) || !adaptive.corrections)
		throw new Error("Missing correction offer");
	const operation = {
		kind: "setCorrections" as const,
		binding: adaptive.corrections.binding,
		enabled,
	};
	expect(beginLearningDelivery(store).preferences(operation)).not.toBeNull();
}

function changeCorrectionAuthority(change: string) {
	if (change === "identity") {
		ensureLocalIdentitySwitchSchema(store.db);
		store.db
			.prepare(
				"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
			)
			.run("other-owner", cutoff);
		store.db
			.prepare("UPDATE local_identity_generation SET actor_id=?,generation=3 WHERE id=1")
			.run(store.actorId);
		return;
	}
	if (change === "provider") return vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "api_http");
	if (change === "opt-out") return setAdaptivePreference({ enabled: false });
	setCorrectionPermission(false);
	if (change === "off/on") setCorrectionPermission(true);
}

it.each(["identity", "provider", "opt-out", "withdraw", "off/on"])(
	"retires a saved correction before release after %s",
	async (change) => {
		const { pin, controller, earlier } = await ordinaryViewerWorkflow();
		try {
			const create = () => createGrantedRecallHost(store, pin.root, pin.signal);
			expect(create()).toBeUndefined();
			setCorrectionPermission(true);
			const host = create();
			if (!host) throw new Error("Missing saved grant");
			const listener = await listenForRecall(store, { workflowShadow: host.snapshot });
			try {
				const release = await host.start();
				if (!release) throw new Error("Missing authorized release");
				const turn = await ordinaryWorkflowRequest(listener.target.port, pin.root, earlier);
				const digest = createHash("sha256").update(`[codemem context]\n${turn.text}`).digest("hex");
				changeCorrectionAuthority(change);
				expect(release(turn.session, turn.attemptId, digest)).toBeUndefined();
				expect(host.signal.aborted).toBe(true);
				expect(host.snapshot()).toBeUndefined();
				if (change === "off/on") expect(create()).toBeDefined();
				else expect(create()).toBeUndefined();
			} finally {
				await listener.close();
			}
		} finally {
			controller.abort();
		}
	},
	15000,
);

it("isolates registered corrections by session and withdraws pending releases", async () => {
	const { pin, controller, earlier } = await ordinaryViewerWorkflow();
	const registrations = createViewerRegistrations(store, pin.signal);
	const listener = await listenForRecall(store, { registrations });
	try {
		setCorrectionPermission(true);
		const session = randomUUID();
		const target = { db_path: store.dbPath, identity_target: buildViewerIdentityTarget() };
		const lease = await registrations.receive(
			Buffer.from(
				JSON.stringify({
					...target,
					sessionID: session,
					root: pin.root,
					canonical: pin.root,
					directory: pin.root,
				}),
			),
		);
		if (!lease) throw new Error("Missing registration");
		await vi.waitFor(
			() => expect(registrations.read(store, lease)?.checkout()).toBeTypeOf("function"),
			{ timeout: 4000 },
		);
		const port = listener.target.port;
		const request = (id = session) =>
			ordinaryWorkflowRequest(port, pin.root, earlier, { session: id, lease });
		const release = async (turn: Awaited<ReturnType<typeof request>>) =>
			fetch(`http://127.0.0.1:${port}/api/pack`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Codemem-Pack": "release",
					"X-Codemem-Checkout-Lease": lease,
				},
				body: JSON.stringify({
					...target,
					release: {
						session_id: turn.session,
						attempt_id: turn.attemptId,
						ordinary_digest: createHash("sha256")
							.update(`[codemem context]\n${turn.text}`)
							.digest("hex"),
					},
				}),
			});
		expect((await release(await request(randomUUID()))).status).toBe(204);
		const owned = await request();
		expect(await (await release(owned)).text()).toContain("continue-on-error to false");
		expect((await release(owned)).status).toBe(204);
		const pending = await request();
		setCorrectionPermission(false);
		expect((await release(pending)).status).not.toBe(200);
		expect(registrations.read(store, lease)).toBeUndefined();
	} finally {
		controller.abort();
		await listener.close();
	}
}, 15000);

it("binds startup release to the exact Viewer attempt and live suppression authority", async () => {
	const { pin, controller, earlier } = await ordinaryViewerWorkflow();
	const suppression = new AbortController();
	const host = createLocalRecallHost(store, pin.root, {
		signal: pin.signal,
		suppression: suppression.signal,
	});
	const listener = await listenForRecall(store, { workflowShadow: host.snapshot });
	try {
		const request = () => ordinaryWorkflowRequest(listener.target.port, pin.root, earlier);
		expect(host.snapshot()).toBeUndefined();
		const release = await host.start();
		if (!release) throw new Error("Missing host release");
		expect(await host.start()).toBeUndefined();
		const first = await request();
		const digest = createHash("sha256").update(`[codemem context]\n${first.text}`).digest("hex");
		expect(release(first.session, randomUUID(), digest)).toBeUndefined();
		expect(release(first.session, first.attemptId, digest)).toBeUndefined();
		const next = await request();
		expect(release(next.session, next.attemptId, digest)).toContain("continue-on-error to false");
		expect(release(next.session, next.attemptId, digest)).toBeUndefined();
		const pending = await request();
		suppression.abort();
		expect(release(pending.session, pending.attemptId, digest)).toBeUndefined();
		expect(host.snapshot()).toBeUndefined();
		await request();
	} finally {
		controller.abort();
		await listener.close();
	}
}, 15000);

it("keeps ordinary Viewer HTTP recall intact when a workflow observer rejects", async () => {
	const { pin, controller, earlier } = await ordinaryViewerWorkflow();
	const observe = vi.fn(async () => {
		throw new Error("Observer failed");
	});
	const workflowShadow = await prepareViewerWorkflowShadow(store, pin, observe);
	if (!workflowShadow) throw new Error("Missing workflow shadow");
	const listener = await listenForRecall(store, { workflowShadow });
	try {
		const { attemptId } = await ordinaryWorkflowRequest(listener.target.port, pin.root, earlier);
		expect(observe).toHaveBeenCalledExactlyOnceWith({
			attemptId,
			comparisonId: expect.any(String),
			proofId: expect.any(String),
		});
	} finally {
		controller.abort();
		await listener.close();
	}
}, 15000);

it("rejects an ordinary store before starting a supervised client", async () => {
	await expect(
		createSupervisedClient(store, directory, new AbortController().signal),
	).rejects.toThrow("disposable");
});

it.each(["release", "opt-out", "stop", "digest", "no suppression"] as const)(
	"binds supervised client tickets to one session and one release: %s",
	async (mode) => {
		const { root, version } = vitestCheckout();
		await reviewedCheckout(root, version, undefined, createComparisonPilot(directory));
		setAdaptivePreference({ enabled: true });
		const lifetime = new AbortController();
		try {
			const client = await createSupervisedClient(store, root, lifetime.signal, {
				suppression: mode === "no suppression" ? undefined : lifetime.signal,
			});
			const app = createApp({ storeFactory: () => store, viewerAuthority, ...client.viewer });
			const session = randomUUID();
			const pack = await supervisedTurn(app, root, session);
			const qualifier = `For enable-check on vitest ${version}:`;
			expect(pack.pack_text).not.toContain(qualifier);
			const headers = { "x-recall-directory": root };
			const { ticket } = client.exchange(session, headers);
			expect(ticket).toBeDefined();
			const digest = createHash("sha256")
				.update(injection.wrapInjectedContext(pack.pack_text.trim()))
				.digest("hex");
			const release = {
				...headers,
				"x-recall-ticket": ticket,
				"x-recall-ordinary": mode === "digest" ? "wrong" : digest,
			};
			expect(client.exchange(randomUUID(), release)).toEqual({});
			expect(client.exchange(session, { ...release, "x-recall-directory": directory })).toEqual({});
			if (mode === "opt-out") setAdaptivePreference({ enabled: false });
			if (mode === "stop") lifetime.abort();
			const result = client.exchange(session, release);
			if (mode === "release") expect(result.text).toContain(qualifier);
			else expect(result).toEqual({});
			expect(client.exchange(session, { ...release, "x-recall-ordinary": digest })).toEqual({});
		} finally {
			lifetime.abort();
		}
	},
);

hostPilot(
	"delivers supervised client recall through the installed adapter and resumes with ordinary history",
	async () => {
		const { root, version } = vitestCheckout();
		await reviewedCheckout(root, version, undefined, createComparisonPilot(directory));
		setAdaptivePreference({ enabled: true });
		vi.useRealTimers();
		const lifetime = new AbortController();
		const client = await createSupervisedClient(store, root, lifetime.signal, {
			suppression: lifetime.signal,
		});
		const listener = await listenForRecall(store, { client });
		try {
			const { outputs } = await probeRollback(directory, "message", {
				root,
				prompt: replayProbes[0].prompt,
				supervisedExchange: client.exchange,
				adapter: { viewer: listener.target, enabled: () => readAdaptivePreference().enabled },
				afterFirst() {
					setAdaptivePreference({ enabled: false });
				},
			});
			expect(outputs).toHaveLength(3);
			const qualifier = `For enable-check on vitest ${version}:`;
			expect(JSON.stringify(outputs[0])).toContain(qualifier);
			expect(JSON.stringify(outputs[1])).toContain(manual);
			expect(JSON.stringify(outputs.slice(1))).not.toContain(qualifier);
			expect(JSON.stringify(outputs)).not.toContain("pending-context-");
			expect(client.diagnostics()).toMatchObject({ selected: 1, replacement: 1 });
		} finally {
			lifetime.abort();
			await listener.close();
		}
	},
	45000,
);

it("renews local evidence past one minute and retires timers on preference changes", async () => {
	const { root, version } = vitestCheckout();
	await reviewedCheckout(root, version);
	const lifetime = new AbortController();
	const schedule = vi.fn((_delay: number, _job: () => Promise<void>) => vi.fn());
	const time = vi.spyOn(performance, "now").mockReturnValue(0);
	try {
		const supervisor = await createRecallSupervisor(store, root, lifetime.signal, undefined, {
			schedule,
		});
		expect(schedule).not.toHaveBeenCalled();
		setAdaptivePreference({ enabled: true });
		await supervisor.refresh(store);
		expect(schedule).toHaveBeenCalledWith(45_000, expect.any(Function));
		time.mockReturnValue(45_000);
		await schedule.mock.calls[0][1]();
		time.mockReturnValue(60_000);
		expect(supervisor.snapshot()).toBeDefined();
		expect(schedule).toHaveBeenCalledTimes(2);
		setAdaptivePreference({ enabled: false });
		await supervisor.refresh(store);
		expect(schedule.mock.results[1].value).toHaveBeenCalledOnce();
		expect(supervisor.snapshot()).toBeUndefined();
		setAdaptivePreference({ enabled: true });
		await supervisor.refresh(store);
		await schedule.mock.calls[1][1]();
		expect(supervisor.snapshot()).toBeDefined();
		expect(schedule).toHaveBeenCalledTimes(3);
		lifetime.abort();
		expect(schedule.mock.results[2].value).toHaveBeenCalledOnce();
	} finally {
		time.mockRestore();
		lifetime.abort();
	}
});

it("ignores a checkout refresh from a different Viewer store", async () => {
	const { root, version } = vitestCheckout();
	await reviewedCheckout(root, version);
	const lifetime = new AbortController();
	try {
		const supervisor = await createRecallSupervisor(store, root, lifetime.signal);
		setAdaptivePreference({ enabled: true });
		await supervisor.refresh(frozen);
		expect(supervisor.snapshot()).toBeUndefined();
		await supervisor.refresh(store);
		expect(supervisor.snapshot()).toBeDefined();
	} finally {
		lifetime.abort();
	}
});

it("rechecks preferences in the same Viewer session without reviving a pending release", async () => {
	const { root, version } = vitestCheckout();
	await reviewedCheckout(root, version);
	const lifetime = new AbortController();
	const supervisor = await createRecallSupervisor(store, root, lifetime.signal, undefined, {
		suppression: lifetime.signal,
	});
	const refreshRecall = vi.fn(supervisor.refresh);
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority,
		accountLink: viewerAuthority,
		supervisedRecall: supervisor.snapshot,
		refreshRecall,
	});
	const post = await learningClient("installation", app);
	const toggle = async () => {
		const { enabled, binding } = readAdaptivePreference();
		refreshRecall.mockClear();
		await post({ kind: "setAdaptive", enabled: !enabled, binding });
		expect(refreshRecall).toHaveBeenCalledExactlyOnceWith(store);
		await refreshRecall.mock.results[0].value;
	};
	const session = randomUUID();
	const retrieve = async () => {
		await supervisedTurn(app, root, session);
		const turn = supervisor.select(session);
		if (!turn) return;
		const digest = createHash("sha256")
			.update(injection.wrapInjectedContext(turn.ordinary))
			.digest("hex");
		return () => turn.release(digest);
	};
	try {
		expect(await retrieve()).toBeUndefined();
		await toggle();
		expect((await retrieve())?.()).toContain(`For enable-check on vitest ${version}:`);
		await toggle();
		expect(await retrieve()).toBeUndefined();
		await toggle();
		const stale = await retrieve();
		expect(stale).toBeDefined();
		await toggle();
		await toggle();
		expect(stale?.()).toBeUndefined();
		expect((await retrieve())?.()).toContain(`For enable-check on vitest ${version}:`);
		const revoked = await retrieve();
		expect(revoked).toBeDefined();
		store.db
			.prepare("UPDATE memory_items SET scope_id='withdrawn' WHERE id=?")
			.run(observation(rows, "2026-01-03").id);
		expect(revoked?.()).toBeUndefined();
		vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
		expect(supervisor.snapshot()).toBeUndefined();
	} finally {
		lifetime.abort();
	}
});

it("counts only the first release of each supervised Viewer selection", async () => {
	const { root, version } = vitestCheckout();
	await reviewedCheckout(root, version);
	setAdaptivePreference({ enabled: true });
	const lifetime = new AbortController();
	const supervisor = await createRecallSupervisor(store, root, lifetime.signal, undefined, {
		suppression: lifetime.signal,
	});
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority,
		accountLink: viewerAuthority,
		supervisedRecall: supervisor.snapshot,
	});
	const session = randomUUID();
	try {
		for (const mode of ["matching", "mismatched"]) {
			await supervisedTurn(app, root, session);
			const turn = supervisor.select(session);
			if (!turn) throw new Error("Missing supervised selection");
			const digest = createHash("sha256")
				.update(injection.wrapInjectedContext(turn.ordinary))
				.digest("hex");
			if (mode === "matching") {
				expect(turn.release(digest)).toContain(`For enable-check on vitest ${version}:`);
			} else {
				expect(turn.release("different")).toBeUndefined();
			}
			expect(turn.release(digest)).toBeUndefined();
		}
		expectReleaseCounts({ supervisor }, { selected: 2, replacement: 1, digestMismatch: 1 });
	} finally {
		lifetime.abort();
	}
});

function changeProjectedSource(mode: (typeof workflowModes)[number]) {
	if (mode !== "changed source" && mode !== "changed successor" && mode !== "peer successor")
		return;
	const prepare = workflowReplay.prepareWorkflowReplay;
	const change = vi.fn((id: number) => {
		const peer =
			mode === "peer successor" ? new Database(store.dbPath, { fileMustExist: true }) : undefined;
		try {
			return (peer ?? store.db).prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(id)
				.changes;
		} finally {
			peer?.close();
		}
	});
	vi.spyOn(workflowReplay, "prepareWorkflowReplay").mockImplementationOnce(async (...args) => {
		const project = await prepare(...args);
		if (!project) return null;
		return (pack) => {
			const result = project(pack);
			if (result) change(mode === "changed source" ? result.seedId : result.candidate.successorId);
			return result;
		};
	});
	return change;
}

const workflowModes = [
	"current",
	"opt-out after success",
	"Responses opt-out",
	"WebSocket continuation",
	"WebSocket ordinary",
	"WebSocket fallback",
	"WebSocket fallback opt-out",
	"WebSocket fallback after send",
	"WebSocket fallback after send opt-out",
	"WebSocket fallback disconnect",
	"WebSocket fallback disconnect opt-out",
	"Viewer opt-out",
	"Viewer off/on",
	"suppression off",
	"suppression revoked",
	"supplement only",
	"advanced",
	"revoked",
	"lost replacement access",
	"last fresh millisecond",
	"expired attempt",
	"expired checkout",
	"renewed before selection",
	"renewed after selection",
	"changed source",
	"changed successor",
	"peer successor",
	"failed preflight",
	"failed comparison",
] as const;

type WorkflowMode = (typeof workflowModes)[number];

async function withdrawWorkflowPreference(mode: WorkflowMode) {
	if (mode !== "Viewer opt-out" && mode !== "Viewer off/on") return;
	const post = await learningClient("installation");
	const initial = readAdaptivePreference();
	expect(initial.enabled).toBe(true);
	await post({ kind: "setAdaptive", enabled: false, binding: initial.binding });
	const disabled = readAdaptivePreference();
	expect(disabled.enabled).toBe(false);
	expect(disabled.binding).not.toBe(initial.binding);
	if (mode === "Viewer opt-out") return;
	await post({ kind: "setAdaptive", enabled: true, binding: disabled.binding });
	const renewed = readAdaptivePreference();
	expect(renewed.enabled).toBe(true);
	expect(renewed.binding).not.toBe(initial.binding);
}

function workflowRenewal(mode: WorkflowMode) {
	if (mode !== "renewed before selection" && mode !== "renewed after selection") return;
	const start = Math.floor(performance.now());
	const time = vi.spyOn(performance, "now").mockReturnValue(start);
	let scheduledAt = start;
	let next: (() => Promise<void>) | undefined;
	return {
		schedule(delay: number, job: () => Promise<void>) {
			expect(delay).toBe(45_000);
			expect(next).toBeUndefined();
			next = job;
			return () => {
				next = undefined;
			};
		},
		async advance({ stops = false } = {}) {
			if (!next) throw new Error("Missing workflow renewal");
			const job = next;
			next = undefined;
			scheduledAt += 45_000;
			time.mockReturnValue(scheduledAt);
			await job();
			if (stops) expect(next).toBeUndefined();
			else expect(next).toBeDefined();
			time.mockReturnValue(scheduledAt + 15_000);
		},
		stopped() {
			time.mockRestore();
			expect(next).toBeUndefined();
		},
	};
}

function workflowReleaseClock(mode: WorkflowMode) {
	if (
		mode !== "last fresh millisecond" &&
		mode !== "expired attempt" &&
		mode !== "expired checkout"
	)
		return;
	// Evidence uses monotonic time from discovery. The ledger uses UTC from assembly.
	const start = Math.floor(performance.now());
	const monotonic = vi.spyOn(performance, "now").mockReturnValue(start);
	return {
		prepared: () => monotonic.mockRestore(),
		atRelease<T>(release: (digest?: string) => Promise<T>) {
			const rows = store.db
				.prepare<[], string>("SELECT started_at FROM retrieval_attempts")
				.pluck()
				.all();
			expect(rows).toHaveLength(1);
			const started = Date.parse(rows[0] ?? "");
			expect(Number.isFinite(started)).toBe(true);
			return async (digest?: string) => {
				const wall = vi
					.spyOn(Date, "now")
					.mockReturnValue(started + (mode === "expired attempt" ? 60_000 : 59_999));
				const elapsed = vi
					.spyOn(performance, "now")
					.mockReturnValue(start + (mode === "expired checkout" ? 60_000 : 59_999));
				try {
					return await release(digest);
				} finally {
					elapsed.mockRestore();
					wall.mockRestore();
				}
			};
		},
	};
}

function loseReplacementAccess(repository: string) {
	const visible = () =>
		beginLearningAccess(store, repository).useShadowReads((read) => [
			read.memory(1)?.rev,
			read.memory(3)?.rev,
		]);
	expect(visible()).toEqual([1, 1]);
	const changed = store.db
		.prepare(
			"UPDATE memory_items SET actor_id = 'other-synthetic-actor' WHERE id = 3 AND actor_id = ? RETURNING rev",
		)
		.get(store.actorId);
	expect(changed).toEqual({ rev: 1 });
	expect(store.db.prepare("SELECT 1 FROM project_learning_comparisons").get()).toBeUndefined();
	expect(visible()).toEqual([1, undefined]);
}

function expectWorkflowJudgment(mode: WorkflowMode) {
	const pairs = store.db
		.prepare<[], { from_id: number; to_id: number; result_json: string | null; attempts: number }>(
			"SELECT from_id,to_id,result_json,attempts FROM project_learning_comparisons",
		)
		.all();
	if (mode === "failed preflight") {
		expect(pairs).toEqual([]);
		return;
	}
	expect(pairs).toMatchObject([{ from_id: 3, to_id: 1, attempts: 1 }]);
	if (mode === "failed comparison") {
		expect(pairs[0]?.result_json).toBeNull();
		return;
	}
	const result = JSON.parse(pairs[0]?.result_json ?? "null");
	expect(result).toMatchObject({
		proposal: { kind: mode === "supplement only" ? "unrelated" : "supersedes" },
		reportedModel: subscriptions.subscriptionModels.claude,
		requestedEffort: "high",
	});
}

function workflowResponder(mode: WorkflowMode) {
	if (mode !== "current" && mode !== "opt-out after success") return;
	return vi.fn(async ({ fact }: { fact: string | null }) => {
		if (!fact) return "absent";
		return fact.includes("to true") ? "true" : "false";
	});
}

function fallbackPlan(mode: WorkflowMode) {
	const protocol = "websocket" as const;
	async function beforeFailure() {
		if (mode.endsWith("opt-out")) await withdrawWorkflowPreference("Viewer opt-out");
	}
	if (mode.includes("disconnect"))
		return { protocol, continuation: recordContinuation(beforeFailure, "disconnect") };
	if (mode.includes("after send"))
		return { protocol, rejectFrame: recordContinuation(beforeFailure, "reject") };
	return { protocol, rejectUpgrade: beforeFailure };
}

function workflowCompletion(mode: WorkflowMode, root: string) {
	if (mode.startsWith("WebSocket fallback")) return fallbackPlan(mode);
	if (mode === "WebSocket continuation" || mode === "WebSocket ordinary") {
		writeFileSync(join(root, "synthetic.txt"), "Synthetic tool result.");
		return {
			protocol: "websocket" as const,
			continuation: recordContinuation(() => withdrawWorkflowPreference("Viewer opt-out")),
		};
	}
	if (mode === "Responses opt-out")
		return {
			protocol: "responses" as const,
			afterSuccess: () => withdrawWorkflowPreference("Viewer opt-out"),
		};
	if (mode !== "opt-out after success") return {};
	return { afterSuccess: () => withdrawWorkflowPreference("Viewer opt-out") };
}

function expectWorkflowAnswer(
	mode: WorkflowMode,
	answer: ReturnType<typeof workflowResponder>,
	outputs: unknown[],
) {
	if (!answer) return;
	expect(answer.mock.calls[0][0].fact).toContain("to false");
	if (mode === "opt-out after success") {
		expect(answer).toHaveBeenCalledTimes(2);
		expect(answer.mock.calls[1][0].fact).toContain("to true");
		expect(outputs[1]).toContainEqual(
			expect.objectContaining({ role: "assistant", content: "false" }),
		);
		return;
	}
	expect(answer).toHaveBeenCalledTimes(3);
	expect(answer.mock.calls[1][0].fact).toContain("to true");
	expect(outputs[1]).not.toContainEqual(
		expect.objectContaining({ role: "assistant", content: "false" }),
	);
	expect(outputs[2]).toContainEqual(
		expect.objectContaining({ role: "assistant", content: "true" }),
	);
}

function workflowRetryProbe(mode: WorkflowMode) {
	if (mode === "Viewer opt-out" || mode.startsWith("WebSocket")) return;
	return vi.fn();
}

async function recordScheduledWorkflow(
	surface: (typeof recordingSurfaces)[number],
	mode: WorkflowMode,
	emptyDirectory: string,
) {
	const onError = vi.fn();
	const failure = mode === "failed preflight" || mode === "failed comparison";
	const pilot = await workflowHostFixture(directory, {
		emptyDirectory,
		scenario: mode === "supplement only" ? "overlapping jobs" : undefined,
		onError: failure ? onError : undefined,
	});
	store.close();
	store = pilot.store;
	expect(onError).toHaveBeenCalledTimes(failure ? 1 : 0);
	expectWorkflowJudgment(mode);
	const { repo, grant, workflow } = pilot;
	const change = changeProjectedSource(mode);
	const history = vi.spyOn(branchSnapshots, "readLearningBranchHistory");
	const clock = workflowReleaseClock(mode);
	const renewal = workflowRenewal(mode);
	const suppression =
		mode === "suppression off" || mode === "supplement only" ? undefined : new AbortController();
	const recording = await recordingAttempt(repo.root, workflow, {
		schedule: renewal?.schedule,
		suppression: suppression?.signal,
	});
	clock?.prepared();
	try {
		expect(history).toHaveBeenCalledOnce();
		if (mode === "renewed before selection") await renewal?.advance();
		const answer = workflowResponder(mode);
		const { outputs } = await probeRollback(directory, surface, {
			root: repo.root,
			workflowAnswer: answer,
			...workflowCompletion(mode, repo.root),
			prompt: mode === "supplement only" ? "CI job docs continue-on-error" : "CI job shards true",
			adapter: {
				viewer: { ...recording.listener.target, limit: 1 },
				enabled: () => mode !== "WebSocket ordinary" && readAdaptivePreference().enabled,
				onRetryProbe: workflowRetryProbe(mode),
			},
			async select(session) {
				const release = await recording.select(session);
				await withdrawWorkflowPreference(mode);
				if (mode === "renewed after selection") await renewal?.advance();
				if (mode === "advanced") repo.commit("true");
				if (mode === "revoked") grant.abort();
				if (mode === "suppression revoked") suppression?.abort();
				if (mode === "lost replacement access") loseReplacementAccess(workflow.repository);
				return clock?.atRelease(release) ?? release;
			},
		});
		expectWorkflowAnswer(mode, answer, outputs);
		if (change) {
			expect(change).toHaveBeenCalledOnce();
			expect(change).toHaveBeenCalledWith(mode === "changed source" ? 1 : 3);
			expect(change).toHaveReturnedWith(1);
		}
		expect(history).toHaveBeenCalledTimes(renewal ? 2 : 1);
		if (mode === "supplement only") {
			const pack = await recording.trace.mock.results[0].value;
			expect(pack.trace.inputs).toMatchObject({
				query: "CI job docs continue-on-error engine",
				project: "engine",
			});
		}
		expectContinuation(mode, outputs);
		expectWorkflowDelivery(mode, surface, recording, outputs);
	} finally {
		recording.stop();
		recording.trace.mockRestore();
		await recording.listener.close();
		renewal?.stopped();
	}
}

function expectResponsesPack(body: unknown, surface: string, text: string) {
	const { input } = body as { input: Array<{ role: string; content: unknown }> };
	expect(JSON.stringify(body).split("[codemem context]")).toHaveLength(2);
	const context = expect.stringContaining(injection.wrapInjectedContext(text));
	if (surface === "system") {
		expect(input.findLast((item) => item.role === "developer")).toMatchObject({ content: context });
		return;
	}
	expect(input.findLast((item) => item.role === "user")).toMatchObject({
		role: "user",
		content: expect.arrayContaining([{ type: "input_text", text: context }]),
	});
}

function expectContinuation(mode: WorkflowMode, outputs: unknown[]) {
	if (mode !== "WebSocket continuation" && mode !== "WebSocket ordinary") return;
	expect(readAdaptivePreference().enabled).toBe(false);
	expect(outputs).toHaveLength(2);
	expect(outputs[1]).toMatchObject({
		type: "response.create",
		input: expect.arrayContaining([
			expect.objectContaining({
				type: "function_call_output",
				call_id: "call_probe",
				output: expect.stringContaining("Synthetic tool result."),
			}),
		]),
	});
	if (mode === "WebSocket ordinary") {
		expect(outputs[1]).toHaveProperty("previous_response_id", "resp_probe");
		expect(JSON.stringify(outputs[0])).toContain("continue-on-error to true");
		return;
	}
	expect(outputs[1]).not.toHaveProperty("previous_response_id");
}

function expectSocketFallback(
	mode: WorkflowMode,
	surface: (typeof recordingSurfaces)[number],
	recording: Awaited<ReturnType<typeof recordingAttempt>>,
	outputs: unknown[],
) {
	const transmitted = mode.includes("after send") || mode.includes("disconnect");
	expect(outputs).toHaveLength(transmitted ? 2 : 1);
	expect(readAdaptivePreference().enabled).toBe(!mode.endsWith("opt-out"));
	expectReleaseCounts(recording, { replacement: transmitted ? 1 : 0 });
	if (transmitted) {
		expect(outputs[0]).toMatchObject({ type: "response.create" });
		expectResponsesPack(outputs[0], surface, recording.candidate());
	}
	expectWorkflowJudgment(mode);
	expect(recording.ordinary()).toContain("continue-on-error to true");
	const fallback = outputs.at(-1);
	if (mode.includes("disconnect")) expect(fallback).toMatchObject({ type: "response.create" });
	expect(fallback).not.toHaveProperty("previous_response_id");
	expectResponsesPack(fallback, surface, recording.ordinary());
	expect(JSON.stringify(fallback)).not.toContain("continue-on-error to false");
}

function expectWorkflowDelivery(
	mode: WorkflowMode,
	surface: (typeof recordingSurfaces)[number],
	recording: Awaited<ReturnType<typeof recordingAttempt>>,
	outputs: unknown[],
) {
	expect(JSON.stringify(outputs)).not.toContain("pending-context-");
	if (mode.startsWith("WebSocket fallback"))
		return expectSocketFallback(mode, surface, recording, outputs);
	if (mode === "WebSocket ordinary") {
		expectReleaseCounts(recording, { selected: 0 });
		return;
	}
	if (["opt-out after success", "Responses opt-out", "WebSocket continuation"].includes(mode)) {
		expect(outputs).toHaveLength(2);
		expect(readAdaptivePreference().enabled).toBe(false);
		expectWorkflowJudgment(mode);
		expectReleaseCounts(recording, { replacement: 1 });
		const check = mode === "opt-out after success" ? expectRecordedPack : expectResponsesPack;
		check(outputs[0], surface, recording.candidate());
		check(outputs[1], surface, recording.ordinary());
		expect(JSON.stringify(outputs[1])).not.toContain("continue-on-error to false");
		return;
	}
	expect(outputs).toHaveLength(3);
	if (["Viewer opt-out", "Viewer off/on"].includes(mode)) {
		expect(readAdaptivePreference().enabled).toBe(mode === "Viewer off/on");
		expectWorkflowJudgment(mode);
	}
	expect(recording.ordinary()).toContain("continue-on-error to true");
	expectRecordedPack(outputs[1], surface, recording.ordinary());
	if (mode === "supplement only") {
		const original = "CI job docs-advisory sets continue-on-error to true";
		expectReleaseCounts(recording, { supplement: 1 });
		const added = "CI job docs sets continue-on-error to false";
		expect(recording.ordinary()).toContain(original);
		expect(recording.ordinary()).not.toContain(added);
		expect(recording.candidate()).toContain(original);
		expect(recording.candidate()).toContain(added);
		expectRecordedPack(outputs[0], surface, recording.candidate());
		expect(JSON.stringify(outputs.slice(1))).not.toContain(added);
		return;
	}
	const changed = "CI job shards sets continue-on-error to false";
	if (
		mode === "current" ||
		mode === "last fresh millisecond" ||
		mode === "renewed before selection"
	) {
		expectReleaseCounts(recording, { replacement: 1 });
		expect(recording.candidate()).toContain(changed);
		expectRecordedPack(outputs[0], surface, recording.candidate());
		expect(JSON.stringify(outputs[0])).not.toContain("continue-on-error to true");
	} else {
		const denied = mode === "suppression off" || mode === "suppression revoked";
		expectReleaseCounts(recording, denied ? { suppressionDenied: 1 } : { unavailable: 1 });
		expect(recording.candidate()).toBe("");
		expectRecordedPack(outputs[0], surface, recording.ordinary());
		expect(JSON.stringify(outputs[0])).not.toContain(changed);
	}
	if (
		mode === "failed preflight" ||
		mode === "failed comparison" ||
		mode === "suppression off" ||
		mode === "suppression revoked"
	)
		expectWorkflowJudgment(mode);
	expect(JSON.stringify(outputs.slice(1))).not.toContain(changed);
}

function mockScheduledComparison(mode: WorkflowMode) {
	const compare = vi.fn(async () => ({
		proposal:
			mode === "supplement only"
				? { kind: "unrelated", confidence: 0.9, rationale: "Different jobs." }
				: { kind: "supersedes", confidence: 0.9, rationale: "The same job changed setting." },
		reportedModel: subscriptions.subscriptionModels.claude,
		requestedEffort: "high" as const,
		reportedEffort: null,
		inputTokens: null,
		outputTokens: null,
	}));
	const prepare = vi.spyOn(subscriptions, "preflightComparison").mockResolvedValue(compare);
	if (mode === "failed preflight") prepare.mockRejectedValue(new Error("Subscription unavailable"));
	if (mode === "failed comparison") compare.mockRejectedValue(new Error("Comparison failed"));
	return { prepare, compare };
}

hostPilot(
	"reports the original supervised responder failure on resume",
	async () => {
		vi.useRealTimers();
		mockScheduledComparison("current");
		const pilot = await workflowHostFixture(directory, {
			emptyDirectory: join(directory, "never-opened"),
		});
		store.close();
		store = pilot.store;
		const lifetime = new AbortController();
		const client = await createSupervisedClient(store, pilot.repo.root, lifetime.signal, {
			workflow: pilot.workflow,
			suppression: lifetime.signal,
		});
		const listener = await listenForRecall(store, { client });
		const failure = new Error("Synthetic resume failed");
		const answer = vi
			.fn()
			.mockResolvedValueOnce("false")
			.mockResolvedValueOnce("true")
			.mockRejectedValue(failure);
		try {
			const result = await probeRollback(directory, "message", {
				root: pilot.repo.root,
				prompt: "CI job shards true",
				adapter: {
					viewer: { ...listener.target, limit: 1 },
					enabled: () => readAdaptivePreference().enabled,
				},
				supervisedExchange: client.exchange,
				workflowAnswer: answer,
				afterFirst() {
					setAdaptivePreference({ enabled: false });
				},
			}).catch((error: unknown) => error);
			expect(answer).toHaveBeenCalledTimes(3);
			expect(answer.mock.calls[2][0].prompt).toBe("Resume the earlier task.");
			// Never include the host command, request text or child output in diagnostics.
			if (result !== failure) {
				const { code, signal, killed } = result as {
					code?: number;
					signal?: string;
					killed?: boolean;
				};
				throw new Error(`Lost original failure: code=${code} signal=${signal} killed=${killed}`);
			}
		} finally {
			lifetime.abort();
			await listener.close();
		}
	},
	45000,
);

async function runningViewer(root: string) {
	const { home, config } = isolateRecall();
	const db = store.dbPath;
	if (dirname(db) !== directory) throw new Error("Expected disposable Viewer database");
	const entry = new URL("../../../cli/src/commands/serve.ts", import.meta.url);
	const invocation = {
		mode: "start",
		host: "127.0.0.1",
		port: 0,
		dbPath: db,
		configPath: config,
		background: false,
	};
	// Inline startup leaves argv[1] unset so the Viewer cannot launch a maintenance worker.
	const script = `import {startForegroundViewer} from ${JSON.stringify(entry.href)};
		await startForegroundViewer(${JSON.stringify(invocation)});`;
	const child = spawn(
		process.execPath,
		[
			"--conditions=source",
			"--import",
			createRequire(import.meta.url).resolve("tsx"),
			"--input-type=module",
			"--eval",
			script,
		],
		{
			cwd: root,
			timeout: 40000,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				CODEMEM_CONFIG: config,
				CODEMEM_DB: db,
				CODEMEM_EMBEDDING_DISABLED: "1",
				CODEMEM_DEVICE_ID: "local",
				CODEMEM_ACTOR_ID: "synthetic-learning-eval",
				CODEMEM_OBSERVER_RUNTIME: "claude_sidecar",
				CODEMEM_CLAUDE_COMMAND: "claude",
				CODEMEM_SYNC_ENABLED: "0",
				CODEMEM_RAW_EVENTS: "0",
				NO_COLOR: "1",
			},
		},
	);
	const closed = once(child, "close");
	const close = async () => {
		child.kill();
		await closed;
	};
	let output = "";
	child.stderr.resume();
	try {
		const port = await new Promise<number>((ready, fail) => {
			child.stdout.on("data", (chunk) => {
				output += chunk;
				const match = /Listening on http:\/\/127\.0\.0\.1:(\d+)\s/.exec(output);
				if (match) ready(Number(match[1]));
			});
			closed.then(([code]) => fail(new Error(`Viewer exited before listening: ${code}`)), fail);
		});
		return { target: { home, config, db, port }, close };
	} catch (error) {
		await close();
		throw error;
	}
}

hostPilot(
	"keeps installed recall ordinary across a local redirect without correction permission",
	async () => {
		const { createServer } = await import("node:http");
		const { pin, controller } = await ordinaryViewerWorkflow("engine");
		const viewer = await runningViewer(pin.root);
		const forwarded = vi.fn();
		const target = createServer(async (req, res) => {
			let body = "";
			req.setEncoding("utf8");
			for await (const chunk of req) body += chunk;
			forwarded({
				ordinary: body.includes("CI job shards sets continue-on-error to true"),
				corrected: body.includes("CI job shards sets continue-on-error to false"),
			});
			res.writeHead(400).end();
		});
		try {
			await new Promise<void>((resolve, reject) => {
				target.once("error", reject);
				target.listen(0, "127.0.0.1", resolve);
			});
			const address = target.address();
			if (!address || typeof address === "string") throw new Error("Missing target port");
			const requests: unknown[] = [];
			const result = probeRollback(directory, "message", {
				supervisedExchange: () => ({}),
				installedPlugin: true,
				root: pin.root,
				prompt: "CI job shards true",
				adapter: {
					viewer: { ...viewer.target, limit: 1 },
					enabled: () => readAdaptivePreference().enabled,
				},
				redirectPort: address.port,
				beforeProvider: async (messages) => {
					requests.push(messages);
					return messages;
				},
			});
			await expect(result).rejects.toThrow();
			expect(forwarded).toHaveBeenCalledExactlyOnceWith({ ordinary: true, corrected: false });
			expectRecordedPack(requests[0], "message", "CI job shards sets continue-on-error to true");
		} finally {
			target.closeAllConnections();
			target.close();
			controller.abort();
			await viewer.close();
		}
	},
	45000,
);

const viewerClients = recordingSurfaces.flatMap((surface) => [
	{ surface, installedPlugin: true },
	{ surface, installedPlugin: false },
]);

hostPilot.each(viewerClients)(
	"reuses a running CLI Viewer for OpenCode on $surface with installedPlugin=$installedPlugin",
	async ({ surface, installedPlugin }) => {
		const { pin, controller } = await ordinaryViewerWorkflow("engine");
		setCorrectionPermission(true);
		const viewer = await runningViewer(pin.root);
		try {
			const exchange = vi.fn(() => ({}));
			const { outputs } = await probeRollback(directory, surface, {
				supervisedExchange: exchange,
				installedPlugin,
				root: pin.root,
				prompt: "CI job shards true",
				adapter: {
					viewer: { ...viewer.target, limit: 1, releasePack: !installedPlugin },
					enabled: () => readAdaptivePreference().enabled,
				},
				releaseSession() {
					const session = store.db
						.prepare(
							"SELECT DISTINCT source_session_id FROM retrieval_attempts WHERE source_session_id IS NOT NULL",
						)
						.pluck()
						.all();
					expect(session).toHaveLength(1);
					return String(session[0]);
				},
				afterFirst() {
					setCorrectionPermission(false);
				},
			});
			expect(exchange).not.toHaveBeenCalled();
			expectClientRollback(outputs, surface, "current");
			expectRecordedPack(outputs[2], surface, "CI job shards sets continue-on-error to true");
		} finally {
			controller.abort();
			await viewer.close();
		}
	},
	45000,
);

const workflowSurfaces = recordingSurfaces.flatMap((surface) =>
	["current", "revoked"].map((mode) => ({ surface, mode })),
);

hostPilot.each(workflowSurfaces)(
	"releases ordinary worker evidence through the existing pack route on $surface with $mode permission",
	async ({ surface, mode }) => {
		const { pin, controller } = await ordinaryViewerWorkflow("engine");
		let session: string | undefined;
		setCorrectionPermission(true);
		const host = createGrantedRecallHost(store, pin.root, pin.signal);
		if (!host) throw new Error("Missing saved permission");
		const release = await host.start();
		if (!release) throw new Error("Missing host");
		const handoff = vi.fn((owner: MemoryStore, id: string, attempt: string, digest: string) => {
			if (owner !== store) return;
			if (!session && mode === "revoked") setCorrectionPermission(false);
			session ??= id;
			return release(id, attempt, digest);
		});
		const listener = await listenForRecall(store, {
			workflowShadow: host.snapshot,
			releaseRecall: handoff,
		});
		try {
			const exchange = vi.fn(() => ({}));
			const { outputs } = await probeRollback(directory, surface, {
				root: pin.root,
				prompt: "CI job shards true",
				adapter: {
					viewer: { ...listener.target, limit: 1 },
					enabled: () => readAdaptivePreference().enabled,
				},
				installedPlugin: true,
				supervisedExchange: exchange,
				releaseSession: () => session,
				afterFirst() {
					if (mode === "current") setCorrectionPermission(false);
				},
			});
			expect(exchange).not.toHaveBeenCalled();
			expect(readAdaptivePreference().enabled).toBe(true);
			expect(subscriptions.preflightComparison).toHaveBeenCalledOnce();
			expectClientRollback(outputs, surface, mode);
			expect(handoff).toHaveBeenCalledOnce();
			expect(handoff.mock.results.filter((item) => typeof item.value === "string")).toHaveLength(
				mode === "current" ? 1 : 0,
			);
			expectRecordedPack(outputs[2], surface, "CI job shards sets continue-on-error to true");
		} finally {
			controller.abort();
			await listener.close();
		}
	},
	45000,
);

hostPilot.each(workflowSurfaces)(
	"delivers ordinary worker evidence through OpenCode on $surface with $mode permission",
	async ({ surface, mode }) => {
		const { pin, controller } = await ordinaryViewerWorkflow("engine");
		const suppression = new AbortController();
		const release = await prepareLocalWorkflowRelease(store, pin.root, {
			signal: pin.signal,
			suppression: suppression.signal,
		});
		if (!release) throw new Error("Missing local release");
		const exchange = createRecorderExchange(release, pin.root, pin.signal);
		const listener = await listenForRecall(store, { workflowShadow: release.snapshot });
		try {
			const { outputs } = await probeRollback(directory, surface, {
				root: pin.root,
				prompt: "CI job shards true",
				adapter: {
					viewer: { ...listener.target, limit: 1 },
					enabled: () => readAdaptivePreference().enabled,
				},
				supervisedExchange(session, headers) {
					if (mode === "revoked" && headers["x-recall-ticket"]) suppression.abort();
					return exchange(session, headers);
				},
				afterFirst() {
					setAdaptivePreference({ enabled: false });
				},
			});
			expect(subscriptions.preflightComparison).toHaveBeenCalledOnce();
			expectClientRollback(outputs, surface, mode);
			expect(release.diagnostics()).toMatchObject({
				selected: 1,
				replacement: mode === "current" ? 1 : 0,
				digestMismatch: 0,
			});
		} finally {
			controller.abort();
			await listener.close();
		}
	},
	45000,
);

function expectClientRollback(
	outputs: unknown[],
	surface: (typeof recordingSurfaces)[number],
	mode: string,
) {
	expect(outputs).toHaveLength(3);
	const changed = "CI job shards sets continue-on-error to false";
	const original = "CI job shards sets continue-on-error to true";
	expectRecordedPack(outputs[0], surface, mode === "current" ? changed : original);
	expect(JSON.stringify(outputs[0])).not.toContain(mode === "current" ? original : changed);
	expectRecordedPack(outputs[1], surface, original);
	expect(JSON.stringify(outputs.slice(1))).not.toContain(changed);
	expect(JSON.stringify(outputs)).not.toContain("pending-context-");
}

hostPilot.each(workflowSurfaces)(
	"delivers automatic System 2 recall through the supervised client on $surface with $mode evidence",
	async ({ surface, mode }) => {
		vi.useRealTimers();
		const { prepare, compare } = mockScheduledComparison("current");
		const pilot = await workflowHostFixture(directory, {
			emptyDirectory: join(directory, "never-opened"),
		});
		store.close();
		store = pilot.store;
		expectWorkflowJudgment("current");
		const lifetime = new AbortController();
		const client = await createSupervisedClient(store, pilot.repo.root, lifetime.signal, {
			workflow: pilot.workflow,
			suppression: lifetime.signal,
		});
		const listener = await listenForRecall(store, { client });
		try {
			const { outputs } = await probeRollback(directory, surface, {
				root: pilot.repo.root,
				prompt: "CI job shards true",
				adapter: {
					viewer: { ...listener.target, limit: 1 },
					enabled: () => readAdaptivePreference().enabled,
				},
				supervisedExchange(session, headers) {
					if (mode === "revoked" && headers["x-recall-ticket"]) pilot.grant.abort();
					return client.exchange(session, headers);
				},
				afterFirst() {
					setAdaptivePreference({ enabled: false });
				},
			});
			expect(prepare).toHaveBeenCalledOnce();
			expect(compare).toHaveBeenCalledOnce();
			expectClientRollback(outputs, surface, mode);
			expect(client.diagnostics()).toMatchObject({
				selected: 1,
				replacement: mode === "current" ? 1 : 0,
			});
		} finally {
			lifetime.abort();
			await listener.close();
		}
	},
	45000,
);

hostPilot.each(
	recordingSurfaces.flatMap((surface) => workflowModes.map((mode) => ({ surface, mode }))),
)(
	"records prepared workflow recall on $surface with $mode evidence",
	async ({ surface, mode }) => {
		vi.useRealTimers();
		const { prepare, compare } = mockScheduledComparison(mode);
		await recordScheduledWorkflow(surface, mode, join(directory, "never-opened"));
		expect(prepare).toHaveBeenCalledOnce();
		expect(compare).toHaveBeenCalledTimes(mode === "failed preflight" ? 0 : 1);
	},
	45000,
);

function expectRecordedPack(
	messages: unknown,
	surface: (typeof recordingSurfaces)[number],
	text: string,
) {
	if (!Array.isArray(messages) || !text) throw new Error("Missing recorded pack");
	const role = surface === "message" ? "user" : "system";
	const matching = messages.filter(
		(message) => typeof message.content === "string" && message.content.includes(text),
	);
	expect(matching.map((message) => message.role)).toEqual([role]);
}

function cycleRecordingPreference(binding: string) {
	setAdaptivePreference({ enabled: false });
	setAdaptivePreference({ enabled: true });
	const current = readAdaptivePreference();
	expect(current.enabled).toBe(true);
	expect(current.binding).not.toBe(binding);
	return current.binding;
}

function expectedRelease(mode: string) {
	switch (mode) {
		case "disabled turn":
			return {};
		case "continuous":
		case "release 503":
		case "disabled during release":
			return { replacement: 1 };
		case "mismatched ordinary digest":
			return { digestMismatch: 1 };
		case "suppression off":
		case "suppression revoked":
			return { suppressionDenied: 1 };
		case "superseded request":
			return { selected: 2, unavailable: 1 };
		default:
			return { unavailable: 1 };
	}
}

hostPilot.each(
	recordingSurfaces.flatMap((surface) =>
		[
			"continuous",
			"suppression off",
			"suppression revoked",
			"mismatched ordinary digest",
			"stopped supervisor",
			"superseded request",
			"off/on",
			"changed manifest",
			"withdrawn approval",
			"release 503",
			"disabled turn",
			"disabled during release",
		].map((mode) => ({
			surface,
			mode,
		})),
	),
)(
	"rejects the original selection on adapter retry with $mode on $surface",
	async ({ surface, mode }) => {
		const { root, version } = vitestCheckout();
		const { pair, scope } = await reviewedCheckout(root, version);
		setAdaptivePreference({ enabled: true });
		let binding = readAdaptivePreference().binding;
		vi.useRealTimers();
		const suppression = mode === "suppression off" ? undefined : new AbortController();
		const recording = await recordingAttempt(root, undefined, { suppression: suppression?.signal });
		const { listener } = recording;
		const observations: unknown[] = [];
		let competing: { status: number; selected: boolean; assemblies: number } | undefined;
		const prompt = replayProbes[0].prompt;
		try {
			const { outputs } = await probeRollback(directory, surface, {
				root,
				prompt,
				async select(session) {
					const release = await recording.select(session);
					if (mode === "mismatched ordinary digest") {
						return () => release(createHash("sha256").update("different pack").digest("hex"));
					}
					if (mode === "stopped supervisor") recording.stop();
					if (mode === "suppression revoked") suppression?.abort();
					if (mode === "superseded request") {
						competing = {
							status: await listener.compete(),
							selected: !!recording.supervisor.select(session),
							assemblies: recording.trace.mock.calls.length,
						};
					}
					if (mode === "off/on") binding = cycleRecordingPreference(binding);
					if (mode === "withdrawn approval") await viewerDecision(pair, "withdraw", scope);
					if (mode === "changed manifest") {
						writeFileSync(
							join(root, "package.json"),
							JSON.stringify({ name: "changed", devDependencies: { vitest: version } }),
						);
					}
					return release;
				},
				adapter: {
					viewer: listener.target,
					releaseStatus: mode === "release 503" ? 503 : undefined,
					disableAfterMarker: mode === "disabled turn",
					disableDuringRelease: mode === "disabled during release",
					enabled: () => readAdaptivePreference().enabled,
					onRetryProbe: (counts) => observations.push(counts),
				},
				async beforeProvider(messages) {
					expect(readAdaptivePreference()).toMatchObject({ enabled: true, binding });
					return messages;
				},
			});
			const releases = mode === "disabled turn" ? 0 : 1;
			expectReleaseCounts(recording, expectedRelease(mode));
			if (mode === "superseded request") {
				expect(competing).toEqual({ status: 200, selected: true, assemblies: 2 });
			}
			const checks = mode === "continuous" || mode === "disabled during release" ? 2 : 1;
			expect(observations).toEqual([
				{ offers: 1, checks, releases },
				{ offers: 2, checks, releases },
			]);
			expect(outputs).toHaveLength(3);
			const [first, retry, resumed] = outputs.map((messages) => JSON.stringify(messages));
			const qualifier = `For enable-check on vitest ${version}:`;
			expect(first).not.toContain("pending-context-");
			if (mode !== "continuous") {
				expect(first).not.toContain(qualifier);
				if (mode === "release 503" || mode === "disabled during release")
					expect(recording.candidate()).toContain(qualifier);
				else expect(recording.candidate()).toBe("");
				expectRecordedPack(outputs[0], surface, recording.ordinary());
			} else {
				expect(first).toContain(qualifier);
				expectRecordedPack(outputs[0], surface, recording.candidate());
			}
			expectRecordedPack(outputs[1], surface, recording.ordinary());
			for (const body of [retry, resumed]) {
				expect(body).toContain(JSON.stringify(prompt).slice(1, -1));
				expect(body).not.toContain(qualifier);
				expect(body).not.toContain("pending-context-");
			}
			expect(resumed).toContain("Resume the earlier task.");
			expect(resumed).toContain('"role":"assistant"');
		} finally {
			recording.stop();
			recording.trace.mockRestore();
			await listener.close();
		}
	},
	45000,
);

hostPilot.each(
	recordingSurfaces.flatMap((surface) =>
		["disabled after first send", "disabled", "withdrawn before send"].map((mode) => ({
			surface,
			mode,
		})),
	),
)(
	"records adapter retry and resumed history with learning $mode on $surface",
	async ({ surface, mode }) => {
		const { root, version } = vitestCheckout();
		await reviewedCheckout(root, version);
		if (mode !== "disabled") setAdaptivePreference({ enabled: true });
		vi.useRealTimers();
		const recording = await recordingAttempt(root, undefined, {
			suppression: new AbortController().signal,
		});
		const { listener } = recording;
		const prompt = replayProbes[0].prompt;
		try {
			const packReads: number[] = [];
			const { outputs, removed } = await probeRollback(directory, surface, {
				root,
				prompt,
				adapter: { viewer: listener.target, enabled: () => readAdaptivePreference().enabled },
				async beforeProvider(messages) {
					packReads.push(
						listener.requests.filter((request) => request.startsWith("/api/pack ")).length,
					);
					return messages;
				},
				async select(session) {
					const release = await recording.select(session);
					if (mode === "withdrawn before send") setAdaptivePreference({ enabled: false });
					return release;
				},
				afterFirst() {
					if (mode === "disabled after first send") setAdaptivePreference({ enabled: false });
				},
			});
			expect(outputs).toHaveLength(3);
			expect(packReads).toEqual([1, 1, 2]);
			expect(removed).toEqual([]);
			expect(readAdaptivePreference().enabled).toBe(false);
			const [first, retry, resumed] = outputs.map((messages) => JSON.stringify(messages));
			for (const body of [first, retry, resumed]) {
				expect(body).toContain(JSON.stringify(prompt).slice(1, -1));
				expect(body).not.toContain("pending-context-");
			}
			expect(resumed).toContain("Resume the earlier task.");
			expect(resumed).toContain('"role":"assistant"');
			const artifact = await recording.trace.mock.results[0].value;
			const baseline = artifact.response.pack_text.trim();
			expectRecordedPack(outputs[1], surface, baseline);
			if (mode !== "disabled after first send") {
				expectRecordedPack(outputs[0], surface, baseline);
				if (mode === "disabled") expect(first).toEqual(retry);
				else expect(recording.ordinary()).toBe(baseline);
				expect(recording.candidate()).toBe("");
				return;
			}
			expect(recording.ordinary()).toBe(baseline);
			const candidate = recording.candidate();
			expect(candidate).toContain(`For enable-check on vitest ${version}: ${rationale}`);
			expectRecordedPack(outputs[0], surface, candidate);
			for (const body of [retry, resumed])
				expect(body).not.toContain(`For enable-check on vitest ${version}:`);
		} finally {
			recording.stop();
			recording.trace.mockRestore();
			await listener.close();
		}
	},
	45000,
);

hostPilot.each(
	[...cacheChanges, "unchanged" as const].flatMap((reason) =>
		(["message", "system"] as const).flatMap((surface) =>
			(["context", "http.request"] as const).map((stage) => ({ reason, surface, stage })),
		),
	),
)(
	"simulated host revalidation on $surface with $reason between selection and finalization at $stage",
	async ({ reason, surface, stage }) => {
		const scenario = await cacheScenario(reason);
		const selections: Array<string | undefined> = [];
		const results: string[] = [];
		const { outputs } = await probeRollback(directory, surface, {
			root: scenario.root,
			prompt: replayProbes[0].prompt,
			releaseAt: stage,
			async select(session) {
				const selection = await simulatedHostSelection(scenario.root, session);
				const turn = selections.push(selection?.selected);
				return async () => {
					if (turn === 2) scenario.withdraw();
					const replayed = selection?.recheck();
					const singleUse = !!selection && replayed === selection.selected;
					const text = singleUse ? selection.selected : await scenario.load(session);
					results.push(text);
					return { text, singleUse };
				};
			},
		});
		expect(selections.slice(0, 2)).toEqual([scenario.candidate, scenario.candidate]);
		expect(results.map((text) => text === scenario.candidate)).toEqual([
			true,
			reason === "unchanged",
			reason === "unchanged" || reason === "off/on",
		]);
		expect(outputs).toHaveLength(3);
		const role = surface === "message" ? "user" : "system";
		for (const [index, messages] of outputs.entries()) {
			if (!Array.isArray(messages)) throw new Error("Missing host messages");
			const selected = messages.filter((message) => message.role === role);
			expect(JSON.stringify(selected)).toContain(JSON.stringify(results[index]).slice(1, -1));
			expect(JSON.stringify(messages)).not.toContain("pending-context-");
			if (results[index] === scenario.candidate) continue;
			const body = JSON.stringify(messages);
			expect(body).not.toContain(JSON.stringify(scenario.candidate).slice(1, -1));
			if (reason === "access") expect(body).not.toContain(scenario.source);
		}
	},
	45000,
);

// Only the disposable loopback listener can resolve this placeholder. The host
// never receives adaptive text to cache, including when it retries a request.
async function deferViewerPack(root: string, session: string) {
	const initial = checkoutEvidence(root);
	const preference = readAdaptivePreference();
	const turn = await checkoutTurns(root);
	const marker = `pending-context-${randomUUID()}`;
	const attempt = randomUUID();
	const facts = initial && { repositoryIdentity: initial.git.identity, version: initial.version };
	const current = () => {
		if (!initial || !preference.enabled || turn.lifetime.signal.aborted) return false;
		const latest = readAdaptivePreference();
		return (
			latest.enabled &&
			latest.binding === preference.binding &&
			isDeepStrictEqual(initial, checkoutEvidence(root))
		);
	};
	turn.manager.read.mockImplementation(() => (current() ? facts : undefined));
	try {
		await turn.prepare(session);
	} catch (error) {
		await turn.close();
		throw error;
	}
	let used = false;
	return {
		marker,
		close: turn.close,
		async release(messages: unknown) {
			if (used) throw new Error("Already released");
			used = true;
			const body = JSON.stringify(messages);
			const parts = body.split(marker);
			if (parts.length !== 2) throw new Error("Missing or repeated placeholder");
			const ordinary = await turn.pack(session, attempt, { probe: replayProbes[0] });
			const comparison = turn.onComparison.mock.calls[0]?.[0];
			const eligible =
				comparison?.attemptId === attempt &&
				comparison.sessionID === session &&
				comparison.baseline.pack_text === ordinary.pack_text &&
				current();
			const text = eligible ? comparison.candidate.pack_text : ordinary.pack_text;
			return JSON.parse(parts.join(JSON.stringify(text).slice(1, -1)));
		},
	};
}

hostPilot.each(
	[...cacheChanges, "unchanged" as const].flatMap((reason) =>
		(["message", "system"] as const).map((surface) => ({ reason, surface })),
	),
)(
	"resolves one Viewer pack at loopback provider ingress on $surface after $reason",
	async ({ reason, surface }) => {
		const scenario = await cacheScenario(reason);
		const turns: Awaited<ReturnType<typeof deferViewerPack>>[] = [];
		try {
			const { outputs } = await probeRollback(directory, surface, {
				root: scenario.root,
				prompt: replayProbes[0].prompt,
				async select(session) {
					const turn = await deferViewerPack(scenario.root, session);
					turns.push(turn);
					return async () => ({ text: turn.marker, singleUse: true });
				},
				async beforeProvider(messages) {
					const turn = turns.at(-1);
					if (!turn) throw new Error("Missing Viewer turn");
					expect(JSON.stringify(messages)).not.toContain(scenario.source);
					if (!Array.isArray(messages)) throw new Error("Missing host messages");
					const role = surface === "message" ? "user" : "system";
					const selected = messages.filter((message) => message.role === role);
					expect(JSON.stringify(selected)).toContain(turn.marker);
					if (turns.length === 2) scenario.withdraw();
					return turn.release(messages);
				},
			});
			expect(turns).toHaveLength(3);
			expect(outputs).toHaveLength(3);
			const expected = [
				true,
				reason === "unchanged",
				reason === "unchanged" || reason === "off/on",
			];
			for (const [index, messages] of outputs.entries()) {
				await expect(turns[index].release(messages)).rejects.toThrow("Already released");
				const body = JSON.stringify(messages);
				expect(body).not.toContain("pending-context-");
				expect(body.includes(JSON.stringify(scenario.candidate).slice(1, -1))).toBe(
					expected[index],
				);
				if (!expected[index]) {
					expect(body).toContain(JSON.stringify(await scenario.load()).slice(1, -1));
					if (reason === "access") expect(body).not.toContain(scenario.source);
				}
			}
		} finally {
			for (const turn of turns.reverse()) await turn.close();
		}
	},
	45000,
);

async function expectPaused(started: Promise<void>, pending: Promise<unknown>) {
	await Promise.race([
		started,
		pending.then(() => {
			throw new Error("Pack completed before the expected pause");
		}),
	]);
}

function pauseNextBuild() {
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const build = store.buildMemoryPackWithTraceAsync.bind(store);
	vi.spyOn(store, "buildMemoryPackWithTraceAsync").mockImplementationOnce(async (...args) => {
		started.resolve();
		await resume.promise;
		return build(...args);
	});
	return { started: started.promise, resume: resume.resolve };
}

async function checkoutHttp(checkout = directory) {
	const lifetime = new AbortController();
	const onBound = vi.fn();
	const onComparison = vi.fn<(result: CheckoutComparison) => void>();
	const facts = { version: "private" };
	const manager = {
		stop: vi.fn(),
		prepare: vi.fn(),
		invalidate: vi.fn(),
		read: vi.fn<(session: { directory: string; sessionID: string }) => unknown>(() => facts),
	};
	const create = vi.fn(() => ({ warm: async () => {}, manager }));
	const sample = vi.fn();
	const host = "127.0.0.1";
	let port = 0;
	const authority = { getListenerAddress: () => ({ host, address: host, port }) };
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority: authority,
		accountLink: authority,
		checkoutShadow: { signal: lifetime.signal, create, sample, onBound, onComparison },
	});
	const inspectPack = vi.fn<(request: Request) => void>();
	const restore = preserveHttpConstructors();
	const server = serve({
		hostname: host,
		port,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/api/pack") inspectPack(request);
			else if (path !== "/api/checkout-shadow") return new Response(null, { status: 404 });
			return app.fetch(request);
		},
	});
	await once(server, "listening").catch((error) => {
		restore();
		throw error;
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing Viewer listener");
	port = address.port;
	const target = {
		host,
		port: String(port),
		dbPath: store.dbPath,
		identityTarget: buildViewerIdentityTarget(),
	};
	const location = { directory: checkout, root: checkout, canonical: checkout };
	const client = viewerCheckoutShadow(target, location);
	if (!client) throw new Error("Missing loopback client");
	const post = (path: string, body: Record<string, unknown>) =>
		fetch(`http://${host}:${port}/api/${path}`, {
			method: "POST",
			redirect: "error",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				db_path: target.dbPath,
				identity_target: target.identityTarget,
				...body,
			}),
			signal: AbortSignal.timeout(2000),
		});
	async function close() {
		await client.manager.stop();
		lifetime.abort();
		try {
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		} finally {
			restore();
		}
	}
	return {
		client,
		post,
		location,
		lifetime,
		manager,
		facts,
		create,
		sample,
		onBound,
		onComparison,
		inspectPack,
		close,
	};
}

async function checkoutTurns(checkout = directory) {
	const http = await checkoutHttp(checkout);
	const { client, sample, post } = http;
	try {
		await client.warm({ signal: http.lifetime.signal });
		expect(http.create).toHaveBeenCalledExactlyOnceWith(store, http.location);
	} catch (error) {
		await http.close();
		throw error;
	}
	async function read(sessionID: string) {
		const before = sample.mock.calls.length;
		await client.manager.read({ sessionID });
		expect(sample).toHaveBeenCalledTimes(before + 1);
		const call = sample.mock.calls[before];
		expect(call[0]).toEqual({ sessionID, directory: checkout });
		return call[2];
	}
	async function prepare(sessionID: string) {
		await client.manager.prepare({ sessionID });
		expect(await read(sessionID)).toBeUndefined();
	}
	async function pack(
		sessionID: string,
		attemptId: string,
		options: { owner?: string; probe?: Probe; hint?: string } = {},
	) {
		const { owner = sessionID, probe, hint } = options;
		const response = await post("pack", {
			context: probe?.prompt ?? "recall candidate",
			checkout: hint ? { tool_version: hint } : undefined,
			project: probe?.project,
			token_budget: 512,
			cwd: checkout,
			attempt: {
				attempt_id: attemptId,
				source: "opencode",
				source_session_id: owner,
				request_id: `api-${attemptId}`,
			},
			automatic_context: { source: "opencode", host_session_id: sessionID },
		});
		expect(response.status).toBe(200);
		const delivered = await response.json();
		expect(JSON.stringify(delivered)).not.toContain('"version":"private"');
		expect(delivered).not.toHaveProperty("candidate");
		expect(delivered).not.toHaveProperty("repositoryIdentity");
		expect(
			store.db
				.prepare("SELECT source_session_id FROM retrieval_attempts WHERE attempt_id = ?")
				.get(attemptId),
		).toEqual({ source_session_id: owner });
		return delivered;
	}
	return { ...http, read, prepare, pack };
}

it.each(["fresh", "late", "changed", "shutdown", "hint", "altered text"])(
	"compares only a current store-owned assembly over loopback: %s",
	async (scenario) => {
		const { root, version } = vitestCheckout();
		await reviewedCheckout(root, version);
		const { prepare, pack, lifetime, manager, onBound, onComparison, close } =
			await checkoutTurns();
		const facts = { version, repositoryIdentity: repository };
		manager.read.mockReturnValue(facts);
		const attemptId = randomUUID();
		const probe = replayProbes[0];
		try {
			if (scenario !== "late") await prepare("chat");
			if (scenario === "changed")
				onBound.mockImplementation(() => manager.read.mockReturnValue({ ...facts }));
			if (scenario === "shutdown") onBound.mockImplementation(() => lifetime.abort());
			if (scenario === "altered text") {
				const assemble = store.buildMemoryPackWithTraceAsync.bind(store);
				vi.spyOn(store, "buildMemoryPackWithTraceAsync").mockImplementationOnce(async (...args) => {
					const pack = await assemble(...args);
					pack.response.pack_text += "\nChanged after assembly.";
					return pack;
				});
			}
			const delivered = await pack("chat", attemptId, {
				probe,
				hint: scenario === "hint" ? version : undefined,
			});
			if (scenario === "altered text")
				expect(delivered.pack_text).toContain("Changed after assembly.");
			if (scenario === "late") await prepare("chat");
			expect(onBound).toHaveBeenCalledTimes(scenario === "late" ? 0 : 1);
			const ordinary = score(probe, delivered);
			expect(ordinary).toMatchObject({ obsolete: [1, 1], denied: 1 });
			if (scenario !== "fresh") {
				expect(onComparison).not.toHaveBeenCalled();
				return;
			}
			expect(onComparison).toHaveBeenCalledOnce();
			const result = onComparison.mock.calls[0][0];
			expect(result).toMatchObject({
				sessionID: "chat",
				attemptId,
				baseline: { pack_text: delivered.pack_text, item_ids: delivered.item_ids },
			});
			expect(score(probe, result.candidate)).toEqual({ ...ordinary, obsolete: [0, 1] });
			expect(result.candidate.pack_text).toContain(
				`For enable-check on vitest ${version}: ${rationale}`,
			);
		} finally {
			await close();
		}
	},
);

it("retires a loopback client's sampled turn when it releases the lease", async () => {
	const { client, prepare, pack, close, onBound, manager, post, location } = await checkoutTurns();
	try {
		await prepare("chat");
		const duplicate = await post("checkout-shadow", { event: { kind: "setup", ...location } });
		expect(duplicate.status).toBe(409);
		await client.manager.stop();
		expect(manager.stop).toHaveBeenCalledOnce();
		await pack("chat", randomUUID());
		expect(onBound).not.toHaveBeenCalled();
	} finally {
		await close();
	}
});

it("binds overlapping Viewer packs to their own sessions in reverse completion order", async () => {
	const { read, prepare, pack, close, onBound } = await checkoutTurns();
	const first = randomUUID();
	const second = randomUUID();
	try {
		await prepare("first");
		await prepare("second");
		const gate = pauseNextBuild();
		const pending = pack("first", first);
		try {
			await expectPaused(gate.started, pending);
			await pack("second", second);
			expect(onBound).toHaveBeenCalledExactlyOnceWith({ sessionID: "second", attemptId: second });
			expect(await read("second")).toBe(second);
		} finally {
			gate.resume();
			await pending;
		}
		expect(onBound).toHaveBeenNthCalledWith(2, { sessionID: "first", attemptId: first });
		expect(await read("first")).toBe(first);
		expect(await read("first")).toBeUndefined();
		expect(onBound).toHaveBeenCalledTimes(2);
	} finally {
		await close();
	}
});

it.each(["pending", "rejected", "throwing"])(
	"preserves delivery and retry lookup with a %s binding observer",
	async (mode) => {
		const { read, prepare, pack, close, onBound } = await checkoutTurns();
		const pending = Promise.withResolvers<void>();
		const attemptId = randomUUID();
		onBound.mockImplementation(() => {
			if (mode === "throwing") throw new Error("observer unavailable");
			if (mode === "rejected") return Promise.reject(new Error("observer unavailable"));
			return pending.promise;
		});
		try {
			await prepare("chat");
			await pack("chat", attemptId);
			expect(onBound).toHaveBeenCalledExactlyOnceWith({ sessionID: "chat", attemptId });
			expect(await read("chat")).toBe(attemptId);
			expect(onBound).toHaveBeenCalledOnce();
		} finally {
			pending.resolve();
			await close();
		}
	},
);

it("rejects a first checkout read arriving while the Viewer parses a pack body", async () => {
	const { client, read, pack, close, inspectPack, onBound } = await checkoutTurns();
	const reading = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	try {
		await client.manager.prepare({ sessionID: "chat" });
		inspectPack.mockImplementationOnce((request) => {
			const text = request.text.bind(request);
			vi.spyOn(request, "text").mockImplementationOnce(async () => {
				reading.resolve();
				await resume.promise;
				return text();
			});
		});
		const pending = pack("chat", randomUUID());
		try {
			await expectPaused(reading.promise, pending);
			expect(onBound).not.toHaveBeenCalled();
			await read("chat");
		} finally {
			resume.resolve();
			await pending;
		}
		expect(await read("chat")).toBeUndefined();
		expect(onBound).not.toHaveBeenCalled();
	} finally {
		await close();
	}
});

it.each(["late", "invalidate", "supersede", "drift", "retry drift", "foreign"])(
	"drops %s Viewer evidence without blocking ordinary delivery",
	async (reason) => {
		const { client, read, prepare, pack, close, manager, facts, onBound } = await checkoutTurns();
		try {
			if (reason !== "late") await prepare("chat");
			const gate = pauseNextBuild();
			const pending = pack("chat", randomUUID(), {
				owner: reason === "foreign" ? "other" : "chat",
			});
			try {
				await expectPaused(gate.started, pending);
				if (reason === "late" || reason === "supersede") await prepare("chat");
				if (reason === "invalidate") await client.manager.invalidate("chat");
				if (reason === "drift") manager.read.mockReturnValue({ version: "private" });
			} finally {
				gate.resume();
				await pending;
			}
			if (reason === "drift") manager.read.mockReturnValue(facts);
			if (reason === "retry drift") manager.read.mockReturnValueOnce({ version: "private" });
			expect(await read("chat")).toBeUndefined();
			expect(onBound).toHaveBeenCalledTimes(reason === "retry drift" ? 1 : 0);
		} finally {
			await close();
		}
	},
);

it("keeps checkout HTTP disabled by default and rejects mismatched targets and supplied facts", async () => {
	const { post, location, create, close } = await checkoutHttp();
	const event = { kind: "setup", ...location };
	try {
		const disabled = await viewer().request(`${origin}/api/checkout-shadow`, {
			method: "POST",
			headers: { host, "Content-Type": "application/json" },
			body: JSON.stringify({
				db_path: store.dbPath,
				identity_target: buildViewerIdentityTarget(),
				event,
			}),
		});
		expect(disabled.status).toBe(404);
		expect(
			(await post("checkout-shadow", { event, db_path: join(directory, "other.sqlite") })).status,
		).toBe(409);
		expect((await post("checkout-shadow", { event: { ...event, version: "4.1.11" } })).status).toBe(
			400,
		);
		vi.stubEnv("CODEMEM_ACTOR_ID", "other-owner");
		expect(
			(await post("checkout-shadow", { event, identity_target: buildViewerIdentityTarget() }))
				.status,
		).toBe(409);
		expect(create).not.toHaveBeenCalled();
	} finally {
		await close();
	}
});

// Keep discovery pending across the HTTP response so lease retirement can
// race a result even when the discovery function ignores cancellation.
async function pendingCheckout() {
	const http = await checkoutHttp();
	const { manager, post, location } = http;
	const facts = { repositoryIdentity: repository, version: "4.1.11" };
	const first = Promise.withResolvers<typeof facts>();
	const discover = vi
		.fn(async (_signal: AbortSignal) => facts)
		.mockImplementationOnce(() => first.promise);
	const trigger = createSessionCheckout(store, { directory, paths: [] }, discover);
	const jobs: ReturnType<typeof trigger.created>[] = [];
	manager.prepare.mockImplementation((session: Parameters<typeof trigger.created>[0]) => {
		const job = trigger.created(session);
		jobs.push(job);
		return job.then(() => {});
	});
	manager.read.mockImplementation(trigger.read);
	manager.stop.mockImplementation(trigger.stop);
	const send = (event: unknown) => post("checkout-shadow", { event });
	try {
		const response = await send({ kind: "setup", ...location });
		expect(response.status).toBe(200);
		const { id } = await response.json();
		const sessionID = randomUUID();
		const event = { id, sessionID, kind: "prepare", seq: 1 };
		expect((await send({ ...event, id: randomUUID() })).status).toBe(409);
		expect(discover).not.toHaveBeenCalled();
		expect((await send(event)).status).toBe(204);
		expect(discover).toHaveBeenCalledOnce();
		return { ...http, send, event, trigger, jobs, discover, facts, first };
	} catch (error) {
		first.resolve(facts);
		await http.close();
		throw error;
	}
}

it.each(["shutdown", "gap", "stop", "expiry"])(
	"discards pending session discovery when the Viewer lease ends by %s",
	async (reason) => {
		if (reason === "expiry") {
			vi.useRealTimers();
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			vi.setSystemTime(new Date(cutoff));
		}
		const { send, event, manager, lifetime, sample, trigger, jobs, discover, first, facts, close } =
			await pendingCheckout();
		const read = { ...event, kind: "read", seq: 2 };
		const session = { directory, sessionID: event.sessionID };
		try {
			const response = await send(read);
			expect(response.status).toBe(204);
			expect(await response.text()).toBe("");
			expect(sample).toHaveBeenCalledExactlyOnceWith(session, null);
			if (reason === "shutdown") lifetime.abort();
			if (reason === "gap") expect((await send({ ...read, seq: 4 })).status).toBe(409);
			if (reason === "stop")
				expect((await send({ id: event.id, kind: "stop", seq: 3 })).status).toBe(204);
			if (reason === "expiry") {
				vi.advanceTimersByTime(59_999);
				expect(manager.stop).not.toHaveBeenCalled();
				vi.advanceTimersByTime(1);
			}
			expect(manager.stop).toHaveBeenCalledOnce();
			expect(discover.mock.calls[0][0].aborted).toBe(true);
			first.resolve(facts);
			await expect(jobs[0]).resolves.toBeNull();
			expect(trigger.read(session)).toBeNull();
			await expect(trigger.created(session)).resolves.toBeNull();
			expect((await send({ ...read, seq: 3 })).status).toBe(409);
			expect(sample).toHaveBeenCalledOnce();
		} finally {
			first.resolve(facts);
			await close();
		}
	},
);

it("keeps only the newer Viewer session after superseded discovery completes", async () => {
	const { send, event, sample, jobs, discover, first, facts, close } = await pendingCheckout();
	const next = { ...event, sessionID: randomUUID(), seq: 2 };
	try {
		expect((await send(next)).status).toBe(204);
		expect(await jobs[1]).toEqual(facts);
		expect(discover.mock.calls[0][0].aborted).toBe(true);
		first.resolve({ ...facts, version: "1.0.0" });
		await expect(jobs[0]).resolves.toBeNull();
		expect((await send({ ...event, kind: "read", seq: 3 })).status).toBe(204);
		expect((await send({ ...next, kind: "read", seq: 4 })).status).toBe(204);
		expect(sample.mock.calls).toEqual([
			[{ directory, sessionID: event.sessionID }, null],
			[{ directory, sessionID: next.sessionID }, facts],
		]);
	} finally {
		first.resolve(facts);
		await close();
	}
});

it("retires pending Viewer evidence permanently after a persisted owner change", async () => {
	const { event, trigger, jobs, discover, first, facts, close } = await pendingCheckout();
	const session = { directory, sessionID: event.sessionID };
	try {
		ensureLocalIdentitySwitchSchema(store.db);
		store.db
			.prepare(
				"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
			)
			.run("other-owner", cutoff);
		first.resolve(facts);
		await expect(jobs[0]).resolves.toBeNull();
		expect(trigger.read(session)).toBeNull();
		store.db
			.prepare("UPDATE local_identity_generation SET actor_id=?, generation=3 WHERE id=1")
			.run(store.actorId);
		await expect(trigger.created(session)).resolves.toBeNull();
		expect(discover).toHaveBeenCalledOnce();
	} finally {
		first.resolve(facts);
		await close();
	}
});

it("rejects a wrong repository, mismatched baseline and expired prompt authority", async () => {
	acceptPair(await generatedReviews());
	const { attemptId, artifacts, request, run } = await attempt(0);
	expect(
		previewAttemptScope(store, attemptId, artifacts, {
			...request,
			repositoryIdentity: "synthetic/frozen-adapter",
		}),
	).toBeNull();
	const other = structuredClone(artifacts);
	other.response.item_ids = [];
	expect(previewAttemptScope(store, attemptId, other, request)).toBeNull();
	vi.setSystemTime(new Date(Date.parse(cutoff) + 60_000));
	expect(run()).toBeNull();
	expect(previewAttemptScope(store, attemptId, artifacts, request)).toBeNull();
});

it("requires fresh applicability and rejects withdrawal, altered evidence and restored sources", async () => {
	const pair = await generatedReviews();
	acceptPair(pair);
	const { preview, attemptId, artifacts, request } = await attempt(0);
	expect(
		previewAttemptScope(store, attemptId, artifacts, {
			...request,
			conditions: { ...request.conditions, toolVersion: "" },
		}),
	).toBeNull();
	expect(preview.confirmAndEvaluate(preview.token, randomUUID(), request)).toBeNull();
	const other = await attempt(0);
	expect(
		other.preview.confirmAndEvaluate(other.preview.token, other.attemptId, {
			...request,
			conditions: contexts[1].conditions,
		}),
	).toBeNull();
	const pending = await attempt(0);
	await viewerDecision(pair, "withdraw");
	expect(pending.run()).toBeNull();
	expect((await attempt(0)).run()).toBeNull();
	acceptPair(pair);
	expect((await attempt(0)).run()).not.toBeNull();
	store.db.exec("UPDATE project_learning_replacements SET proof='invalid'");
	expect((await attempt(0)).run()).toBeNull();
	const row = observation(rows, "2026-01-03");
	const edit = store.db.prepare("UPDATE memory_items SET body_text=? WHERE id=?");
	edit.run("Changed", row.id);
	edit.run(row.body_text, row.id);
	expect(store.db.prepare("SELECT count(*) FROM project_learning_replacements").pluck().get()).toBe(
		0,
	);
	expect(reviewReplacement(store, repository, { kind: "previewReplacement", ...pair })).toBeNull();
});
