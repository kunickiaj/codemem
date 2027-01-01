/* Viewer calls for the people who signed in from a Space's email invitations. */

import {
	type DeviceLabel,
	type ManagedSpace,
	post,
	REVIEW_DEADLINE_MS,
	type ReturningDevice,
	request,
	SAVE_DEADLINE_MS,
	SpaceAccessError,
} from "./space-access";
import type { InvitedPersonReview, TeamInvitation } from "./team-invitations";

export type SpaceInvitation = TeamInvitation;

export interface InvitedSpaceReview
	extends Pick<
		InvitedPersonReview,
		| "person"
		| "name"
		| "shortId"
		| "device"
		| "digest"
		| "approval"
		| "replaces"
		| "currentSpaces"
		| "warnings"
		| "needsUpgradeConfirmation"
	> {
	email: string;
	/** The name that the Google account signed in with. */
	accountName: string | null;
	spaceName: string;
	projects: string[];
	devices: (DeviceLabel & {
		access: "gains" | "has" | "lost_earlier" | "removed_or_blocked" | "turned_off" | "kept_out";
	})[];
	/** Devices that lost the Space, and whether the approval brings each one back. */
	lost: (ReturningDevice & { deviceId: string; picked: boolean })[];
	returning: string[];
	withoutAccess: DeviceLabel[];
	teamRemovals: { team: DeviceLabel; removedAt: string }[];
}

const path = ({ groupId, spaceId }: ManagedSpace) =>
	`/api/sync/space-invitations/${encodeURIComponent(groupId)}/${encodeURIComponent(spaceId)}`;
const one = (space: ManagedSpace, id: string) => `${path(space)}/${encodeURIComponent(id)}`;

/** Empty when the coordinator serves no Space invitations, or when nobody signed in. */
export async function loadSpaceInvitations(space: ManagedSpace): Promise<SpaceInvitation[]> {
	const body = await request<{ available?: unknown; items?: SpaceInvitation[] }>(
		path(space),
		"Couldn't load email invitations.",
		{},
		{ deadlineMs: REVIEW_DEADLINE_MS },
	);
	return body.available === true && Array.isArray(body.items) ? body.items : [];
}

/** Without `returning`, the coordinator picks the lost devices to bring back. */
export async function reviewSpaceInvitation(
	space: ManagedSpace,
	id: string,
	returning?: readonly string[],
) {
	const failure = "Couldn't review the invitation. Nothing was saved.";
	const body = await request<Partial<InvitedSpaceReview>>(
		`${one(space, id)}/review`,
		failure,
		post(returning ? { returning } : {}),
		{ deadlineMs: REVIEW_DEADLINE_MS },
	);
	if (typeof body.digest !== "string" || !Array.isArray(body.devices) || !body.device)
		throw new SpaceAccessError(failure);
	return body as InvitedSpaceReview;
}

export async function approveSpaceInvitation(
	space: ManagedSpace,
	id: string,
	approval: {
		digest: string;
		replaces: string | null;
		adminDevicesUpgraded: boolean;
		returning: readonly string[];
	},
) {
	const failure = "Couldn't confirm the approval.";
	const body = await request<{ result?: unknown }>(
		`${one(space, id)}/approve`,
		failure,
		post(approval),
		{ deadlineMs: SAVE_DEADLINE_MS },
	);
	if (body.result !== "added" && body.result !== "waiting_for_sign_in")
		throw new SpaceAccessError(failure, undefined, "space_access_unconfirmed");
	return body.result;
}
