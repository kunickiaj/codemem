import { describe, expect, it } from "vitest";
import type { LearningApplicability, LearningClaimRelationship } from "./learning-claim-store.js";
import {
	type LearningResolverClaim,
	type LearningResolverInput,
	resolveLearningClaims,
	type VerifiedLearningLink,
} from "./learning-resolver.js";

const PROJECT = "fixture-project";
const START = "2026-01-01T00:00:00.000Z";
const NOW = "2026-02-01T00:00:00.000Z";
const END = "2026-03-01T00:00:00.000Z";
const CONTEXT = { projectKey: PROJECT, at: NOW, branch: "main", tool: "runner", toolVersion: "2" };

function claim(
	revisionId: string,
	condition: Partial<LearningApplicability> = {},
	incidentKey: string | null = null,
): LearningResolverClaim {
	return {
		revisionId,
		projectKey: PROJECT,
		evidenceIds: [`evidence-${revisionId}`],
		incidentKey,
		applicability: {
			version: 1,
			taskKey: null,
			projectKey: null,
			branch: null,
			tool: null,
			toolVersion: null,
			environment: null,
			validFrom: START,
			validUntil: null,
			...condition,
		},
	};
}

function link(
	fromRevisionId: string,
	toRevisionId: string,
	kind: LearningClaimRelationship["kind"] = "supersedes",
): LearningClaimRelationship {
	return {
		fromRevisionId,
		toRevisionId,
		kind,
		evidenceId: `evidence-${fromRevisionId}`,
		reasonCode: "explicit_revision",
	};
}

function proof(
	relationship: LearningClaimRelationship,
	basis: VerifiedLearningLink["basis"] = "explicit_revision",
): VerifiedLearningLink {
	const { fromRevisionId, toRevisionId, kind, evidenceId } = relationship;
	if (kind !== "supersedes" && kind !== "resolves") throw new Error("Fixture must be suppressive");
	return {
		fromRevisionId,
		toRevisionId,
		kind,
		evidenceId,
		fromApplicabilityVersion: 1,
		toApplicabilityVersion: 1,
		proofId: `proof-${fromRevisionId}-${toRevisionId}`,
		basis,
	};
}

function summary(
	claims: LearningResolverInput["claims"],
	relationships: LearningResolverInput["relationships"],
	verifiedLinks: LearningResolverInput["verifiedLinks"],
	context: LearningResolverInput["context"] = CONTEXT,
) {
	return resolveLearningClaims({ claims, relationships, verifiedLinks, context }).map(
		({ action, reason, relationship }) => [relationship.toRevisionId, action, reason],
	);
}

describe("resolveLearningClaims graph decisions", () => {
	it("records the exact evidence, verified link and intersecting applicability for a replacement", () => {
		const relationship = Object.freeze(link("new", "old"));
		const verified = Object.freeze(proof(relationship));
		const claims = Object.freeze([
			Object.freeze(claim("new", { branch: "main", validFrom: NOW })),
			Object.freeze(claim("old", { tool: "runner", validUntil: END })),
		]);
		expect(
			resolveLearningClaims({
				claims,
				relationships: Object.freeze([relationship]),
				verifiedLinks: Object.freeze([verified]),
				context: Object.freeze(CONTEXT),
			}),
		).toEqual([
			{
				action: "suppress",
				reason: "verified_replacement",
				relationship,
				scope: {
					taskKey: null,
					projectKey: PROJECT,
					branch: "main",
					tool: "runner",
					toolVersion: null,
					environment: null,
					validFrom: NOW,
					validUntil: END,
				},
				proof: verified,
			},
		]);
	});

	it("suppresses linked claims in a chain and leaves unrelated claims alone", () => {
		const claims = ["old", "middle", "new", "rationale"].map((id) => claim(id));
		const links = [link("middle", "old"), link("new", "middle")];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([
			["old", "suppress", "verified_replacement"],
			["middle", "suppress", "verified_replacement"],
		]);
	});

	it("keeps all members of a cycle and any claim leading to it available", () => {
		const claims = ["old", "a", "b", "c", "self"].map((id) => claim(id));
		const links = [
			link("a", "old"),
			link("b", "a"),
			link("c", "b"),
			link("a", "c"),
			link("self", "self"),
		];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([
			["old", "review", "unresolved_successor"],
			["a", "review", "cycle"],
			["b", "review", "cycle"],
			["c", "review", "cycle"],
			["self", "review", "cycle"],
		]);
	});

	it("does not select either competing successor or suppress a claim that depends on the choice", () => {
		const claims = [claim("old"), claim("middle"), claim("a"), claim("b", { validFrom: NOW })];
		const links = [link("middle", "old"), link("a", "middle"), link("b", "middle")];
		const proofs = links.map((item) => proof(item, "confirmation"));
		expect(summary(claims, links, proofs)).toEqual([
			["old", "review", "unresolved_successor"],
			["middle", "review", "competing_successors"],
			["middle", "review", "competing_successors"],
		]);
		expect(summary(claims.toReversed(), links.toReversed(), proofs.toReversed())).toEqual(
			summary(claims, links, proofs).toReversed(),
		);
	});
});

describe("resolveLearningClaims scope decisions", () => {
	it("limits partial supersession to the exact branch, tool version and validity window", () => {
		const claims = [
			claim("old"),
			claim("new", { branch: "main", tool: "runner", toolVersion: "2", validUntil: END }),
		];
		const replacement = link("new", "old");
		const args = [claims, [replacement], [proof(replacement)]] as const;
		expect(summary(...args)).toEqual([["old", "suppress", "verified_replacement"]]);
		expect(summary(...args, { ...CONTEXT, branch: "maintenance" })).toEqual([]);
		expect(summary(...args, { ...CONTEXT, tool: "other" })).toEqual([]);
		expect(summary(...args, { ...CONTEXT, toolVersion: "2.0" })).toEqual([]);
		expect(summary(...args, { ...CONTEXT, at: END })).toEqual([]);
	});

	it.each(["branch", "tool", "toolVersion"] as const)(
		"reviews a replacement when %s is unknown",
		(key) => {
			const claims = [
				claim("old"),
				claim("new", { branch: "main", tool: "runner", toolVersion: "2" }),
			];
			const replacement = link("new", "old");
			const { [key]: _unknown, ...context } = CONTEXT;
			expect(summary(claims, [replacement], [proof(replacement)], context)).toEqual([
				["old", "review", "unknown_context"],
			]);
		},
	);

	it("does not match historical conditions that disagree even when checkout facts match one side", () => {
		const claims = [claim("old", { toolVersion: "1" }), claim("new", { toolVersion: "2" })];
		const replacement = link("new", "old");
		expect(summary(claims, [replacement], [proof(replacement)])).toEqual([]);
	});

	it("uses a verified narrow exception only where all of its facts match", () => {
		const claims = [claim("old"), claim("default"), claim("exception", { branch: "maintenance" })];
		const links = [link("default", "old"), link("exception", "old")];
		const args = [claims, links, links.map((item) => proof(item))] as const;
		expect(summary(...args, { ...CONTEXT, branch: "maintenance" })).toEqual([
			["old", "keep", "scoped_exception"],
			["old", "suppress", "verified_replacement"],
		]);
		expect(summary(...args)).toEqual([["old", "suppress", "verified_replacement"]]);
		expect(summary(...args, { ...CONTEXT, branch: null })).toEqual([
			["old", "review", "unknown_context"],
			["old", "review", "unknown_context"],
		]);
	});

	it("reviews incomparable exceptions instead of counting how many conditions each one has", () => {
		const claims = [
			claim("old"),
			claim("a", { branch: "main", tool: "runner" }),
			claim("b", { toolVersion: "2" }),
		];
		const links = [link("a", "old"), link("b", "old")];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([
			["old", "review", "competing_successors"],
			["old", "review", "competing_successors"],
		]);
	});
});

describe("resolveLearningClaims review regressions", () => {
	it.each([
		["other", "new"],
		["new", "other"],
	])("reviews a replacement when %s contradicts %s at the end of its chain", (from, to) => {
		const claims = [claim("old"), claim("new"), claim("other")];
		const replacement = link("new", "old");
		const contradiction = link(from, to, "contradicts");
		expect(summary(claims, [replacement, contradiction], [proof(replacement)])).toEqual([
			["old", "review", "unresolved_successor"],
			[to, "review", "contradiction"],
		]);
	});

	it("reviews a verified cycle even when one member has a narrower successor", () => {
		const claims = [claim("a"), claim("b"), claim("c", { branch: "main" })];
		const links = [link("b", "a"), link("a", "b"), link("c", "a")];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([
			["a", "review", "cycle"],
			["b", "review", "cycle"],
			["a", "review", "cycle"],
		]);
	});

	it("reviews branch and time exceptions when neither contains the other's full scope", () => {
		const claims = [
			claim("old"),
			claim("main-only", { branch: "main" }),
			claim("february", { validFrom: NOW, validUntil: END }),
		];
		const links = [link("main-only", "old"), link("february", "old")];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([
			["old", "review", "competing_successors"],
			["old", "review", "competing_successors"],
		]);
	});

	it("picks a branch exception whose interval is contained in the general interval", () => {
		const dates = { validFrom: NOW, validUntil: END };
		const claims = [
			claim("old"),
			claim("general", dates),
			claim("main-only", { branch: "main", ...dates }),
		];
		const links = [link("main-only", "old"), link("general", "old")];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([
			["old", "suppress", "verified_replacement"],
			["old", "keep", "scoped_exception"],
		]);
	});
});

describe("resolveLearningClaims authority decisions", () => {
	it("recomputes suppression when confirmation is withdrawn or a condition revision changes", () => {
		const claims = [claim("old"), claim("new")];
		const replacement = link("new", "old");
		const verified = proof(replacement, "confirmation");
		expect(summary(claims, [replacement], [verified])).toEqual([
			["old", "suppress", "verified_replacement"],
		]);
		expect(summary(claims, [replacement], [])).toEqual([["old", "review", "unverified_link"]]);
		expect(
			summary([claim("old", { version: 2 }), claim("new")], [replacement], [verified]),
		).toEqual([["old", "review", "unverified_link"]]);
	});

	it("never treats a reason code, repeated model judgment, or proof for another link as authority", () => {
		const relationship = link("new", "old");
		const links = [
			relationship,
			{ ...relationship, evidenceId: "repeat", reasonCode: "model_judgment" },
		];
		const claims = [claim("old"), { ...claim("new"), evidenceIds: ["evidence-new", "repeat"] }];
		const proofs = [
			{ ...proof(relationship), fromRevisionId: "old", toRevisionId: "new" },
			{ ...proof(relationship), kind: "resolves" },
			{ ...proof(relationship), evidenceId: "unrelated-evidence" },
		] as const;
		expect(summary(claims, links, proofs)).toEqual([
			["old", "review", "unverified_link"],
			["old", "review", "unverified_link"],
		]);
	});

	it("keeps corroboration and qualification and reviews overlapping contradiction", () => {
		const claims = ["old", "new", "other"].map((id) => claim(id));
		const replacement = link("new", "old");
		const links = [
			link("other", "old", "reinforces"),
			link("other", "old", "qualifies"),
			link("other", "old", "contradicts"),
			replacement,
		];
		expect(summary(claims, links, [proof(replacement)])).toEqual([
			["old", "keep", "corroboration"],
			["old", "keep", "qualification"],
			["old", "review", "contradiction"],
			["old", "review", "contradiction"],
		]);
	});

	it("resolves the exact incident without suppressing a failure mode or another incident", () => {
		const claims = [
			claim("incident", {}, "run-one"),
			claim("fix", {}, "run-one"),
			claim("cause"),
			claim("other", {}, "run-two"),
		];
		const links = ["incident", "cause", "other"].map((id) => link("fix", id, "resolves"));
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item, "state_transition")),
			),
		).toEqual([
			["incident", "suppress", "verified_resolution"],
			["cause", "review", "different_subject"],
			["other", "review", "different_subject"],
		]);
	});

	it("emits no decision for absent evidence, absent revisions, or another project", () => {
		const claims = [
			claim("old"),
			claim("new"),
			{ ...claim("outside"), projectKey: "other-project" },
		];
		const links = [
			{ ...link("new", "old"), evidenceId: "evidence-old" },
			link("new", "missing"),
			link("outside", "old"),
		];
		expect(
			summary(
				claims,
				links,
				links.map((item) => proof(item)),
			),
		).toEqual([]);
	});
});
