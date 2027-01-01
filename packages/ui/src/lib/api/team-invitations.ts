/* Viewer calls for a Team's email invitations. A refusal carries the server's own sentence. */

import {
	type DeviceLabel,
	post,
	REVIEW_DEADLINE_MS,
	request,
	SAVE_DEADLINE_MS,
	SpaceAccessError,
} from "./space-access";

export interface TeamInvitation {
	invitationId: string;
	email: string;
	expiresAt: string;
	/** `signed_in`: they signed in, and the coordinator can't say whether they are approved. */
	status: "invited" | "needs_approval" | "waiting_for_sign_in" | "signed_in";
}

export interface TeamInvitations {
	/** False when the coordinator can't approve anyone, so an invitation would lead nowhere. */
	canInvite: boolean;
	items: TeamInvitation[];
}

const path = (teamId: string) => `/api/sync/team-invitations/${encodeURIComponent(teamId)}`;
const one = (teamId: string, id: string) => `${path(teamId)}/${encodeURIComponent(id)}`;

/** Null when this Team has no email invitations here. */
export async function loadTeamInvitations(teamId: string): Promise<TeamInvitations | null> {
	const failure = "Couldn't load email invitations.";
	const body = await request<Partial<TeamInvitations> & { available?: unknown }>(
		path(teamId),
		failure,
		{},
		{ deadlineMs: REVIEW_DEADLINE_MS },
	);
	if (body.available === false) return null;
	if (body.available !== true || !Array.isArray(body.items)) throw new SpaceAccessError(failure);
	return { canInvite: body.canInvite === true, items: body.items };
}

async function linkFrom(url: string, failure: string, body: object) {
	const answer = await request<{ link?: unknown }>(url, failure, post(body), {
		deadlineMs: SAVE_DEADLINE_MS,
	});
	if (typeof answer.link !== "string") throw new SpaceAccessError(failure);
	return answer.link;
}

export const createTeamInvitation = (teamId: string, email: string) =>
	linkFrom(
		path(teamId),
		"Couldn't confirm the invitation. Check the list before you invite this person again.",
		{ email },
	);

export const copyTeamInvitationLink = (teamId: string, id: string) =>
	linkFrom(`${one(teamId, id)}/link`, "Couldn't get the link. Try again.", {});

export async function cancelTeamInvitation(teamId: string, id: string): Promise<void> {
	const failure = "Couldn't confirm the cancellation. Check the list of invitations.";
	const body = await request<{ status?: unknown }>(`${one(teamId, id)}/cancel`, failure, post({}), {
		deadlineMs: SAVE_DEADLINE_MS,
	});
	if (typeof body.status !== "string") throw new SpaceAccessError(failure);
}

export interface InvitedPersonReview {
	person: "known" | "first_time";
	/** The start of the person's ID, which tells two people with one name apart. */
	shortId: string;
	/** This device's name for a known person. */
	name: string | null;
	/** What the admin compares with the person before approving. */
	device: { name: string; shortKey: string };
	digest: string;
	approval: { approvedAt: string; needsApprovalAgain: boolean } | null;
	replaces: string | null;
	reviewedDevicesOnly: boolean;
	spaces: {
		spaceId: string;
		name: string;
		gains: DeviceLabel[];
		loses: DeviceLabel[];
		projects: string[] | null;
	}[];
	currentSpaces: { name: string; archived: boolean }[];
	archivedSpaces: string[];
	warnings: string[];
	needsUpgradeConfirmation: boolean;
}

export async function reviewTeamInvitation(teamId: string, id: string) {
	const failure = "Couldn't review the invitation. Nothing was saved.";
	const body = await request<Partial<InvitedPersonReview>>(
		`${one(teamId, id)}/review`,
		failure,
		post({}),
		{ deadlineMs: REVIEW_DEADLINE_MS },
	);
	if (typeof body.digest !== "string" || !Array.isArray(body.spaces) || !body.device)
		throw new SpaceAccessError(failure);
	return body as InvitedPersonReview;
}

export async function approveTeamInvitation(
	teamId: string,
	id: string,
	approval: { digest: string; replaces: string | null; adminDevicesUpgraded: boolean },
) {
	const failure = "Couldn't confirm the approval.";
	const body = await request<{ result?: unknown }>(
		`${one(teamId, id)}/approve`,
		failure,
		post(approval),
		{ deadlineMs: SAVE_DEADLINE_MS },
	);
	// Anything else, such as a proxy's page or a lost answer, says nothing about the save.
	if (body.result !== "added" && body.result !== "waiting_for_sign_in")
		throw new SpaceAccessError(failure, undefined, "space_access_unconfirmed");
	return body.result;
}
