import {
	CoordinatorAccessEditError,
	coordinatorApproveInvitedSpaceAction,
	coordinatorListWaitingApprovalsAction,
	coordinatorReviewInvitedSpaceAction,
	type InvitedSpaceReviewView,
	isStrictRecipientPolicyId,
} from "@codemem/core";
import { Refused } from "./space-access.js";
import { describeReturning, subjectLabels } from "./space-access-people.js";
import { signedTarget } from "./team-access.js";
import { type InvitationGroup, names, personLabel, translated } from "./team-invitation-review.js";

/*
 * Like `team-invitation-review.ts`, for an invitation to a Space. The answer names the person's
 * account and their other devices, and only the admin's own requests get it.
 */

export interface InvitationSpace extends InvitationGroup {
	readonly spaceId: string;
}

const OFF = "Email invitations to Spaces are turned off on the coordinator.";
const MAX_RETURNING = 100;
/** With these, a coordinator says that it has no review of Space invitations to give. */
const NOT_OFFERED = new Set([
	"invalid_input",
	"person_invitations_unavailable",
	"person_invitation_sign_in_unavailable",
]);
/** These say nothing about what the coordinator offers, whatever their status. */
const UNANSWERED = new Set([
	"coordinator_unavailable",
	"coordinator_response_invalid",
	"rate_limited",
]);

/**
 * `coordinator_unavailable` covers no answer at all, a server error and a route that isn't there.
 * Only the last, a 404, says that the coordinator doesn't have it.
 */
const isNotOffered = (error: CoordinatorAccessEditError) =>
	NOT_OFFERED.has(error.code) || (error.code === "coordinator_unavailable" && error.status === 404);

/** Whether the coordinator looked at the request and refused it. */
const isRefusal = ({ status, code }: CoordinatorAccessEditError) =>
	status >= 400 && status < 500 && !UNANSWERED.has(code);

const spaceError = (error: unknown) =>
	error instanceof CoordinatorAccessEditError && error.code === "invalid_input"
		? new Refused("refused", { detail: OFF })
		: translated(error);

/** The devices to bring back, or undefined to leave that to the coordinator. */
function returningFrom(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > MAX_RETURNING) throw new Refused("invalid_input");
	if (!value.every(isStrictRecipientPolicyId)) throw new Refused("invalid_input");
	return value;
}

/** What the coordinator is asked about, with the Space's name as the Spaces list shows it. */
async function asked(space: InvitationSpace, invitationId: string) {
	if (!isStrictRecipientPolicyId(invitationId)) throw new Refused("invalid_input");
	const target = signedTarget(space.coordinator);
	if (!target) throw new Refused("no_device_key");
	const known = await names(space);
	const { groupId, spaceId } = space;
	const spaceName = known.spaceLabels.get(spaceId) || null;
	return { target, known, person: { groupId, invitationId, spaceId, spaceName } };
}

/**
 * The first-time people who are approved and still have to sign in. Null when the coordinator
 * approves nobody. A coordinator that couldn't be asked is an error.
 */
export async function waitingForSpace({ coordinator, groupId }: InvitationSpace) {
	const target = signedTarget(coordinator);
	if (!target) throw new Refused("no_device_key");
	try {
		const waiting = await coordinatorListWaitingApprovalsAction(target, { groupId });
		return new Set(waiting.map(({ invitationId }) => invitationId));
	} catch (error) {
		if (error instanceof CoordinatorAccessEditError && isNotOffered(error)) return null;
		throw error;
	}
}

/**
 * Whether the coordinator reviews Space invitations, which it doesn't while they are off. A
 * coordinator that couldn't be asked is an error.
 */
export async function servesSpaceInvitations(space: InvitationSpace, invitationId: string) {
	const { target, person } = await asked(space, invitationId);
	try {
		await coordinatorReviewInvitedSpaceAction(target, person);
		return true;
	} catch (error) {
		if (!(error instanceof CoordinatorAccessEditError)) throw error;
		if (isNotOffered(error)) return false;
		if (isRefusal(error)) return true;
		throw error;
	}
}

type Names = Awaited<ReturnType<typeof names>>;

/** Every lost device that the person has: those that the approval brings back, and the others. */
function lostDevices(space: InvitationSpace, view: InvitedSpaceReviewView, { device }: Names) {
	const picked = new Set(view.returning.map(({ deviceId }) => deviceId));
	const lost = [...view.returning, ...view.canReturn.filter((row) => !picked.has(row.deviceId))];
	const { store } = space.coordinator;
	return describeReturning(store, lost, device).map((described, index) => {
		const deviceId = lost[index]?.deviceId ?? "";
		return { ...described, deviceId, picked: picked.has(deviceId) };
	});
}

function teamRemovals(space: InvitationSpace, { teamRemovals }: InvitedSpaceReviewView) {
	const ids = teamRemovals.map(({ teamId }) => teamId);
	const label = subjectLabels(space.coordinator.store, ids);
	return teamRemovals.map(({ teamId, removedAt }) => ({ team: label.team(teamId), removedAt }));
}

function described(space: InvitationSpace, view: InvitedSpaceReviewView, known: Names) {
	// A new person's device isn't registered yet, so it goes by the name that they compared.
	const labelled = (id: string) =>
		known.enrolled.has(id) ? known.device(id) : { ...known.device(id), name: view.device.name };
	const { name, shortId } = personLabel(space, view.identityId);
	const { approval } = view;
	return {
		person: view.person,
		shortId,
		name: view.person === "known" ? name || null : null,
		email: view.email,
		accountName: view.accountName,
		device: view.device,
		spaceName: known.space(space.spaceId),
		digest: view.digest,
		approval: approval && {
			approvedAt: approval.approvedAt,
			needsApprovalAgain: approval.needsApprovalAgain,
		},
		replaces: approval?.needsApprovalAgain ? approval.approvalId : null,
		projects: view.projects.map(({ projectName }) => projectName),
		devices: view.devices.map(({ deviceId, access }) => ({ ...labelled(deviceId), access })),
		lost: lostDevices(space, view, known),
		/** Sent back with the approval, so that it brings back what this review shows. */
		returning: view.returning.map(({ deviceId }) => deviceId),
		withoutAccess: view.withoutAccess.map(labelled),
		teamRemovals: teamRemovals(space, view),
		currentSpaces: view.currentScopes.map(({ scopeId, archived }) => ({
			name: known.space(scopeId),
			archived,
		})),
		warnings: view.warnings.map((warning) => warning.message),
		needsUpgradeConfirmation: view.needsUpgradeConfirmation,
	};
}

export async function reviewInvitedToSpace(
	space: InvitationSpace,
	invitationId: string,
	body: Record<string, unknown> | null,
) {
	const returning = returningFrom(body?.returning);
	const { target, person, known } = await asked(space, invitationId);
	const request = { ...person, ...(returning && { returning }) };
	const view = await coordinatorReviewInvitedSpaceAction(target, request).catch((error) => {
		throw spaceError(error);
	});
	return described(space, view, known);
}

export async function approveInvitedToSpace(
	space: InvitationSpace,
	invitationId: string,
	body: Record<string, unknown> | null,
) {
	const { digest, replaces = null, adminDevicesUpgraded } = body ?? {};
	if (typeof digest !== "string" || digest === "") throw new Refused("invalid_input");
	if (replaces !== null && typeof replaces !== "string") throw new Refused("invalid_input");
	const returning = returningFrom(body?.returning);
	if (!returning) throw new Refused("invalid_input");
	const { target, person } = await asked(space, invitationId);
	const input = {
		...person,
		returning,
		digest,
		replaces,
		adminDevicesUpgraded: adminDevicesUpgraded === true,
	};
	const { result } = await coordinatorApproveInvitedSpaceAction(target, input).catch((error) => {
		throw spaceError(error);
	});
	return { result };
}
