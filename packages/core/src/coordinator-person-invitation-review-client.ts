/**
 * An admin's review and approval of an invited person, as an admin device asks for them. Every
 * answer is checked against what was asked. A coordinator without these routes answers 404, which
 * is the error `coordinator_unavailable`.
 */
import {
	ask,
	flag,
	groupPath,
	invalid,
	list,
	object,
	oneOf,
	type PreviewNotes,
	previewNotes,
	rosterChange,
	rosterProjects,
	same,
	type TeamRosterChange,
	text,
} from "./coordinator-access-edit-client.js";
import type { SpaceFiledProjects } from "./coordinator-filed-projects.js";
import { FIRST_TIME_REFUSAL_MESSAGES } from "./coordinator-first-time-invitation-plan.js";
import { FIRST_TIME_SPACE_REFUSAL_MESSAGES } from "./coordinator-first-time-invitation-space-plan.js";
import { PERSON_INVITATION_VERSION } from "./coordinator-person-invitation.js";
import { INVITATION_ENDED_MESSAGE } from "./coordinator-person-invitation-approval.js";
import {
	INVITED_PERSON_REFUSAL_MESSAGES,
	SPACE_INVITATION_REFUSAL_MESSAGES,
} from "./coordinator-person-invitation-review.js";
import type { PersonSpaceApprovalRefusal } from "./coordinator-person-invitation-space-approval.js";
import {
	type PersonTeamApprovalRefusal,
	TEAM_APPROVAL_REFUSAL_MESSAGES,
} from "./coordinator-person-invitation-team-approval.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";

export interface InvitedPersonTarget {
	readonly groupId: string;
	readonly invitationId: string;
	readonly teamId: string;
	/** The Team's name as this device shows it, or null when it has none. */
	readonly teamName: string | null;
}

export interface InvitedPersonApprovalInput extends InvitedPersonTarget {
	/** The digest of the review that the admin confirmed. */
	readonly digest: string;
	/** The `approvalId` of that review, when it needs approval again. Otherwise null. */
	readonly replaces: string | null;
	/** The admin confirmed that every admin device is updated. */
	readonly adminDevicesUpgraded: boolean;
}

export interface SavedInvitationApproval {
	readonly approvalId: string;
	readonly approvedByDeviceId: string;
	readonly approvedAt: string;
}

/** Someone who was approved and has to sign in again on the same device. */
export interface WaitingInvitationApproval extends SavedInvitationApproval {
	readonly invitationId: string;
	readonly expiresAt: string;
}

export interface InvitedPersonReviewView extends TeamRosterChange, PreviewNotes {
	readonly invitationId: string;
	/** A first-time person gets access only after signing in again. */
	readonly person: "known" | "first_time";
	/** Also in `addedIdentityIds`, unless this person is already on the Team. */
	readonly identityId: string;
	/** The name and short key that the person compared. */
	readonly device: { readonly name: string; readonly shortKey: string };
	readonly teamName: string | null;
	readonly approval: (SavedInvitationApproval & { readonly needsApprovalAgain: boolean }) | null;
	/** Spaces that a first-time person's device can already read. */
	readonly currentScopes: readonly { readonly scopeId: string; readonly archived: boolean }[];
	readonly projects: readonly SpaceFiledProjects[];
}

export type InvitedPersonApprovalResult =
	| { readonly result: "added"; readonly identityId: string; readonly commitId: string }
	| {
			readonly result: "waiting_for_sign_in";
			readonly approvalId: string;
			readonly expiresAt: string;
	  };

type Fields = Record<string, unknown>;

/** Why a known person can't be approved. Typed, so that a new reason has to be added here. */
const KNOWN_PERSON: Record<PersonTeamApprovalRefusal["reason"], true> = {
	claim_not_approvable: true,
	sign_in_settings_changed: true,
	signer_not_current: true,
	membership_history_untrusted: true,
	coordinator_removal_key_unverified: true,
	access_removed_after_invitation: true,
	account_not_linked: true,
	device_not_eligible: true,
	device_removed_or_blocked: true,
	roster_invalid: true,
	audience_unavailable: true,
	group_not_adopted: true,
	team_not_found: true,
	roster_revision_conflict: true,
	member_removed: true,
	member_not_removed: true,
	audience_too_large: true,
	audience_evidence_incomplete: true,
	device_not_returnable: true,
	space_approval_unsupported: true,
	approval_would_change_others: true,
	space_access_not_restored: true,
	approval_plan_changed: true,
	audience_projects_changed: true,
	upgrade_confirmation_required: true,
};
/** Why a known person can't be approved for a Space, where a Team's approval has no such reason. */
const KNOWN_PERSON_SPACE: Record<
	Exclude<PersonSpaceApprovalRefusal["reason"], keyof typeof KNOWN_PERSON>,
	true
> = {
	audience_invalid: true,
	space_not_found: true,
	audience_revision_conflict: true,
	coordinator_clock_wrong: true,
};
const REASONS = [
	...Object.keys(KNOWN_PERSON),
	...Object.keys(KNOWN_PERSON_SPACE),
	...Object.keys(FIRST_TIME_REFUSAL_MESSAGES),
	...Object.keys(FIRST_TIME_SPACE_REFUSAL_MESSAGES),
	"invitation_approved",
	"review_changed",
	"audience_plan_changed",
	"invalid_input",
	"unsupported_version",
	"person_invitations_unavailable",
	"person_invitation_sign_in_unavailable",
];

/** What the coordinator says to the admin. Anything else in an answer could be anyone's text. */
const REFUSAL_TEXTS: ReadonlySet<string> = new Set([
	...Object.values(FIRST_TIME_REFUSAL_MESSAGES),
	...Object.values(FIRST_TIME_SPACE_REFUSAL_MESSAGES),
	...Object.values(TEAM_APPROVAL_REFUSAL_MESSAGES),
	...Object.values(INVITED_PERSON_REFUSAL_MESSAGES),
	...Object.values(SPACE_INVITATION_REFUSAL_MESSAGES),
	INVITATION_ENDED_MESSAGE,
]);

const pathOf = (groupId: string) => `${groupPath(groupId)}/person-invitations`;
const personPath = ({ groupId, invitationId }: InvitedPersonTarget) =>
	`${pathOf(groupId)}/${encodeURIComponent(invitationId)}`;
const teamBody = ({ teamId, teamName }: InvitedPersonTarget): Fields => ({
	version: PERSON_INVITATION_VERSION,
	team_id: teamId,
	team_name: teamName,
});

function current(fields: Fields): Fields {
	return fields.version === PERSON_INVITATION_VERSION ? fields : invalid();
}

const savedApproval = (fields: Fields): SavedInvitationApproval => ({
	approvalId: text(fields.approval_id),
	approvedByDeviceId: text(fields.approved_by_device_id),
	approvedAt: text(fields.approved_at),
});

function approvalOf({ approval }: Fields, person: InvitedPersonReviewView["person"]) {
	if (approval === null) return null;
	// A known person is added at once, so no approval of theirs can be waiting.
	if (person === "known") invalid();
	const fields = object(approval);
	return { ...savedApproval(fields), needsApprovalAgain: flag(fields.needs_approval_again) };
}

/** What the admin compares with the person, so nothing in it may hide or reorder characters. */
function comparedDevice(value: unknown): InvitedPersonReviewView["device"] {
	const device = object(value);
	const name = text(device.name);
	const shortKey = text(device.short_key);
	if (!/^[^\p{Cc}\p{Cf}\p{Cs}]{1,128}$/u.test(name)) invalid();
	if (!/^SHA256:[0-9a-f]{8}\.{3}[0-9a-f]{8}$/u.test(shortKey)) invalid();
	return { name, shortKey };
}

function reviewView(fields: Fields, asked: InvitedPersonTarget): InvitedPersonReviewView {
	const change = rosterChange(current(fields), asked);
	const identityId = text(fields.identity_id);
	const person = oneOf(fields.person, ["known", "first_time"]);
	// The review is about one person. Only someone the coordinator knows can already be on the Team.
	const adds = change.addedIdentityIds;
	if (adds.some((added) => added !== identityId)) invalid();
	if (adds.length !== 1 && (person === "first_time" || adds.length > 1)) invalid();
	if (fields.team_name !== asked.teamName) invalid();
	return {
		...change,
		...previewNotes(fields),
		projects: rosterProjects(fields.projects, change),
		invitationId: same(fields.invitation_id, asked.invitationId),
		person,
		identityId,
		device: comparedDevice(fields.device),
		teamName: asked.teamName,
		approval: approvalOf(fields, person),
		currentScopes: list(fields.current_scopes, (value) => {
			const scope = object(value);
			return { scopeId: text(scope.scope_id), archived: flag(scope.archived) };
		}),
	};
}

function approvalResult(fields: Fields): InvitedPersonApprovalResult {
	const result = oneOf(current(fields).result, ["added", "waiting_for_sign_in"]);
	if (result === "added")
		return { result, identityId: text(fields.identity_id), commitId: text(fields.commit_id) };
	return { result, approvalId: text(fields.approval_id), expiresAt: text(fields.expires_at) };
}

/** The first-time people of a group who are approved and have to sign in again, newest first. */
export function coordinatorListWaitingApprovalsAction(
	target: AccessAdminTarget,
	{ groupId }: Pick<InvitedPersonTarget, "groupId">,
): Promise<WaitingInvitationApproval[]> {
	return ask(target, {
		method: "GET",
		path: `${pathOf(groupId)}/approvals`,
		errorCodes: REASONS,
		refusalTexts: REFUSAL_TEXTS,
		read: (fields) =>
			list(current(fields).items, (value) => {
				const item = object(value);
				return {
					...savedApproval(item),
					invitationId: text(item.invitation_id),
					expiresAt: text(item.expires_at),
				};
			}),
	});
}

/** Who waits, and what approving them gives. A refusal says in `guidance` what the admin can do. */
export function coordinatorReviewInvitedPersonAction(
	target: AccessAdminTarget,
	person: InvitedPersonTarget,
): Promise<InvitedPersonReviewView> {
	return ask(target, {
		method: "POST",
		path: `${personPath(person)}/review`,
		body: teamBody(person),
		errorCodes: REASONS,
		refusalTexts: REFUSAL_TEXTS,
		read: (fields) => reviewView(fields, person),
	});
}

/**
 * Approves what the admin reviewed. After an error with `mayHaveApplied`, the same request can be
 * sent again. `invitation_approved` then means that the first one was saved.
 */
export function coordinatorApproveInvitedPersonAction(
	target: AccessAdminTarget,
	input: InvitedPersonApprovalInput,
): Promise<InvitedPersonApprovalResult> {
	const { digest, replaces, adminDevicesUpgraded } = input;
	return ask(target, {
		method: "POST",
		path: `${personPath(input)}/approve`,
		body: {
			...teamBody(input),
			digest,
			replaces,
			admin_devices_upgraded: adminDevicesUpgraded,
		},
		write: true,
		errorCodes: REASONS,
		refusalTexts: REFUSAL_TEXTS,
		read: approvalResult,
	});
}
