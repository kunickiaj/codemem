import { isDeepStrictEqual } from "node:util";
import { beginLearningAccess, type LearningSourceRevision } from "./learning-access.js";
import type { LearningApplicability, LearningClaimRelationship } from "./learning-claim-store.js";
import {
	type LearningResolverClaim,
	type LearningResolverContext,
	resolveLearningClaims,
	type VerifiedLearningLink,
} from "./learning-resolver.js";
import {
	canonicalLearningTime,
	exactShadowAct,
	type LearningShadowOptions,
	shadowRevisionKey,
} from "./learning-shadow-worker.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Member = LearningSourceRevision & { applicabilityVersion: number; incidentKey: string | null };
type Relation = {
	from: LearningSourceRevision;
	to: LearningSourceRevision;
	kind: LearningClaimRelationship["kind"];
	evidenceEventId: string;
	validFrom: string;
	validUntil: string;
	proof?: Pick<
		VerifiedLearningLink,
		"basis" | "proofId" | "fromApplicabilityVersion" | "toApplicabilityVersion"
	>;
};

/** The host supplies one complete comparison group for a decision in the named project. */
export interface LearningComparisonGroup {
	decisionKey: string;
	context: Omit<LearningResolverContext, "at">;
	members: readonly Member[];
	relations: readonly Relation[];
}

type Access = ReturnType<typeof beginLearningAccess>;
type Selected = ReturnType<Access["select"]>[number];
type ActLinks = ReturnType<NonNullable<LearningShadowOptions["trustedLinks"]>>;
type MemberInput = { links: ActLinks; scope?: LearningApplicability };
type ComparisonOptions = Pick<
	LearningShadowOptions,
	"repositoryIdentity" | "trustedLinks" | "trustedApplicability" | "signal"
>;
type Current = { claim: LearningResolverClaim; source: Selected };

function currentMember(
	access: Access,
	member: Member,
	input: MemberInput,
	context: LearningResolverContext,
): Current | undefined {
	const [source, other] = access.selectAt(shadowRevisionKey(member), context.at);
	if (!source || other) return;
	const applicability = source.applicability.find(
		({ version }) => version === member.applicabilityVersion,
	);
	if (
		!applicability ||
		applicability.projectKey !== context.projectKey ||
		!isDeepStrictEqual(applicability, input.scope)
	)
		return;
	const read = access.readObservation(member);
	if (!read) return;
	const trusted = exactShadowAct(read.observation, input.links);
	if (!trusted) return;
	const { sessionKey: _, ...recorded } = source.source;
	if (!isDeepStrictEqual(trusted.signal, recorded)) return;
	return {
		source,
		claim: {
			revisionId: source.revisionId,
			projectKey: context.projectKey,
			incidentKey: member.incidentKey,
			applicability,
			evidenceIds: source.evidence.map(({ evidenceId }) => evidenceId),
		},
	};
}

function relationship(relation: Relation, current: Map<string, Current>) {
	const { kind } = relation;
	const from = current.get(shadowRevisionKey(relation.from));
	const to = current.get(shadowRevisionKey(relation.to));
	if (!from || !to || from === to) return;
	const evidence = from.source.evidence.find(
		({ source, stance }) =>
			stance === "supports" &&
			source.eventId === relation.evidenceEventId &&
			isDeepStrictEqual(source, from.source.source),
	);
	if (!evidence) return;
	const edge: LearningClaimRelationship = {
		fromRevisionId: from.claim.revisionId,
		toRevisionId: to.claim.revisionId,
		evidenceId: evidence.evidenceId,
		kind,
		reasonCode: "trusted_comparison",
	};
	const identity = {
		fromApplicabilityVersion: from.claim.applicability.version,
		toApplicabilityVersion: to.claim.applicability.version,
	};
	return { edge, identity };
}

function matchedProof(
	match: NonNullable<ReturnType<typeof relationship>>,
	relation: Relation,
): VerifiedLearningLink | undefined {
	const { edge, identity } = match;
	const { proof, kind } = relation;
	if (!proof || (kind !== "resolves" && kind !== "supersedes")) return;
	const { basis, proofId, fromApplicabilityVersion, toApplicabilityVersion } = proof;
	if (
		typeof proofId === "string" &&
		proofId.trim() &&
		fromApplicabilityVersion === identity.fromApplicabilityVersion &&
		toApplicabilityVersion === identity.toApplicabilityVersion &&
		["explicit_revision", "state_transition", "confirmation"].includes(basis)
	)
		return { ...edge, kind, basis, proofId, fromApplicabilityVersion, toApplicabilityVersion };
}

function currentMembers(
	access: Access,
	members: readonly Member[],
	context: LearningResolverContext,
	inputs: readonly MemberInput[],
) {
	const current = new Map<string, Current>();
	for (const [index, member] of members.entries()) {
		const input = inputs[index];
		if (!input) continue;
		const found = currentMember(access, member, input, context);
		if (found) current.set(shadowRevisionKey(member), found);
	}
	return current;
}

function compareGroup(
	access: Access,
	group: LearningComparisonGroup,
	context: LearningResolverContext,
	inputs: readonly MemberInput[],
) {
	const current = currentMembers(access, group.members, context, inputs);
	const relationships: LearningClaimRelationship[] = [];
	const verifiedLinks: VerifiedLearningLink[] = [];
	const seen = new Set<string>();
	for (const relation of group.relations) {
		const { validFrom, validUntil } = relation;
		if (
			!canonicalLearningTime(validFrom) ||
			!canonicalLearningTime(validUntil) ||
			validUntil <= validFrom
		)
			return [];
		if (context.at < validFrom || context.at >= validUntil) continue;
		const match = relationship(relation, current);
		// An unverified endpoint could hide a competing successor or an active contradiction.
		if (!match) return [];
		const { edge } = match;
		const key = JSON.stringify([edge.fromRevisionId, edge.toRevisionId, edge.kind]);
		if (seen.has(key)) return [];
		seen.add(key);
		relationships.push(edge);
		const proof = matchedProof(match, relation);
		if (proof) verifiedLinks.push(proof);
	}
	const claims = [...current.values()].map(({ claim }) => claim);
	return resolveLearningClaims({ claims, relationships, verifiedLinks, context });
}

function memberInput(
	options: ComparisonOptions,
	{ memoryImportKey, memoryRev }: Member,
): MemberInput {
	const supplied = options.trustedLinks?.({ memoryImportKey, memoryRev }) ?? [];
	if (supplied.length > 32) return { links: [] };
	const links = structuredClone(
		supplied.filter(({ span }) => span.memoryImportKey === memoryImportKey),
	);
	const link = links.find(({ span }) => span.memoryRev === memoryRev);
	if (!link) return { links };
	const { span, eventId, rootInteractionId } = link;
	const scope = options.trustedApplicability?.({ span: { ...span }, eventId, rootInteractionId });
	return { links, scope: scope && { ...scope } };
}

function snapshotGroup(group: LearningComparisonGroup) {
	const relations = group.relations.map(
		({ from, to, kind, evidenceEventId, validFrom, validUntil, proof }) => {
			const authority = proof && {
				basis: proof.basis,
				proofId: proof.proofId,
				fromApplicabilityVersion: proof.fromApplicabilityVersion,
				toApplicabilityVersion: proof.toApplicabilityVersion,
			};
			return { from, to, kind, evidenceEventId, validFrom, validUntil, proof: authority };
		},
	);
	return structuredClone({ ...group, relations });
}

/** Gather inputs before locking. Invoke the returned advisory read in the report transaction. */
export function prepareLearningShadowComparison(
	store: PackDeliveryStore,
	options: ComparisonOptions,
	group: LearningComparisonGroup,
) {
	if (!group.decisionKey.trim() || group.context.projectKey !== options.repositoryIdentity) return;
	if (
		group.members.length > 16 ||
		group.relations.length > 32 ||
		new Set(group.members.map(shadowRevisionKey)).size !== group.members.length
	)
		return;
	// The host supplies the plan and independent inputs before we sample expiry or read the store.
	const snapshot = snapshotGroup(group);
	const inputs = snapshot.members.map((member) => memberInput(options, member));
	if (options.signal?.aborted) return;
	return (at: string) =>
		compareGroup(
			beginLearningAccess(store, options.repositoryIdentity),
			snapshot,
			{ ...snapshot.context, at },
			inputs,
		);
}
