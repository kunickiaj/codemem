import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import {
	type LearningApplicability,
	type LearningProvenance,
	recordLearningApplicability,
} from "./learning-claim-store.js";
import {
	learningConfirmationAdapter,
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "./learning-confirmation.js";
import type { LearningConfirmationInput } from "./learning-confirmation-store.js";
import { createLearningShadowMaintenance } from "./learning-shadow-maintenance.js";
import {
	type LearningShadowAuthority,
	type LearningShadowReplayRequest,
	replayConfirmedShadowPack,
	replayLearningShadowPack,
} from "./learning-shadow-replay.js";
import { runLearningShadowBatch } from "./learning-shadow-worker.js";
import type { LearningEventLink } from "./learning-signals.js";
import { buildMemoryPackWithTrace } from "./pack.js";
import { packArtifactMemoryIds } from "./pack-memory-ids.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { MemoryStore } from "./store.js";
import type { MemoryItemResponse } from "./types.js";

const REPO = "synthetic/shadow-repo";
const NOW = "2026-04-01T00:00:00.000Z";
const END = "2026-04-02T00:00:00.000Z";
const AUTOMATIC = { source: "opencode", hostSessionId: "shadow-replay-fixture" } as const;
const RENDERING = { compressionMode: "off" } as const;
const GENERAL: LearningApplicability = {
	version: 1,
	validFrom: NOW,
	validUntil: null,
	projectKey: REPO,
	taskKey: null,
	tool: null,
	toolVersion: null,
	branch: null,
	environment: null,
};
const REQUEST: LearningShadowReplayRequest = {
	repositoryIdentity: REPO,
	conditions: { taskKey: "validation", tool: "inspect", toolVersion: "2" },
	workingSetPaths: ["src/validate.ts"],
	rendering: RENDERING,
};
const OLD = "Enable checks manually.";
const NEW = "Checks run by default.";
const RATIONALE = "Keep prompt generation fast.";

let store: MemoryStore;
let access: ReturnType<typeof beginLearningAccess>;
let session: number;
let originals: Map<string, LearningEventLink>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
	store = new MemoryStore(":memory:");
	session = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: AUTOMATIC.hostSessionId,
		project: "fixture",
	});
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: REPO }), session);
	access = beginLearningAccess(store, REPO);
	originals = new Map();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	store.close();
});

function memory(title: string, text: string, options: { file?: string } = {}) {
	const id = store.remember(
		session,
		"decision",
		title,
		text,
		0.9,
		[],
		{
			visibility: "private",
			actor_id: store.actorId,
			files_modified: options.file ? [options.file] : [],
		},
		{ replicate: false, onCreated: () => {} },
	);
	const item = store.get(id);
	if (!item?.import_key) throw new Error("Expected import key");
	return item;
}

function record(
	item: MemoryItemResponse,
	key: string,
	excerpt: string,
	options: {
		applicability?: LearningApplicability;
		replaces?: string;
		evidence?: LearningProvenance;
	} = {},
) {
	const start = item.body_text.indexOf(excerpt);
	if (!item.import_key || start < 0) throw new Error("Expected exact text in fixture");
	const span = {
		memoryImportKey: item.import_key,
		memoryRev: item.rev,
		field: "body_text" as const,
		start,
		end: start + excerpt.length,
	};
	const source: LearningProvenance = {
		span,
		origin: "correction",
		eventId: key,
		rootInteractionId: key,
		sessionKey: null,
	};
	const evidence = options.evidence ?? source;
	const sourceProofs = [source, evidence].map((item) => {
		const observed = access.readSource(item.span, item);
		if (!observed) throw new Error("Expected fixture proof");
		return observed.proof;
	});
	const id = access.write({
		claim: { claimKey: key, claimRev: 1, source },
		applicability: [options.applicability ?? GENERAL],
		sourceProofs,
		evidence: [{ stance: "supports", source: evidence }],
		relationships: options.replaces
			? [
					{
						toRevisionId: options.replaces,
						evidenceIndex: 0,
						kind: "supersedes",
						reasonCode: "explicit_revision",
					},
				]
			: [],
	});
	originals.set(id, {
		span,
		eventId: key,
		rootInteractionId: key,
		excerpt,
		actor: "user",
		kind: "correction",
	});
	return { id, source };
}

function authority(validUntil: string | null = null): LearningShadowAuthority {
	return {
		claim: (_source, id) => ({ incidentKey: null, original: originals.get(id) ?? null }),
		separable: () => true,
		link: ({ relationship, fromVersion, toVersion }) => ({
			validUntil,
			proof: {
				fromRevisionId: relationship.fromRevisionId,
				toRevisionId: relationship.toRevisionId,
				evidenceId: relationship.evidenceId,
				kind: "supersedes",
				fromApplicabilityVersion: fromVersion,
				toApplicabilityVersion: toVersion,
				basis: "explicit_revision",
				proofId: "independent-fixture-proof",
			},
		}),
	};
}

function baseline(query = "Shipping checklist", limit = 1) {
	return buildMemoryPackWithTrace(
		store,
		query,
		limit,
		null,
		undefined,
		undefined,
		RENDERING,
		AUTOMATIC,
	);
}

function replacement(options: { expires?: string; evidence?: LearningProvenance } = {}) {
	const old = memory("Shipping checklist", `${OLD} ${RATIONALE} Unverified trailing text.`);
	const newer = memory("Validation default", NEW);
	const previous = record(old, "old", OLD);
	record(old, "rationale", RATIONALE);
	const successor = record(newer, "new", NEW, {
		replaces: previous.id,
		evidence: options.evidence,
		applicability: {
			...GENERAL,
			tool: "inspect",
			toolVersion: "2",
			validUntil: options.expires ?? null,
		},
	});
	return { old, newer, successor, base: baseline() };
}

test("scanning an ordinary memory without attribution does not exclude it from replay", async () => {
	memory("Shipping checklist", "Keep the authorized checklist.");
	const base = baseline();
	const result = await runLearningShadowBatch(store, { enabled: true, repositoryIdentity: REPO });
	expect(result.coverage.unknown).toBe(1);
	const replay = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(replay?.item_ids).toEqual(base.response.item_ids);
	expect(replay?.pack_text).toBe(base.response.pack_text);
});

test("replays only the confirmed passage when independent separation is verified", async () => {
	const omitted = "This adjoining passage was never confirmed.";
	const item = memory("Shipping checklist", `${NEW} ${omitted}`);
	const base = baseline();
	const confirmation: LearningConfirmationInput = {
		repositoryIdentity: REPO,
		memoryId: item.id,
		memoryRev: item.rev,
		field: "body_text",
		start: 0,
		end: NEW.length,
		expectedExcerpt: NEW,
		kind: "explicit_request",
		applicability: { ...GENERAL, taskKey: "validation" },
		requestKey: "viewer-confirmed-replay",
	};
	recordLearningConfirmation(store, confirmation, previewLearningConfirmation(store, confirmation));
	const { worker, replay } = learningConfirmationAdapter(store, REPO);
	const result = await runLearningShadowBatch(store, {
		enabled: true,
		repositoryIdentity: REPO,
		provider: () => "record",
		...worker,
	});
	expect(result.coverage.recorded).toBe(1);
	expect(replayLearningShadowPack(store, base, REQUEST, replay)?.pack_text).not.toContain(NEW);
	const verifier = { ...replay, separable: () => true };
	const shadow = replayLearningShadowPack(store, base, REQUEST, verifier);
	expect(shadow?.pack_text).toContain(NEW);
	expect(shadow?.pack_text).not.toContain(omitted);
	store.db.exec("UPDATE learning_claim_applicability SET task_key = NULL");
	expect(replayLearningShadowPack(store, base, REQUEST, verifier)?.pack_text).not.toContain(NEW);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(item.id);
	expect(replayLearningShadowPack(store, base, REQUEST, verifier)?.pack_text).not.toContain(NEW);
});

test("maintenance records a scoped act and replay rechecks its exact excerpt", async () => {
	const item = memory("Shipping checklist", `${NEW} ${OLD}`);
	const base = baseline();
	if (!item.import_key) throw new Error("Missing fixture import key");
	const original: LearningEventLink = {
		actor: "user",
		kind: "correction",
		eventId: "default-check",
		rootInteractionId: "interaction",
		span: {
			memoryImportKey: item.import_key,
			memoryRev: item.rev,
			field: "body_text",
			start: 0,
			end: NEW.length,
		},
		excerpt: NEW,
	};
	const provider = vi.fn(() => "record" as const);
	const job = createLearningShadowMaintenance(store, {
		enabled: true,
		repositoryIdentity: REPO,
		clock: {
			now: Date.now,
			schedule: () => {
				throw new Error("Unexpected scheduling");
			},
		},
		trustedLinks: () => [original],
		trustedApplicability: () => ({ ...GENERAL, tool: "inspect", toolVersion: "2" }),
		provider,
	});
	expect((await job.tick())?.batch.coverage.recorded).toBe(1);
	expect((await job.tick())?.batch.coverage.recorded).toBe(0);
	await job.stop();
	expect(provider.mock.calls).toEqual([[NEW, expect.any(AbortSignal)]]);
	const verifier = { ...authority(), claim: () => ({ incidentKey: null, original }) };
	const replay = replayLearningShadowPack(store, base, REQUEST, verifier);
	expect(replay?.pack_text).toContain(NEW);
	expect(replay?.pack_text).not.toContain(OLD);
	const mismatch = { ...REQUEST, conditions: { ...REQUEST.conditions, toolVersion: "1" } };
	expect(replayLearningShadowPack(store, base, mismatch, verifier)?.item_ids).toEqual([]);
	expect(replayLearningShadowPack(store, base, REQUEST, authority())?.item_ids).toEqual([]);
	expect(base.response.pack_text).toContain(OLD);
});

test.each(["record", "skip", "unavailable"] as const)(
	"an isolated worker result without verified conditions preserves unrelated guidance (%s)",
	async (decision) => {
		const item = memory("Shipping checklist setup", OLD);
		const ordinary = memory("Shipping checklist validation", RATIONALE);
		const base = baseline("Shipping checklist", 10);
		expect(base.response.item_ids).toEqual(expect.arrayContaining([item.id, ordinary.id]));
		const provider = vi.fn(() => decision);
		await runLearningShadowBatch(store, {
			enabled: true,
			repositoryIdentity: REPO,
			provider,
			trustedLinks: (revision) => {
				if (revision.memoryImportKey !== item.import_key) return [];
				return [
					{
						actor: "user",
						kind: "correction",
						eventId: "correction",
						rootInteractionId: "interaction",
						span: { ...revision, field: "body_text", start: 0, end: OLD.length },
						excerpt: OLD,
					},
				];
			},
		});
		expect(provider).toHaveBeenCalledOnce();
		const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
		expect(shadow?.item_ids).toEqual([ordinary.id]);
		expect(shadow?.pack_text).toContain(RATIONALE);
		expect(shadow?.pack_text).not.toContain(OLD);
	},
);

test("a missing condition on a connected successor still makes replay unavailable", () => {
	const { successor, base } = replacement();
	store.db
		.prepare("DELETE FROM learning_claim_applicability WHERE revision_id = ?")
		.run(successor.id);
	expect(replayLearningShadowPack(store, base, REQUEST, authority())).toBeNull();
});

test("a missing condition cannot bypass overlap checks for a sibling excerpt", () => {
	const item = memory("Shipping checklist", `${OLD} ${RATIONALE}`);
	record(item, "complete", item.body_text);
	const sibling = record(item, "partial", OLD);
	store.db
		.prepare("DELETE FROM learning_claim_applicability WHERE revision_id = ?")
		.run(sibling.id);
	expect(replayLearningShadowPack(store, baseline(), REQUEST, authority())).toBeNull();
});

test("ordinary replay preserves section memberships, order, text and token count", () => {
	memory("Shipping checklist first", "First delivery note.");
	memory("Shipping checklist second", "Second delivery note.");
	const base = baseline(undefined, 2);
	const { timeline, observations } = base.trace.assembly.sections;
	expect(timeline).toHaveLength(2);
	expect(observations).toEqual(timeline);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.sections).toEqual(base.trace.assembly.sections);
	expect(shadow?.pack_text).toBe(base.response.pack_text);
	expect(shadow?.pack_tokens).toBe(base.response.metrics.pack_tokens);
});

test("ordinary compressed replay recomputes related IDs and tokens from current authorized members", () => {
	const representative = memory("Shipping checklist workspace alpha", "First delivery note.");
	const related = memory("Shipping checklist workspace beta", "Second delivery note.");
	const rendering = { compressionMode: "ids" } as const;
	const base = buildMemoryPackWithTrace(
		store,
		"Shipping checklist",
		2,
		null,
		undefined,
		undefined,
		rendering,
		AUTOMATIC,
	);
	expect(base.response.items[0]?.compressed_ids).toEqual([related.id]);
	expect(base.trace.assembly.sections.timeline).toEqual([representative.id]);
	const request = { ...REQUEST, rendering };
	const shadow = replayLearningShadowPack(store, base, request, authority());
	expect(new Set(shadow?.item_ids)).toEqual(new Set(base.response.item_ids));
	expect(shadow?.items[0]?.compressed_ids).toEqual([related.id]);
	expect(shadow?.sections).toEqual(base.trace.assembly.sections);
	expect(shadow?.pack_text).toBe(base.response.pack_text);
	expect(shadow?.pack_tokens).toBe(base.response.metrics.pack_tokens);

	store.db.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?").run(related.id);
	store.db
		.prepare("UPDATE memory_items SET body_text = ? WHERE id = ?")
		.run("Current delivery note.", representative.id);
	const withdrawn = replayLearningShadowPack(store, base, request, authority());
	expect(withdrawn?.item_ids).toEqual([representative.id]);
	expect(withdrawn?.items[0]?.compressed_ids).toBeUndefined();
	expect(withdrawn?.pack_text).not.toContain("related:");
	expect(withdrawn?.pack_text).not.toContain(`[${related.id}]`);
	expect(withdrawn?.pack_text).toContain("Current delivery note.");
	expect(withdrawn?.pack_tokens).toBeLessThan(base.response.metrics.pack_tokens);
});

test("an invalidated first timeline row does not move an observation into the timeline", () => {
	for (let i = 1; i <= 4; i++) memory(`Shipping checklist ${i}`, `Delivery note ${i}.`);
	const base = baseline(undefined, 4);
	const { timeline, observations } = base.trace.assembly.sections;
	expect(timeline).toHaveLength(3);
	expect(observations).toHaveLength(1);
	store.db.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?").run(timeline[0]);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.sections).toEqual({ summary: [], timeline: timeline.slice(1), observations });
});

test("replay retains the independent ordering of repeated rows across standard sections", () => {
	const ranked = memory("Shipping checklist", "First delivery note.");
	const recent = memory("Shipping checklist additional notes", "Second delivery note.");
	store.db.prepare("UPDATE memory_items SET created_at = ? WHERE id = ?").run(END, recent.id);
	const base = buildMemoryPackWithTrace(
		store,
		"Shipping checklist",
		2,
		null,
		undefined,
		undefined,
		RENDERING,
	);
	expect(base.trace.assembly.sections.timeline).toEqual([ranked.id, recent.id]);
	expect(base.trace.assembly.sections.observations).toEqual([recent.id, ranked.id]);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.sections).toEqual(base.trace.assembly.sections);
	expect(shadow?.pack_text).toBe(base.response.pack_text);
	expect(shadow?.pack_tokens).toBe(base.response.metrics.pack_tokens);
});

test("whitespace-only checkout facts withhold both alternatives", () => {
	const { base } = replacement();
	const request = { ...REQUEST, conditions: { ...REQUEST.conditions, toolVersion: " \t" } };
	const shadow = replayLearningShadowPack(store, base, request, authority());
	expect(shadow?.pack_text).toContain(RATIONALE);
	expect(shadow?.pack_text).not.toMatch(/Enable checks manually|Checks run by default/);
});

test("an unattested claim cannot withhold an attested claim through an unknown condition", () => {
	const { base, successor } = replacement();
	const verifier = authority();
	const request = { ...REQUEST, conditions: { ...REQUEST.conditions, toolVersion: null } };
	const shadow = replayLearningShadowPack(store, base, request, {
		...verifier,
		claim: (source, id) => (id === successor.id ? null : verifier.claim(source, id)),
	});
	expect(shadow?.pack_text).toContain(OLD);
	expect(shadow?.pack_text).toContain(RATIONALE);
	expect(shadow?.pack_text).not.toContain(NEW);
});

test.each(["unattested", "condition mismatch", "no exact excerpt"] as const)(
	"a %s task match cannot promote an otherwise unrelated verified sibling",
	(reason) => {
		memory("Shipping checklist", "Ordinary baseline instruction.");
		const outside = memory("Outside baseline", `${NEW} ${RATIONALE}`);
		const matched = record(outside, "matched", NEW, {
			applicability: {
				...GENERAL,
				taskKey: "validation",
				tool: "inspect",
				toolVersion: reason === "condition mismatch" ? "1" : "2",
			},
		});
		record(outside, "sibling", RATIONALE, { applicability: { ...GENERAL, taskKey: null } });
		if (reason === "no exact excerpt") originals.delete(matched.id);
		const verifier = authority();
		const shadow = replayLearningShadowPack(store, baseline(), REQUEST, {
			...verifier,
			claim: (source, id) =>
				reason === "unattested" && id === matched.id ? null : verifier.claim(source, id),
		});
		expect(shadow?.pack_text).toContain("Ordinary baseline instruction.");
		expect(shadow?.item_ids).not.toContain(outside.id);
		expect(shadow?.pack_text).not.toContain(RATIONALE);
	},
);

function addContextualBatch() {
	for (let i = 0; i < 128; i++) {
		const excerpt = `Verified candidate number ${i}.`;
		record(memory(`Contextual source ${i}`, excerpt), `candidate-${i}`, excerpt, {
			applicability: { ...GENERAL, taskKey: "validation" },
		});
	}
}

test("unattested contextual matches cannot consume capacity needed by ordinary baseline rows", () => {
	const ordinary = memory("Shipping checklist", "Ordinary baseline instruction.");
	const base = baseline();
	addContextualBatch();
	const shadow = replayLearningShadowPack(store, base, REQUEST, {
		...authority(),
		claim: () => null,
	});
	expect(shadow?.item_ids).toEqual([ordinary.id]);
	expect(shadow?.pack_text).toBe(base.response.pack_text);
});

test("an accepted contextual seed still fails closed if a connected source loses its binding", () => {
	memory("Shipping checklist", "Ordinary baseline instruction.");
	const prior = record(memory("Earlier contextual note", OLD), "prior-context", OLD);
	const accepted = record(memory("Current contextual note", NEW), "current-context", NEW, {
		replaces: prior.id,
		applicability: { ...GENERAL, taskKey: "validation" },
	});
	const base = baseline();
	expect(replayLearningShadowPack(store, base, REQUEST, authority())?.pack_text).toContain(NEW);
	store.db.prepare("DELETE FROM learning_source_refs WHERE revision_id = ?").run(prior.id);
	expect(
		store.db
			.prepare("SELECT 1 FROM learning_claim_relationships WHERE from_revision_id = ?")
			.get(accepted.id),
	).toBeDefined();
	expect(replayLearningShadowPack(store, base, REQUEST, authority())).toBeNull();
});

test("a stale out-of-repository hint cannot consume a slot for 128 authorized contextual memories", () => {
	const stale = memory("Shipping checklist", "Withdrawn context.");
	const base = baseline();
	expect(base.response.item_ids).toEqual([stale.id]);
	const oldSession = session;
	session = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: "contextual-cap-fixture",
		project: "fixture",
	});
	const repoMetadata = (identity: string) =>
		JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: identity });
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run(repoMetadata("other/repo"), oldSession);
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run(repoMetadata(REPO), session);
	addContextualBatch();
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.item_ids).toHaveLength(128);
	expect(shadow?.item_ids).not.toContain(stale.id);
});

test("skips empty contextual discovery but rechecks baseline access", () => {
	const ordinary = memory("Shipping checklist", "Keep the deploy window short.");
	const base = baseline();
	const request = { ...REQUEST, conditions: { taskKey: null }, workingSetPaths: [] };
	const prepare = vi.spyOn(store.db, "prepare");
	const replay = () => replayLearningShadowPack(store, base, request, authority());
	expect(replay()?.item_ids).toEqual([ordinary.id]);
	store.db.prepare("UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = ?").run(ordinary.id);
	const withdrawn = replay();
	expect(withdrawn?.item_ids).toEqual([]);
	expect(withdrawn?.pack_text).not.toContain("Keep the deploy window short.");
	expect(prepare.mock.calls.some(([sql]) => sql.includes("AS file_match"))).toBe(false);
});

test.each(["task", "working set"] as const)(
	"adds a precomputed %s match outside top K without the tool word",
	(match) => {
		const ordinary = memory("Shipping checklist", "Keep the deploy window short.");
		const replacement = memory("Validation default", NEW, {
			file: match === "working set" ? "src/validate.ts" : undefined,
		});
		record(replacement, "new", NEW, {
			applicability: {
				...GENERAL,
				taskKey: match === "task" ? "validation" : null,
				tool: "inspect",
				toolVersion: "2",
			},
		});
		const base = baseline();
		expect(packArtifactMemoryIds(base)).not.toContain(replacement.id);
		const before = JSON.stringify(base);
		const counts = () =>
			store.db
				.prepare(`SELECT
		(SELECT count(*) FROM usage_events) AS usage, (SELECT count(*) FROM learning_source_refs) AS refs`)
				.get();
		const prior = counts();
		const singleInput = {
			...REQUEST,
			conditions: { ...REQUEST.conditions, taskKey: match === "task" ? "validation" : null },
			workingSetPaths: match === "working set" ? REQUEST.workingSetPaths : [],
		};
		expect(replayLearningShadowPack(store, base, singleInput, authority())?.item_ids).toEqual([
			ordinary.id,
			replacement.id,
		]);
		const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
		expect(shadow?.item_ids).toEqual([ordinary.id, replacement.id]);
		expect(shadow?.pack_text).toContain(NEW);
		expect(shadow?.pack_text).toContain("Keep the deploy window short.");
		expect(JSON.stringify(base)).toBe(before);
		expect(counts()).toEqual(prior);
		const noMatch = {
			...REQUEST,
			workingSetPaths: ["src/validation.ts"],
			conditions: { ...REQUEST.conditions, taskKey: "deploy" },
		};
		expect(replayLearningShadowPack(store, base, noMatch, authority())?.item_ids).toEqual([
			ordinary.id,
		]);
	},
);

test("walks incoming replacement edges and preserves other claims on the same memory", () => {
	const { old, newer, successor, base } = replacement();
	const latest = memory("Independent later validation", "Checks are now always on.");
	record(latest, "latest", "Checks are now always on.", {
		replaces: successor.id,
		applicability: { ...GENERAL, tool: "inspect", toolVersion: "2" },
	});
	expect(packArtifactMemoryIds(base)).not.toContain(newer.id);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.item_ids).toEqual([old.id, latest.id]);
	expect(shadow?.pack_text).toContain(RATIONALE);
	expect(shadow?.pack_text).toContain("Checks are now always on.");
	expect(shadow?.pack_text).not.toMatch(
		/Enable checks manually|Checks run by default|Unverified trailing/,
	);
});

test("revalidates outgoing endpoints and their sibling claims even when only the successor was retrieved", () => {
	const { old, newer } = replacement();
	const base = baseline("Validation default");
	expect(base.response.item_ids).toContain(newer.id);
	expect(base.response.item_ids).not.toContain(old.id);
	const verifier = authority();
	const claim = vi.fn(verifier.claim);
	const link = vi.fn(verifier.link);
	expect(
		replayLearningShadowPack(store, base, REQUEST, { ...verifier, claim, link })?.item_ids,
	).toEqual([newer.id]);
	expect(
		claim.mock.calls.filter(([source]) => source.span.memoryImportKey === old.import_key),
	).toHaveLength(2);
	expect(link).toHaveBeenCalledTimes(1);
});

test("changing current checkout facts and disabling an active proof both recompute from the same baseline", () => {
	const { base, newer } = replacement();
	const verifier = authority();
	expect(replayLearningShadowPack(store, base, REQUEST, verifier)?.item_ids).toContain(newer.id);
	const withVersion = (toolVersion: string | null) => ({
		...REQUEST,
		conditions: { ...REQUEST.conditions, toolVersion },
	});
	const v1 = replayLearningShadowPack(store, base, withVersion("1"), verifier);
	expect(v1?.pack_text).toContain(OLD);
	expect(v1?.pack_text).not.toContain(NEW);
	const missing = replayLearningShadowPack(store, base, withVersion(null), verifier);
	expect(missing?.pack_text).toContain(RATIONALE);
	expect(missing?.pack_text).not.toMatch(/Enable checks manually|Checks run by default/);
	const withdrawn = replayLearningShadowPack(store, base, REQUEST, {
		...verifier,
		link: () => null,
	});
	expect(withdrawn?.pack_text).toContain(OLD);
	expect(withdrawn?.item_ids).not.toContain(newer.id);
});

test("stale cached text cannot reenter through ordinary fallback after source revision invalidation", () => {
	const { old, base } = replacement();
	expect(base.response.pack_text).toContain(OLD);
	store.db
		.prepare("UPDATE memory_items SET body_text = ?, rev = rev + 1 WHERE id = ?")
		.run("New unverified body.", old.id);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.item_ids).toEqual([]);
	expect(shadow?.pack_text).not.toMatch(/Enable checks manually|New unverified body/);
});

test("ambiguous current applicability versions make replay unavailable", () => {
	const { successor, base } = replacement();
	recordLearningApplicability(store.db, successor.id, {
		...GENERAL,
		version: 2,
		tool: "inspect",
		toolVersion: "2",
	});
	expect(replayLearningShadowPack(store, base, REQUEST, authority())).toBeNull();
});

test("raw current text is no substitute for an independently verified excerpt", () => {
	const { successor, base, newer } = replacement();
	originals.delete(successor.id);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.item_ids).not.toContain(newer.id);
	expect(shadow?.pack_text).toContain(RATIONALE);
	expect(shadow?.pack_text).not.toMatch(/Enable checks manually|Checks run by default/);
});

test("withdrawal of contributing evidence invalidates replay even when both endpoint memories remain readable", () => {
	const evidence = record(
		memory("Independent attestation", "Separate proof evidence."),
		"evidence",
		"Separate proof evidence.",
	);
	const { newer, base } = replacement({ evidence: evidence.source });
	expect(replayLearningShadowPack(store, base, REQUEST, authority())?.item_ids).toContain(newer.id);
	store.db
		.prepare(
			"UPDATE memory_items SET scope_id = 'withdrawn' WHERE id = (SELECT id FROM memory_items WHERE import_key = ?)",
		)
		.run(evidence.source.span.memoryImportKey);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.item_ids).not.toContain(newer.id);
	expect(shadow?.pack_text).not.toMatch(/Separate proof evidence|Unverified trailing/);
});

test("ordinary baseline hints are reauthorized in the exact repository before reuse", () => {
	const ordinary = memory("Shipping checklist", "Allowed ordinary instruction.");
	const base = baseline();
	expect(replayLearningShadowPack(store, base, REQUEST, authority())?.pack_text).toContain(
		"Allowed ordinary instruction.",
	);
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: "different/shadow-repo" }), session);
	expect(replayLearningShadowPack(store, base, REQUEST, authority())?.item_ids).not.toContain(
		ordinary.id,
	);
});

test("replays a teammate's memory with the same author label as the original pack", () => {
	const { id } = memory("Shipping checklist", "I prefer manual shipping.");
	store.db
		.prepare(`UPDATE memory_items SET visibility = 'shared', actor_id = 'teammate',
			origin_device_id = 'teammate-device' WHERE id = ?`)
		.run(id);
	const base = baseline();
	expect(base.response.pack_text).toContain("[author not confirmed as the current user]");
	const options = { retained: new Set([id]) };
	const shadow = replayConfirmedShadowPack(store, base, REQUEST, authority(), options);
	expect(shadow?.pack_text).toBe(base.response.pack_text);
});

test("replays active Viewer replacements but stops traversing them at expiry", () => {
	const { base, newer } = replacement({ expires: END });
	store.db.exec("UPDATE learning_claim_relationships SET reason_code = 'viewer_replacement'");
	expect(packArtifactMemoryIds(base)).not.toContain(newer.id);
	expect(replayLearningShadowPack(store, base, REQUEST, authority())?.pack_text).toContain(NEW);

	vi.setSystemTime(new Date(END));
	const separable = vi.fn(authority().separable);
	const expired = replayLearningShadowPack(store, base, REQUEST, { ...authority(), separable });
	expect(expired?.pack_text).toContain(OLD);
	expect(expired?.pack_text).not.toContain(NEW);
	expect(separable).not.toHaveBeenCalledWith(expect.objectContaining({ id: newer.id }));
});

test("discards replay if a Viewer replacement expires between context and graph reads", () => {
	const { base } = replacement({ expires: END });
	store.db.exec("UPDATE learning_claim_relationships SET reason_code = 'viewer_replacement'");
	let reads = 0;
	const request = {
		...REQUEST,
		get repositoryIdentity() {
			// Access reads the repository first, then replay captures the time and project.
			if (++reads === 2) vi.setSystemTime(new Date(END));
			return REQUEST.repositoryIdentity;
		},
	};
	expect(replayLearningShadowPack(store, base, request, authority())).toBeNull();
	expect(reads).toBeGreaterThanOrEqual(2);
});

test("still traverses explicit revisions with an expired endpoint", () => {
	const { base, newer } = replacement({ expires: END });
	vi.setSystemTime(new Date(END));
	const separable = vi.fn(authority().separable);
	const shadow = replayLearningShadowPack(store, base, REQUEST, { ...authority(), separable });
	expect(shadow?.pack_text).toContain(OLD);
	expect(separable).toHaveBeenCalledWith(expect.objectContaining({ id: newer.id }));
});

test.each(["applicability", "proof"] as const)(
	"%s expiry stops suppression at the exclusive end, including mid-build",
	(basis) => {
		const { base } = replacement({ expires: basis === "applicability" ? END : undefined });
		const verifier = authority(basis === "proof" ? END : null);
		expect(replayLearningShadowPack(store, base, REQUEST, verifier)?.pack_text).toContain(NEW);
		const crossesExpiry: LearningShadowAuthority = {
			...verifier,
			separable: () => {
				vi.setSystemTime(new Date(END));
				return true;
			},
		};
		expect(replayLearningShadowPack(store, base, REQUEST, crossesExpiry)).toBeNull();
		const expired = replayLearningShadowPack(store, base, REQUEST, verifier);
		expect(expired?.pack_text).toContain(OLD);
		expect(expired?.pack_text).not.toContain(NEW);
	},
);

test("rechecks a duplicate's own scope when the representative does not apply", () => {
	const first = memory("Shipping checklist", `${RATIONALE} Unverified tail.`);
	const second = memory("Other checklist", first.body_text);
	store.db.prepare("UPDATE memory_items SET title = ? WHERE id = ?").run(first.title, second.id);
	const base = buildMemoryPackWithTrace(
		store,
		"Shipping checklist",
		2,
		null,
		undefined,
		undefined,
		RENDERING,
		AUTOMATIC,
	);
	const [representative, duplicate] =
		base.response.items[0]?.id === first.id ? [first, second] : [second, first];
	expect(base.response.item_ids).toEqual([representative.id]);
	expect(base.response.items[0]?.duplicate_ids).toEqual([duplicate.id]);
	record(representative, "restricted", RATIONALE, {
		applicability: { ...GENERAL, branch: "other" },
	});
	record(duplicate, "general", RATIONALE);
	const shadow = replayLearningShadowPack(store, base, REQUEST, authority());
	expect(shadow?.sections.timeline).toEqual([duplicate.id]);
	expect(shadow?.pack_text).toContain(RATIONALE);
	expect(shadow?.pack_text).not.toContain("Unverified tail.");
});

test("projects verified excerpts from tracked members hidden by baseline compression", () => {
	const representative = memory("Shipping checklist workspace alpha", "First delivery note.");
	const related = memory("Shipping checklist workspace beta", `${RATIONALE} Unverified tail.`);
	record(related, "related", RATIONALE);
	const rendering = { compressionMode: "ids" } as const;
	const base = buildMemoryPackWithTrace(
		store,
		"Shipping checklist",
		2,
		null,
		undefined,
		undefined,
		rendering,
		AUTOMATIC,
	);
	expect(base.response.items[0]?.compressed_ids).toEqual([related.id]);
	expect(base.trace.assembly.sections.timeline).toEqual([representative.id]);
	const shadow = replayLearningShadowPack(store, base, { ...REQUEST, rendering }, authority());
	expect(shadow?.sections.timeline).toEqual([representative.id, related.id]);
	expect(shadow?.pack_text).toContain(RATIONALE);
	expect(shadow?.pack_text).not.toContain("Unverified tail.");
});

test("an identity change during the guarded build refuses the result", () => {
	const { base } = replacement();
	const current = vi.spyOn(store, "hasCurrentIdentity");
	const verifier = {
		...authority(),
		separable: () => {
			current.mockReturnValue(false);
			return true;
		},
	};
	expect(() => replayLearningShadowPack(store, base, REQUEST, verifier)).toThrow();
});

test("an oversized graph fails closed before calling the independent verifier", () => {
	const { old, base } = replacement();
	store.db
		.prepare(`
		WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<129)
		INSERT INTO learning_claim_revisions(revision_id,claim_key,claim_rev,memory_import_key,memory_rev,field,span_start,span_end,origin)
		SELECT 'extra-'||n, 'extra-'||n, 1, ?, 1, 'body_text', 0, 1, 'unknown' FROM ids
	`)
		.run(old.import_key);
	const verify = vi.fn(authority().claim);
	expect(
		replayLearningShadowPack(store, base, REQUEST, { ...authority(), claim: verify }),
	).toBeNull();
	expect(verify).not.toHaveBeenCalled();
});
