/* Viewer calls for a Team's email invitations. A refusal carries the server's own sentence. */

import {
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
