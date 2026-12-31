import type { AdminWork } from "./admin-work.js";
import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import { capture } from "./coordinator-auth-link-input.js";
import type { CoordinatorTeamMemberRemoval } from "./coordinator-team-member-removals.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";
import { buildBaseUrl, requestJson } from "./sync-http-client.js";

/*
 * Admin writes for removing a person from a Team: recording the removal on the
 * coordinator, listing the Team's invitations nobody has used yet, and revoking
 * them. Every answer is checked against what was asked, and only known error
 * codes are passed on, so remote text never reaches diagnostics.
 */

export interface CoordinatorAdminTarget {
	remoteUrl: string;
	adminSecret: string;
	timeoutS?: number;
	/** Set for a change that an admin waits for, which goes on after the coordinator's limit. */
	work?: AdminWork;
}

const MAX_RESPONSE_BYTES = 2_000_000;
const KNOWN_ERRORS = new Set([
	"unauthorized",
	"rate_limited",
	"group_not_found",
	"invalid_input",
	"team_member_removal_unavailable",
	"team_member_removal_changed",
	"group_not_adopted",
	"scope_membership_authority_unavailable",
	"invite_not_found",
	"invite_consumed",
	"invite_kind_unsupported",
]);

async function adminRequest(
	target: CoordinatorAdminTarget,
	method: "GET" | "POST",
	path: string,
	body?: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> | null }> {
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

function remoteFailure(status: number, payload: Record<string, unknown> | null): never {
	const error = payload?.error;
	const code =
		typeof error === "string" && KNOWN_ERRORS.has(error) ? error : "coordinator_unavailable";
	throw new RemoteCoordinatorRequestError(status, code);
}

function invalid(): never {
	throw new Error("team_member_removal_response_invalid");
}

/** What a removal ends, or has ended, in a group whose Spaces the coordinator manages. */
export interface TeamRemovalAccess {
	/** How many times a device loses access to a Space. */
	readonly ended: number;
	/** Why another entry of the Space doesn't keep a device's access. */
	readonly lostAccess: readonly {
		readonly scopeId: string;
		readonly deviceId: string;
		readonly problem: string;
	}[];
	/** The coordinator lists only the first reasons. */
	readonly truncated: boolean;
}

/** Null for an answer that can't be read. */
function removalAccess(value: unknown): TeamRemovalAccess | null {
	const access = capture(value, ["ended", "lost_access", "truncated"]);
	if (!access || !Number.isSafeInteger(access.ended) || (access.ended as number) < 0) return null;
	if (typeof access.truncated !== "boolean" || !Array.isArray(access.lost_access)) return null;
	const lostAccess = access.lost_access.map((item) => {
		const loss = capture(item, ["scope_id", "device_id", "problem"]);
		const { scope_id: scopeId, device_id: deviceId, problem } = loss ?? {};
		return [scopeId, deviceId, problem].every((text) => typeof text === "string" && text)
			? { scopeId: scopeId as string, deviceId: deviceId as string, problem: problem as string }
			: null;
	});
	if (lostAccess.includes(null)) return null;
	return {
		ended: access.ended as number,
		lostAccess: lostAccess as TeamRemovalAccess["lostAccess"],
		truncated: access.truncated,
	};
}

/** The invitations that name the person by email. An older coordinator says nothing about them. */
export type EmailInvitations =
	| {
			readonly checked: true;
			/** How many the removal cancels, or has just cancelled. */
			readonly cancelled: number;
			/** How many of the person's invitations to a Space stay open. */
			readonly spacesOpen: number;
	  }
	/** The coordinator couldn't check them, or its answer can't be read. */
	| { readonly checked: false };

const isCount = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

function emailInvitations(value: unknown): { invitations?: EmailInvitations } {
	if (value === undefined) return {};
	const counts = capture(value, ["checked", "cancelled", "spaces_open"]);
	const { checked, cancelled, spaces_open: spacesOpen } = counts ?? {};
	if (checked !== true || !isCount(cancelled) || !isCount(spacesOpen))
		return { invitations: { checked: false } };
	return { invitations: { checked, cancelled, spacesOpen } };
}

export interface TeamRemovalPreview {
	readonly access: TeamRemovalAccess;
	/** The digest doesn't cover them. */
	readonly invitations?: EmailInvitations;
	/**
	 * Names everything that the removal would end, also what `access` doesn't list. Null from an
	 * older coordinator, which refuses a removal that is sent with one.
	 */
	readonly digest: string | null;
}

/** What recording the removal would end. Writes nothing. Only an adopted group has an answer. */
export async function coordinatorPreviewTeamMemberRemovalAction(
	target: CoordinatorAdminTarget,
	input: { groupId: string; teamId: string; identityId: string },
): Promise<TeamRemovalPreview> {
	const path = "/v1/admin/team-member-removals/preview";
	const { status, payload } = await adminRequest(target, "POST", path, {
		group_id: input.groupId,
		team_id: input.teamId,
		identity_id: input.identityId,
	});
	if (status !== 200) remoteFailure(status, payload);
	const access = removalAccess(payload?.access);
	const digest = payload?.digest ?? null;
	if (!access || !(digest === null || (typeof digest === "string" && digest))) invalid();
	return { access, digest, ...emailInvitations(payload?.invitations) };
}

/**
 * Records that the person was removed from the Team. Recording the same removal
 * again answers with the first one. Returns the removal as the coordinator
 * stores it, and whether the group is adopted: only then the answer says which
 * access has ended. `access` is null when that part can't be read, because the
 * removal is recorded all the same. With a preview's `digest`, the coordinator records nothing and
 * answers `team_member_removal_changed` when the removal would now end something else.
 */
export async function coordinatorRecordTeamMemberRemovalAction(
	target: CoordinatorAdminTarget,
	input: {
		groupId: string;
		teamId: string;
		identityId: string;
		removedByDeviceId: string | null;
		digest?: string;
	},
): Promise<{
	status: "created" | "existing";
	removal: CoordinatorTeamMemberRemoval;
	groupAdopted: boolean;
	access: TeamRemovalAccess | null;
	invitations?: EmailInvitations;
}> {
	const { status, payload } = await adminRequest(target, "POST", "/v1/admin/team-member-removals", {
		group_id: input.groupId,
		team_id: input.teamId,
		identity_id: input.identityId,
		removed_by_device_id: input.removedByDeviceId,
		...(input.digest ? { digest: input.digest } : {}),
	});
	if (status !== 200 && status !== 201) remoteFailure(status, payload);
	const reply = capture(payload, ["version", "status", "removal"]);
	const removal = capture(reply?.removal, [
		"removal_seq",
		"group_id",
		"team_id",
		"identity_id",
		"removed_by_device_id",
		"removed_at",
	]);
	if (
		reply?.version !== 1 ||
		(reply.status !== "created" && reply.status !== "existing") ||
		!removal ||
		removal.group_id !== input.groupId ||
		removal.team_id !== input.teamId ||
		removal.identity_id !== input.identityId ||
		typeof removal.removal_seq !== "number" ||
		!Number.isSafeInteger(removal.removal_seq) ||
		removal.removal_seq < 1 ||
		typeof removal.removed_at !== "string" ||
		!Number.isFinite(Date.parse(removal.removed_at)) ||
		!(
			removal.removed_by_device_id === null ||
			isStrictRecipientPolicyId(removal.removed_by_device_id)
		)
	)
		invalid();
	return {
		status: reply.status,
		removal: removal as unknown as CoordinatorTeamMemberRemoval,
		groupAdopted: payload?.access !== undefined,
		access: removalAccess(payload?.access),
		...emailInvitations(payload?.invitations),
	};
}

/** A Team invitation nobody has accepted, revoked or let expire. No token is kept. */
export interface PendingTeamInvitation {
	inviteId: string;
	createdAt: string;
	expiresAt: string;
}

/** The invitation when it is one of the Team's and still pending; null for any other row. */
function pendingInvitation(
	item: unknown,
	input: { groupId: string; teamId: string },
	now: number,
): PendingTeamInvitation | null {
	const row = (item ?? {}) as Record<string, unknown>;
	if (row.group_id !== input.groupId) invalid();
	if (row.invite_kind !== "team_member" || row.policy_team_id !== input.teamId) return null;
	if (row.consumed_at != null || row.revoked_at != null) return null;
	const { invite_id: inviteId, expires_at: expiresAt, created_at: createdAt } = row;
	if (
		!isStrictRecipientPolicyId(inviteId) ||
		typeof expiresAt !== "string" ||
		typeof createdAt !== "string" ||
		!Number.isFinite(Date.parse(expiresAt))
	)
		invalid();
	return Date.parse(expiresAt) > now ? { inviteId, createdAt, expiresAt } : null;
}

/** The Team's pending invitations in the group, oldest first. */
export async function coordinatorListPendingTeamInvitationsAction(
	target: CoordinatorAdminTarget,
	input: { groupId: string; teamId: string; now: string },
): Promise<PendingTeamInvitation[]> {
	const { status, payload } = await adminRequest(
		target,
		"GET",
		`/v1/admin/invites?group_id=${encodeURIComponent(input.groupId)}`,
	);
	if (status !== 200) remoteFailure(status, payload);
	const items = payload?.items;
	if (!Array.isArray(items)) invalid();
	const now = Date.parse(input.now);
	const pending = items
		.map((item) => pendingInvitation(item, input, now))
		.filter((invitation): invitation is PendingTeamInvitation => invitation !== null);
	return pending.toSorted(
		(a, b) => a.createdAt.localeCompare(b.createdAt) || a.inviteId.localeCompare(b.inviteId),
	);
}

export type TeamInvitationRevocation = "revoked" | "already_revoked" | "accepted" | "not_found";

/** Revokes one Team invitation. An invitation accepted meanwhile is reported, not an error. */
export async function coordinatorRevokeTeamInvitationAction(
	target: CoordinatorAdminTarget,
	input: { groupId: string; inviteId: string },
): Promise<TeamInvitationRevocation> {
	const { status, payload } = await adminRequest(target, "POST", "/v1/admin/invites/revoke", {
		group_id: input.groupId,
		invite_id: input.inviteId,
	});
	if (status === 409 && payload?.error === "invite_consumed") return "accepted";
	if (status === 404 && payload?.error === "invite_not_found") return "not_found";
	if (status !== 200) remoteFailure(status, payload);
	const reply = capture(payload, ["version", "status", "invite_id"]);
	if (
		reply?.version !== 1 ||
		reply.invite_id !== input.inviteId ||
		(reply.status !== "revoked" && reply.status !== "already_revoked")
	)
		invalid();
	return reply.status;
}
