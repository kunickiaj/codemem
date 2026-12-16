import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningApplicability, LearningProvenance } from "./learning-claim-store.js";
import { readLearningReviewDetail } from "./learning-review-display.js";
import { beginLearningReview } from "./learning-review-repository.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { MemoryStore } from "./store.js";

const repository = "fixture/display";
const now = "2026-02-01T00:00:00.000Z";
const end = "2026-03-01T00:00:00.000Z";
const scope: LearningApplicability = {
	version: 1,
	projectKey: repository,
	taskKey: "build",
	tool: null,
	toolVersion: null,
	branch: null,
	environment: null,
	validFrom: now,
	validUntil: end,
};
let store: MemoryStore;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	store = new MemoryStore(":memory:");
});

afterEach(() => {
	store.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function source(text: string) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'fixture', ?)")
		.run(now, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }));
	const prefix = "private context 🔎 ";
	const id = store.remember(
		Number(session.lastInsertRowid),
		"decision",
		`private title ${session.lastInsertRowid}`,
		`${prefix}${text} private ending`,
		0.9,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
	const row = store.db
		.prepare<[number], { memoryImportKey: string; memoryRev: number }>(
			"SELECT import_key AS memoryImportKey, rev AS memoryRev FROM memory_items WHERE id = ?",
		)
		.get(id);
	if (!row) throw new Error("Missing fixture source");
	const provenance: LearningProvenance = {
		span: { ...row, field: "body_text", start: prefix.length, end: prefix.length + text.length },
		sessionKey: null,
		eventId: `private-event-${id}`,
		rootInteractionId: `private-root-${id}`,
		origin: "correction",
	};
	return { id, provenance, text };
}

function fixture(role: "supports" | "opposes" = "supports") {
	const primary = source("Use the wrapper.");
	const exception = source("Except in the sandbox.");
	const access = beginLearningAccess(store, repository);
	const sourceProofs = [primary, exception].map(({ provenance, text }) => {
		const result = access.readSource(provenance.span, provenance, text);
		if (!result) throw new Error("Missing source proof");
		return result.proof;
	});
	const claimRevisionId = access.write({
		claim: { claimKey: "private-key", claimRev: 1, source: primary.provenance },
		evidence: [{ stance: "opposes", source: exception.provenance }],
		applicability: [scope],
		sourceProofs,
	});
	const review = beginLearningReview(store, repository);
	const register = (presentationKey: string, channel: "review" | "shadow" = "review") => {
		const result = review.register({
			lessonKey: "private-lesson",
			presentationKey,
			channel,
			dependencies: [
				{
					claimRevisionId,
					applicabilityVersion: channel === "review" ? 1 : null,
					role,
				},
			],
		});
		if (!result) throw new Error("Missing fixture review");
		return result.displayRevision;
	};
	const display = register("first");
	return {
		primary,
		exception,
		sourceProofs,
		register,
		display,
		detail: () => readLearningReviewDetail(store, repository, display),
	};
}

it("retires the displayed passages when another objection shares the same root", () => {
	const { primary, exception, register, display, detail, sourceProofs } = fixture();
	const access = beginLearningAccess(store, repository);
	const review = beginLearningReview(store, repository);
	const claim = { claimKey: "private-key", claimRev: 1, source: primary.provenance };
	const evidence = [{ stance: "opposes" as const, source: exception.provenance }];
	const first = review.getCurrent(display);
	expect(first).not.toBeNull();
	access.write({ claim, evidence, sourceProofs });
	expect(register("first")).toBe(display);
	const other = source("Use the fallback there.");
	const objection = {
		...other.provenance,
		rootInteractionId: exception.provenance.rootInteractionId,
	};
	const added = access.readSource(objection.span, objection, other.text);
	if (!added) throw new Error("Missing additional evidence");
	access.write({
		claim,
		evidence: [{ stance: "opposes", source: objection }],
		sourceProofs: [...sourceProofs, added.proof],
	});
	expect(detail()).toBeNull();
	const approve = (displayRevision: string) =>
		review.recordDecision({
			displayRevision,
			decision: { action: "approve" },
			expectedVersion: 0,
			requestToken: "a".repeat(64),
		});
	expect(approve(display)).toBeNull();
	const refreshed = register("first");
	expect(refreshed).not.toBe(display);
	expect(review.getCurrent(refreshed)?.evidenceId).toBe(first?.evidenceId);
	expect(readLearningReviewDetail(store, repository, refreshed)?.claims[0]?.evidence).toHaveLength(
		2,
	);
	expect(approve(refreshed)?.status).toBe("approved");
});

it("shows an objection to an opposing claim as support for the lesson", () => {
	const { exception, detail } = fixture("opposes");
	expect(detail()?.claims).toMatchObject([
		{ role: "opposes", evidence: [{ memoryId: exception.id, role: "supports" }] },
	]);
});

it("returns only the exact current passages and scope with local evidence pointers", () => {
	const { primary, exception, detail } = fixture();
	const view = detail();
	expect(view).toMatchObject({
		channel: "review",
		claims: [
			{
				role: "supports",
				scope,
				source: { memoryId: primary.id, excerpt: "Use the wrapper.", origin: "correction" },
				evidence: [{ memoryId: exception.id, excerpt: "Except in the sandbox.", role: "opposes" }],
			},
		],
	});
	const serialized = JSON.stringify(view);
	expect(serialized).not.toContain("private");
	expect(serialized).not.toContain(primary.provenance.span.memoryImportKey);
	expect(serialized).not.toContain(exception.provenance.span.memoryImportKey);
});

it("withholds the entire detail when an opposing source becomes unavailable", () => {
	const { exception, detail } = fixture();
	expect(detail()).not.toBeNull();
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(exception.id);
	expect(detail()).toBeNull();
});

it("rejects a foreign repository, superseded display and expired scope", () => {
	const { display, detail, register } = fixture();
	expect(readLearningReviewDetail(store, "other", display)).toBeNull();
	const next = register("second");
	expect(detail()).toBeNull();
	expect(readLearningReviewDetail(store, repository, next)).not.toBeNull();
	vi.setSystemTime(new Date(end));
	expect(readLearningReviewDetail(store, repository, next)).toBeNull();
});

it("keeps unscoped shadow details separate from actionable proposals", () => {
	const { register, detail } = fixture();
	const shadow = register("preview", "shadow");
	expect(readLearningReviewDetail(store, repository, shadow)).toMatchObject({
		channel: "shadow",
		claims: [{ scope: null }],
	});
	expect(detail()?.channel).toBe("review");
});
