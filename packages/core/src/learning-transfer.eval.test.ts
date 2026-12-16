import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningProvenance } from "./learning-claim-store.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import { beginLearningReview } from "./learning-review-repository.js";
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
const conditions = { taskKey: "test", tool: "runner", toolVersion: "2", environment: "ci" };
const pair = { from: source, to: destination };
let store: MemoryStore;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PACK_COMPRESSION", undefined);
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(cutoff));
	store = new MemoryStore(":memory:");
});
afterEach(() => {
	store.close();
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

// A distinct affirmative fixture action names one ordered pair and one reviewed display.
// No text, fallback project aliases or prompt-derived facts enter the grant.
function consent({ proposal, version }: ReturnType<typeof reviewedLesson>) {
	const revocation = new AbortController();
	return Object.freeze({
		...pair,
		revocation,
		sourceOwner: owner(source),
		destinationOwner: owner(destination),
		displayRevision: proposal.displayRevision,
		version,
	});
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

function candidate(grant: Consent, current: Checkout) {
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
	for (const key of Object.keys(conditions) as (keyof typeof conditions)[]) {
		if (!scope[key] || scope[key] !== current[key]) return null;
	}
	return claim.source.excerpt;
}

function replay(baseline: string, request: typeof pair, current: Checkout, grant?: Consent) {
	if (!grant || !store.hasCurrentIdentity()) return baseline;
	try {
		return store.db
			.transaction(() => {
				if (!permitted(request, current, grant)) return baseline;
				const text = candidate(grant, current);
				if (!text) return baseline;
				const shadow = `${baseline}\n${text}`;
				return estimateTokens(shadow) <= budget ? shadow : baseline;
			})
			.immediate();
	} catch (error) {
		if (error instanceof SemanticIdentityChangedError) return baseline;
		throw error;
	}
}

async function ordinary() {
	const pack = await buildMemoryPackAsync(store, "How do I run integration tests?", 10, budget, {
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
