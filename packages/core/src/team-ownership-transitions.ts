import {
	HELD_INVITE_PROVENANCE,
	INVITE_DECISION_PROVENANCES,
	TEAM_DEVICE_REVIEW_PROVENANCE,
} from "./recipient-policy-identifiers.js";

export type TeamPolicyOwnership = "setup" | "invite" | "other";

export interface ExistingTeamMembership {
	provenance: string;
	status: string;
}

export interface ExistingTeamDeviceDecision {
	provenance: string;
	decision: string;
}

export type SetupMembershipTransition =
	| "upsert_setup"
	| "revoke_setup"
	| "normalize_invite"
	| "preserve";

export type InviteMembershipTransition =
	| "insert_invite"
	| "adopt_setup"
	| "reauthorize_setup"
	| "normalize_invite"
	| "preserve"
	| "reject";

/** The Team's group: adopted, not adopted (`open`), or not known in this check. */
export type InvitationGroupState = "adopted" | "open" | "unknown";

export type InvitationTransition =
	| InviteMembershipTransition
	| "insert_waiting"
	| "wait"
	| "insert_held"
	| "hold_back";

export type SetupDeviceDecisionTransition =
	| "upsert_setup"
	| "upsert_preserving_invite"
	| "delete_setup"
	| "settle_invite_excluded"
	| "preserve";

export type InviteDeviceDecisionTransition =
	| "insert_unresolved"
	| "adopt_setup"
	| "replace_unresolved"
	| "preserve";

const SETUP_PROVENANCES = new Set([
	"reviewed_active",
	"reviewed_team_candidate",
	"reviewed_team_setup",
	// A reviewed decision is setup state too: a later setup run may exclude or remove the device.
	TEAM_DEVICE_REVIEW_PROVENANCE,
]);
const INVITE_PROVENANCES: ReadonlySet<string> = new Set(INVITE_DECISION_PROVENANCES);

export function classifyTeamPolicyOwnership(provenance: string): TeamPolicyOwnership {
	if (SETUP_PROVENANCES.has(provenance)) return "setup";
	if (INVITE_PROVENANCES.has(provenance)) return "invite";
	return "other";
}

/**
 * Setup planning for an identity removed from the Team. A removal is
 * permanent: a setup never adds or restores the membership, and an active one,
 * whoever owns it, is revoked.
 */
export function planRemovedMemberSetupTransition(
	existing: ExistingTeamMembership | undefined,
): SetupMembershipTransition {
	return existing && ["active", "reviewed_active"].includes(existing.status)
		? "revoke_setup"
		: "preserve";
}

export function planSetupMembershipTransition(
	existing: ExistingTeamMembership | undefined,
	desired: boolean,
): SetupMembershipTransition {
	if (!existing) return desired ? "upsert_setup" : "preserve";

	const ownership = classifyTeamPolicyOwnership(existing.provenance);
	if (desired) {
		if (ownership === "setup") return "upsert_setup";
		if (ownership === "invite" && existing.status === "active") return "normalize_invite";
		return "preserve";
	}

	if (ownership === "setup") {
		return ["active", "reviewed_active"].includes(existing.status) ? "revoke_setup" : "preserve";
	}
	if (ownership === "invite" && existing.status === "active") return "normalize_invite";
	return "preserve";
}

/** An invitation never adds or restores a membership whose identity was removed from the Team. */
export function planInviteMembershipTransition(
	existing: ExistingTeamMembership | undefined,
	targetStatus: "active" | "reviewed_active",
	options: { removed?: boolean } = {},
): InviteMembershipTransition {
	if (options.removed) return "reject";
	if (!existing) return "insert_invite";

	const ownership = classifyTeamPolicyOwnership(existing.provenance);
	if (ownership === "setup") {
		if (existing.status === "revoked") return "reauthorize_setup";
		if (["active", "reviewed_active"].includes(existing.status)) return "adopt_setup";
		return "reject";
	}
	if (ownership !== "invite") return "reject";
	if (existing.status === targetStatus) return "preserve";
	if (existing.status === "active" && targetStatus === "reviewed_active") {
		return "normalize_invite";
	}
	return "reject";
}

/**
 * The same, for what the coordinator says about the Team's group. In an adopted group, only an
 * admin adds a person to a Team, so an invitation makes nobody a member: the person waits with an
 * inactive membership. While the group's state isn't known, an invitation that would make a
 * member is held back, also with an inactive membership, and a later check decides. Memberships
 * that are active already are handled as in any group.
 */
export function planInvitationInGroup(
	existing: ExistingTeamMembership | undefined,
	targetStatus: "active" | "reviewed_active",
	group: InvitationGroupState,
): InvitationTransition {
	const isActive = ["active", "reviewed_active"].includes(existing?.status ?? "");
	if (group === "adopted" && !isActive) return existing ? "wait" : "insert_waiting";
	const isHeld = !isActive && existing?.provenance === HELD_INVITE_PROVENANCE;
	const transition = isHeld
		? "reauthorize_setup"
		: planInviteMembershipTransition(existing, targetStatus);
	if (group !== "unknown") return transition;
	if (transition === "insert_invite") return "insert_held";
	return transition === "reauthorize_setup" ? "hold_back" : transition;
}

export function planSetupDeviceDecisionTransition(
	existing: ExistingTeamDeviceDecision | undefined,
	options: { desiredDecision?: "included" | "excluded"; belongsToRoster: boolean },
): SetupDeviceDecisionTransition {
	if (options.desiredDecision) {
		if (!existing) return "upsert_setup";
		const ownership = classifyTeamPolicyOwnership(existing.provenance);
		if (ownership === "setup") return "upsert_setup";
		if (ownership === "invite") return "upsert_preserving_invite";
		return "preserve";
	}
	if (!existing) return "preserve";

	const ownership = classifyTeamPolicyOwnership(existing.provenance);
	if (ownership === "setup") return "delete_setup";
	if (ownership !== "invite") return "preserve";
	if (options.belongsToRoster || existing.decision === "unresolved") {
		return "settle_invite_excluded";
	}
	return "preserve";
}

export function planInviteDeviceDecisionTransition(
	existing: ExistingTeamDeviceDecision | undefined,
	newlyAuthorizedMembership: boolean,
): InviteDeviceDecisionTransition {
	if (!existing) return "insert_unresolved";
	if (classifyTeamPolicyOwnership(existing.provenance) === "setup") return "adopt_setup";
	// A newly authorized membership resets invite-owned and unknown decisions
	// to non-granting unresolved state so stale grants cannot survive reauthorization.
	return newlyAuthorizedMembership ? "replace_unresolved" : "preserve";
}
