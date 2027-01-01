import { sendWithin, withoutWaiting } from "./admin-work.js";
import type { TeamAccessTarget } from "./coordinator-access-edit-client.js";
import {
	isRequestLimit,
	RemoteCoordinatorRequestError,
	readCoordinatorGroupAccess,
} from "./coordinator-actions.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { coordinatorListWaitingApprovalsAction } from "./coordinator-person-invitation-review-client.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import {
	type CoordinatorAdminTarget,
	coordinatorListPendingTeamInvitationsAction,
	coordinatorPreviewTeamMemberRemovalAction,
	coordinatorRecordTeamMemberRemovalAction,
	coordinatorRevokeTeamInvitationAction,
	type EmailInvitations,
	type PendingTeamInvitation,
	type TeamInvitationRevocation,
	type TeamRemovalAccess,
} from "./coordinator-team-member-removal-admin-client.js";
import type { CoordinatorTeamMemberRemoval } from "./coordinator-team-member-removals.js";
import type { Database } from "./db.js";
import { rememberKept, reviewForKeeping, spaceDeviceKey } from "./kept-access-client.js";
import {
	decisionsMatch,
	type OwnEntries,
	type OwnEntriesResult,
	type OwnEntryDecision,
	readPersonAccess,
	type SpaceDevice,
	takeOutOwnEntries,
} from "./own-space-entries.js";
import { readableName } from "./readable-name.js";
import { recipientPolicyDigest } from "./recipient-policy-identifiers.js";
import type { SpaceAccessContext } from "./space-access-edit.js";
import {
	isTeamMemberRemoved,
	teamCoordinatorLinkState,
	teamMemberRemovalCoordinatorKey,
} from "./team-member-removal-lookup.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { type RosterMember, readRosterMembers } from "./team-member-removal-roster.js";
import {
	type DevicesThere,
	devicesThere,
	isDeviceOfPerson,
	type LostThroughTeam,
	lostThroughTeam,
	type NamedDevice,
	type TeamAccess,
	teamAccessOf,
} from "./team-removal-access.js";
import { refreshTeamRosters } from "./team-roster-copy.js";

/*
 * Removing a person from one Team, reviewed first. The preview names the
 * person, the devices that lose the Team's Projects and the Team's pending
 * invitations, and binds them in a digest. The commit runs only for an
 * unchanged preview: it records the removal on the coordinator, revokes the
 * invitations the admin chose, and applies the removal on this machine. A
 * removal is permanent for that identity, so the person can come back only
 * through a new Team invitation, under a new identity.
 *
 * In a group whose Spaces the coordinator manages, recording the removal ends
 * the access that the Team gave, and cancels the invitations that name the
 * person by email. The preview names the access and counts the invitations. The
 * person's devices can also have their own entries. The preview lists them, the admin decides about each
 * one, and the commit takes them out after it has recorded the removal. It
 * says `removed` only when none is left that the admin didn't keep. A removal
 * that stopped halfway can be run again.
 */

const PREVIEW_DIGEST_DOMAIN = "team-member-removal-preview-v1";

export type TeamMemberRemovalRejection =
	| "invalid_input"
	| "team_not_found"
	| "team_not_linked"
	| "team_link_conflict"
	| "team_coordinator_not_configured"
	/** The coordinator's roster doesn't have the person. */
	| "member_not_found"
	/** This device has no record of them in the Team, and there is no roster to ask. */
	| "member_unknown_here"
	| "member_already_removed"
	| "cannot_remove_yourself"
	| "invitations_unavailable"
	| "removal_preview_stale"
	| "coordinator_unavailable"
	| "rate_limited";

export interface TeamMemberRemovalPreview {
	state: "ready";
	teamId: string;
	teamName: string;
	identityId: string;
	displayName: string;
	devices: readonly NamedDevice[];
	pendingInvitations: PendingTeamInvitation[];
	/** The person is removed already, but their devices still have entries of their own. */
	alreadyRemoved?: true;
	/** Only in a group whose Spaces the coordinator manages. */
	ownEntries?: OwnEntries;
	/** What the coordinator ends when it records the removal. Only in such a group. */
	teamAccess?: TeamAccess;
	/**
	 * What the removal does with invitations that name the person by email. Left out when the
	 * coordinator says nothing about them. They can change until the removal, and don't stop it.
	 */
	emailInvitations?: EmailInvitations;
	/** The coordinator offers email invitations. Left out when it doesn't, or didn't say. */
	canInviteByEmail?: true;
	/**
	 * Pass it back with the decisions, so that the coordinator can remember the entries that the
	 * admin keeps. Left out when it can't.
	 */
	keepReview?: string;
	expectedDigest: string;
}

export interface TeamMemberRemovalContext {
	/** The configured coordinator. Removal needs the admin secret. */
	coordinator: CoordinatorAdminTarget & { groupIds: readonly string[] };
	localIdentityId: string | null;
	localDeviceId: string | null;
	/** Signs the requests that change a Space. Needed in a group whose Spaces the coordinator manages. */
	signer?: Omit<AccessAdminTarget["device"], "deviceId">;
	now?: () => string;
	actions?: {
		listPendingInvitations?: typeof coordinatorListPendingTeamInvitationsAction;
		recordRemoval?: typeof coordinatorRecordTeamMemberRemovalAction;
		revokeInvitation?: typeof coordinatorRevokeTeamInvitationAction;
		readGroupAccess?: typeof readCoordinatorGroupAccess;
	};
}

export type TeamMemberRemovalPreviewResult = TeamMemberRemovalPreview | TeamMemberRemovalRefusal;

export interface TeamMemberRemovalRefusal {
	state: "rejected";
	error: TeamMemberRemovalRejection;
	/**
	 * Only with `member_already_removed`: every active Space was read. None names the person or has
	 * an own entry for one of their devices. An incomplete removal is finished then.
	 */
	accessChecked?: true;
}

export type TeamMemberRemovalCommitResult =
	| TeamMemberRemovalRefusal
	| {
			/** `incomplete`: a device may still have its own entry in a Space. Run the removal again. */
			state: "removed" | "incomplete";
			removal: CoordinatorTeamMemberRemoval;
			invitations: Array<{ inviteId: string; result: TeamInvitationRevocation | "unknown" }>;
			/** False when this machine could not apply it yet; the next enrollment check does. */
			appliedHere: boolean;
			/** Only in a group whose Spaces the coordinator manages. Null when nobody could check. */
			ownEntries?: OwnEntriesResult | null;
			/** Kept entries that the coordinator didn't remember. They're still listed as left. */
			stillListed?: readonly SpaceDevice[];
			/** What the coordinator says it ended. Null when that couldn't be read. */
			teamAccess?: EndedTeamAccess | null;
			/** What the coordinator says it did with invitations that name the person by email. */
			emailInvitations?: EmailInvitations;
	  };

export interface EndedTeamAccess {
	/** How many times a device lost access to a Space through this removal, now or earlier. */
	readonly ended: number;
	/** Devices that lost their access although another entry names them. */
	readonly lost: readonly LostThroughTeam[];
	readonly isTruncated: boolean;
}

/** The coordinator can be asked, but it takes no more requests for a while. */
const unlessLimited = (error: unknown, otherwise: TeamMemberRemovalRejection) =>
	isRequestLimit(error) ? "rate_limited" : otherwise;

const NOTHING_LEFT = "nothing_left";
type NoPreview = TeamMemberRemovalRejection | typeof NOTHING_LEFT;

const reject = (error: TeamMemberRemovalRejection) => ({ state: "rejected" as const, error });

const rejectPreview = (why: NoPreview): TeamMemberRemovalRefusal =>
	why === NOTHING_LEFT ? { ...reject("member_already_removed"), accessChecked: true } : reject(why);

interface Subject {
	teamName: string;
	link: { coordinatorId: string; groupId: string };
	displayName: string;
	/** As this device's records have them. A person without a record has none here. */
	devices: readonly NamedDevice[];
	alreadyRemoved: boolean;
}

/**
 * The active Team and its coordinator group, when this device is configured
 * for that coordinator and group; otherwise the reason nothing may be sent.
 */
function readTeamTarget(
	db: Database,
	teamId: string,
	context: TeamMemberRemovalContext,
): { displayName: string; link: Subject["link"] } | TeamMemberRemovalRejection {
	const team = db
		.prepare("SELECT display_name, status FROM policy_teams WHERE team_id = ?")
		.get(teamId) as { display_name: string; status: string } | undefined;
	if (team?.status !== "active") return "team_not_found";
	const linkState = teamCoordinatorLinkState(db, teamId);
	if (linkState.state === "conflict") return "team_link_conflict";
	if (linkState.state === "none") return "team_not_linked";
	const link = { coordinatorId: linkState.coordinatorId, groupId: linkState.groupId };
	const configured = teamMemberRemovalCoordinatorKey(context.coordinator.remoteUrl);
	if (
		configured === null ||
		configured !== teamMemberRemovalCoordinatorKey(link.coordinatorId) ||
		!context.coordinator.groupIds.includes(link.groupId)
	)
		return "team_coordinator_not_configured";
	return { displayName: team.display_name, link };
}

/**
 * The Team, its coordinator group and the member, or the reason removal cannot start. `member` is
 * the person as the coordinator has them, for one whom this device has no record of.
 */
function readSubject(
	db: Database,
	input: { teamId: string; identityId: string },
	context: TeamMemberRemovalContext,
	member: RosterMember | null = null,
): Subject | TeamMemberRemovalRejection {
	const target = readTeamTarget(db, input.teamId, context);
	if (typeof target === "string") return target;
	const { link } = target;
	if (input.identityId === context.localIdentityId) return "cannot_remove_yourself";
	const alreadyRemoved = isTeamMemberRemoved(db, input.teamId, input.identityId);
	const { displayName: teamName } = target;
	const record = db
		.prepare(
			`SELECT actor.display_name FROM policy_team_memberships AS membership
			 JOIN actors AS actor ON actor.actor_id = membership.identity_id
			 WHERE membership.team_id = @teamId AND membership.identity_id = @identityId
			   AND (@alreadyRemoved = 1 OR membership.status IN ('active', 'reviewed_active'))`,
		)
		.get({ ...input, alreadyRemoved: alreadyRemoved ? 1 : 0 }) as
		| { display_name: string }
		| undefined;
	if (!record && member) {
		const { displayName, isRemoved } = member;
		return {
			...{ teamName, link, displayName, devices: [] },
			alreadyRemoved: alreadyRemoved || isRemoved,
		};
	}
	if (!record) return alreadyRemoved ? "member_already_removed" : "member_not_found";
	const devices = db
		.prepare(
			`SELECT device_id AS deviceId, display_name AS displayName FROM identity_devices
			 WHERE identity_id = ? AND status = 'active' ORDER BY device_id`,
		)
		.all(input.identityId) as Subject["devices"];
	return { teamName, link, displayName: record.display_name, devices, alreadyRemoved };
}

/**
 * The person's devices here, and the others that the coordinator has as theirs. A record here can
 * be out of date, so a device that the coordinator has as somebody else's is left out.
 */
function devicesOf(subject: Subject, access: FoundAccess | null): readonly NamedDevice[] {
	const here = subject.devices.filter(({ deviceId }) => !access?.devices.othersIds.has(deviceId));
	const known = new Set(here.map(({ deviceId }) => deviceId));
	const added = access?.devices.theirs.filter(({ deviceId }) => !known.has(deviceId)) ?? [];
	return [...here, ...added]
		.map(({ deviceId, displayName }) => ({
			deviceId,
			displayName: readableName(displayName) || deviceId,
		}))
		.sort((a, b) => a.deviceId.localeCompare(b.deviceId));
}

function previewDigest(
	input: { teamId: string; identityId: string },
	subject: Subject,
	pending: readonly PendingTeamInvitation[],
	access: FoundAccess | null,
): string {
	return recipientPolicyDigest(PREVIEW_DIGEST_DOMAIN, {
		groupId: subject.link.groupId,
		teamId: input.teamId,
		identityId: input.identityId,
		devices: devicesOf(subject, access).map((device) => device.deviceId),
		invitations: pending.map((invitation) => invitation.inviteId),
		...access?.shown,
		...(access?.digest ? { coordinatorDigest: access.digest } : {}),
	});
}

/** What the preview says about the Spaces of an adopted group. */
type SpacesAccess = Required<Pick<TeamMemberRemovalPreview, "ownEntries" | "teamAccess">>;

interface FoundAccess {
	readonly shown: SpacesAccess;
	readonly devices: DevicesThere;
	/** The coordinator's name for everything that the removal ends, when it gives one. */
	readonly digest: string | null;
	readonly keepReview: string | null;
	readonly emailInvitations?: EmailInvitations;
	readonly canInviteByEmail: boolean;
}

/** The group's Spaces as this device can change them, or null when it can't sign requests. */
function spaceAccess(db: Database, context: TeamMemberRemovalContext): SpaceAccessContext | null {
	const { coordinator, localDeviceId: deviceId, signer } = context;
	if (!deviceId || !signer) return null;
	const { remoteUrl, adminSecret, work } = coordinator;
	return { db, target: { remoteUrl, adminSecret, device: { deviceId, ...signer }, work } };
}

/** Only changes the words of the review, so a coordinator that can't say doesn't stop a removal. */
async function offersEmailInvitations(
	target: AccessAdminTarget,
	groupId: string,
): Promise<boolean> {
	try {
		await coordinatorListWaitingApprovalsAction(target, { groupId });
		return true;
	} catch {
		return false;
	}
}

/** A commit builds the preview again to compare it. It doesn't ask for what only an admin needs. */
type PreviewContext = TeamMemberRemovalContext & { readonly isCommit?: boolean };

/** Null in a group that isn't adopted, as far as this device can tell. */
async function findSpacesAccess(
	db: Database,
	input: { teamId: string; identityId: string },
	{ link, alreadyRemoved }: Subject,
	context: PreviewContext,
): Promise<FoundAccess | null | NoPreview> {
	const { remoteUrl: coordinatorUrl, adminSecret, work } = context.coordinator;
	const { groupId } = link;
	const read = context.actions?.readGroupAccess ?? readCoordinatorGroupAccess;
	try {
		const state = await read(db, { coordinatorUrl, adminSecret, groupId, work });
		if (state !== "adopted") return alreadyRemoved ? "member_already_removed" : null;
		const access = spaceAccess(db, context);
		if (!access) return "coordinator_unavailable";
		const found = await readPersonAccess(access, { groupId, ...input });
		if (isDeviceOfPerson(found.enrolled, context.localDeviceId, input.identityId))
			return "cannot_remove_yourself";
		const ending = await sendWithin(context.coordinator.work, () =>
			coordinatorPreviewTeamMemberRemovalAction(context.coordinator, { groupId, ...input }),
		);
		const { entries: ownEntries, audiences, enrolled } = found;
		const teamAccess = teamAccessOf(ending.access, audiences, enrolled, input);
		const { invitations } = ending;
		const left = [
			ownEntries.spaces.length,
			teamAccess.ended,
			teamAccess.sharedDirectly.length,
			invitations?.checked ? invitations.cancelled : 0,
		];
		// Invitations that couldn't be checked may still be open, and running it again can cancel them.
		const isKnown = invitations?.checked !== false;
		if (alreadyRemoved && isKnown && left.every((count) => count === 0)) return NOTHING_LEFT;
		const person = { groupId, identityId: input.identityId };
		const keepReview = context.isCommit
			? null
			: await reviewForKeeping(access.target, person, ownEntries);
		const canInviteByEmail =
			!context.isCommit &&
			invitations?.checked === true &&
			(await offersEmailInvitations(access.target, groupId));
		return {
			shown: { ownEntries, teamAccess },
			devices: devicesThere(enrolled, input.identityId),
			digest: ending.digest,
			keepReview,
			emailInvitations: invitations,
			canInviteByEmail,
		};
	} catch (error) {
		return unlessLimited(error, "coordinator_unavailable");
	}
}

/** What the coordinator has to say about a Team's people. Null without a roster to read. */
async function askRoster(
	db: Database,
	{ groupId, teamId }: TeamAccessTarget,
	context: TeamMemberRemovalContext,
): Promise<RosterMember[] | null> {
	const { remoteUrl: coordinatorUrl, adminSecret, work } = context.coordinator;
	const read = context.actions?.readGroupAccess ?? readCoordinatorGroupAccess;
	const state = await read(db, { coordinatorUrl, adminSecret, groupId, work });
	if (state === null) throw new Error("coordinator_unavailable");
	if (state !== "adopted") return null;
	const access = spaceAccess(db, context);
	if (!access) throw new Error("coordinator_unavailable");
	return readRosterMembers(access.target, { groupId, teamId });
}

/**
 * The person as the coordinator has them when this device has no usable record of them in the
 * Team, and null when it has one. Only the coordinator's roster can say that somebody is gone.
 */
async function findOnRoster(
	db: Database,
	input: { teamId: string; identityId: string },
	context: TeamMemberRemovalContext,
): Promise<RosterMember | null | TeamMemberRemovalRejection> {
	const here = readSubject(db, input, context);
	if (here !== "member_not_found" && here !== "member_already_removed") return null;
	const target = readTeamTarget(db, input.teamId, context);
	if (typeof target === "string") return target;
	const wasRemoved = here === "member_already_removed";
	try {
		const team = { groupId: target.link.groupId, teamId: input.teamId };
		const members = await askRoster(db, team, context);
		const member = members?.find(({ identityId }) => identityId === input.identityId);
		if (member?.isLocal) return "cannot_remove_yourself";
		if (member) return member;
		if (wasRemoved) return here;
		return members ? "member_not_found" : "member_unknown_here";
	} catch (error) {
		return unlessLimited(error, "coordinator_unavailable");
	}
}

/** The people whom the coordinator has in a Team. Null when it keeps no roster for the Team. */
export type TeamRosterPeople = ReadonlyArray<{ identityId: string; displayName: string }> | null;

/**
 * Who can be removed from the Team, also without a record on this device. Somebody who is removed
 * already, and the person who asks, aren't listed.
 */
export async function listRemovableRosterMembers(
	db: Database,
	{ teamId }: { teamId: string },
	context: TeamMemberRemovalContext,
): Promise<{ state: "listed"; people: TeamRosterPeople } | TeamMemberRemovalRefusal> {
	const target = readTeamTarget(db, teamId, context);
	if (target === "team_not_linked") return { state: "listed", people: null };
	if (typeof target === "string") return reject(target);
	try {
		const members = await askRoster(db, { groupId: target.link.groupId, teamId }, context);
		const people = members
			?.filter(({ isLocal, isRemoved }) => !isLocal && !isRemoved)
			.filter(({ identityId }) => identityId !== context.localIdentityId)
			.map(({ identityId, displayName }) => ({ identityId, displayName }))
			.toSorted((a, b) => a.displayName.localeCompare(b.displayName));
		return { state: "listed", people: people ?? null };
	} catch (error) {
		return reject(unlessLimited(error, "coordinator_unavailable"));
	}
}

/** The person's record here, and the person as the coordinator had them when there was none. */
interface Found {
	readonly subject: Subject;
	readonly member: RosterMember | null;
}

/** Reads the Team, its group and the person again after the coordinator's answers. */
function readSubjectAgain(
	db: Database,
	input: { teamId: string; identityId: string },
	{ subject: before, member }: Found,
	context: TeamMemberRemovalContext,
): Subject | TeamMemberRemovalRejection {
	const now = readSubject(db, input, context, member);
	// The record went away meanwhile. The next review asks the coordinator.
	if (now === "member_not_found") return "removal_preview_stale";
	if (typeof now === "string") return now;
	return now.link.groupId === before.link.groupId ? now : "removal_preview_stale";
}

interface BuiltPreview {
	readonly preview: TeamMemberRemovalPreview;
	readonly subject: Subject;
	readonly coordinatorDigest: string | null;
	/** Whether this device's records still say what the preview says. */
	readonly isSameHere: () => boolean;
}

async function buildPreview(
	db: Database,
	input: { teamId: string; identityId: string },
	context: PreviewContext,
): Promise<BuiltPreview | NoPreview> {
	const member = await findOnRoster(db, input, context);
	if (typeof member === "string") return member;
	const before = readSubject(db, input, context, member);
	if (typeof before === "string") return before;
	const found = { subject: before, member };
	const access = await findSpacesAccess(db, input, before, context);
	if (access === NOTHING_LEFT) {
		const now = readSubjectAgain(db, input, found, context);
		return typeof now === "string" ? now : NOTHING_LEFT;
	}
	if (typeof access === "string") return access;
	const list =
		context.actions?.listPendingInvitations ?? coordinatorListPendingTeamInvitationsAction;
	let pending: PendingTeamInvitation[];
	try {
		pending = await sendWithin(context.coordinator.work, () =>
			list(context.coordinator, {
				groupId: before.link.groupId,
				teamId: input.teamId,
				now: (context.now ?? (() => new Date().toISOString()))(),
			}),
		);
	} catch (error) {
		return unlessLimited(error, "invitations_unavailable");
	}
	// Read again after the coordinator call: a device, membership or Team link
	// that changed meanwhile must change the digest or refuse the removal.
	const subject = readSubjectAgain(db, input, found, context);
	if (typeof subject === "string") return subject;
	const expectedDigest = previewDigest(input, subject, pending, access);
	return {
		subject,
		coordinatorDigest: access?.digest ?? null,
		isSameHere: () => {
			const now = readSubjectAgain(db, input, found, context);
			return (
				typeof now !== "string" && previewDigest(input, now, pending, access) === expectedDigest
			);
		},
		preview: {
			state: "ready",
			teamId: input.teamId,
			teamName: subject.teamName,
			identityId: input.identityId,
			displayName: subject.displayName,
			devices: devicesOf(subject, access),
			pendingInvitations: pending,
			...(subject.alreadyRemoved ? { alreadyRemoved: true } : {}),
			...access?.shown,
			...(access?.emailInvitations ? { emailInvitations: access.emailInvitations } : {}),
			...(access?.canInviteByEmail ? { canInviteByEmail: true } : {}),
			...(access?.keepReview ? { keepReview: access.keepReview } : {}),
			expectedDigest,
		},
	};
}

export async function previewTeamMemberRemoval(
	db: Database,
	input: { teamId: string; identityId: string },
	context: TeamMemberRemovalContext,
): Promise<TeamMemberRemovalPreviewResult> {
	const built = await buildPreview(db, input, context);
	return typeof built === "string" ? rejectPreview(built) : built.preview;
}

async function revokeChosen(
	context: TeamMemberRemovalContext,
	groupId: string,
	inviteIds: readonly string[],
) {
	const revoke = context.actions?.revokeInvitation ?? coordinatorRevokeTeamInvitationAction;
	const results: Array<{ inviteId: string; result: TeamInvitationRevocation | "unknown" }> = [];
	for (const inviteId of inviteIds) {
		try {
			const result = await sendWithin(context.coordinator.work, () =>
				revoke(context.coordinator, { groupId, inviteId }),
			);
			results.push({ inviteId, result });
		} catch {
			results.push({ inviteId, result: "unknown" });
		}
	}
	return results;
}

/** Whether this machine now enforces the removal: recorded, and not ignored as another group's. */
function applyHere(
	db: Database,
	link: Subject["link"],
	removal: CoordinatorTeamMemberRemoval,
	context: TeamMemberRemovalContext,
): boolean {
	try {
		const result = applyTeamMemberRemovals(db, {
			coordinatorId: link.coordinatorId,
			groupId: link.groupId,
			removals: [removal],
			now: (context.now ?? (() => new Date().toISOString()))(),
		});
		return result.ignored.length === 0;
	} catch {
		return false;
	}
}

/**
 * Revokes some of the Team's pending invitations, for retrying a revoke that
 * failed during a removal. Only invitations still pending for the Team are
 * revoked; any other ID is reported as not pending and left alone.
 */
export async function revokePendingTeamInvitations(
	db: Database,
	input: { teamId: string; inviteIds: readonly string[] },
	context: TeamMemberRemovalContext,
): Promise<
	| { state: "rejected"; error: TeamMemberRemovalRejection }
	| {
			state: "revoked";
			invitations: Array<{
				inviteId: string;
				result: TeamInvitationRevocation | "unknown" | "not_pending";
			}>;
	  }
> {
	const target = readTeamTarget(db, input.teamId, context);
	if (typeof target === "string") return reject(target);
	const { link } = target;
	const list =
		context.actions?.listPendingInvitations ?? coordinatorListPendingTeamInvitationsAction;
	let pending: Set<string>;
	try {
		const invitations = await sendWithin(context.coordinator.work, () =>
			list(context.coordinator, {
				groupId: link.groupId,
				teamId: input.teamId,
				now: (context.now ?? (() => new Date().toISOString()))(),
			}),
		);
		pending = new Set(invitations.map((invitation) => invitation.inviteId));
	} catch (error) {
		return reject(unlessLimited(error, "invitations_unavailable"));
	}
	const requested = [...new Set(input.inviteIds)];
	const revoked = await revokeChosen(
		context,
		link.groupId,
		requested.filter((inviteId) => pending.has(inviteId)),
	);
	const byId = new Map(revoked.map((row) => [row.inviteId, row.result]));
	return {
		state: "revoked",
		invitations: requested.map((inviteId) => ({
			inviteId,
			result: byId.get(inviteId) ?? "not_pending",
		})),
	};
}

/** Undefined in a group that isn't adopted, and null when the entries were never read. */
async function endOwnEntries(
	db: Database,
	input: { teamId: string; identityId: string; ownEntryDecisions?: readonly OwnEntryDecision[] },
	recorded: {
		preview: TeamMemberRemovalPreview;
		subject: Subject;
		groupAdopted: boolean;
		savedFrom: Map<string, number>;
	},
	context: TeamMemberRemovalContext,
): Promise<OwnEntriesResult | null | undefined> {
	const { ownEntries: reviewed } = recorded.preview;
	const { groupId } = recorded.subject.link;
	const access = spaceAccess(db, context);
	if (reviewed && access) {
		const { teamId, identityId, ownEntryDecisions: decisions = [] } = input;
		await refreshTeamRosters(access, groupId, [teamId]);
		const person = { groupId, teamId, identityId };
		const onSaved = (scopeId: string, revision: number) =>
			void recorded.savedFrom.set(scopeId, revision);
		return takeOutOwnEntries(access, { ...person, reviewed, decisions, onSaved });
	}
	if (!recorded.groupAdopted) return undefined;
	// The preview couldn't tell that the group is adopted. The next one has to.
	rememberAdoptedCoordinatorGroup(db, {
		coordinatorUrl: context.coordinator.remoteUrl,
		groupId,
	});
	return null;
}

/** Last, because a Space that is saved afterwards could end the access that the answer is about. */
async function rememberKeptEntries(
	db: Database,
	{ identityId, keepReview: review }: { identityId: string; keepReview?: string },
	done: {
		subject: Subject;
		removal: CoordinatorTeamMemberRemoval;
		ownEntries: OwnEntriesResult | null;
		teamAccess: EndedTeamAccess | null;
		savedFrom: ReadonlyMap<string, number>;
	},
	context: TeamMemberRemovalContext,
): Promise<readonly SpaceDevice[]> {
	// The removal can also end access that the admin kept. Nothing lists that.
	const lost = new Set(done.teamAccess?.lost.map(spaceDeviceKey));
	const kept = (done.ownEntries?.kept ?? []).filter((entry) => !lost.has(spaceDeviceKey(entry)));
	const access = spaceAccess(db, context);
	if (!access || kept.length === 0) return kept;
	const { groupId } = done.subject.link;
	const { savedFrom } = done;
	const { removal_seq: removalSeq } = done.removal;
	const person = { groupId, identityId, removalSeq };
	return rememberKept(access.target, { ...person, review, kept, savedFrom });
}

/** This device's records changed while the removal waited for the coordinator's limit. */
class ChangedHereError extends Error {}

/** The coordinator refuses the removal when it would now end something else. */
const recordRejection = (error: unknown): TeamMemberRemovalRejection =>
	error instanceof ChangedHereError ||
	(error instanceof RemoteCoordinatorRequestError && error.code === "team_member_removal_changed")
		? "removal_preview_stale"
		: unlessLimited(error, "coordinator_unavailable");

/** Records the removal on the coordinator, unless this device's records say something else now. */
function recordReviewed(
	{ teamId, identityId }: { teamId: string; identityId: string },
	{ subject, coordinatorDigest, isSameHere }: BuiltPreview,
	context: TeamMemberRemovalContext,
) {
	const record = context.actions?.recordRemoval ?? coordinatorRecordTeamMemberRemovalAction;
	const { work } = context.coordinator;
	// Without a digest the coordinator can't refuse when the group was adopted during a wait.
	return sendWithin(coordinatorDigest ? work : withoutWaiting(work), async () => {
		if (!isSameHere()) throw new ChangedHereError();
		return record(context.coordinator, {
			groupId: subject.link.groupId,
			teamId,
			identityId,
			removedByDeviceId: context.localDeviceId,
			...(coordinatorDigest ? { digest: coordinatorDigest } : {}),
		});
	});
}

/**
 * Removes the person if the preview is unchanged. The coordinator records the
 * removal first, so every admin device learns of it even if a later step fails,
 * then enforces it here, then takes the person's devices out of the Spaces, then
 * revokes the chosen invitations. A revoke that
 * fails is reported as `unknown` and can be retried on its own.
 */
export async function commitTeamMemberRemoval(
	db: Database,
	input: {
		teamId: string;
		identityId: string;
		expectedDigest: string;
		revokeInvitationIds: readonly string[];
		/** One for each device in each Space of the preview's `ownEntries`. */
		ownEntryDecisions?: readonly OwnEntryDecision[];
		/** The preview's `keepReview`. Without it, every kept entry is still listed. */
		keepReview?: string;
	},
	context: TeamMemberRemovalContext,
): Promise<TeamMemberRemovalCommitResult> {
	const built = await buildPreview(db, input, { ...context, isCommit: true });
	if (typeof built === "string") return rejectPreview(built);
	const { preview, subject } = built;
	if (preview.expectedDigest !== input.expectedDigest) return reject("removal_preview_stale");
	const pendingIds = new Set(preview.pendingInvitations.map((invitation) => invitation.inviteId));
	const chosen = [...new Set(input.revokeInvitationIds)];
	if (chosen.some((inviteId) => !pendingIds.has(inviteId))) return reject("invalid_input");
	const decisions = input.ownEntryDecisions ?? [];
	if (!decisionsMatch(preview.ownEntries ?? { spaces: [] }, decisions))
		return reject("invalid_input");
	let removal: CoordinatorTeamMemberRemoval;
	let groupAdopted: boolean;
	let access: TeamRemovalAccess | null;
	let emailInvitations: EmailInvitations | undefined;
	try {
		({
			removal,
			groupAdopted,
			access,
			invitations: emailInvitations,
		} = await recordReviewed(input, built, context));
	} catch (error) {
		return reject(recordRejection(error));
	}
	// Enforce here before the slower invitation calls, so a stalled revoke cannot delay it.
	const appliedHere = applyHere(db, subject.link, removal, context);
	// Before the entries, which can take minutes: the person could use one to join again.
	const invitations = await revokeChosen(context, subject.link.groupId, chosen);
	const savedFrom = new Map<string, number>();
	const recorded = { preview, subject, groupAdopted, savedFrom };
	const ownEntries = await endOwnEntries(db, input, recorded, context);
	const state = ownEntries === undefined || ownEntries?.complete ? "removed" : "incomplete";
	const result = { state, removal, invitations, appliedHere } as const;
	if (ownEntries === undefined) return result;
	const teamAccess = access && endedTeamAccess(access);
	const done = { subject, removal, ownEntries, teamAccess, savedFrom };
	const stillListed = await rememberKeptEntries(db, input, done, context);
	const named = emailInvitations ? { emailInvitations } : {};
	return { ...result, ownEntries, stillListed, teamAccess, ...named };
}

const endedTeamAccess = (access: TeamRemovalAccess): EndedTeamAccess => ({
	ended: access.ended,
	lost: lostThroughTeam(access),
	isTruncated: access.truncated,
});
