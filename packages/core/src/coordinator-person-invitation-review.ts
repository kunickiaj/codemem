/**
 * An admin's review and approval of someone who accepted a Team invitation. It is the same for a
 * person whose account the coordinator already knows and for a first-time person. Approving the
 * first puts them on the Team. Approving the second gives no access yet: they sign in once more.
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
	firstTimeInvitationReviewOperations,
	type WaitingApproval,
} from "./coordinator-first-time-invitation-review.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	explainEndedInvitation,
	isApprovedInvitation,
	readPersonApprovalEvidence,
} from "./coordinator-person-invitation-approval.js";
import type {
	PersonTeamApprovalOperations,
	PersonTeamApprovalPreview,
} from "./coordinator-person-invitation-team-approval.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

export type InvitedPersonRequest = FirstTimeTeamRequest;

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

export type InvitedPersonApproved =
	| { readonly kind: "added"; readonly identityId: string; readonly commitId: string }
	| {
			readonly kind: "waiting_for_sign_in";
			readonly approvalId: string;
			readonly expiresAt: string;
	  };

export interface PersonInvitationReviewOperations {
	/** Writes nothing. */
	review(request: InvitedPersonRequest): Promise<InvitedPersonReview | InvitedPersonRefusal>;
	/** An error means that the outcome is unknown. Repeating the same request is safe then. */
	approve(request: InvitedPersonApproval): Promise<InvitedPersonApproved | InvitedPersonRefusal>;
	/** The first-time people of a group who are approved and have to sign in again. */
	waiting(groupId: string): Promise<readonly WaitingApproval[] | null>;
}

/** The store's operations that a review goes through. */
interface ReviewedStore {
	readonly personInvitations: PersonInvitationOperations;
	readonly personTeamApprovals: PersonTeamApprovalOperations;
}

interface Context {
	readonly invitations: PersonInvitationOperations;
	readonly known: PersonTeamApprovalOperations;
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
	device_not_eligible:
		"This person is known, but this device isn't registered as theirs. Connect the device to the person, then review the invitation again.",
	member_removed:
		"This person was removed from the Team. This invitation doesn't add them again. Review their access on the Team.",
	membership_history_untrusted:
		"Approval is unavailable because the coordinator can't verify the Team's membership history. Contact the coordinator operator.",
};

const refuse = (reason: string): InvitedPersonRefusal => ({ kind: "refused", reason });

/** The reason and its text. A refused Team save also names people and Spaces. */
function withoutDetails({
	reason,
	message = INVITED_PERSON_REFUSAL_MESSAGES[reason],
}: InvitedPersonRefusal) {
	return { ...refuse(reason), ...(message !== undefined && { message }) };
}

const isRefusal = (result: { readonly kind: string }): result is InvitedPersonRefusal =>
	result.kind === "refused";

/** A known person's plan names its Projects separately, so this one digest covers both. */
async function knownDigest({ digest, plan, reviewedProjects }: PersonTeamApprovalPreview) {
	const parts = ["invited-person-v1", digest, plan.needsUpgradeConfirmation, reviewedProjects];
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether the claim names a known person, or why nobody waits here. */
async function waitingPerson({ invitations }: Context, request: InvitedPersonRequest) {
	if (request.destinationKind !== "team") return refuse("space_approval_unsupported");
	const evidence = await readPersonApprovalEvidence(invitations, request);
	if (!evidence) return refuse("claim_not_approvable");
	return { kind: "waiting" as const, known: evidence.claim.claim_identity_id !== null };
}

/** What the admin gets. Whichever step found the claim gone, the refusal says how it ended. */
async function answered<Answer extends { readonly kind: string }>(
	{ invitations }: Context,
	request: InvitedPersonRequest,
	result: Answer | InvitedPersonRefusal,
): Promise<Answer | InvitedPersonRefusal> {
	if (!isRefusal(result)) return result;
	if (result.reason !== "claim_not_approvable") return withoutDetails(result);
	if (await isApprovedInvitation(invitations, request))
		return withoutDetails(refuse("invitation_approved"));
	return withoutDetails(await explainEndedInvitation(invitations, request, result));
}

const firstTimeReview = (shown: FirstTimeReviewPreview): InvitedPersonReview => ({
	...shown,
	kind: "review",
	person: "first_time",
	approval: shown.approval && { ...shown.approval, needsApprovalAgain: shown.needsApprovalAgain },
});

async function review(
	context: Context,
	request: InvitedPersonRequest,
): Promise<InvitedPersonReview | InvitedPersonRefusal> {
	const person = await waitingPerson(context, request);
	if (person.kind === "refused") return person;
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

async function approveKnown(
	{ known }: Context,
	request: InvitedPersonApproval,
): Promise<InvitedPersonApproved | InvitedPersonRefusal> {
	if (request.replaces !== null) return refuse("review_changed");
	const shown = await known.preview(request);
	if (shown.kind === "refused") return shown;
	if ((await knownDigest(shown)) !== request.digest) return refuse("approval_plan_changed");
	// The write checks the plan and these Project records again.
	const { digest, reviewedProjects } = shown;
	const result = await known.commit({ ...request, digest, reviewedProjects });
	return result.kind === "refused" ? result : { ...result, kind: "added" };
}

/**
 * The saved approval, when it already is what this request asks for: a repeat after a lost answer,
 * or an admin who saw that nothing has to be approved again. Replacing it would end a sign-in that
 * the person has started. Null when the request needs a write.
 */
async function savedApproval(
	{ firstTime }: Context,
	request: InvitedPersonApproval,
): Promise<InvitedPersonApproved | InvitedPersonRefusal | null> {
	const shown = await firstTime.preview(request);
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
	const saved = await savedApproval(context, request);
	if (saved) return saved;
	const result = await context.firstTime.stage(request);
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
	{ personInvitations: invitations, personTeamApprovals: known }: ReviewedStore,
	options: StorageLayoutOptions = {},
): PersonInvitationReviewOperations {
	const firstTime = firstTimeInvitationReviewOperations(backend, invitations, {
		...options,
		enabled: true,
	});
	const context = { invitations, known, firstTime };
	return {
		review: async (request) => answered(context, request, await review(context, request)),
		approve: async (request) => answered(context, request, await approve(context, request)),
		waiting: (groupId) => firstTime.waiting(groupId),
	};
}
