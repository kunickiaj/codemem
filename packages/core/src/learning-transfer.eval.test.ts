import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { observeHost } from "../../opencode-plugin/src/learning-host-harness.js";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningProvenance } from "./learning-claim-store.js";
import {
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "./learning-confirmation.js";
import type { LearningConfirmationInput } from "./learning-confirmation-store.js";
import { installedTool, offlineManifest } from "./learning-offline-task.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import { beginLearningReview } from "./learning-review-repository.js";
import { buildLearningShadowPack } from "./learning-shadow-pack.js";
import { replayConfirmedShadowPack } from "./learning-shadow-replay.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { buildMemoryPackAsync, estimateTokens } from "./pack.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";
import { MemoryStore } from "./store.js";

// The identities, checkout facts and consent below exist only in this disposable replay.
const source = "fixture/engine";
const destination = "fixture/adapter";
const cutoff = "2026-01-10T00:00:00.000Z";
const expiry = "2026-02-01T00:00:00.000Z";
const lesson = "Run targeted tests first.";
const local = "Keep integration logs.";
const obsolete = "Enable the check manually.";
const budget = 512;
const prompt = "How do I run integration tests?";
const conditions = { taskKey: "test", tool: "runner", toolVersion: "2", environment: "ci" };
const pair = { from: source, to: destination };
let store: MemoryStore;
let directory: string | undefined;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PACK_COMPRESSION", undefined);
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(cutoff));
	store = new MemoryStore(":memory:");
});
afterEach(() => {
	store.close();
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function remember(repository: string, title: string, text: string) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, ?, ?)")
		.run(cutoff, repository, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }));
	return store.remember(
		Number(session.lastInsertRowid),
		"decision",
		title,
		text,
		0.9,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
}

function passage(text: string) {
	const prefix = "Private setup: ";
	const id = remember(source, `Private observation ${text}`, `${prefix}${text} Private notes.`);
	const row = store.db
		.prepare<[number], { memoryImportKey: string; memoryRev: number }>(
			"SELECT import_key AS memoryImportKey, rev AS memoryRev FROM memory_items WHERE id = ?",
		)
		.get(id);
	if (!row) throw new Error("Missing observation");
	const provenance: LearningProvenance = {
		span: { ...row, field: "body_text", start: prefix.length, end: prefix.length + text.length },
		origin: "correction",
		sessionKey: null,
		eventId: `act-${id}`,
		rootInteractionId: `root-${id}`,
	};
	const binding = beginLearningAccess(store, source).readSource(provenance.span, provenance, text);
	if (!binding) throw new Error("Missing source proof");
	return { id, provenance, proof: binding.proof };
}

function reviewedLesson(projectKey: string | null = null) {
	const primary = passage(lesson);
	const supporting = passage("Private test outcome.");
	const claimRevisionId = beginLearningAccess(store, source).write({
		claim: { claimKey: "test-order", claimRev: 1, source: primary.provenance },
		evidence: [{ stance: "supports", source: supporting.provenance }],
		sourceProofs: [primary.proof, supporting.proof],
		applicability: [
			{
				...conditions,
				version: 1,
				branch: null,
				projectKey,
				validFrom: cutoff,
				validUntil: expiry,
			},
		],
	});
	const review = beginLearningReview(store, source);
	const register = (presentationKey: string) =>
		review.register({
			lessonKey: "order",
			presentationKey,
			channel: "review",
			dependencies: [{ claimRevisionId, applicabilityVersion: 1, role: "supports" }],
		});
	const proposal = register("first");
	if (!proposal) throw new Error("Missing lesson");
	const state = review.recordDecision({
		displayRevision: proposal.displayRevision,
		expectedVersion: 0,
		requestToken: "a".repeat(64),
		decision: { action: "approve" },
	});
	if (state?.status !== "approved") throw new Error("Missing local approval");
	return { proposal, version: state.version, primary, supporting, register };
}

function owner(repository: string) {
	return beginLearningAccess(store, repository).useShadowReads((read) => read.ownerStamp);
}

function displayBinding({ proposal, version }: ReturnType<typeof reviewedLesson>) {
	return Object.freeze({
		...pair,
		sourceOwner: owner(source),
		destinationOwner: owner(destination),
		displayRevision: proposal.displayRevision,
		version,
	});
}
// Original synthetic control. The explicit comparison below requires a
// separate confirmation before a binding can be used for transfer.
function consent(reviewed: ReturnType<typeof reviewedLesson>) {
	return Object.freeze({ ...displayBinding(reviewed), revocation: new AbortController() });
}
type Consent = ReturnType<typeof consent>;
type Checkout = Partial<typeof conditions> & {
	identities: string[];
	rules: "clear" | "override" | "unknown";
};
function checkout(): Checkout {
	return { ...conditions, identities: [destination], rules: "clear" };
}

function permitted(request: typeof pair, current: Checkout, grant: Consent) {
	return (
		!grant.revocation.signal.aborted &&
		request.from === grant.from &&
		request.to === grant.to &&
		current.identities.length === 1 &&
		current.identities[0] === grant.to &&
		current.rules === "clear" &&
		owner(grant.to) === grant.destinationOwner &&
		owner(grant.from) === grant.sourceOwner
	);
}

function reviewedPassage(grant: ReturnType<typeof displayBinding>) {
	const { displayRevision } = grant;
	const review = beginLearningReview(store, grant.from);
	const state = review.getState(displayRevision);
	if (
		state?.status !== "approved" ||
		state.version !== grant.version ||
		state.correction ||
		state.scope
	)
		return null;
	const detail = readLearningReviewDetail(store, grant.from, displayRevision);
	if (detail?.claims.length !== 1) return null;
	const [claim] = detail.claims;
	if (claim?.role !== "supports" || claim.evidence.some((item) => item.role === "opposes"))
		return null;
	const scope = claim.scope;
	if (!scope || scope.projectKey !== null || scope.branch !== null) return null;
	return { excerpt: claim.source.excerpt, scope };
}

function candidate(grant: Consent, current: Checkout) {
	const passage = reviewedPassage(grant);
	if (!passage) return null;
	const { scope } = passage;
	for (const key of Object.keys(conditions) as (keyof typeof conditions)[]) {
		if (!scope[key] || scope[key] !== current[key]) return null;
	}
	return passage.excerpt;
}

function currentSnapshot<T>(read: () => T) {
	if (!store.hasCurrentIdentity()) return null;
	try {
		return store.db.transaction(read).immediate();
	} catch (error) {
		if (error instanceof SemanticIdentityChangedError) return null;
		throw error;
	}
}

function replay(baseline: string, request: typeof pair, current: Checkout, grant?: Consent) {
	if (!grant) return baseline;
	return (
		currentSnapshot(() => {
			if (!permitted(request, current, grant)) return baseline;
			const text = candidate(grant, current);
			if (!text) return baseline;
			const shadow = `${baseline}\n${text}`;
			return estimateTokens(shadow) <= budget ? shadow : baseline;
		}) ?? baseline
	);
}

// One disposable review session for one ordered pair and display. Nothing
// here is installed in the Viewer, written to the store or sent to the host.
function shadowConsent(reviewed: ReturnType<typeof reviewedLesson>) {
	const opened = store;
	const binding = displayBinding(reviewed);
	let active: Consent | undefined;
	let pending: string | undefined;

	function display() {
		if (opened !== store || !opened.db.open) return null;
		return currentSnapshot(() => {
			if (
				owner(binding.from) !== binding.sourceOwner ||
				owner(binding.to) !== binding.destinationOwner
			)
				return null;
			const passage = reviewedPassage(binding);
			if (!passage) return null;
			return {
				from: binding.from,
				to: binding.to,
				displayRevision: binding.displayRevision,
				version: binding.version,
				...passage,
				lifetime: "until revoked or the test store closes",
			};
		});
	}
	type Preview = NonNullable<ReturnType<typeof display>> & { token: string };
	function preview() {
		pending = undefined;
		if (active) return null;
		const current = display();
		if (!current) return null;
		pending = randomUUID();
		return { ...current, token: pending };
	}
	function decide(action: "allow" | "cancel", shown: Preview) {
		const token = pending;
		pending = undefined;
		if (!token || action !== "allow" || shown.token !== token) return false;
		const current = display();
		if (!current || !isDeepStrictEqual(shown, { ...current, token })) return false;
		active = Object.freeze({ ...binding, revocation: new AbortController() });
		return true;
	}
	function revoke() {
		pending = undefined;
		active?.revocation.abort();
		active = undefined;
	}
	function apply(baseline: string, request: typeof pair, current: Checkout) {
		if (!active || opened !== store || !opened.db.open) return baseline;
		return replay(baseline, request, current, active);
	}
	return { preview, decide, revoke, apply };
}

async function ordinary() {
	const pack = await buildMemoryPackAsync(store, prompt, 10, budget, {
		project: destination,
	});
	return pack.pack_text ?? "";
}

it("adds one authorized passage without changing the ordinary pack or removing stale advice", async () => {
	remember(destination, "Integration tests", `${local} ${obsolete}`);
	const absent = await ordinary();
	const reviewed = reviewedLesson();
	const baseline = await ordinary();
	expect(baseline).toEqual(absent);
	expect(baseline).toContain(local);
	expect(baseline).toContain(obsolete);
	expect(baseline).not.toContain(lesson);
	expect(replay(baseline, pair, checkout())).toEqual(absent);
	const grant = consent(reviewed);
	const shadow = replay(baseline, pair, checkout(), grant);
	expect(shadow).toEqual(`${absent}\n${lesson}`);
	expect(shadow).not.toContain("Private");
	expect(estimateTokens(shadow)).toBeLessThanOrEqual(budget);
	expect(await ordinary()).toEqual(absent);
	const full = "log ".repeat(budget);
	expect(estimateTokens(full)).toBe(budget);
	expect(estimateTokens(`${full}\n${lesson}`)).toBeGreaterThan(budget);
	expect(replay(full, pair, checkout(), grant)).toBe(full);
});

async function destinationPack() {
	return store.buildMemoryPackWithTraceAsync(prompt, 10, budget, {
		project: destination,
	});
}

function reopen() {
	directory ??= mkdtempSync(join(tmpdir(), "transfer-replay-"));
	store.close();
	store = new MemoryStore(join(directory, "fixture.sqlite"), { keysDir: join(directory, "keys") });
}

function durableLocal(pack: Awaited<ReturnType<typeof destinationPack>>, scope = conditions) {
	const shadow = replayConfirmedShadowPack(
		store,
		pack,
		{
			repositoryIdentity: destination,
			conditions: scope,
			workingSetPaths: [],
			rendering: { compressionMode: "off" },
		},
		{ claim: () => null, link: () => null, separable: () => false },
	);
	if (!shadow) throw new Error("Missing confirmed destination replay");
	return shadow.pack_text;
}

async function prepareDestination() {
	reopen();
	const memoryId = remember(destination, "Integration tests", `${local} ${obsolete}`);
	const baseline = await ordinary();
	const reviewed = reviewedLesson();
	const memoryRev = store.get(memoryId)?.rev;
	if (!memoryRev) throw new Error("Missing revision");
	const change = {
		memoryId,
		memoryRev,
		conditions,
		position: "trailing" as const,
		action: "suppress" as const,
		remove: obsolete,
		retain: local,
	};
	const access = beginLearningAccess(store, destination);
	const preview = access.previewPassageCorrection(change);
	expect(durableLocal(await destinationPack())).toBe(baseline);
	access.confirmPassageCorrection(change, preview.token);
	const expected = baseline.replaceAll(` ${obsolete}`, "");
	expect(baseline.split(obsolete)).toHaveLength(3);
	expect(expected.split(local)).toHaveLength(3);
	return { baseline, reviewed, change, expected };
}

async function prepareTransfer() {
	const { reviewed, ...fixture } = await prepareDestination();
	const grant = consent(reviewed);
	expect(replay(fixture.baseline, pair, checkout(), grant)).toBe(`${fixture.baseline}\n${lesson}`);
	return { ...fixture, grant };
}

it("keeps durable trailing corrections independent from transfer and reverses them after reopen", async () => {
	const { baseline, grant, change, expected } = await prepareTransfer();
	for (let round = 0; round < 2; round++) {
		reopen();
		const pack = await destinationPack();
		expect(pack.response.pack_text).toBe(baseline);
		expect(durableLocal(pack, { ...conditions, toolVersion: "1" })).toBe(baseline);
		const corrected = durableLocal(pack);
		expect(corrected).toBe(expected);
		expect(replay(corrected, pair, checkout())).toBe(expected);
		const combined = replay(corrected, pair, checkout(), grant);
		expect(combined).toBe(`${expected}\n${lesson}`);
		expect(estimateTokens(combined)).toBeLessThanOrEqual(budget);
		expect(combined).not.toContain("Private");
	}
	const current = beginLearningAccess(store, destination);
	const undo = { ...change, action: "undo" as const };
	current.confirmPassageCorrection(undo, current.previewPassageCorrection(undo).token);
	reopen();
	const restored = durableLocal(await destinationPack());
	expect(restored).toBe(baseline);
	expect(replay(restored, pair, checkout(), grant)).toBe(`${baseline}\n${lesson}`);
	grant.revocation.abort();
	expect(replay(restored, pair, checkout(), grant)).toBe(baseline);
});

function stageDestination(options: { version?: string | null } = {}) {
	if (!directory) throw new Error("Missing disposable store");
	const parent = realpathSync(directory);
	const root = mkdtempSync(join(parent, "checkout-"));
	const runner = join(root, "node_modules", "runner");
	mkdirSync(runner, { recursive: true });
	const install = (version: string) =>
		writeFileSync(join(runner, "package.json"), JSON.stringify({ name: "runner", version }));
	const project = (test: string, name = `@${destination}`) =>
		writeFileSync(join(root, "package.json"), JSON.stringify({ name, scripts: { test } }));
	project("runner");
	if (options.version !== null) install(options.version ?? "2.0.0");
	return { parent, root, install, project, registered: offlineManifest(root, "project") };
}

// The disposable project has one known test script. Never interpret arbitrary
// commands or infer permission from absent checkout files.
function observeDestination(root: string) {
	const project = offlineManifest(root, "project");
	const runner = installedTool(root, "runner");
	if (!project || !runner || !isDeepStrictEqual(project.checkout, runner.checkout)) return null;
	const { name, scripts } = project.manifest;
	if (name !== `@${destination}` || !isDeepStrictEqual(scripts, { test: "runner" })) return null;
	return { project, runner, identity: name.slice(1) };
}

type Staged = ReturnType<typeof stageDestination>;
type HostEvent = { operation: "run-tests" | null; directory: string; ci: boolean };
async function duringDestination<T>(
	fixture: Staged,
	event: HostEvent,
	run: (scope: typeof conditions, identity: string) => Promise<T>,
) {
	if (event.operation !== "run-tests" || !event.ci || event.directory !== fixture.root) return null;
	const before = observeDestination(event.directory);
	if (!before || !isDeepStrictEqual(before.project, fixture.registered)) return null;
	const { tool, toolVersion } = before.runner;
	const result = await run(
		{ taskKey: "test", environment: "ci", tool, toolVersion },
		before.identity,
	);
	return isDeepStrictEqual(before, observeDestination(event.directory)) ? result : null;
}

async function compareTransfer(scope: typeof conditions, identity: string, grant: Consent) {
	const current: Checkout = { ...scope, identities: [identity], rules: "clear" };
	const pack = await destinationPack();
	const baseline = pack.response.pack_text ?? "";
	const corrected = durableLocal(pack, scope);
	return [
		baseline,
		replay(baseline, pair, current, grant),
		corrected,
		replay(corrected, pair, current, grant),
	];
}

const hostPilot = it.runIf(process.env.CODEMEM_LEARNING_HOST_EVAL === "1");

function requirePreview(session: ReturnType<typeof shadowConsent>) {
	const preview = session.preview();
	if (!preview) throw new Error("Missing transfer preview");
	return preview;
}

it("requires explicit consent to the exact passage, ordered pair, conditions and lifetime", () => {
	const session = shadowConsent(reviewedLesson());
	const { apply } = session;
	const first = requirePreview(session);
	expect(first).toMatchObject({
		...pair,
		excerpt: lesson,
		scope: { ...conditions, validUntil: expiry },
	});
	expect(JSON.stringify(first)).not.toContain("Private");
	expect(apply(local, pair, checkout())).toBe(local);
	expect(session.decide("cancel", first)).toBe(false);
	expect(session.decide("allow", first)).toBe(false);
	const replaced = requirePreview(session);
	requirePreview(session);
	expect(session.decide("allow", replaced)).toBe(false);
	for (const change of [
		{ from: destination, to: source },
		{ to: "fixture/third" },
		{ excerpt: local },
		{ scope: { ...first.scope, toolVersion: "1" } },
		{ version: first.version + 1 },
		{ displayRevision: "another lesson" },
		{ lifetime: "permanent" },
		{ token: randomUUID() },
	]) {
		const preview = requirePreview(session);
		expect(session.decide("allow", { ...preview, ...change })).toBe(false);
		expect(session.decide("allow", preview)).toBe(false);
		expect(apply(local, pair, checkout())).toBe(local);
	}
	const stale = requirePreview(session);
	session.revoke();
	expect(session.decide("allow", stale)).toBe(false);
	const shown = requirePreview(session);
	expect(session.decide("allow", shown)).toBe(true);
	expect(apply(local, pair, checkout())).toBe(`${local}\n${lesson}`);
	expect(
		apply(local, { from: destination, to: source }, { ...checkout(), identities: [source] }),
	).toBe(local);
	expect(apply(local, pair, { ...checkout(), rules: "override" })).toBe(local);
	expect(apply(local, pair, { ...checkout(), toolVersion: "1" })).toBe(local);
	session.revoke();
	expect(session.decide("allow", shown)).toBe(false);
	expect(apply(local, pair, checkout())).toBe(local);
	expect(session.decide("allow", requirePreview(session))).toBe(true);
	expect(apply(local, pair, checkout())).toBe(`${local}\n${lesson}`);
});

it("does not offer transfer consent for project-specific guidance", () => {
	const session = shadowConsent(reviewedLesson(source));
	expect(session.preview()).toBeNull();
	expect(session.apply(local, pair, checkout())).toBe(local);
});

it.each(["owner", "revision", "dependency", "expiry", "restart"] as const)(
	"invalidates pending and confirmed shadow consent on %s",
	(change) => {
		reopen();
		const reviewed = reviewedLesson();
		const pending = shadowConsent(reviewed);
		const shown = requirePreview(pending);
		const confirmed = shadowConsent(reviewed);
		expect(confirmed.decide("allow", shown)).toBe(false);
		expect(confirmed.decide("allow", requirePreview(confirmed))).toBe(true);
		expect(confirmed.apply(local, pair, checkout())).toContain(lesson);
		switch (change) {
			case "owner":
				ensureLocalIdentitySwitchSchema(store.db);
				store.db
					.prepare(
						"INSERT INTO local_identity_generation (id, actor_id, generation, updated_at) VALUES (1, ?, 2, ?)",
					)
					.run("replacement-owner", cutoff);
				break;
			case "revision":
				reviewed.register("new display");
				break;
			case "dependency":
				store.db.prepare("DELETE FROM memory_items WHERE id=?").run(reviewed.supporting.id);
				break;
			case "expiry":
				vi.setSystemTime(new Date(expiry));
				break;
			case "restart":
				reopen();
				break;
		}
		expect(pending.decide("allow", shown)).toBe(false);
		expect(confirmed.apply(local, pair, checkout())).toBe(local);
	},
);

hostPilot(
	"compares before, during and after explicit shadow consent on the verified host",
	async () => {
		const { baseline, expected, reviewed } = await prepareDestination();
		reopen();
		const session = shadowConsent(reviewed);
		const fixture = stageDestination();
		const paths = await observeHost(
			fixture.parent,
			fixture.root,
			prompt,
			"run-tests",
			async (event) =>
				duringDestination(fixture, event, async (scope, identity) => {
					const current: Checkout = { ...scope, identities: [identity], rules: "clear" };
					const pack = await destinationPack();
					const ordinary = pack.response.pack_text ?? "";
					const corrected = durableLocal(pack, scope);
					const compare = () =>
						[ordinary, corrected].map((text) => session.apply(text, pair, current));
					const before = compare();
					const preview = requirePreview(session);
					const pending = compare();
					const accepted = session.decide("allow", preview);
					const during = compare();
					session.revoke();
					return { before, pending, accepted, during, after: compare() };
				}),
			{ ci: true },
		);
		const isolated = [baseline, expected];
		expect(paths).toEqual({
			before: isolated,
			pending: isolated,
			accepted: true,
			during: [`${baseline}\n${lesson}`, `${expected}\n${lesson}`],
			after: isolated,
		});
		expect(await ordinary()).toBe(baseline);
	},
	60000,
);

hostPilot(
	"compares all four frozen transfer paths during a pinned host test command",
	async () => {
		const { baseline, grant, expected } = await prepareTransfer();
		reopen();
		const fixture = stageDestination();
		const paths = await observeHost(
			fixture.parent,
			fixture.root,
			prompt,
			"run-tests",
			async (event) =>
				duringDestination(fixture, event, (scope, identity) =>
					compareTransfer(scope, identity, grant),
				),
			{ ci: true },
		);
		expect(paths).toEqual([baseline, `${baseline}\n${lesson}`, expected, `${expected}\n${lesson}`]);
		for (const text of paths ?? []) {
			expect(estimateTokens(text)).toBeLessThanOrEqual(budget);
			expect(text).not.toContain("Private");
		}
		expect(await ordinary()).toBe(baseline);
	},
	60000,
);

hostPilot.each([
	"ordinary",
	"missing CI",
	"missing installation",
	"override",
	"changed installation",
	"changed rules",
	"version one",
] as const)(
	"pinned transfer host rejects or isolates %s",
	async (scenario) => {
		const { baseline, grant } = await prepareTransfer();
		const fixture = stageDestination({
			version: scenario === "missing installation" ? null : undefined,
		});
		if (scenario === "override") fixture.project("runner --integration-first");
		if (scenario === "version one") fixture.install("1.0.0");
		const compare = vi.fn(async (scope: typeof conditions, identity: string) => {
			const result = await compareTransfer(scope, identity, grant);
			if (scenario === "changed installation") fixture.install("1.0.0");
			if (scenario === "changed rules") fixture.project("runner --integration-first");
			return result;
		});
		const command = scenario === "ordinary" ? null : "run-tests";
		const paths = await observeHost(
			fixture.parent,
			fixture.root,
			prompt,
			command,
			async (event) => duringDestination(fixture, event, compare),
			{ ci: scenario !== "missing CI" },
		);
		if (scenario === "version one") {
			expect(paths).toEqual(Array(4).fill(baseline));
			return;
		}
		expect(paths).toBeNull();
		expect(compare).toHaveBeenCalledTimes(Number(scenario.startsWith("changed ")));
	},
	60000,
);

it("rejects malformed installations, foreign package identities and changed rule files", () => {
	reopen();
	const fixture = stageDestination();
	expect(observeDestination(fixture.root)).not.toBeNull();
	fixture.project("runner", "@fixture/other");
	expect(observeDestination(fixture.root)).toBeNull();
	fixture.project("runner --integration-first");
	expect(observeDestination(fixture.root)).toBeNull();
	fixture.project("runner");
	fixture.install("unknown");
	expect(observeDestination(fixture.root)).toBeNull();
});

function confirmLocalExcerpt(id: number) {
	const row = store.get(id);
	if (!row?.import_key) throw new Error("Missing destination memory");
	const input: LearningConfirmationInput = {
		memoryId: id,
		memoryRev: row.rev,
		repositoryIdentity: destination,
		requestKey: randomUUID(),
		field: "body_text",
		start: 0,
		end: local.length,
		expectedExcerpt: local,
		kind: "explicit_request",
		applicability: {
			...conditions,
			projectKey: destination,
			version: 1,
			branch: null,
			validFrom: cutoff,
			validUntil: expiry,
		},
	};
	const ids = recordLearningConfirmation(store, input, previewLearningConfirmation(store, input));
	return { id, memoryImportKey: row.import_key, memoryRev: row.rev, eventId: ids.eventId };
}

// Keep the original simulated withdrawal as a control for the durable replay.
function withdrawSuffix(excerpt: ReturnType<typeof confirmLocalExcerpt>) {
	return Object.freeze({
		...excerpt,
		owner: owner(destination),
		remove: obsolete,
		undo: new AbortController(),
	});
}
type Withdrawal = ReturnType<typeof withdrawSuffix>;
type DestinationPack = Awaited<ReturnType<typeof destinationPack>>;

function matchesDestination(current: Checkout, scope: LearningConfirmationInput["applicability"]) {
	return (
		scope.projectKey === destination &&
		(Object.keys(conditions) as (keyof typeof conditions)[]).every(
			(key) => !!current[key] && current[key] === scope[key],
		)
	);
}

function retainedExcerpt(current: Checkout, decision: Withdrawal) {
	if (
		decision.undo.signal.aborted ||
		current.rules !== "clear" ||
		current.identities.length !== 1 ||
		current.identities[0] !== destination
	)
		return null;
	const access = beginLearningAccess(store, destination);
	return access.useShadowReads((read) => {
		if (read.ownerStamp !== decision.owner) return null;
		const row = read.memory(decision.id);
		if (
			!row?.tracked ||
			row.import_key !== decision.memoryImportKey ||
			row.rev !== decision.memoryRev ||
			row.narrative ||
			row.facts
		)
			return null;
		const receipt = access.readConfirmation(decision);
		if (
			!receipt ||
			receipt.link.eventId !== decision.eventId ||
			!matchesDestination(current, receipt.applicability)
		)
			return null;
		const { excerpt } = receipt.link;
		if (row.body_text !== `${excerpt} ${decision.remove}`) return null;
		return { row, receipt };
	});
}

// This comparison measures text only. Reject anything except the single
// complete destination item from the frozen standard pack.
function localShadow(pack: DestinationPack, current: Checkout, decision?: Withdrawal) {
	const text = pack.response.pack_text ?? "";
	const ids = pack.response.item_ids;
	if (!decision || ids.length !== 1 || ids[0] !== decision.id) return text;
	const verified = retainedExcerpt(current, decision);
	if (!verified) return text;
	const { row, receipt } = verified;
	const { link, applicability } = receipt;
	const { span, eventId, rootInteractionId } = link;
	const sections = (["summary", "timeline", "observations"] as const).filter((key) =>
		pack.trace.assembly.sections[key].includes(row.id),
	);
	const shadow = buildLearningShadowPack(pack, {
		learning: {
			context: { ...conditions, projectKey: destination, at: new Date().toISOString() },
			sources: [
				{
					observation: { ...row, active: 1, deleted_at: null },
					role: "candidate",
					separation: "separable",
					claims: [
						{
							revisionId: eventId,
							projectKey: destination,
							applicability,
							original: link,
							source: {
								span,
								eventId,
								rootInteractionId,
								sessionKey: null,
								origin: "explicit_request",
							},
						},
					],
				},
			],
			decisions: [],
		},
		rendering: { compressionMode: "off" },
		memories: [
			{
				type: "tracked",
				id: row.id,
				memoryImportKey: row.import_key,
				memoryRev: row.rev,
				sections,
			},
		],
	});
	return shadow?.item_ids.includes(row.id) ? shadow.pack_text : text;
}

it("separates destination withdrawal from transfer consent on the original mixed memory", async () => {
	const id = remember(destination, "Integration tests", `${local} ${obsolete}`);
	const absent = await ordinary();
	const grant = consent(reviewedLesson());
	const excerpt = confirmLocalExcerpt(id);
	const pack = await destinationPack();
	const current = checkout();
	expect(pack.response.pack_text).toBe(absent);
	expect(localShadow(pack, current)).toBe(absent);
	const decision = withdrawSuffix(excerpt);
	const corrected = localShadow(pack, current, decision);
	const combined = replay(corrected, pair, current, grant);
	const paths = [absent, replay(absent, pair, current, grant), corrected, combined];
	expect(
		paths.map((text) => [
			Number(text.includes(local)) + Number(text.includes(lesson)),
			Number(text.includes(obsolete)),
		]),
	).toEqual([
		[1, 1],
		[2, 1],
		[1, 0],
		[2, 0],
	]);
	expect(absent.split(obsolete)).toHaveLength(3);
	expect(corrected.split(local)).toHaveLength(3);
	expect(corrected).not.toContain(obsolete);
	expect(combined).toBe(`${corrected}\n${lesson}`);
	expect(combined).not.toContain("Private");
	expect(estimateTokens(combined)).toBeLessThanOrEqual(budget);
	expect(replay(corrected, pair, current)).toBe(corrected);
	grant.revocation.abort();
	expect(replay(corrected, pair, current, grant)).toBe(corrected);
	decision.undo.abort();
	expect(localShadow(pack, current, decision)).toBe(absent);
	expect(await ordinary()).toBe(absent);
});

it("keeps the original text outside the destination decision and after edit and restore", async () => {
	const id = remember(destination, "Integration tests", `${local} ${obsolete}`);
	const decision = withdrawSuffix(confirmLocalExcerpt(id));
	const pack = await destinationPack();
	const original = pack.response.pack_text;
	expect([...pack.response.item_ids]).toEqual([id]);
	expect(retainedExcerpt(checkout(), decision)?.receipt.link.excerpt).toBe(local);
	expect(localShadow(pack, checkout(), decision)).not.toContain(obsolete);
	for (const mismatch of [
		{ toolVersion: "1" },
		{ taskKey: "deploy" },
		{ tool: "other" },
		{ environment: undefined },
		{ identities: [source] },
		{ rules: "override" as const },
	]) {
		expect(localShadow(pack, { ...checkout(), ...mismatch }, decision)).toBe(original);
	}
	expect(localShadow(pack, checkout(), { ...decision, eventId: randomUUID() })).toBe(original);
	vi.setSystemTime(new Date(expiry));
	expect(localShadow(pack, checkout(), decision)).toBe(original);
	vi.setSystemTime(new Date(cutoff));
	expect(localShadow(pack, checkout(), decision)).not.toContain(obsolete);
	const edit = store.db.prepare("UPDATE memory_items SET body_text=? WHERE id=?");
	edit.run("Changed", id);
	edit.run(`${local} ${obsolete}`, id);
	expect(localShadow(pack, checkout(), decision)).toBe(original);
});

it("keeps local exceptions, missing attestations and unrelated checkouts isolated", () => {
	const grant = consent(reviewedLesson());
	const baseline = "Run integration tests first.";
	const denied: Checkout[] = [
		{ ...checkout(), rules: "override" },
		{ ...checkout(), rules: "unknown" },
		{ ...checkout(), identities: [destination, source] },
		{ ...checkout(), identities: [] },
		{ ...checkout(), identities: [`${destination}-copy`] },
		{ ...checkout(), tool: "other" },
		{ ...checkout(), toolVersion: "1" },
		{ ...checkout(), environment: "local" },
		{ ...checkout(), taskKey: "publish" },
		{ identities: [destination], rules: "clear" },
	];
	for (const current of denied) expect(replay(baseline, pair, current, grant)).toBe(baseline);
	expect(replay(baseline, { ...pair, to: "fixture/third" }, checkout(), grant)).toBe(baseline);
	for (const request of [
		{ from: destination, to: source },
		{ from: destination, to: "fixture/third" },
		{ ...pair, from: "fixture/engine-copy" },
	]) {
		expect(replay(baseline, request, { ...checkout(), identities: [request.to] }, grant)).toBe(
			baseline,
		);
	}
});

it("does not transfer a source-specific exception even with pair consent", () => {
	const grant = consent(reviewedLesson(source));
	expect(replay("", pair, checkout(), grant)).toBe("");
});

it.each(["revoke", "owner", "edit", "delete dependency", "refresh", "undo", "expire"] as const)(
	"rechecks at use after %s",
	(change) => {
		const reviewed = reviewedLesson();
		const grant = consent(reviewed);
		expect(replay("", pair, checkout(), grant)).toContain(lesson);
		switch (change) {
			case "revoke":
				grant.revocation.abort();
				break;
			case "owner":
				ensureLocalIdentitySwitchSchema(store.db);
				store.db
					.prepare(
						"INSERT INTO local_identity_generation (id, actor_id, generation, updated_at) VALUES (1, ?, 2, ?)",
					)
					.run("replacement-owner", cutoff);
				break;
			case "edit":
				store.db.prepare("UPDATE memory_items SET rev=rev+1 WHERE id=?").run(reviewed.primary.id);
				break;
			case "delete dependency":
				store.db.prepare("DELETE FROM memory_items WHERE id=?").run(reviewed.supporting.id);
				break;
			case "refresh":
				reviewed.register("second");
				break;
			case "undo":
				beginLearningReview(store, source).recordDecision({
					displayRevision: grant.displayRevision,
					expectedVersion: grant.version,
					requestToken: "b".repeat(64),
					decision: { action: "undo" },
				});
				break;
			case "expire":
				vi.setSystemTime(new Date(expiry));
				break;
		}
		expect(replay("", pair, checkout(), grant)).toBe("");
	},
);
