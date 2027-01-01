/**
 * An admin's review and approval of an invited person, as an admin device asks for them. Every
 * answer is checked against what was asked. A coordinator without these routes answers 404, which
 * is the error `coordinator_unavailable`.
 */
import {
	accessWarnings,
	ask,
	count,
	filedProject,
	flag,
	groupPath,
	invalid,
	list,
	object,
	oneOf,
	type PreviewNotes,
	previewNotes,
	returnLists,
	rosterChange,
	rosterProjects,
	same,
	type TeamRosterChange,
	text,
	textOrNull,
	texts,
} from "./coordinator-access-edit-client.js";
import type { FiledProject, SpaceFiledProjects } from "./coordinator-filed-projects.js";
import { FIRST_TIME_REFUSAL_MESSAGES } from "./coordinator-first-time-invitation-plan.js";
import { FIRST_TIME_SPACE_REFUSAL_MESSAGES } from "./coordinator-first-time-invitation-space-plan.js";
import { PERSON_INVITATION_VERSION } from "./coordinator-person-invitation.js";
import { INVITATION_ENDED_MESSAGE } from "./coordinator-person-invitation-approval.js";
import {
	INVITED_PERSON_REFUSAL_MESSAGES,
	SPACE_INVITATION_REFUSAL_MESSAGES,
} from "./coordinator-person-invitation-review.js";
import type {
	EarlierTeamRemoval,
	PersonSpaceApprovalRefusal,
	ReviewedDevice,
} from "./coordinator-person-invitation-space-approval.js";
import {
	type PersonTeamApprovalRefusal,
	TEAM_APPROVAL_REFUSAL_MESSAGES,
} from "./coordinator-person-invitation-team-approval.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type { ReturningDevice } from "./coordinator-space-returns.js";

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

export interface InvitedSpaceTarget {
	readonly groupId: string;
	readonly invitationId: string;
	readonly spaceId: string;
	/** The Space's name as this device shows it, or null when it has none. */
	readonly spaceName: string | null;
	/** The lost devices to bring back. Left out, the coordinator picks. */
	readonly returning?: readonly string[];
}

export interface InvitedSpaceApprovalInput extends InvitedSpaceTarget {
	readonly digest: string;
	readonly replaces: string | null;
	readonly adminDevicesUpgraded: boolean;
}

/** Names the person's account and their other devices, so it is for the approving admin only. */
export interface InvitedSpaceReviewView
	extends PreviewNotes,
		Pick<
			InvitedPersonReviewView,
			"invitationId" | "person" | "identityId" | "device" | "approval" | "currentScopes"
		> {
	readonly digest: string;
	readonly spaceName: string | null;
	readonly email: string;
	readonly accountName: string | null;
	/** Devices listed on the Space that have no access, whoever's they are. */
	readonly withoutAccess: readonly string[];
	/** Lost devices that this approval brings back, and the ones it could. */
	readonly returning: readonly ReturningDevice[];
	readonly canReturn: readonly ReturningDevice[];
	readonly projects: readonly FiledProject[];
	readonly devices: readonly ReviewedDevice[];
	readonly teamRemovals: readonly EarlierTeamRemoval[];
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
const personPath = ({
	groupId,
	invitationId,
}: Pick<InvitedPersonTarget, "groupId" | "invitationId">) =>
	`${pathOf(groupId)}/${encodeURIComponent(invitationId)}`;
const teamBody = ({ teamId, teamName }: InvitedPersonTarget): Fields => ({
	version: PERSON_INVITATION_VERSION,
	team_id: teamId,
	team_name: teamName,
});

const spaceBody = ({ spaceId, spaceName, returning }: InvitedSpaceTarget): Fields => ({
	version: PERSON_INVITATION_VERSION,
	space_id: spaceId,
	space_name: spaceName,
	...(returning && { returning }),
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

const currentScope = (value: unknown) => {
	const scope = object(value);
	return { scopeId: text(scope.scope_id), archived: flag(scope.archived) };
};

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
		currentScopes: list(fields.current_scopes, currentScope),
	};
}

const ACCESS = [
	"gains",
	"has",
	"lost_earlier",
	"removed_or_blocked",
	"turned_off",
	"kept_out",
] as const;

const reviewedDevice = (value: unknown): ReviewedDevice => {
	const device = object(value);
	const access = oneOf(device.access, ACCESS);
	return { deviceId: text(device.device_id), name: textOrNull(device.name), access };
};

/** The one list of the Space asked about, which may only give access. */
function onlySpace(value: unknown, { spaceId }: InvitedSpaceTarget): Fields {
	const spaces = list(value, object);
	const [space] = spaces;
	if (!space || spaces.length !== 1) invalid();
	same(space.scope_id, spaceId);
	return space;
}

/** What the approval changes. Everyone who gets access is one of the person's devices. */
function spaceAccess(fields: Fields, asked: InvitedSpaceTarget) {
	const scope = onlySpace(fields.scopes, asked);
	const devices = list(fields.devices, reviewedDevice);
	const gains = texts(scope.gains);
	const gaining = devices.filter(({ access }) => access === "gains").map((row) => row.deviceId);
	// A device listed twice would leave room for one that gets access and isn't shown.
	const listedOnce = new Set(devices.map((row) => row.deviceId)).size === devices.length;
	const shown = new Set(gaining);
	const sameDevices = gains.length === shown.size && gains.every((id) => shown.delete(id));
	if (!listedOnce || !sameDevices || texts(scope.loses).length > 0) invalid();
	const picked = asked.returning ?? list(scope.returning, (value) => text(object(value).device_id));
	const withoutAccess = texts(scope.without_access);
	return { devices, withoutAccess, ...returnLists(scope, picked) };
}

function spaceReviewView(fields: Fields, asked: InvitedSpaceTarget): InvitedSpaceReviewView {
	same(current(fields).group_id, asked.groupId);
	same(fields.space_id, asked.spaceId);
	if (fields.space_name !== asked.spaceName) invalid();
	const person = oneOf(fields.person, ["known", "first_time"]);
	const projects = onlySpace(fields.projects, asked).projects;
	count(fields.batch_ms);
	return {
		...spaceAccess(fields, asked),
		warnings: accessWarnings(fields.warnings),
		needsUpgradeConfirmation: flag(fields.needs_upgrade_confirmation),
		invitationId: same(fields.invitation_id, asked.invitationId),
		person,
		identityId: text(fields.identity_id),
		device: comparedDevice(fields.device),
		approval: approvalOf(fields, person),
		currentScopes: list(fields.current_scopes, currentScope),
		digest: text(fields.digest),
		spaceName: asked.spaceName,
		email: text(fields.email),
		accountName: textOrNull(fields.account_name),
		projects: list(projects, filedProject),
		teamRemovals: list(fields.team_removals, (value) => {
			const removal = object(value);
			return { teamId: text(removal.team_id), removedAt: text(removal.removed_at) };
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

/** Like `coordinatorReviewInvitedPersonAction`, for a Space invitation. */
export function coordinatorReviewInvitedSpaceAction(
	target: AccessAdminTarget,
	space: InvitedSpaceTarget,
): Promise<InvitedSpaceReviewView> {
	return ask(target, {
		method: "POST",
		path: `${personPath(space)}/review`,
		body: spaceBody(space),
		errorCodes: REASONS,
		refusalTexts: REFUSAL_TEXTS,
		read: (fields) => spaceReviewView(fields, space),
	});
}

/** Like `coordinatorApproveInvitedPersonAction`, for a Space invitation. */
export function coordinatorApproveInvitedSpaceAction(
	target: AccessAdminTarget,
	input: InvitedSpaceApprovalInput,
): Promise<InvitedPersonApprovalResult> {
	const { digest, replaces, adminDevicesUpgraded } = input;
	return ask(target, {
		method: "POST",
		path: `${personPath(input)}/approve`,
		body: {
			...spaceBody(input),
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
