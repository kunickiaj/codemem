import type { TeamRosterContents } from "./coordinator-team-roster.js";

type EvidenceGap = "missing" | "hold" | "conflict";

type SpaceEvidence =
	| { readonly state: "verified"; readonly recipientDeviceIds: readonly string[] }
	| { readonly state: EvidenceGap };

interface RecipientEvidence {
	/** Whether the caller has complete evidence for the Team across all affected Spaces. */
	readonly coverage: "complete" | "incomplete" | "hold" | "conflict";
	/** Individual Spaces can have verified sets even while overall coverage is unresolved. */
	readonly spaces: ReadonlyMap<string, SpaceEvidence>;
}

interface CurrentRecipientEvidence {
	readonly legacy: RecipientEvidence;
	readonly proposed: RecipientEvidence;
}

type SpaceComparison =
	| {
			state: "blocked";
			spaceId: string;
			legacy: SpaceEvidence["state"];
			proposed: SpaceEvidence["state"];
	  }
	| {
			state: "changed";
			spaceId: string;
			gainingDeviceIds: string[];
			losingDeviceIds: string[];
	  };

type CurrentRecipientComparison =
	| { state: "current_recipients_match" }
	| {
			state: "current_recipients_unverified_or_changed";
			coverage: { legacy: RecipientEvidence["coverage"]; proposed: RecipientEvidence["coverage"] };
			spaces: SpaceComparison[];
	  };

function compareSpace(
	spaceId: string,
	legacy: SpaceEvidence = { state: "missing" },
	proposed: SpaceEvidence = { state: "missing" },
): SpaceComparison[] {
	if (legacy.state !== "verified" || proposed.state !== "verified") {
		return [{ state: "blocked", spaceId, legacy: legacy.state, proposed: proposed.state }];
	}

	const before = new Set(legacy.recipientDeviceIds);
	const after = new Set(proposed.recipientDeviceIds);
	const gainingDeviceIds = [...after].filter((id) => !before.has(id)).sort();
	const losingDeviceIds = [...before].filter((id) => !after.has(id)).sort();
	if (gainingDeviceIds.length === 0 && losingDeviceIds.length === 0) return [];
	return [{ state: "changed", spaceId, gainingDeviceIds, losingDeviceIds }];
}

/**
 * Compares current effective device sets only. The caller must verify comparable
 * evidence for the same Team and group and supply coverage on both sides.
 * Matching sets cannot prove coverage or preservation of historical policy.
 */
export function compareCurrentTeamRosterRecipients({
	legacy,
	proposed,
}: CurrentRecipientEvidence): CurrentRecipientComparison {
	const spaceIds = [...new Set([...legacy.spaces.keys(), ...proposed.spaces.keys()])].sort();
	const spaces = spaceIds.flatMap((spaceId) =>
		compareSpace(spaceId, legacy.spaces.get(spaceId), proposed.spaces.get(spaceId)),
	);
	if (legacy.coverage === "complete" && proposed.coverage === "complete" && spaces.length === 0) {
		return { state: "current_recipients_match" };
	}
	return {
		state: "current_recipients_unverified_or_changed",
		coverage: { legacy: legacy.coverage, proposed: proposed.coverage },
		spaces,
	};
}

interface ReviewContext {
	readonly coordinatorId: string;
	readonly teamId: string;
	readonly groupId: string;
	readonly revision: number;
}

// Each kind retains its original scope within the verified Team/group context.
// A Team-device denial needs no current enrollment, ownership binding, or key.
type HistoricalDenial =
	| {
			readonly kind:
				| "team_setup_device_decline"
				| "team_recovery_device_exclusion"
				| "group_device_removal";
			readonly deviceId: string;
	  }
	| { readonly kind: "team_identity_removal"; readonly identityId: string };

type HistoricalPolicy =
	| { readonly state: EvidenceGap }
	| {
			readonly state: "verified";
			readonly context: ReviewContext;
			readonly deviceMode: TeamRosterContents["deviceMode"];
			readonly denials: readonly HistoricalDenial[];
	  };

interface AdoptionSide extends RecipientEvidence {
	readonly context: ReviewContext;
	readonly historicalPolicy?: HistoricalPolicy;
}

interface AdoptionEvidence {
	readonly context: ReviewContext;
	readonly legacy: AdoptionSide;
	readonly proposed: AdoptionSide;
}

type AdoptionEvidenceComparison =
	| { state: "supplied_evidence_matches" }
	| {
			state: "refused";
			reason:
				| "context_mismatch"
				| "current_recipients_unverified_or_changed"
				| "historical_policy_unverified"
				| "device_mode_differs"
				| "historical_denials_differ";
	  };

function matchesContext(expected: ReviewContext, actual: ReviewContext): boolean {
	return (
		expected.coordinatorId === actual.coordinatorId &&
		expected.teamId === actual.teamId &&
		expected.groupId === actual.groupId &&
		expected.revision === actual.revision
	);
}

function denialKeys(denials: readonly HistoricalDenial[]): Set<string> {
	return new Set(
		denials.map((denial) =>
			JSON.stringify([
				denial.kind,
				denial.kind === "team_identity_removal" ? denial.identityId : denial.deviceId,
			]),
		),
	);
}

/**
 * Compares supplied evidence only. Callers must independently verify complete
 * historical policy for each side, including which original denials still apply.
 * This does not collect or reconcile evidence, approve adoption, or change access.
 */
export function compareTeamRosterAdoptionEvidence({
	context,
	legacy,
	proposed,
}: AdoptionEvidence): AdoptionEvidenceComparison {
	const before = legacy.historicalPolicy;
	const after = proposed.historicalPolicy;
	if (before?.state !== "verified" || after?.state !== "verified") {
		return { state: "refused", reason: "historical_policy_unverified" };
	}
	if (
		!Number.isSafeInteger(context.revision) ||
		context.revision < 0 ||
		![legacy.context, proposed.context, before.context, after.context].every((actual) =>
			matchesContext(context, actual),
		)
	) {
		return { state: "refused", reason: "context_mismatch" };
	}
	if (before.deviceMode !== after.deviceMode) {
		return { state: "refused", reason: "device_mode_differs" };
	}
	const legacyDenials = denialKeys(before.denials);
	const proposedDenials = denialKeys(after.denials);
	if (
		legacyDenials.size !== proposedDenials.size ||
		[...legacyDenials].some((denial) => !proposedDenials.has(denial))
	) {
		return { state: "refused", reason: "historical_denials_differ" };
	}
	if (
		compareCurrentTeamRosterRecipients({ legacy, proposed }).state !== "current_recipients_match"
	) {
		return { state: "refused", reason: "current_recipients_unverified_or_changed" };
	}
	return { state: "supplied_evidence_matches" };
}
