/**
 * Plans what an admin's approval would give a person whose account was never connected and who
 * claimed a Space invitation: that person on the Space's audience, and access for the claimed
 * device. It writes nothing and gives no access. The Identity and the device's enrollment exist
 * only in this plan. A write has to run the guards in its own batch. Nothing routes here yet, and
 * the caller authenticates the admin.
 */
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { readSnapshot, requireReadBatch } from "./coordinator-auth-read-set.js";
import {
	type FiledProject,
	filedProjectsGuard,
	readFiledProjects,
} from "./coordinator-filed-projects.js";
import {
	type CheckedFirstTimeClaim,
	checkedClaim,
	currentSpacesRead,
	type FirstTimePlanContext,
	type FirstTimeTeamPlan,
	type FirstTimeTeamRefusal,
	project,
	refuse,
	sha256,
} from "./coordinator-first-time-invitation-plan.js";
import { fitsOneWrite } from "./coordinator-first-time-invitation-team-writes.js";
import { isInvitationTeamName } from "./coordinator-invitation-team-name.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import { explainEndedInvitation } from "./coordinator-person-invitation-approval.js";
import type { PersonTeamApprovalRequest } from "./coordinator-person-invitation-team-approval.js";
import { audienceStatements, editor } from "./coordinator-space-audience-commit.js";
import {
	type AudiencePlan,
	type PinnedAudiencePlan,
	planInvitedSpaceAudience,
	readSpaceAudience,
} from "./coordinator-space-audience-plan.js";
import type { AudienceReading } from "./coordinator-space-audience-read.js";
import { entryRow } from "./coordinator-space-audience-read.js";
import { membershipStatements } from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/** What the admin can do, where it differs from a Team invitation. */
export const FIRST_TIME_SPACE_REFUSAL_MESSAGES: Record<string, string> = {
	space_name_missing:
		"This device has no name for the Space, so the invitation can't say which Space it is. Approve on a device that shows the Space's name.",
	space_name_invalid:
		"The Space's name can't be shown on the invitation. Rename the Space, then approve again.",
	approval_too_large:
		"This Space holds too many devices or Projects to add someone by invitation. Take Projects or devices out of the Space, then approve again.",
	approval_would_change_others:
		"Approving would also change another person's access to this Space. Save the Space's access first, then approve again.",
	space_review_storage_unavailable:
		"The coordinator can't save an approval for a Space yet. Ask the coordinator operator to update the coordinator, then approve again.",
	account_already_linked:
		"This account is already connected to a person. Ask them to use Add a device on a device they already use, and to sign in with Google on this one. Then add them to the Space by name.",
	account_previously_linked:
		"This account was connected before. Resolve the existing account, or add the known person to the Space.",
};

export const refuseSpace = (reason: string): FirstTimeTeamRefusal => {
	const message = FIRST_TIME_SPACE_REFUSAL_MESSAGES[reason];
	return message ? { kind: "refused", reason, message } : refuse(reason);
};

export interface FirstTimeSpaceRequest extends PersonTeamApprovalRequest {
	/** The Space's name as this admin's device shows it, or null when it has none. */
	readonly spaceName: string | null;
}

export interface FirstTimeSpacePlan {
	readonly kind: "planned";
	readonly destinationKind: "space";
	/** The Identity that completion gives this person. The same claim always gets the same one. */
	readonly identityId: string;
	/** Names the claim, this Identity, every effect and everything that they came from. */
	readonly digest: string;
	readonly device: CheckedFirstTimeClaim["device"];
	/** What the admin reviewed and the person will read. Nobody else gets it. */
	readonly spaceName: string;
	readonly plan: AudiencePlan;
	readonly reviewedProjects: readonly FiledProject[];
	/** As for a Team invitation. */
	readonly currentSpaces: FirstTimeTeamPlan["currentSpaces"];
	/** Abort a write batch unless the conditions and the unprojected storage still hold. */
	readonly guards: readonly AuthLinkStatement[];
}

/** The stored audience with the prospective person added. */
async function audienceWith(
	{ backend, options }: FirstTimePlanContext,
	{ groupId, destinationId: scopeId }: FirstTimeSpaceRequest,
	owner: CheckedFirstTimeClaim["owner"],
) {
	const target = { groupId, scopeId };
	const stored = await readSpaceAudience(backend, target, options);
	if (stored.kind === "refused") return stored;
	const entries = [...stored.entries, { kind: "identity" as const, identityId: owner.identityId }];
	let seen: AudienceReading | undefined;
	const projection = <Reading extends AudienceReading>(reading: Reading) => {
		const projected = project(owner, reading);
		seen = projected;
		return projected;
	};
	const edit = { ...target, revision: stored.revision, entries, returning: [] };
	const planned = await planInvitedSpaceAudience(backend, edit, { options, project: projection });
	if ("kind" in planned) return planned;
	if (!seen) throw new Error("first_time_invitation_unavailable");
	return { planned, seen };
}

/** Why the audience write can't stand for an approval of this person, if it can't. */
function effectRefusal({ plan }: PinnedAudiencePlan, deviceId: string) {
	const { gains, loses, deniedForGood, staysRemoved } = plan;
	if (loses.length > 0 || deniedForGood.length > 0 || gains.some((id) => id !== deviceId))
		return "approval_would_change_others";
	return staysRemoved.includes(deviceId) ? "space_access_not_restored" : null;
}

/** The stored state of the Space that the audience plan's own digest may leave out. */
function spaceFacts(reading: AudienceReading, { scopeId }: AudiencePlan) {
	const header = reading.headers.find((found) => found.scopeId === scopeId);
	const found = header && reading.space(header);
	if (!found) throw new Error("first_time_invitation_unavailable");
	const { revision, entries, deniedDeviceIds, snapshot } = found;
	return [scopeId, revision, entries, deniedDeviceIds, snapshot.members];
}

/**
 * What a first-time person's completion writes for the Space: the reviewed audience and its
 * memberships, under the admin device that approved it. Staging builds the same statements to
 * refuse a plan that D1 couldn't write.
 */
export function spaceWrites(
	reviewed: AudiencePlan,
	{ commitId, signedBy, now }: { commitId: string; signedBy: string; now: string },
): AuthLinkStatement[] {
	const plan = { ...reviewed, revision: reviewed.revision + 1 };
	const entries = JSON.stringify(plan.entries.map((entry) => Object.values(entryRow(entry))));
	const write = { plan, commitId, signedBy, now, entries };
	const spaces = [{ ...plan, returns: [] }];
	return [
		...audienceStatements(write),
		...membershipStatements({ ...write, actor: editor(write), spaces }),
	];
}

/** Whether D1 can later write this plan behind its guards. */
function fitsCompletion(
	{ signedBy }: FirstTimeSpaceRequest,
	planned: PinnedAudiencePlan,
	guards: readonly AuthLinkStatement[],
) {
	// Completion has its own ID and time, of the same size.
	const commit = { commitId: globalThis.crypto.randomUUID(), now: new Date(0).toISOString() };
	const writes = spaceWrites(planned.plan, { ...commit, signedBy: signedBy.deviceId });
	return fitsOneWrite([...guards, ...writes]);
}

async function planInvitation(
	context: FirstTimePlanContext,
	request: FirstTimeSpaceRequest,
): Promise<FirstTimeSpacePlan | FirstTimeTeamRefusal> {
	const { groupId, destinationId: scopeId, spaceName } = request;
	if (spaceName === null) return refuseSpace("space_name_missing");
	if (!isInvitationTeamName(spaceName)) return refuseSpace("space_name_invalid");
	const checked = await checkedClaim(context, request);
	if (checked.kind === "refused") return refuseSpace(checked.reason);
	const { owner, device } = checked;
	const { identityId, claim } = owner;
	const audience = await audienceWith(context, request, owner);
	if ("kind" in audience) return refuseSpace(audience.reason);
	const { planned, seen } = audience;
	const effect = effectRefusal(planned, claim.claim_device_id);
	if (effect) return refuseSpace(effect);
	const { plan } = planned;
	const reviewedProjects = await readFiledProjects(context.backend, { groupId, scopeId });
	const access = await readSnapshot<{ current: FirstTimeTeamPlan["currentSpaces"][number][] }>(
		context.backend,
		{ current: currentSpacesRead(claim.claim_device_id) },
	);
	const currentSpaces = access.rows.current;
	const parts = [
		"first-time-space-invitation-v1",
		...[plan.digest, plan.needsUpgradeConfirmation, identityId, claim, spaceFacts(seen, plan)],
		...[reviewedProjects, currentSpaces, spaceName],
	];
	const filed = filedProjectsGuard({ groupId, scopeId }, reviewedProjects);
	const guards = [...checked.guards, access.guards.current, ...planned.guards, filed];
	if (!fitsCompletion(request, planned, guards)) return refuseSpace("approval_too_large");
	return {
		kind: "planned",
		destinationKind: "space",
		identityId,
		digest: await sha256(parts),
		device,
		spaceName,
		plan,
		reviewedProjects,
		currentSpaces,
		guards,
	};
}

/** Writes nothing. */
export function firstTimeSpaceInvitationPlanner(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: StorageLayoutOptions = {},
) {
	const atomic = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	const context = { backend: atomic, invitations, options };
	return {
		plan: async (request: FirstTimeSpaceRequest) => {
			if (request.destinationKind !== "space") return refuseSpace("claim_not_approvable");
			const planned = await planInvitation(context, request);
			return explainEndedInvitation(invitations, request, planned);
		},
	};
}
