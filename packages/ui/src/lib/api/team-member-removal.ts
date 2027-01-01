/* Viewer calls for removing a person from one Team, and for Teams whose
 * coordinator group is a conflict. Answers are checked before use, and only
 * known error codes reach the UI. */

import { type Follow, followWork } from "./admin-work";
import { fetchJson, readJsonPayload } from "./internal";
import {
	isOwnEntries,
	isOwnEntriesResult,
	isSpaceDevices,
	type OwnEntries,
	type OwnEntriesResult,
	type OwnEntryDecision,
	type SpaceDevice,
} from "./team-member-removal-own-entries";
import {
	type EmailInvitations,
	type EndedTeamAccess,
	isEmailInvitations,
	isEndedTeamAccess,
	isTeamAccess,
	type TeamAccess,
} from "./team-member-removal-team-access";

export const TEAM_MEMBER_REMOVAL_ERROR_CODES = [
	"invalid_input",
	"coordinator_admin_required",
	"team_not_found",
	"team_not_linked",
	"team_link_conflict",
	"team_coordinator_not_configured",
	"member_not_found",
	"member_unknown_here",
	"member_already_removed",
	"cannot_remove_yourself",
	"invitations_unavailable",
	"removal_preview_stale",
	"coordinator_unavailable",
	"rate_limited",
	"team_member_removal_failed",
] as const;

export type TeamMemberRemovalErrorCode = (typeof TEAM_MEMBER_REMOVAL_ERROR_CODES)[number];

const KNOWN_ERRORS = new Set<string>(TEAM_MEMBER_REMOVAL_ERROR_CODES);

export class TeamMemberRemovalApiError extends Error {
	constructor(
		readonly statusCode: number,
		readonly errorCode: TeamMemberRemovalErrorCode,
		/** With `member_already_removed`: every Space was read and nothing in them is left to end. */
		readonly accessChecked = false,
	) {
		super(errorCode);
		this.name = "TeamMemberRemovalApiError";
	}
}

export interface TeamMemberRemovalPreview {
	teamName: string;
	identityId: string;
	displayName: string;
	devices: Array<{ deviceId: string; displayName: string }>;
	pendingInvitations: Array<{ inviteId: string; createdAt: string; expiresAt: string }>;
	expectedDigest: string;
	/** The person is removed already, but their devices still have access of their own. */
	alreadyRemoved?: boolean;
	/** Only in a group whose Spaces the coordinator manages. */
	ownEntries?: OwnEntries;
	/** What the coordinator ends when it records the removal. Only in such a group. */
	teamAccess?: TeamAccess;
	/** Left out when the coordinator says nothing about them. */
	emailInvitations?: EmailInvitations;
	/** The coordinator offers email invitations. */
	canInviteByEmail?: boolean;
	/** Sent back with the decisions, so that the coordinator can remember what is kept. */
	keepReview?: string;
}

/** What happened to one invitation. `unknown`: the revoke failed and can be retried. */
export type TeamInvitationRevokeResult =
	| "revoked"
	| "already_revoked"
	| "accepted"
	| "not_found"
	| "not_pending"
	| "unknown";

const REVOKE_RESULTS = new Set<string>([
	"revoked",
	"already_revoked",
	"accepted",
	"not_found",
	"not_pending",
	"unknown",
]);

export interface TeamMemberRemovalCommit {
	invitations: Array<{ inviteId: string; result: TeamInvitationRevokeResult }>;
	/** False when this device could not enforce the removal yet. */
	appliedHere: boolean;
	/** A device may still have access of its own to a Space. */
	incomplete?: boolean;
	/** Only in a group whose Spaces the coordinator manages. Null when nobody could check. */
	ownEntries?: OwnEntriesResult | null;
	/** Kept access that the coordinator didn't remember, so admin devices still list it. */
	stillListed?: SpaceDevice[];
	/** What the coordinator says it ended. Null when that couldn't be read. */
	teamAccess?: EndedTeamAccess | null;
	/** What the coordinator says it did with invitations that name the person by email. */
	emailInvitations?: EmailInvitations;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);

function failed(status: number): never {
	throw new TeamMemberRemovalApiError(status, "team_member_removal_failed");
}

const DEADLINE_MS = 90_000;

async function post(path: string, body: unknown, follow: Follow = {}): Promise<unknown> {
	const { response, payload } = await followWork(
		async ({ headers, signal }) => {
			const sent = await fetch(path, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify(body),
				signal,
			});
			return { response: sent, ...(await readJsonPayload<unknown>(sent)) };
		},
		follow,
		DEADLINE_MS,
	).catch(() => failed(0));
	if (!response.ok) {
		const code = isObject(payload) && typeof payload.error === "string" ? payload.error : "";
		throw new TeamMemberRemovalApiError(
			response.status,
			KNOWN_ERRORS.has(code) ? (code as TeamMemberRemovalErrorCode) : "team_member_removal_failed",
			isObject(payload) && payload.accessChecked === true,
		);
	}
	return payload;
}

const teamPath = (teamId: string) =>
	`/api/sync/recipient-policy/v1/teams/${encodeURIComponent(teamId)}`;

/** A part of an answer that older answers and unadopted groups don't have. */
function optional<T>(value: unknown, is: (item: unknown) => item is T): T | undefined {
	if (value === undefined) return undefined;
	if (!is(value)) failed(200);
	return value;
}

function parseInvitationResults(value: unknown): TeamMemberRemovalCommit["invitations"] | null {
	if (!Array.isArray(value)) return null;
	const rows = value.filter(
		(row): row is { inviteId: string; result: TeamInvitationRevokeResult } =>
			isObject(row) && isText(row.inviteId) && REVOKE_RESULTS.has(String(row.result)),
	);
	return rows.length === value.length ? rows : null;
}

export interface RemovableMember {
	identityId: string;
	displayName: string;
}

/**
 * Who can be removed from the Team as the coordinator has it, also without a record on this
 * device. Null when it keeps no member list for the Team.
 */
export async function loadRemovableMembers(
	{ teamId }: { teamId: string },
	follow?: Follow,
): Promise<RemovableMember[] | null> {
	const payload = await post(`${teamPath(teamId)}/member-removals/people`, {}, follow);
	if (!isObject(payload) || payload.state !== "listed") failed(200);
	const { people } = payload;
	if (people === null) return null;
	if (!Array.isArray(people)) failed(200);
	return people.map((person) => {
		if (!isObject(person) || !isText(person.identityId) || !isText(person.displayName)) failed(200);
		return { identityId: person.identityId, displayName: person.displayName };
	});
}

/** Reviews removing the person: their devices, the Team's pending invitations and a digest. */
export async function previewTeamMemberRemoval(
	input: { teamId: string; identityId: string },
	follow?: Follow,
): Promise<TeamMemberRemovalPreview> {
	const { teamId, identityId } = input;
	const payload = await post(`${teamPath(teamId)}/member-removals/preview`, { identityId }, follow);
	if (
		!isObject(payload) ||
		payload.state !== "ready" ||
		payload.identityId !== input.identityId ||
		!isText(payload.teamName) ||
		!isText(payload.displayName) ||
		!isText(payload.expectedDigest) ||
		!Array.isArray(payload.devices) ||
		!Array.isArray(payload.pendingInvitations)
	)
		failed(200);
	const devices = payload.devices.filter(
		(device): device is TeamMemberRemovalPreview["devices"][number] =>
			isObject(device) && isText(device.deviceId) && typeof device.displayName === "string",
	);
	const pendingInvitations = payload.pendingInvitations.filter(
		(invite): invite is TeamMemberRemovalPreview["pendingInvitations"][number] =>
			isObject(invite) &&
			isText(invite.inviteId) &&
			isText(invite.createdAt) &&
			isText(invite.expiresAt),
	);
	if (
		devices.length !== payload.devices.length ||
		pendingInvitations.length !== payload.pendingInvitations.length
	)
		failed(200);
	const ownEntries = optional(payload.ownEntries, isOwnEntries);
	const teamAccess = optional(payload.teamAccess, isTeamAccess);
	const emailInvitations = optional(payload.emailInvitations, isEmailInvitations);
	return {
		...(ownEntries ? { ownEntries } : {}),
		...(teamAccess ? { teamAccess } : {}),
		...(emailInvitations ? { emailInvitations } : {}),
		...(payload.canInviteByEmail === true ? { canInviteByEmail: true } : {}),
		...(isText(payload.keepReview) ? { keepReview: payload.keepReview } : {}),
		...(payload.alreadyRemoved === true ? { alreadyRemoved: true } : {}),
		teamName: payload.teamName,
		identityId: input.identityId,
		displayName: payload.displayName,
		devices,
		pendingInvitations,
		expectedDigest: payload.expectedDigest,
	};
}

function parseCommit(payload: unknown): TeamMemberRemovalCommit {
	if (!isObject(payload) || typeof payload.appliedHere !== "boolean") failed(200);
	if (payload.state !== "removed" && payload.state !== "incomplete") failed(200);
	const invitations = parseInvitationResults(payload.invitations);
	if (!invitations) failed(200);
	// Null says that nobody could check the devices' own access.
	const ownEntries =
		payload.ownEntries === null ? null : optional(payload.ownEntries, isOwnEntriesResult);
	const teamAccess =
		payload.teamAccess === null ? null : optional(payload.teamAccess, isEndedTeamAccess);
	const stillListed = optional(payload.stillListed, isSpaceDevices);
	const emailInvitations = optional(payload.emailInvitations, isEmailInvitations);
	return {
		invitations,
		...(stillListed ? { stillListed } : {}),
		appliedHere: payload.appliedHere,
		...(payload.state === "incomplete" ? { incomplete: true } : {}),
		...(ownEntries === undefined ? {} : { ownEntries }),
		...(teamAccess === undefined ? {} : { teamAccess }),
		...(emailInvitations ? { emailInvitations } : {}),
	};
}

/** Removes the person if the reviewed preview is unchanged, and revokes the chosen invitations. */
export async function commitTeamMemberRemoval(
	input: {
		teamId: string;
		identityId: string;
		expectedDigest: string;
		revokeInvitationIds: string[];
		ownEntryDecisions?: OwnEntryDecision[];
		keepReview?: string;
	},
	follow?: Follow,
): Promise<TeamMemberRemovalCommit> {
	const body = {
		identityId: input.identityId,
		expectedDigest: input.expectedDigest,
		revokeInvitationIds: input.revokeInvitationIds,
		...(input.ownEntryDecisions ? { ownEntryDecisions: input.ownEntryDecisions } : {}),
		...(input.keepReview ? { keepReview: input.keepReview } : {}),
	};
	const payload = await post(`${teamPath(input.teamId)}/member-removals/commit`, body, follow);
	return parseCommit(payload);
}

/** Retries revoking invitations whose revoke failed. Only ones still pending are revoked. */
export async function retryTeamInvitationRevokes(
	input: { teamId: string; inviteIds: string[] },
	follow?: Follow,
): Promise<TeamMemberRemovalCommit["invitations"]> {
	const { teamId, inviteIds } = input;
	const payload = await post(`${teamPath(teamId)}/invitations/revoke`, { inviteIds }, follow);
	if (!isObject(payload) || payload.state !== "revoked") failed(200);
	const invitations = parseInvitationResults(payload.invitations);
	if (!invitations) failed(200);
	return invitations;
}

/**
 * Teams whose coordinator group is a conflict. Throws when the list cannot be
 * read, including when it takes longer than the shared read deadline.
 */
export async function loadTeamGroupConflicts(
	options: { signal?: AbortSignal } = {},
): Promise<string[]> {
	let payload: unknown;
	try {
		payload = await fetchJson<unknown>(
			"/api/sync/recipient-policy/v1/team-coordinator-link-conflicts",
			{ signal: options.signal },
		);
	} catch {
		throw new Error("team_group_conflicts_unavailable");
	}
	if (!isObject(payload) || !Array.isArray(payload.teamIds))
		throw new Error("team_group_conflicts_unavailable");
	return payload.teamIds.filter(isText);
}
