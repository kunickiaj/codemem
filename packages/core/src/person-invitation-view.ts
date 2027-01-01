/** What the Viewer and the CLI show of a Team invitation that someone accepted on this device. */
import type { FirstTimeJoinAccess } from "./coordinator-first-time-invitation-join-access.js";
import type { InvitationProblem } from "./person-invitation-accept.js";
import type { AcceptedInvitationState } from "./person-invitation-store-schema.js";

/** Whether this codemem accepts these links. It stays off until the whole flow has been tested. */
export const PERSON_INVITATION_LINKS_ACCEPTED: boolean = false;

export type TeamInvitationProblem = InvitationProblem | "browser_stopped" | "joined_but_ended";

export interface TeamInvitationViewV1 {
	version: 1;
	/** What the browser and the admin show too. Null while this device follows no invitation. */
	device: { name: string; shortKey: string } | null;
	invitation: {
		/** Names the invitation on this device. It isn't the link. */
		key: string;
		coordinator: string;
		state: AcceptedInvitationState;
		expiresAt: string | null;
	} | null;
	problem: TeamInvitationProblem | null;
	/** The second sign-in is open in the browser. */
	joining: boolean;
	joined: { teamName: string | null; access: FirstTimeJoinAccess | null } | null;
	/** Sync was off when codemem started, so it has to start again. */
	restartNeeded: boolean;
}

export interface TeamInvitationText {
	title: string;
	text: string;
	/** What the person can do next, or null when nothing is left to do here. */
	action: string | null;
}

/** What the person agrees to before this device follows the invitation. */
export const TEAM_INVITATION_JOIN_WARNING =
	"Accepting permanently turns off syncing without a coordinator for this device’s key, even if nobody approves you. This includes other codemem profiles that use the same key.";

/** An admin can't approve a device that somebody they already know hasn't connected to themselves. */
const OTHER_DEVICE =
	"If you already share memories with this admin on another device, use Add a device there to connect this one, and sign in with Google on both. Then tell the admin.";

const TEXTS: Record<AcceptedInvitationState, TeamInvitationText> = {
	sign_in_needed: {
		title: "Accept your invitation",
		text: "Sign in with the Google account your invitation was sent to.",
		action: "Sign in with Google",
	},
	wrong_account: {
		title: "You signed in with another account",
		text: "Use the account you were invited with.",
		action: "Sign in again",
	},
	waiting: {
		title: "Waiting for approval",
		text: `An admin needs to approve you. Until then, this device doesn’t get any of the Team’s memories. ${OTHER_DEVICE}`,
		action: "Check again",
	},
	approved: {
		title: "Your invitation was approved",
		text: "Sign in once more to join the Team.",
		action: "Sign in and join",
	},
	joined: { title: "You joined the Team", text: "", action: null },
	cancelled: {
		title: "This invitation was cancelled",
		text: `Ask the admin what to do next. ${OTHER_DEVICE}`,
		action: null,
	},
	expired: {
		title: "This invitation expired",
		text: "Ask the admin for a new invitation.",
		action: null,
	},
	unavailable: {
		title: "This invitation can’t be used",
		text: `It was cancelled, it expired, or it was accepted on another device. Ask the admin what to do next. ${OTHER_DEVICE}`,
		action: null,
	},
};

const ACCESS: Record<FirstTimeJoinAccess, string> = {
	all: "Memories shared with the Team will sync to this device.",
	some: "This device can sync memories from some of the Team’s Spaces, but not all of them.",
	waiting: "An admin still has to add this device before it gets the Team’s memories.",
	none: "The Team doesn’t share any memories yet.",
};

const PROBLEMS: Record<TeamInvitationProblem, string> = {
	invitation_unavailable: TEXTS.unavailable.text,
	approval_needed: "An admin has to approve you again. Check again later.",
	sign_in_again: "That sign-in ended. Sign in again.",
	try_again_later: "Too many requests were sent. Try again in a few minutes.",
	address_refused:
		"codemem doesn’t connect to this invitation’s address, because it is in a private network. Ask the admin to check the link.",
	unsupported:
		"This coordinator doesn’t support the invitation. Ask the admin to check the link or update the coordinator.",
	unknown: "codemem couldn’t reach the coordinator. Check your connection, then try again.",
	device_not_ready:
		"codemem couldn’t prepare this device. It may use another coordinator by now, or codemem can’t write to its keys folder or its database.",
	setup_failed:
		"You’re on the Team, but codemem couldn’t finish the setup on this device. Check that its config file can be changed, then check again.",
	browser_stopped: "The sign-in wasn’t finished in the browser. Sign in again.",
	joined_but_ended:
		"Your access to this Team has ended since you joined. Ask the admin to add you.",
};

export const teamInvitationProblemText = (problem: TeamInvitationProblem | null): string | null =>
	problem && PROBLEMS[problem];

/** A join that only this device's setup still misses can't sign in again. It checks again. */
export function teamInvitationText({
	invitation,
	joined,
	problem,
	restartNeeded,
}: Pick<
	TeamInvitationViewV1,
	"invitation" | "joined" | "problem" | "restartNeeded"
>): TeamInvitationText | null {
	if (!invitation) return null;
	const shown = TEXTS[invitation.state];
	if (problem === "setup_failed")
		return { title: "Finish setting up this device", text: "", action: "Check again" };
	if (invitation.state !== "joined") return shown;
	const access = joined?.access ? ACCESS[joined.access] : "";
	const restart = restartNeeded ? "Restart codemem to start syncing." : "";
	return {
		title: joined?.teamName ? `You joined ${joined.teamName}` : shown.title,
		text: [access, restart].filter(Boolean).join(" "),
		action: null,
	};
}
