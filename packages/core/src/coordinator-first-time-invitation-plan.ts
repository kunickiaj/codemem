/**
 * Plans what an admin's approval would give a person whose account was never connected and who
 * claimed a Team invitation. It writes nothing and gives no access. The Identity and the device's
 * enrollment exist only in this plan: nothing that a caller sends names them. A write has to run
 * the guards in its own batch. Nothing routes here yet, and the caller authenticates the admin.
 */
import type { AudienceEnrollment } from "./coordinator-audience-derivation.js";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { readSnapshot, requireReadBatch } from "./coordinator-auth-read-set.js";
import { filedProjectsGuard, type SpaceFiledProjects } from "./coordinator-filed-projects.js";
import {
	checkFirstTimeInvitation,
	readRecordedKeyIds,
} from "./coordinator-first-time-invitation-checks.js";
import { fitsOneWrite, teamWrites } from "./coordinator-first-time-invitation-team-writes.js";
import { isInvitationTeamName } from "./coordinator-invitation-team-name.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	explainEndedInvitation,
	type PersonApprovalClaim,
	readPersonApprovalEvidence,
} from "./coordinator-person-invitation-approval.js";
import type { PersonInvitationDevice } from "./coordinator-person-invitation-device.js";
import {
	ACCESS_REMOVED_MESSAGE,
	REMOVAL_KEY_UNVERIFIED_MESSAGE,
} from "./coordinator-person-invitation-removal-checks.js";
import {
	boundValues,
	effectRefusal,
	filedProjectsOf,
	historyInstalled,
	type PersonTeamApprovalRequest,
	rosterAdding,
} from "./coordinator-person-invitation-team-approval.js";
import type { AudienceReading } from "./coordinator-space-audience-read.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import {
	type ProspectiveProjection,
	planInvitedTeamRoster,
	type TeamRosterPlan,
} from "./coordinator-team-roster-plan.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const PREVIOUSLY_REMOVED =
	"This device was removed before. Review the existing person's access. This invitation doesn't readmit anyone.";

/** What the admin can do, by reason. A recipient only learns that an admin has to help. */
export const FIRST_TIME_REFUSAL_MESSAGES: Record<string, string> = {
	team_name_missing:
		"This device has no name for the Team, so the invitation can't say which Team it is. Approve on a device that shows the Team's name.",
	team_name_invalid:
		"The Team's name can't be shown on the invitation. Rename the Team, then approve again.",
	review_storage_unavailable:
		"The coordinator can't save this approval yet. Ask the coordinator operator to update the coordinator, then approve again.",
	space_approval_unsupported: "Space invitations can't be approved yet.",
	approval_too_large:
		"This Team's Spaces hold too many devices or Projects to add someone by invitation. Take Projects or devices out of the Team's Spaces, then approve again.",
	account_already_linked:
		"This account is already connected to a person. Ask them to use Add a device on a device they already use, and to sign in with Google on this one. Then add them to the Team by name.",
	account_previously_linked:
		"This account was connected before. Resolve the existing account, or add the known person to the Team.",
	account_belongs_to_removed_person:
		"This account belongs to someone who was removed. Review that person's access. This invitation doesn't readmit them.",
	device_previously_removed: PREVIOUSLY_REMOVED,
	device_previously_recorded:
		"This device or its key is already on record. Review who it belongs to before adding them.",
	device_history_unverified:
		"Approval is unavailable because the coordinator can't verify the keys on old device records. Contact the coordinator operator.",
	space_access_not_restored:
		"This device lost access to a Space before. Review the existing person's access instead of this invitation.",
	access_removed_after_invitation: ACCESS_REMOVED_MESSAGE,
	coordinator_removal_key_unverified: REMOVAL_KEY_UNVERIFIED_MESSAGE,
};

export interface FirstTimeTeamRequest extends PersonTeamApprovalRequest {
	/** The Team's name as this admin's device shows it, or null when it has none. */
	readonly teamName: string | null;
}

/** For the admin only. It names no Space, person or account. */
export interface FirstTimeTeamRefusal {
	readonly kind: "refused";
	readonly reason: string;
	readonly message?: string;
}

export interface FirstTimeTeamPlan {
	readonly kind: "planned";
	readonly destinationKind: "team";
	/** The Identity that completion gives this person. The same claim always gets the same one. */
	readonly identityId: string;
	/** Names the claim, this Identity, every effect and everything that they came from. */
	readonly digest: string;
	readonly device: PersonInvitationDevice;
	/** What the admin reviewed and the person will read. Nobody else gets it. */
	readonly teamName: string;
	readonly plan: TeamRosterPlan;
	readonly reviewedProjects: readonly SpaceFiledProjects[];
	/**
	 * The Spaces that this device is already a member of, enrolled without an owner. It keeps them,
	 * and the approval adds only what `plan` lists as gained. An archived one gives no access now.
	 */
	readonly currentSpaces: readonly { readonly scopeId: string; readonly archived: boolean }[];
	/** Abort a write batch unless the conditions and the unprojected storage still hold. */
	readonly guards: readonly AuthLinkStatement[];
}

export interface FirstTimePlanContext {
	readonly backend: Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;
	readonly invitations: PersonInvitationOperations;
	readonly options: StorageLayoutOptions;
}

export const refuse = (reason: string): FirstTimeTeamRefusal => ({
	kind: "refused",
	reason,
	...(FIRST_TIME_REFUSAL_MESSAGES[reason] && { message: FIRST_TIME_REFUSAL_MESSAGES[reason] }),
});

export async function sha256(parts: unknown) {
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The same claim always gives the same Identity, and no other claim gives it. */
export async function prospectiveIdentity(
	claim: Pick<
		PersonApprovalClaim,
		| "invitation_id"
		| "claimed_at"
		| "claim_issuer"
		| "claim_subject"
		| "claim_device_id"
		| "claim_public_key"
	>,
) {
	const hash = await sha256([
		"first-time-invitation-identity-v1",
		claim.invitation_id,
		claim.claimed_at,
		claim.claim_issuer,
		claim.claim_subject,
		claim.claim_device_id,
		claim.claim_public_key,
	]);
	return `identity-invited-${hash.slice(0, 32)}`;
}

export interface ProspectiveOwner {
	readonly claim: PersonApprovalClaim;
	readonly identityId: string;
	readonly keyId: string;
}

/** The claimed device as completion would enroll it, or take over its unowned enrollment. */
function enrolledAs(
	{ claim, identityId, keyId }: ProspectiveOwner,
	{ coordinatorId, evidence }: AudienceReading,
): AudienceEnrollment {
	const stored = evidence.enrollments.find((row) => row.deviceId === claim.claim_device_id);
	return {
		deviceId: claim.claim_device_id,
		publicKey: claim.claim_public_key,
		keyFingerprint: stored?.keyFingerprint ?? fingerprintPublicKey(claim.claim_public_key),
		keyRefused: stored?.keyRefused ?? 0,
		enabled: 1,
		keyId,
		identityId,
		ownerIdentityId: identityId,
		ownerCoordinatorId: coordinatorId,
		ownerKeyId: keyId,
		ownershipBindingId: `prospective:${identityId}`,
	};
}

/** Adds the prospective person and device to what every derivation reads. Guards stay as read. */
export function project<Reading extends AudienceReading>(
	owner: ProspectiveOwner,
	reading: Reading,
): Reading {
	const row = enrolledAs(owner, reading);
	const others = reading.evidence.enrollments.filter((found) => found.deviceId !== row.deviceId);
	const added = {
		enrollments: [...others, row],
		ledgerIdentityIds: [...reading.evidence.ledgerIdentityIds, owner.identityId],
	};
	return {
		...reading,
		evidence: { ...reading.evidence, ...added },
		space: (header) => {
			const found = reading.space(header);
			return found && { ...found, snapshot: { ...found.snapshot, ...added } };
		},
	};
}

/**
 * The stored state of each affected Space that the roster plan's own digest leaves out: its
 * audience, memberships, denials and the other Teams that it names.
 */
function spaceFacts(reading: AudienceReading, { spaces }: TeamRosterPlan) {
	return spaces.map(({ scopeId }) => {
		const header = reading.headers.find((found) => found.scopeId === scopeId);
		const found = header && reading.space(header);
		if (!found) throw new Error("first_time_invitation_unavailable");
		const { revision, entries, deniedDeviceIds, snapshot } = found;
		const named = new Set(
			entries.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : [])),
		);
		const teams = snapshot.teams.filter(({ teamId }) => named.has(teamId));
		return [scopeId, revision, entries, deniedDeviceIds, snapshot.members, teams];
	});
}

/** The checks refuse a membership that this doesn't show. */
export const currentSpacesRead = (deviceId: string) => ({
	sql: `SELECT json_object('scopeId', m.scope_id, 'archived',
	  json(iif(s.status = 'active', 'false', 'true'))) AS row
	 FROM main.coordinator_scope_memberships m
	 JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id
	 WHERE m.device_id = ? AND m.status = 'active' ORDER BY m.scope_id`,
	values: [deviceId],
});

export type CheckedFirstTimeClaim = Extract<
	Awaited<ReturnType<typeof checkedClaim>>,
	{ kind: "checked" }
>;

/** The claim as stored, with the conditions that must hold for it and its prospective Identity. */
export async function checkedClaim(
	context: FirstTimePlanContext,
	request: PersonTeamApprovalRequest,
) {
	const evidence = await readPersonApprovalEvidence(context.invitations, request);
	if (!evidence) return refuse("claim_not_approvable");
	if (!(await historyInstalled(context))) return refuse("membership_history_untrusted");
	const { claim, device } = evidence;
	const bound = await boundValues(context, claim, request);
	if (!bound) return refuse("device_not_eligible");
	const recorded = await readRecordedKeyIds(context.backend);
	if (recorded === null) return refuse("device_history_unverified");
	const identityId = await prospectiveIdentity(claim);
	const now = new Date(context.invitations.storage().clock()).toISOString();
	const values = { ...bound, now, prospective_identity_id: identityId };
	const checked = await checkFirstTimeInvitation(
		context.backend,
		{
			claim: values,
			prospective: { ...values, claim_identity_id: identityId },
			history: {
				...values,
				removal_key_ids: recorded,
				key_fingerprint: fingerprintPublicKey(claim.claim_public_key),
			},
		},
		context.options.checkTemp === true,
	);
	if (checked.reason) return refuse(checked.reason);
	const owner = { claim, identityId, keyId: bound.key_id };
	return { kind: "checked" as const, owner, device, guards: checked.guards };
}

/** Whether D1 can later write this plan behind its guards. */
function fitsCompletion(
	{ signedBy }: FirstTimeTeamRequest,
	plan: TeamRosterPlan,
	guards: readonly AuthLinkStatement[],
) {
	// Completion has its own ID and time, of the same size.
	const commit = { commitId: globalThis.crypto.randomUUID(), now: new Date(0).toISOString() };
	return fitsOneWrite([...guards, ...teamWrites(plan, { ...commit, signedBy: signedBy.deviceId })]);
}

async function planTeamInvitation(
	context: FirstTimePlanContext,
	request: FirstTimeTeamRequest,
): Promise<FirstTimeTeamPlan | FirstTimeTeamRefusal> {
	const { groupId, teamName } = request;
	if (teamName === null) return refuse("team_name_missing");
	if (!isInvitationTeamName(teamName)) return refuse("team_name_invalid");
	const checked = await checkedClaim(context, request);
	if (checked.kind === "refused") return checked;
	const { owner, device } = checked;
	const { identityId, claim } = owner;
	let seen: AudienceReading | undefined;
	const projection: ProspectiveProjection = (reading) => {
		const projected = project(owner, reading);
		seen = projected;
		return projected;
	};
	const edit = await rosterAdding(context, request, identityId);
	if ("kind" in edit) return refuse(edit.reason);
	const options = { options: context.options, project: projection };
	const planned = await planInvitedTeamRoster(context.backend, edit, options);
	if ("kind" in planned) return refuse(planned.reason);
	const effect = effectRefusal(planned, identityId);
	if (effect) return refuse(effect);
	if (!seen) throw new Error("first_time_invitation_unavailable");
	const { plan } = planned;
	const reviewedProjects = await filedProjectsOf(context.backend, groupId, plan);
	const access = await readSnapshot<{ current: FirstTimeTeamPlan["currentSpaces"][number][] }>(
		context.backend,
		{ current: currentSpacesRead(claim.claim_device_id) },
	);
	const currentSpaces = access.rows.current;
	const parts = [
		"first-time-team-invitation-v1",
		...[plan.digest, plan.needsUpgradeConfirmation, identityId, claim, spaceFacts(seen, plan)],
		...[reviewedProjects, currentSpaces, teamName],
	];
	const filed = reviewedProjects.map(({ scopeId, projects }) =>
		filedProjectsGuard({ groupId, scopeId }, projects),
	);
	const guards = [...checked.guards, access.guards.current, ...planned.guards, ...filed];
	if (!fitsCompletion(request, plan, guards)) return refuse("approval_too_large");
	return {
		kind: "planned",
		destinationKind: "team",
		identityId,
		digest: await sha256(parts),
		device,
		teamName,
		plan,
		reviewedProjects,
		currentSpaces,
		guards,
	};
}

/** Writes nothing. */
export function firstTimeInvitationPlanner(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: StorageLayoutOptions = {},
) {
	const atomic = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	const context = { backend: atomic, invitations, options };
	return {
		plan: async (request: FirstTimeTeamRequest) => {
			// A Space destination gets its own planner.
			if (request.destinationKind !== "team") return refuse("space_approval_unsupported");
			const planned = await planTeamInvitation(context, request);
			return explainEndedInvitation(invitations, request, planned);
		},
	};
}
