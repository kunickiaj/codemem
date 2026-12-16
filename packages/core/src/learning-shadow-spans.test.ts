import { expect, test } from "vitest";
import type { LearningApplicability, LearningClaimRelationship } from "./learning-claim-store.js";
import {
	type LearningResolverContext,
	resolveLearningClaims,
	type VerifiedLearningLink,
} from "./learning-resolver.js";
import {
	type LearningShadowInput,
	type LearningShadowSource,
	projectLearningShadowSpans,
} from "./learning-shadow-spans.js";
import type { LearningEventLink, LearningSpan } from "./learning-signals.js";

const context: LearningResolverContext = {
	projectKey: "demo",
	at: "2026-01-02T00:00:00.000Z",
	toolVersion: "2",
};
const general: LearningApplicability = {
	version: 1,
	projectKey: null,
	taskKey: null,
	branch: null,
	tool: null,
	toolVersion: null,
	environment: null,
	validFrom: "2026-01-01T00:00:00.000Z",
	validUntil: null,
};

type Claim = LearningShadowSource["claims"][number];
function claim(
	memoryImportKey: string,
	revisionId: string,
	excerpt: string,
	options: {
		start?: number;
		field?: LearningSpan["field"];
		applicability?: LearningApplicability;
	} = {},
): Claim {
	const { start = 0, field = "narrative", applicability = general } = options;
	const span = { memoryImportKey, memoryRev: 1, field, start, end: start + excerpt.length };
	const eventId = `event-${revisionId}`;
	const original: LearningEventLink = {
		eventId,
		rootInteractionId: eventId,
		span,
		excerpt,
		actor: "user",
		kind: "correction",
	};
	return {
		revisionId,
		projectKey: context.projectKey,
		applicability,
		original,
		source: { span, eventId, rootInteractionId: eventId, origin: "correction", sessionKey: null },
	};
}

function memory(
	import_key: string,
	narrative: string,
	claims: readonly Claim[],
): LearningShadowSource {
	return {
		observation: {
			import_key,
			narrative,
			rev: 1,
			active: 1,
			deleted_at: null,
			title: "Unverified title",
			body_text: "Unverified body",
		},
		role: "candidate",
		separation: "separable",
		claims,
	};
}

function replacementScenario(request = context, kind: "supersedes" | "reinforces" = "supersedes") {
	const obsolete = "Enable checks manually.";
	const rationale = "Checks run outside prompt generation.";
	const old = claim("mixed", "old", obsolete);
	const independent = claim("mixed", "rationale", rationale, { start: obsolete.length + 1 });
	const latest = claim("new", "new", "Checks run by default.", {
		applicability: { ...general, toolVersion: "2" },
	});
	const mixed = memory("mixed", `${obsolete} ${rationale} Unverified suffix.`, [old, independent]);
	const newer = memory("new", "Checks run by default.", [latest]);
	const relationship: LearningClaimRelationship = {
		fromRevisionId: "new",
		toRevisionId: "old",
		kind,
		evidenceId: "evidence",
		reasonCode: "explicit_revision",
	};
	const proof: VerifiedLearningLink = {
		fromRevisionId: "new",
		toRevisionId: "old",
		kind: "supersedes",
		evidenceId: "evidence",
		proofId: "proof",
		fromApplicabilityVersion: 1,
		toApplicabilityVersion: 1,
		basis: "explicit_revision",
	};
	const decisions = resolveLearningClaims({
		claims: [old, independent, latest].map(({ revisionId, projectKey, applicability }) => ({
			revisionId,
			projectKey,
			applicability,
			evidenceIds: ["evidence"],
			incidentKey: null,
		})),
		context: request,
		relationships: [relationship],
		verifiedLinks: kind === "supersedes" ? [proof] : [],
	});
	const input: LearningShadowInput = { sources: [mixed, newer], context: request, decisions };
	return { input, mixed, newer, latest, independent, rationale };
}

test("projects the applicable replacement and unrelated exact span without copying source metadata", () => {
	const { input, latest, independent, rationale } = replacementScenario();
	expect(projectLearningShadowSpans(input)).toStrictEqual([
		{ revisionId: "rationale", span: independent.source.span, text: rationale },
		{ revisionId: "new", span: latest.source.span, text: "Checks run by default." },
	]);
});

test("keeps old advice when the checkout is known to be outside the replacement's conditions", () => {
	const { input } = replacementScenario({ ...context, toolVersion: "1" });
	expect(projectLearningShadowSpans(input).map(({ revisionId }) => revisionId)).toEqual([
		"old",
		"rationale",
	]);
});

test("unknown reinforcement scope leaves independently applicable advice visible", () => {
	const { input } = replacementScenario({ ...context, toolVersion: null }, "reinforces");
	expect(input.decisions[0]?.reason).toBe("unknown_context");
	expect(projectLearningShadowSpans(input).map(({ revisionId }) => revisionId)).toEqual([
		"old",
		"rationale",
	]);
});

test.each(["both candidates", "replacement outside retrieval", "older advice outside retrieval"])(
	"omits both alternatives when version is missing (%s)",
	(selection) => {
		const { input, mixed, newer } = replacementScenario({ ...context, toolVersion: null });
		let sources = input.sources;
		if (selection === "replacement outside retrieval") sources = [mixed];
		if (selection === "older advice outside retrieval")
			sources = [{ ...mixed, role: "evidence-only" }, newer];
		expect(
			projectLearningShadowSpans({ ...input, sources }).map(({ revisionId }) => revisionId),
		).toEqual(selection === "older advice outside retrieval" ? [] : ["rationale"]);
	},
);

function replacementChain(edges: [string, string, "contradicts"?][]) {
	const request = { ...context, toolVersion: null };
	const { mixed, newer } = replacementScenario(request);
	const middle = memory("middle", "Use setup.", [claim("middle", "middle", "Use setup.")]);
	const sources = [mixed, middle, newer];
	for (const id of ["a", "b"]) {
		if (edges.some(([from]) => from === id)) sources.push(memory(id, id, [claim(id, id, id)]));
	}
	const relationships: LearningClaimRelationship[] = edges.map(
		([fromRevisionId, toRevisionId, kind]) => ({
			fromRevisionId,
			toRevisionId,
			kind: kind ?? "supersedes",
			evidenceId: `proof-${fromRevisionId}-${toRevisionId}`,
			reasonCode: "explicit_revision",
		}),
	);
	const decisions = resolveLearningClaims({
		context: request,
		claims: sources.flatMap((source) =>
			source.claims.map((item) => ({
				...item,
				evidenceIds: relationships
					.filter((link) => link.fromRevisionId === item.revisionId)
					.map((link) => link.evidenceId),
				incidentKey: null,
			})),
		),
		relationships,
		verifiedLinks: relationships
			.filter((link) => link.kind === "supersedes")
			.map((link) => ({
				...link,
				proofId: link.evidenceId,
				basis: "explicit_revision",
				fromApplicabilityVersion: 1,
				toApplicabilityVersion: 1,
			})),
	});
	return { sources, request, decisions };
}

test.each([
	["middle", "new"],
	["new", "middle"],
])("unknown contradiction %s to %s withholds predecessors of both endpoints", (from, to) => {
	const { sources, request, decisions } = replacementChain([
		["middle", "old"],
		[from, to, "contradicts"],
	]);
	expect(decisions.map((d) => d.reason)).toEqual(["unresolved_successor", "unknown_context"]);
	const spans = projectLearningShadowSpans({ sources, context: request, decisions });
	expect(spans.map((span) => span.revisionId)).toEqual(["rationale"]);
});

test("missing version withholds earlier replacements in either decision order", () => {
	const { sources, request, decisions } = replacementChain([
		["middle", "old"],
		["new", "middle"],
	]);
	expect(decisions.map((d) => d.reason)).toEqual(["unresolved_successor", "unknown_context"]);
	for (const order of [decisions, [...decisions].reverse()]) {
		const spans = projectLearningShadowSpans({ sources, context: request, decisions: order });
		expect(spans.map((span) => span.revisionId)).toEqual(["rationale"]);
	}
});

test("an unknown condition on a separate target does not propagate through competing successors", () => {
	const { sources, request, decisions } = replacementChain([
		["middle", "old"],
		["a", "middle"],
		["b", "middle"],
		["middle", "new"],
	]);
	expect(decisions.map((d) => d.reason)).toEqual([
		"unresolved_successor",
		"competing_successors",
		"competing_successors",
		"unknown_context",
	]);
	const spans = projectLearningShadowSpans({ sources, context: request, decisions });
	expect(spans.map((span) => span.revisionId)).toEqual(["old", "rationale", "a", "b"]);
});

test("an evidence-only replacement can support exclusion without adding text", () => {
	const { input, mixed, newer } = replacementScenario();
	const sources = [mixed, { ...newer, role: "evidence-only" }] as const;
	expect(
		projectLearningShadowSpans({ ...input, sources }).map(({ revisionId }) => revisionId),
	).toEqual(["rationale"]);
});

test.each(["inseparable", "overlapping"] as const)(
	"valid suppression survives an %s replacement that cannot render",
	(reason) => {
		const { input, mixed, newer, latest } = replacementScenario();
		const replacement: LearningShadowSource =
			reason === "inseparable"
				? { ...newer, separation: "inseparable" }
				: { ...newer, claims: [latest, claim("new", "overlap", "run by default.", { start: 7 })] };
		expect(
			projectLearningShadowSpans({ ...input, sources: [mixed, replacement] }).map(
				({ revisionId }) => revisionId,
			),
		).toEqual(["rationale"]);
	},
);

test("honors an independently verified replacement without a renderable original", () => {
	const { input, mixed, newer, latest } = replacementScenario();
	const replacement = { ...newer, claims: [{ ...latest, original: null }] };
	const spans = projectLearningShadowSpans({ ...input, sources: [mixed, replacement] });
	expect(spans.map(({ revisionId }) => revisionId)).toEqual(["rationale"]);
});

test("does not apply a decision across applicability versions", () => {
	const { input, mixed, newer, latest } = replacementScenario();
	const claims = [{ ...latest, applicability: { ...latest.applicability, version: 2 } }];
	expect(
		projectLearningShadowSpans({ ...input, sources: [mixed, { ...newer, claims }] }).map(
			({ revisionId }) => revisionId,
		),
	).toEqual(["old", "rationale", "new"]);
});

test.each(["stale", "duplicate", "mismatched"] as const)(
	"does not apply suppression using a %s replacement revision",
	(kind) => {
		const { input, mixed, newer, latest } = replacementScenario();
		let sources: readonly LearningShadowSource[] = [mixed, newer, newer];
		if (kind === "stale")
			sources = [mixed, { ...newer, observation: { ...newer.observation, rev: 2 } }];
		if (kind === "mismatched")
			sources = [mixed, memory("other", "Checks run by default.", [latest])];
		expect(
			projectLearningShadowSpans({ ...input, sources }).map(({ revisionId }) => revisionId),
		).toEqual(["old", "rationale"]);
	},
);

test("rejects overlapping claims even when one never had direct evidence", () => {
	const text = "Unclear. Keep this.";
	const first = claim("mixed", "first", "Unclear.");
	const overlapping = { ...claim("mixed", "overlap", "clear.", { start: 2 }), original: null };
	const independent = claim("mixed", "tail", "Keep this.", { start: 9 });
	const sources = [memory("mixed", text, [first, overlapping, independent])];
	expect(projectLearningShadowSpans({ sources, context, decisions: [] })).toStrictEqual([
		{ revisionId: "tail", span: independent.source.span, text: "Keep this." },
	]);
});

test.each([
	{ name: "stale revision", observation: { rev: 2 } },
	{ name: "changed text", observation: { narrative: "Altered." } },
	{ name: "deleted item", observation: { deleted_at: context.at } },
	{ name: "inactive item", observation: { active: 0 } },
])("omits an excerpt from a $name", ({ observation }) => {
	const verified = memory("m", "Verified.", [claim("m", "c", "Verified.")]);
	const sources = [{ ...verified, observation: { ...verified.observation, ...observation } }];
	expect(projectLearningShadowSpans({ sources, context, decisions: [] })).toEqual([]);
});

test.each(["missing excerpt", "indirect original", "unknown provenance", "inference"] as const)(
	"rejects %s even if the current text matches",
	(kind) => {
		const direct = claim("m", "c", "Verified.");
		const original = direct.original;
		if (!original) throw new Error("Missing fixture excerpt");
		let entry: Claim;
		switch (kind) {
			case "missing excerpt":
				entry = { ...direct, original: null };
				break;
			case "indirect original":
				entry = { ...direct, original: { ...original, actor: "indirect", kind: "quote" } };
				break;
			case "unknown provenance":
				entry = { ...direct, source: { ...direct.source, origin: "unknown" } };
				break;
			case "inference":
				entry = {
					...direct,
					original: { ...original, actor: "agent", kind: "agent_inference" },
					source: { ...direct.source, origin: "agent_inference" },
				};
		}
		const sources = [memory("m", "Verified.", [entry])];
		expect(projectLearningShadowSpans({ sources, context, decisions: [] })).toEqual([]);
	},
);

test("omits inseparable items even when some excerpts verify", () => {
	const source = memory("m", "Verified.", [claim("m", "c", "Verified.")]);
	const sources = [{ ...source, separation: "inseparable" }] as const;
	expect(projectLearningShadowSpans({ sources, context, decisions: [] })).toEqual([]);
});
