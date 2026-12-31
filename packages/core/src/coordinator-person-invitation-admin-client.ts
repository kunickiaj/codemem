/*
 * An admin's listing and cancelling of person invitations, with the admin secret. Every answer is
 * checked against what was asked, only the fields of an invitation that an admin may see are
 * passed on, and only known error codes, so remote text never reaches diagnostics. Nothing in the
 * CLI or the Viewer calls this yet.
 */

import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import { capture } from "./coordinator-auth-link-input.js";
import {
	PERSON_INVITATION_VERSION,
	PERSON_INVITATIONS_PATH,
	type PersonInvitation,
} from "./coordinator-person-invitation.js";
import type { CoordinatorAdminTarget } from "./coordinator-team-member-removal-admin-client.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";
import { buildBaseUrl, requestJson } from "./sync-http-client.js";

/** A group keeps its ended invitations, so a list only grows. */
const MAX_RESPONSE_BYTES = 16_000_000;
const KNOWN_ERRORS = new Set([
	"admin_not_configured",
	"missing_admin_header",
	"invalid_admin_secret",
	"rate_limited",
	"invalid_input",
	"unsupported_version",
	"person_invitations_unavailable",
]);

export type AdminCancelledPersonInvitation =
	| { status: "cancelled"; invitation: PersonInvitation }
	/** The invitation was approved first, and stays approved. */
	| { status: "approved" }
	| { status: "not_found" };

function invalid(): never {
	throw new Error("person_invitation_response_invalid");
}

function remoteFailure(status: number, error: unknown): never {
	const code =
		typeof error === "string" && KNOWN_ERRORS.has(error) ? error : "coordinator_unavailable";
	throw new RemoteCoordinatorRequestError(status, code);
}

async function adminRequest(
	target: CoordinatorAdminTarget,
	method: "GET" | "POST",
	path: string,
	body?: Record<string, unknown>,
) {
	if (!target.adminSecret) throw new Error("Admin secret required.");
	target.work?.countRequest();
	const [status, payload] = await requestJson(method, `${buildBaseUrl(target.remoteUrl)}${path}`, {
		headers: { "X-Codemem-Coordinator-Admin": target.adminSecret },
		body,
		timeoutS: target.timeoutS ?? 5,
		maxResponseBytes: MAX_RESPONSE_BYTES,
	});
	return { status, payload };
}

const isTime = (value: unknown): value is string =>
	typeof value === "string" && Number.isFinite(Date.parse(value));

const STATES = new Set(["invited", "claimed", "approved", "cancelled"]);

/** The invitation, when it is one of the group's and its fields agree with its state. */
function invitationFrom(value: unknown, groupId: string): PersonInvitation {
	const item = capture(value, [
		"invitation_id",
		"group_id",
		"destination_kind",
		"destination_id",
		"intended_email",
		"state",
		"created_at",
		"expires_at",
		"cancelled_at",
	]);
	if (!item || item.group_id !== groupId) invalid();
	const { state, intended_email: email, cancelled_at: cancelledAt } = item;
	if (typeof state !== "string" || !STATES.has(state)) invalid();
	const pending = state === "invited" || state === "claimed";
	const valid =
		isStrictRecipientPolicyId(item.invitation_id) &&
		(item.destination_kind === "team" || item.destination_kind === "space") &&
		isStrictRecipientPolicyId(item.destination_id) &&
		(pending ? typeof email === "string" && email !== "" : email === null) &&
		(state === "cancelled" ? isTime(cancelledAt) : cancelledAt === null) &&
		isTime(item.created_at) &&
		isTime(item.expires_at);
	if (!valid) invalid();
	return item as unknown as PersonInvitation;
}

/** The group's invitations, newest first, as the coordinator lists them. */
export async function coordinatorListPersonInvitationsAction(
	target: CoordinatorAdminTarget,
	{ groupId }: { groupId: string },
): Promise<PersonInvitation[]> {
	if (!isStrictRecipientPolicyId(groupId)) throw new Error("invalid_input");
	const query = `version=${PERSON_INVITATION_VERSION}&group_id=${encodeURIComponent(groupId)}`;
	const { status, payload } = await adminRequest(
		target,
		"GET",
		`${PERSON_INVITATIONS_PATH}?${query}`,
	);
	if (status !== 200) remoteFailure(status, payload?.error);
	if (payload?.version !== PERSON_INVITATION_VERSION || !Array.isArray(payload.items)) invalid();
	const items = payload.items.map((item) => invitationFrom(item, groupId));
	if (new Set(items.map((item) => item.invitation_id)).size !== items.length) invalid();
	return items;
}

/**
 * Cancels an invitation that is open or waiting for approval. Cancelling it again answers the
 * same. A request that fails may still have cancelled it, so list to find out.
 */
export async function coordinatorCancelPersonInvitationAction(
	target: CoordinatorAdminTarget,
	{ groupId, invitationId }: { groupId: string; invitationId: string },
): Promise<AdminCancelledPersonInvitation> {
	if (!isStrictRecipientPolicyId(groupId) || !isStrictRecipientPolicyId(invitationId))
		throw new Error("invalid_input");
	const { status, payload } = await adminRequest(
		target,
		"POST",
		`${PERSON_INVITATIONS_PATH}/cancel`,
		{ version: PERSON_INVITATION_VERSION, group_id: groupId, invitation_id: invitationId },
	);
	const error = payload?.error;
	if (status === 409 && error === "invitation_approved") return { status: "approved" };
	if (status === 404 && error === "invitation_not_found") return { status: "not_found" };
	if (status !== 200) remoteFailure(status, error);
	if (payload?.version !== PERSON_INVITATION_VERSION) invalid();
	const invitation = invitationFrom(payload.invitation, groupId);
	if (invitation.invitation_id !== invitationId || invitation.state !== "cancelled") invalid();
	return { status: "cancelled", invitation };
}
