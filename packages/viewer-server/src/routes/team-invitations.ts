import {
	type AdminWork,
	CoordinatorAccessEditError,
	coordinatorCancelPersonInvitationAction,
	coordinatorCopyPersonInvitationLinkAction,
	coordinatorCreatePersonInvitationAction,
	coordinatorListPersonInvitationsAction,
	coordinatorListWaitingApprovalsAction,
	isStrictRecipientPolicyId,
	RemoteCoordinatorRequestError,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import {
	answer,
	coordinatorFor,
	groupState,
	Refused,
	type SpaceAccessRouteOptions,
} from "./space-access.js";
import {
	approveInvitedToSpace,
	type InvitationSpace,
	reviewInvitedToSpace,
	servesSpaceInvitations,
	waitingForSpace,
} from "./space-invitation-review.js";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";
import { managedGroup, signedTarget } from "./team-access.js";
import {
	approveInvitedPerson,
	type InvitationGroup,
	type InvitationTeam,
	reviewInvitedPerson,
} from "./team-invitation-review.js";

/*
 * Email invitations to a Team, in a group whose Spaces the coordinator manages. The coordinator
 * sends no email: the admin copies the link and sends it. A link lets its holder open the
 * invitation, so the network guard refuses every request here on a network Viewer. A Space's
 * invitations can only be reviewed and approved here.
 */

export const TEAM_INVITATIONS_PATH = "/api/sync/team-invitations";
const ONE = `${TEAM_INVITATIONS_PATH}/:team_id`;
const INVITATION = `${ONE}/:invitation_id`;
export const SPACE_INVITATIONS_PATH = "/api/sync/space-invitations";
const SPACE = `${SPACE_INVITATIONS_PATH}/:group_id/:space_id`;
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const REFUSED: Record<string, string> = {
	destination_unavailable: "The coordinator can't share this Team now. Reload the page.",
	person_invitation_sign_in_unavailable:
		"The coordinator has no sign-in set up, so it can't create invitation links.",
	person_invitations_off: "Email invitations are turned off on the coordinator.",
	person_invitations_unavailable:
		"The coordinator can't handle email invitations. Update the coordinator.",
	invalid_expires_at:
		"The coordinator rejected the expiry time. Check the clock on this device and on the coordinator.",
	invalid_input: "Enter an email address.",
	invitation_approved: "This invitation was already approved. Reload the page.",
	invitation_not_found: "This invitation no longer exists. Reload the page.",
	invitation_link_unavailable:
		"This link can't be copied. Cancel the invitation, then invite the person again.",
};

/**
 * Runs one change. A refusal says why. Anything else may have reached the coordinator, so the
 * admin is told to read the list instead of trying again.
 */
async function changing<T>(run: () => Promise<T>, unconfirmed: string): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof RemoteCoordinatorRequestError)) {
			throw new Refused("unconfirmed", { detail: unconfirmed });
		}
		const detail = REFUSED[error.code];
		if (detail) throw new Refused("refused", { detail });
		throw new Refused("unconfirmed", { detail: unconfirmed });
	}
}

type Opened = InvitationTeam;

/** A coordinator without these routes, or one whose storage for them isn't in place. */
const withoutInvitations = (error: unknown) =>
	error instanceof RemoteCoordinatorRequestError &&
	(error.status === 404 || error.code === "person_invitations_unavailable");

/** The first-time people who are approved and still have to sign in. Null when it can't be read. */
async function waitingIds({ coordinator, groupId }: InvitationGroup): Promise<Set<string> | null> {
	const target = signedTarget(coordinator);
	if (!target) return null;
	try {
		const waiting = await coordinatorListWaitingApprovalsAction(target, { groupId });
		return new Set(waiting.map(({ invitationId }) => invitationId));
	} catch (error) {
		// A coordinator that can't approve yet still lists and cancels.
		if (error instanceof CoordinatorAccessEditError) return null;
		throw error;
	}
}

/** The destination's invitations that haven't ended. Null without email invitations. */
async function openInvitations(opened: InvitationGroup, destination: string, id: string) {
	const { coordinator, groupId } = opened;
	const { remoteUrl, adminSecret, work } = coordinator;
	const target = { remoteUrl, adminSecret, work };
	const all = await coordinatorListPersonInvitationsAction(target, { groupId }).catch((error) => {
		if (withoutInvitations(error)) return null;
		throw error;
	});
	return (
		all?.filter(
			({ destination_kind: kind, destination_id: to, state }) =>
				kind === destination && to === id && (state === "invited" || state === "claimed"),
		) ?? null
	);
}

/** The Team's invitations that haven't ended, newest first. */
async function list(opened: Opened) {
	const open = await openInvitations(opened, "team", opened.teamId);
	if (!open) return { available: false };
	// Also says whether anyone can be approved, without which an invitation leads nowhere.
	const waiting = await waitingIds(opened);
	const statusOf = (id: string, state: string) => {
		if (state === "invited") return "invited";
		if (!waiting) return "signed_in";
		return waiting.has(id) ? "waiting_for_sign_in" : "needs_approval";
	};
	return {
		available: true,
		canInvite: waiting !== null,
		items: open.map((item) => ({
			invitationId: item.invitation_id,
			email: item.intended_email,
			expiresAt: item.expires_at,
			status: statusOf(item.invitation_id, item.state),
		})),
	};
}

async function create({ coordinator, groupId, teamId }: Opened, email: unknown) {
	if (typeof email !== "string" || email.length > 320 || !email.includes("@"))
		throw new Refused("refused", { detail: REFUSED.invalid_input });
	const { remoteUrl, adminSecret, work } = coordinator;
	const { invitation, link } = await changing(
		() =>
			coordinatorCreatePersonInvitationAction(
				{ remoteUrl, adminSecret, work },
				{
					groupId,
					destinationKind: "team",
					destinationId: teamId,
					email,
					expiresAt: new Date(Date.now() + LIFETIME_MS).toISOString(),
				},
			),
		"The coordinator didn't confirm the invitation. Check the list of invitations before you invite this person again.",
	);
	return { invitationId: invitation.invitation_id, link };
}

/** The coordinator checks only the group, so another Team's invitation has to stop here. */
async function ofTeam({ coordinator, groupId, teamId }: Opened, invitationId: string) {
	if (!isStrictRecipientPolicyId(invitationId)) throw new Refused("invalid_input");
	const { remoteUrl, adminSecret, work } = coordinator;
	const target = { remoteUrl, adminSecret, work };
	const all = await coordinatorListPersonInvitationsAction(target, { groupId });
	const found = all.some(
		(item) =>
			item.invitation_id === invitationId &&
			item.destination_kind === "team" &&
			item.destination_id === teamId,
	);
	if (!found) throw new Refused("refused", { detail: REFUSED.invitation_not_found });
	return { target, ids: { groupId, invitationId } };
}

function registerApproval(app: Hono, team: (c: Context, work: AdminWork) => Promise<Opened>) {
	app.post(`${INVITATION}/review`, (c) =>
		answer(c, async (work) =>
			reviewInvitedPerson(await team(c, work), c.req.param("invitation_id")),
		),
	);
	app.post(`${INVITATION}/approve`, (c) =>
		answer(c, async (work) => {
			const body = await parseViewerJsonBody(c);
			return approveInvitedPerson(await team(c, work), c.req.param("invitation_id"), body);
		}),
	);
}

/** The people who signed in from a Space's invitations, for the admin to approve. */
async function signedInToSpace(space: InvitationSpace) {
	const open = await openInvitations(space, "space", space.spaceId);
	const claimed = open?.filter(({ state }) => state === "claimed") ?? [];
	const [first] = claimed;
	const waiting = first ? await waitingForSpace(space) : null;
	if (!first || !waiting || !(await servesSpaceInvitations(space, first.invitation_id)))
		return { available: false };
	return {
		available: true,
		items: claimed.map((item) => ({
			invitationId: item.invitation_id,
			email: item.intended_email,
			expiresAt: item.expires_at,
			status: waiting.has(item.invitation_id) ? "waiting_for_sign_in" : "needs_approval",
		})),
	};
}

function registerSpaceInvitations(
	app: Hono,
	coordinator: (work: AdminWork) => ReturnType<typeof coordinatorFor>,
) {
	/** The Space in its adopted group, or null when this device can't approve anyone to it. */
	const open = async (c: Context, work: AdminWork): Promise<InvitationSpace | null> => {
		const groupId = c.req.param("group_id") ?? "";
		const spaceId = c.req.param("space_id") ?? "";
		if (!isStrictRecipientPolicyId(groupId) || !isStrictRecipientPolicyId(spaceId))
			throw new Refused("invalid_input");
		const configured = coordinator(work);
		if (!configured?.groups.includes(groupId)) return null;
		const state = await groupState(configured, groupId);
		// Nothing says what the group is, as when the coordinator can't be reached.
		if (!state) throw new Refused("unavailable");
		return state === "adopted" ? { coordinator: configured, groupId, spaceId } : null;
	};
	const requireOpen = async (c: Context, work: AdminWork) => {
		const opened = await open(c, work);
		if (!opened) throw new Refused("group_not_adopted");
		return opened;
	};
	app.get(SPACE, (c) =>
		answer(c, async (work) => {
			const opened = await open(c, work);
			return opened ? signedInToSpace(opened) : { available: false };
		}),
	);
	app.post(`${SPACE}/:invitation_id/review`, (c) =>
		answer(c, async (work) => {
			const body = await parseViewerJsonBody(c);
			const space = await requireOpen(c, work);
			return reviewInvitedToSpace(space, c.req.param("invitation_id"), body);
		}),
	);
	app.post(`${SPACE}/:invitation_id/approve`, (c) =>
		answer(c, async (work) => {
			const body = await parseViewerJsonBody(c);
			const space = await requireOpen(c, work);
			return approveInvitedToSpace(space, c.req.param("invitation_id"), body);
		}),
	);
}

export function teamInvitationAdminRoutes(
	getStore: StoreFactory,
	options: SpaceAccessRouteOptions = {},
) {
	const app = new Hono();
	/** The Team in its adopted group, or null when there is nothing to invite to here. */
	const open = async (c: Context, work: AdminWork): Promise<Opened | null> => {
		const teamId = c.req.param("team_id") ?? "";
		if (!isStrictRecipientPolicyId(teamId)) throw new Refused("invalid_input");
		const coordinator = coordinatorFor(getStore, options, work);
		if (!coordinator) return null;
		const groupId = await managedGroup(coordinator, teamId);
		return groupId ? { coordinator, groupId, teamId } : null;
	};
	const requireOpen = async (c: Context, work: AdminWork) => {
		const opened = await open(c, work);
		if (!opened) throw new Refused("group_not_adopted");
		return opened;
	};
	const named = async (c: Context, work: AdminWork) =>
		ofTeam(await requireOpen(c, work), c.req.param("invitation_id") ?? "");
	app.get(ONE, (c) =>
		answer(c, async (work) => {
			const opened = await open(c, work);
			return opened ? list(opened) : { available: false };
		}),
	);
	app.post(ONE, (c) =>
		answer(c, async (work) => {
			const body = await parseViewerJsonBody(c);
			return create(await requireOpen(c, work), body?.email);
		}),
	);
	app.post(`${INVITATION}/link`, (c) =>
		answer(c, async (work) => {
			const { target, ids } = await named(c, work);
			const link = await changing(
				() => coordinatorCopyPersonInvitationLinkAction(target, ids),
				"The coordinator couldn't be reached. Try again.",
			);
			return { link };
		}),
	);
	app.post(`${INVITATION}/cancel`, (c) =>
		answer(c, async (work) => {
			const { target, ids } = await named(c, work);
			const result = await changing(
				() => coordinatorCancelPersonInvitationAction(target, ids),
				"The coordinator didn't confirm the cancellation. Check the list of invitations.",
			);
			return { status: result.status };
		}),
	);
	registerApproval(app, requireOpen);
	registerSpaceInvitations(app, (work) => coordinatorFor(getStore, options, work));
	return app;
}
