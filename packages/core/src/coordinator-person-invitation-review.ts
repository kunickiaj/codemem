/**
 * An admin's review and approval of someone who accepted a Team or Space invitation. It is the same
 * for a person whose account the coordinator already knows and for a first-time person. Approving
 * the first puts them on the Team, or on the Space's audience. Approving the second gives no access
 * yet: they sign in once more. Whether Space invitations are served is the caller's to decide.
 *
 * The caller authenticates the admin and has verified the signature of their device.
 */

import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import type {
	FirstTimeTeamPlan,
	FirstTimeTeamRequest,
} from "./coordinator-first-time-invitation-plan.js";
import {
	type FirstTimeInvitationReviewOperations,
	type FirstTimeReviewPreview,
	type ReviewState as FirstTimeReviewState,
	firstTimeInvitationReviewOperations,
	type WaitingApproval,
} from "./coordinator-first-time-invitation-review.js";
import {
	FIRST_TIME_SPACE_REFUSAL_MESSAGES,
	type FirstTimeSpacePlan,
} from "./coordinator-first-time-invitation-space-plan.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	explainEndedInvitation,
	isApprovedInvitation,
	type PersonApprovalClaim,
	readPersonApprovalEvidence,
} from "./coordinator-person-invitation-approval.js";
import { DEVICE_NOT_REGISTERED_MESSAGE } from "./coordinator-person-invitation-removal-checks.js";
import type {
	PersonSpaceApprovalOperations,
	PersonSpaceApprovalPreview,
} from "./coordinator-person-invitation-space-approval.js";
import type {
	PersonTeamApprovalOperations,
	PersonTeamApprovalPreview,
} from "./coordinator-person-invitation-team-approval.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/** `destinationKind` says which of the names counts. */
export interface InvitedPersonRequest extends FirstTimeTeamRequest {
	/** The Space's name as this admin's device shows it, for a Space invitation. */
	readonly spaceName?: string | null;
	/** As for `PersonSpaceApprovalRequest`. A first-time person has no device to return. */
	readonly returning?: readonly string[];
}

export interface InvitedPersonApproval extends InvitedPersonRequest {
	/** Names everything that the review showed. */
	readonly digest: string;
	/** The approval that the review showed, or null. Only a first-time person has one. */
	readonly replaces: string | null;
	readonly adminDevicesUpgraded: boolean;
}

/** Names no Team, Space, person, account or key. */
export interface InvitedPersonRefusal {
	readonly kind: "refused";
	readonly reason: string;
	readonly message?: string;
}

export interface InvitedPersonReview
	extends Pick<
		FirstTimeTeamPlan,
		"identityId" | "digest" | "device" | "plan" | "reviewedProjects" | "currentSpaces"
	> {
	readonly kind: "review";
	readonly person: "known" | "first_time";
	readonly teamName: string | null;
	readonly approval: (WaitingApproval & { readonly needsApprovalAgain: boolean }) | null;
}

/** For the approving admin only: it names the person's account and their other devices. */
export interface InvitedSpaceReview
	extends Pick<InvitedPersonReview, "identityId" | "person" | "approval" | "currentSpaces">,
		Pick<
			PersonSpaceApprovalPreview,
			"digest" | "device" | "plan" | "reviewedProjects" | "devices" | "teamRemovals"
		> {
	readonly kind: "space_review";
	readonly spaceName: string | null;
	/** The verified address, and the name that the account signed in with. */
	readonly email: string;
	readonly accountName: string | null;
}

export type InvitedPersonApproved =
	| { readonly kind: "added"; readonly identityId: string; readonly commitId: string }
	| {
			readonly kind: "waiting_for_sign_in";
			readonly approvalId: string;
			readonly expiresAt: string;
	  };

export interface PersonInvitationReviewOperations {
	/** Writes nothing. */
	review(
		request: InvitedPersonRequest,
	): Promise<InvitedPersonReview | InvitedSpaceReview | InvitedPersonRefusal>;
	/** An error means that the outcome is unknown. Repeating the same request is safe then. */
	approve(request: InvitedPersonApproval): Promise<InvitedPersonApproved | InvitedPersonRefusal>;
	/** The first-time people of a group who are approved and have to sign in again. */
	waiting(groupId: string): Promise<readonly WaitingApproval[] | null>;
}

/** The store's operations that a review goes through. */
interface ReviewedStore {
	readonly personInvitations: PersonInvitationOperations;
	readonly personTeamApprovals: PersonTeamApprovalOperations;
	readonly personSpaceApprovals: PersonSpaceApprovalOperations;
}

interface Context {
	readonly invitations: PersonInvitationOperations;
	readonly known: PersonTeamApprovalOperations;
	readonly knownSpace: PersonSpaceApprovalOperations;
	readonly firstTime: FirstTimeInvitationReviewOperations;
}

const REVIEW_AGAIN = "The Team or this invitation changed. Review the invitation again.";

/** What the admin can do, where the refusal itself doesn't say it. */
export const INVITED_PERSON_REFUSAL_MESSAGES: Record<string, string> = {
	invitation_approved: "This invitation was already approved.",
	claim_not_approvable: "This invitation isn't waiting for approval.",
	approval_plan_changed: REVIEW_AGAIN,
	review_changed: REVIEW_AGAIN,
	audience_plan_changed: REVIEW_AGAIN,
	audience_projects_changed: REVIEW_AGAIN,
	roster_revision_conflict: REVIEW_AGAIN,
	upgrade_confirmation_required:
		"Confirm that codemem is up to date on every admin device, then approve again.",
	approval_would_change_others:
		"Approving would also change another person's access. Review the Team and save it, then review the invitation again.",
	audience_evidence_incomplete:
		"The coordinator is missing records for a device on this Team. Review the Team's devices, then review the invitation again.",
	audience_too_large:
		"This Team's Spaces hold too many devices to add someone by invitation. Add the person to the Team instead.",
	sign_in_settings_changed:
		"The coordinator's Google sign-in settings changed after this person signed in. Send a new invitation.",
	account_not_linked:
		"The coordinator can't confirm which person this account belongs to. Review the person's account, then review the invitation again.",
	device_not_eligible: DEVICE_NOT_REGISTERED_MESSAGE,
	member_removed:
		"This person was removed from the Team. This invitation doesn't add them again. Review their access on the Team.",
	membership_history_untrusted:
		"Approval is unavailable because the coordinator can't verify the Team's membership history. Contact the coordinator operator.",
};

const SPACE_CHANGED = "The Space or this invitation changed. Review the invitation again.";

/** For a Space invitation, where the text for a Team's would say the wrong thing. */
export const SPACE_INVITATION_REFUSAL_MESSAGES: Record<string, string> = {
	approval_plan_changed: SPACE_CHANGED,
	review_changed: SPACE_CHANGED,
	audience_plan_changed: SPACE_CHANGED,
	audience_projects_changed: SPACE_CHANGED,
	audience_revision_conflict: SPACE_CHANGED,
	approval_would_change_others:
		FIRST_TIME_SPACE_REFUSAL_MESSAGES.approval_would_change_others ?? "",
	audience_evidence_incomplete:
		"The coordinator is missing records for a device on this Space. Review the Space's access, then review the invitation again.",
	audience_too_large:
		"This Space holds too many devices to add someone by invitation. Add the person to the Space instead.",
	device_not_returnable:
		"A device that was picked can't return to the Space. Review the invitation again.",
	membership_history_untrusted:
		"Approval is unavailable because the coordinator can't verify the Space's membership history. Contact the coordinator operator.",
};

const refuse = (reason: string): InvitedPersonRefusal => ({ kind: "refused", reason });

const textFor = ({ destinationKind }: InvitedPersonRequest, reason: string) =>
	(destinationKind === "space" ? SPACE_INVITATION_REFUSAL_MESSAGES[reason] : undefined) ??
	INVITED_PERSON_REFUSAL_MESSAGES[reason];

/** The reason and its text. A refused Team save also names people and Spaces. */
function withoutDetails(
	request: InvitedPersonRequest,
	{ reason, message = textFor(request, reason) }: InvitedPersonRefusal,
) {
	return { ...refuse(reason), ...(message !== undefined && { message }) };
}

const isRefusal = (result: { readonly kind: string }): result is InvitedPersonRefusal =>
	result.kind === "refused";

/** What a preview of either destination has for a known person. */
type KnownPreview = Pick<PersonTeamApprovalPreview, "digest"> & {
	readonly reviewedProjects: readonly unknown[];
	readonly plan: { readonly needsUpgradeConfirmation: boolean };
};

/** A known person's plan names its Projects separately, so this one digest covers both. */
async function knownDigest({ digest, plan, reviewedProjects }: KnownPreview) {
	const parts = ["invited-person-v1", digest, plan.needsUpgradeConfirmation, reviewedProjects];
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether the claim names a known person, or why nobody waits here. */
async function waitingPerson({ invitations }: Context, request: InvitedPersonRequest) {
	const evidence = await readPersonApprovalEvidence(invitations, request);
	if (!evidence) return refuse("claim_not_approvable");
	const { claim } = evidence;
	return { kind: "waiting" as const, known: claim.claim_identity_id !== null, claim };
}

/** What the admin gets. Whichever step found the claim gone, the refusal says how it ended. */
async function answered<Answer extends { readonly kind: string }>(
	{ invitations }: Context,
	request: InvitedPersonRequest,
	result: Answer | InvitedPersonRefusal,
): Promise<Answer | InvitedPersonRefusal> {
	if (!isRefusal(result)) return result;
	if (result.reason !== "claim_not_approvable") return withoutDetails(request, result);
	if (await isApprovedInvitation(invitations, request))
		return withoutDetails(request, refuse("invitation_approved"));
	return withoutDetails(request, await explainEndedInvitation(invitations, request, result));
}

const approvalOf = ({ approval, needsApprovalAgain }: FirstTimeReviewState) =>
	approval && { ...approval, needsApprovalAgain };

const firstTimeReview = (shown: FirstTimeReviewPreview): InvitedPersonReview => ({
	...shown,
	kind: "review",
	person: "first_time",
	approval: approvalOf(shown),
});

const spaceRequestOf = <Request extends InvitedPersonRequest>(request: Request) => ({
	...request,
	spaceName: request.spaceName ?? null,
});

/** The claimed device is the only one that a first-time person has. */
function firstTimeSpaceReview(
	shown: FirstTimeSpacePlan & FirstTimeReviewState,
	claim: PersonApprovalClaim,
): InvitedSpaceReview {
	const { identityId, digest, device, spaceName, reviewedProjects, currentSpaces } = shown;
	const claimed = { deviceId: claim.claim_device_id, name: device.deviceName };
	return {
		kind: "space_review",
		person: "first_time",
		...{ identityId, digest, device, spaceName, reviewedProjects, currentSpaces },
		// Another person's ended access is not theirs to bring back.
		plan: { ...shown.plan, returning: [], canReturn: [] },
		devices: [{ ...claimed, access: "gains" }],
		teamRemovals: [],
		email: claim.claim_email,
		accountName: claim.claim_display_name,
		approval: approvalOf(shown),
	};
}

async function reviewSpace(
	context: Context,
	request: InvitedPersonRequest,
	{ known, claim }: { known: boolean; claim: PersonApprovalClaim },
): Promise<InvitedSpaceReview | InvitedPersonRefusal> {
	if (!known) {
		if (request.returning?.length) return refuse("device_not_returnable");
		const shown = await context.firstTime.previewSpace(spaceRequestOf(request));
		return shown.kind === "refused" ? shown : firstTimeSpaceReview(shown, claim);
	}
	const shown = await context.knownSpace.preview(request);
	if (shown.kind === "refused") return shown;
	return {
		...shown,
		kind: "space_review",
		person: "known",
		digest: await knownDigest(shown),
		spaceName: request.spaceName ?? null,
		currentSpaces: [],
		email: claim.claim_email,
		accountName: claim.claim_display_name,
		approval: null,
	};
}

async function review(
	context: Context,
	request: InvitedPersonRequest,
): Promise<InvitedPersonReview | InvitedSpaceReview | InvitedPersonRefusal> {
	const person = await waitingPerson(context, request);
	if (person.kind === "refused") return person;
	if (request.destinationKind === "space") return reviewSpace(context, request, person);
	if (!person.known) {
		const shown = await context.firstTime.preview(request);
		return shown.kind === "refused" ? shown : firstTimeReview(shown);
	}
	const shown = await context.known.preview(request);
	if (shown.kind === "refused") return shown;
	const { teamName } = request;
	const digest = await knownDigest(shown);
	const rest = { kind: "review", person: "known", teamName, currentSpaces: [] } as const;
	return { ...shown, ...rest, digest, approval: null };
}

/** Adds a known person, while the preview still is what the admin reviewed. */
async function addKnown<Preview extends KnownPreview>(
	request: InvitedPersonApproval,
	preview: () => Promise<Preview | InvitedPersonRefusal>,
	commit: (
		shown: Preview,
	) => Promise<InvitedPersonRefusal | { kind: "approved"; identityId: string; commitId: string }>,
): Promise<InvitedPersonApproved | InvitedPersonRefusal> {
	if (request.replaces !== null) return refuse("review_changed");
	const shown = await preview();
	if ("kind" in shown && isRefusal(shown)) return shown;
	const current = shown as Preview;
	if ((await knownDigest(current)) !== request.digest) return refuse("approval_plan_changed");
	// The write checks the plan and these Project records again.
	const result = await commit(current);
	return result.kind === "refused" ? result : { ...result, kind: "added" };
}

function approveKnown({ known, knownSpace }: Context, request: InvitedPersonApproval) {
	if (request.destinationKind === "space")
		return addKnown<PersonSpaceApprovalPreview>(
			request,
			() => knownSpace.preview(request),
			({ digest, reviewedProjects, returning }) =>
				knownSpace.commit({ ...request, digest, reviewedProjects, returning }),
		);
	return addKnown<PersonTeamApprovalPreview>(
		request,
		() => known.preview(request),
		({ digest, reviewedProjects }) => known.commit({ ...request, digest, reviewedProjects }),
	);
}

/** The staged review of a first-time person, for either destination. */
const firstTimeOf = ({ firstTime }: Context, request: InvitedPersonApproval) => {
	if (request.destinationKind !== "space")
		return { preview: () => firstTime.preview(request), stage: () => firstTime.stage(request) };
	const space = spaceRequestOf(request);
	return {
		preview: () => firstTime.previewSpace(space),
		stage: () => firstTime.stageSpace(space),
	};
};

/**
 * The saved approval, when it already is what this request asks for: a repeat after a lost answer,
 * or an admin who saw that nothing has to be approved again. Replacing it would end a sign-in that
 * the person has started. Null when the request needs a write.
 */
async function savedApproval(
	context: Context,
	request: InvitedPersonApproval,
): Promise<InvitedPersonApproved | InvitedPersonRefusal | null> {
	const shown = await firstTimeOf(context, request).preview();
	if (shown.kind === "refused") return shown;
	const { approval, needsApprovalAgain } = shown;
	if (!approval || needsApprovalAgain || approval.digest !== request.digest) return null;
	const known =
		approval.approvalId === request.replaces ||
		approval.approvedByDeviceId === request.signedBy.deviceId;
	return known ? { ...approval, kind: "waiting_for_sign_in" } : null;
}

async function approveFirstTime(
	context: Context,
	request: InvitedPersonApproval,
): Promise<InvitedPersonApproved | InvitedPersonRefusal> {
	if (request.returning?.length) return refuse("device_not_returnable");
	const saved = await savedApproval(context, request);
	if (saved) return saved;
	const result = await firstTimeOf(context, request).stage();
	if (result.kind === "staged") return { ...result, kind: "waiting_for_sign_in" };
	// The same request may have been saved by its first sending just before this write.
	const since = result.reason === "review_changed" ? await savedApproval(context, request) : null;
	return since ?? result;
}

async function approve(
	context: Context,
	request: InvitedPersonApproval,
): Promise<InvitedPersonApproved | InvitedPersonRefusal> {
	const person = await waitingPerson(context, request);
	if (person.kind === "refused") return person;
	return person.known ? approveKnown(context, request) : approveFirstTime(context, request);
}

export function personInvitationReviewOperations(
	backend: AuthLinkBackend,
	{
		personInvitations: invitations,
		personTeamApprovals: known,
		personSpaceApprovals: knownSpace,
	}: ReviewedStore,
	options: StorageLayoutOptions = {},
): PersonInvitationReviewOperations {
	const firstTime = firstTimeInvitationReviewOperations(backend, invitations, {
		...options,
		enabled: true,
	});
	const context = { invitations, known, knownSpace, firstTime };
	return {
		review: async (request) => answered(context, request, await review(context, request)),
		approve: async (request) => answered(context, request, await approve(context, request)),
		waiting: (groupId) => firstTime.waiting(groupId),
	};
}
