/**
 * An admin's reviewed approval of a person invitation to a Space, for a person whose account is
 * already linked and whose device is already enrolled. It adds that person to the Space's
 * audience, which gives their devices access. It links no account, enrolls no device and changes
 * no ownership. A device that lost the Space comes back only when the approval names it. The caller
 * authenticates the admin.
 */
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { requireReadBatch, snapshotGuard, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type FiledProject,
	filedProjectsGuard,
	filedProjectsProblem,
	readFiledProjects,
} from "./coordinator-filed-projects.js";
import { carryKeptAccess } from "./coordinator-kept-access.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	explainEndedInvitation,
	type PersonApprovalClaim,
	readPersonApprovalEvidence,
} from "./coordinator-person-invitation-approval.js";
import type { PersonInvitationDevice } from "./coordinator-person-invitation-device.js";
import {
	ACCESS_REMOVED_MESSAGE,
	DEVICE_NOT_REGISTERED_MESSAGE,
	NO_GAINED_DEVICE_REMOVED_SINCE,
	REMOVAL_KEY_UNVERIFIED_MESSAGE,
} from "./coordinator-person-invitation-removal-checks.js";
import {
	type ApprovalBackend,
	type ApprovalContext,
	approveStatements,
	authorizationFor,
	boundValues,
	failedCondition,
	historyInstalled,
	type PersonTeamApprovalRequest,
} from "./coordinator-person-invitation-team-approval.js";
import type { TeamApprovalConditionRefusal } from "./coordinator-person-invitation-team-approval-checks.js";
import {
	audienceStatements,
	editor,
	signerIsCurrent,
} from "./coordinator-space-audience-commit.js";
import {
	type AudiencePlan,
	type AudienceRefusal,
	type PinnedAudiencePlan,
	planSpaceAudience,
	readSpaceAudience,
} from "./coordinator-space-audience-plan.js";
import { entryRow } from "./coordinator-space-audience-read.js";
import { membershipStatements } from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

export interface PersonSpaceApprovalRequest extends PersonTeamApprovalRequest {
	/**
	 * The person's devices that lost the Space and are to come back. Left out, the claiming device
	 * is picked when it lost the Space, and no other.
	 */
	readonly returning?: readonly string[];
}

export interface PersonSpaceApprovalCommit extends PersonSpaceApprovalRequest {
	readonly digest: string;
	readonly returning: readonly string[];
	/** The Project records naming the Space, as the admin reviewed them. */
	readonly reviewedProjects: readonly FiledProject[];
	readonly adminDevicesUpgraded?: boolean;
}

export interface PersonSpaceApprovalRefusal {
	readonly kind: "refused";
	readonly reason:
		| TeamApprovalConditionRefusal
		| AudienceRefusal["reason"]
		/** Saving the audience now would also change another person's access, or end some. */
		| "approval_would_change_others"
		| "approval_plan_changed"
		| "audience_projects_changed"
		| "upgrade_confirmation_required"
		| "signer_not_current"
		| "coordinator_clock_wrong";
	/** Text for the admin, where the reason alone doesn't say what to do. */
	readonly message?: string;
}

/** A recorded removal of the person from a Team of the group, before the invitation was sent. */
export interface EarlierTeamRemoval {
	readonly teamId: string;
	readonly removedAt: string;
}

/** One of the person's devices, and what the approval means for it. */
export interface ReviewedDevice {
	readonly deviceId: string;
	/** The enrolled name, or null when it has none. */
	readonly name: string | null;
	readonly access:
		| "gains"
		| "has"
		/** It lost the Space earlier and isn't picked to return. `plan.canReturn` says why. */
		| "lost_earlier"
		| "removed_or_blocked"
		| "turned_off"
		/** The Space, or a Team of it, keeps this device out. */
		| "kept_out";
}

export interface PersonSpaceApprovalPreview {
	readonly kind: "preview";
	readonly digest: string;
	/** The name and short key that the recipient confirmed. */
	readonly device: PersonInvitationDevice;
	readonly identityId: string;
	/** `gains` lists every device that gets access. `canReturn` lists only this person's. */
	readonly plan: AudiencePlan;
	/** The devices that the approval of this preview brings back. */
	readonly returning: readonly string[];
	readonly reviewedProjects: readonly FiledProject[];
	readonly teamRemovals: readonly EarlierTeamRemoval[];
	readonly devices: readonly ReviewedDevice[];
}

export interface PersonSpaceApproved {
	readonly kind: "approved";
	readonly commitId: string;
	readonly identityId: string;
}

export interface PersonSpaceApprovalOperations {
	/** Writes nothing. */
	preview(
		request: PersonSpaceApprovalRequest,
	): Promise<PersonSpaceApprovalPreview | PersonSpaceApprovalRefusal>;
	/** Writes the audience, its effects and the approval in one transaction or batch, or nothing. */
	commit(
		request: PersonSpaceApprovalCommit,
	): Promise<PersonSpaceApproved | PersonSpaceApprovalRefusal>;
}

const MESSAGES: Partial<Record<PersonSpaceApprovalRefusal["reason"], string>> = {
	access_removed_after_invitation: ACCESS_REMOVED_MESSAGE,
	coordinator_removal_key_unverified: REMOVAL_KEY_UNVERIFIED_MESSAGE,
	device_not_eligible: DEVICE_NOT_REGISTERED_MESSAGE,
};

const refuse = (reason: PersonSpaceApprovalRefusal["reason"]): PersonSpaceApprovalRefusal => ({
	kind: "refused",
	reason,
	...(MESSAGES[reason] && { message: MESSAGES[reason] }),
});

/** The stored audience with this person added, planned with the devices that are to return. */
async function audienceWith(
	{ backend, options }: ApprovalContext,
	request: PersonSpaceApprovalRequest,
	{ claim, identityId }: { claim: PersonApprovalClaim; identityId: string },
) {
	const target = { groupId: request.groupId, scopeId: request.destinationId };
	const stored = await readSpaceAudience(backend, target, options);
	if (stored.kind === "refused") return stored;
	const named = stored.entries.some(
		(entry) => entry.kind === "identity" && entry.identityId === identityId,
	);
	const entries = named
		? stored.entries
		: [...stored.entries, { kind: "identity" as const, identityId }];
	const plan = (returning: readonly string[]) =>
		planSpaceAudience(
			backend,
			{ ...target, revision: stored.revision, entries, returning },
			options,
		);
	if (request.returning) {
		const planned = await plan(request.returning);
		return "kind" in planned ? planned : { planned, returning: request.returning };
	}
	const without = await plan([]);
	if ("kind" in without) return without;
	const lost = without.plan.canReturn?.some(({ deviceId }) => deviceId === claim.claim_device_id);
	if (!lost) return { planned: without, returning: [] };
	const planned = await plan([claim.claim_device_id]);
	return "kind" in planned ? planned : { planned, returning: [claim.claim_device_id] };
}

/** The person's enrolled devices in the group. */
const devicesOf = ({ enrollments }: PinnedAudiencePlan, identityId: string) =>
	new Set(enrollments.filter((row) => row.identityId === identityId).map((row) => row.deviceId));

/** Whether the audience write would change anything but this person's access. */
function changesOthers(planned: PinnedAudiencePlan, identityId: string) {
	const own = devicesOf(planned, identityId);
	const { gains, loses, deniedForGood } = planned.plan;
	return loses.length > 0 || deniedForGood.length > 0 || gains.some((id) => !own.has(id));
}

/**
 * That no device which would get access was removed since the invitation. The claimed device is
 * covered by the authorization, and a device that had access by the record of its ending. This
 * also covers the person's other devices that never had the Space.
 */
function gainedDevicesGuard(
	bound: object,
	{ plan, enrollments }: PinnedAudiencePlan,
): { sql: string; values: string[] } {
	const gained = new Set(plan.gains);
	const gains = enrollments
		.filter((row) => gained.has(row.deviceId))
		.map((row) => [row.deviceId, row.keyId, row.publicKey]);
	return {
		sql: `EXISTS (SELECT 1 FROM (SELECT ? AS j) q WHERE ${NO_GAINED_DEVICE_REMOVED_SINCE})`,
		values: [JSON.stringify({ ...bound, gains })],
	};
}

async function held(
	{ backend }: ApprovalContext,
	{ sql, values }: { sql: string; values: string[] },
) {
	const row = await backend.first<{ held: number }>({ sql: `SELECT (${sql}) AS held`, values });
	return row?.held === 1;
}

async function earlierTeamRemovals(
	{ backend }: ApprovalContext,
	groupId: string,
	identityId: string,
): Promise<EarlierTeamRemoval[]> {
	const [rows] = await backend.readBatch<EarlierTeamRemoval>([
		{
			sql: `SELECT team_id AS teamId, removed_at AS removedAt
			 FROM main.coordinator_team_member_removals
			 WHERE group_id = ? AND identity_id = ? ORDER BY removed_at, team_id`,
			values: [groupId, identityId],
		},
	]);
	return rows ?? [];
}

/** Names this claim, this exact audience plan and the removals the admin was shown. */
async function approvalDigest(
	claim: PersonApprovalClaim,
	plan: AudiencePlan,
	teamRemovals: readonly EarlierTeamRemoval[],
) {
	const text = JSON.stringify(["person-space-approval-v1", plan.digest, claim, teamRemovals]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The reviewed claim of an invitation that can still be authorized, or why it can't. */
async function authorizedClaim(context: ApprovalContext, request: PersonSpaceApprovalRequest) {
	if (request.destinationKind !== "space") return refuse("claim_not_approvable");
	const evidence = await readPersonApprovalEvidence(context.invitations, request);
	if (!evidence) return refuse("claim_not_approvable");
	const { claim, device } = evidence;
	const identityId = claim.claim_identity_id;
	if (identityId === null) return refuse("account_not_linked");
	if (!(await historyInstalled(context))) return refuse("membership_history_untrusted");
	const bound = await boundValues(context, claim, request);
	if (!bound) return refuse("device_not_eligible");
	const failed = await failedCondition(context, authorizationFor(context, bound));
	if (failed) return refuse(failed);
	return { kind: "authorized" as const, claim, device, identityId, bound };
}

/** Everything a preview shows and a write needs, or why this invitation can't be approved. */
async function planApproval(context: ApprovalContext, request: PersonSpaceApprovalRequest) {
	const authorized = await authorizedClaim(context, request);
	if (authorized.kind === "refused") return authorized;
	const audience = await audienceWith(context, request, authorized);
	if ("kind" in audience) return refuse(audience.reason);
	const { planned, returning } = audience;
	const { claim, identityId, bound } = authorized;
	if (changesOthers(planned, identityId)) return refuse("approval_would_change_others");
	const guard = gainedDevicesGuard(bound, planned);
	if (!(await held(context, guard))) return refuse("access_removed_after_invitation");
	const teamRemovals = await earlierTeamRemovals(context, request.groupId, identityId);
	const digest = await approvalDigest(claim, planned.plan, teamRemovals);
	return {
		...authorized,
		kind: "planned" as const,
		planned,
		returning,
		guard,
		teamRemovals,
		digest,
	};
}

type Planned = Extract<Awaited<ReturnType<typeof planApproval>>, { kind: "planned" }>;

/** Why the plan, worked out again for the write, may not be written. */
async function reviewRefusal(approval: Planned, request: PersonSpaceApprovalCommit) {
	const { planned } = approval;
	if (!(await signerIsCurrent(planned, request.signedBy))) return refuse("signer_not_current");
	if (approval.digest !== request.digest) return refuse("approval_plan_changed");
	if (planned.plan.needsUpgradeConfirmation && request.adminDevicesUpgraded !== true)
		return refuse("upgrade_confirmation_required");
	if (filedProjectsProblem(request.reviewedProjects)) return refuse("audience_projects_changed");
	return null;
}

/** Which of the write's guards to report, after it wrote nothing. */
async function writeRefusal(
	context: ApprovalContext,
	{ claim, planned }: Planned,
	request: PersonSpaceApprovalCommit,
) {
	// Looked up again, so that a removal made since is judged by its own key.
	const latest = await boundValues(context, claim, request);
	if (!latest) return refuse("approval_plan_changed");
	const failed = await failedCondition(context, authorizationFor(context, latest));
	if (failed) return refuse(failed);
	const gainedRemoved = !(await held(context, gainedDevicesGuard(latest, planned)));
	return refuse(gainedRemoved ? "access_removed_after_invitation" : "approval_plan_changed");
}

async function commitApproval(
	context: ApprovalContext,
	request: PersonSpaceApprovalCommit,
): Promise<PersonSpaceApproved | PersonSpaceApprovalRefusal> {
	const approval = await planApproval(context, request);
	if (approval.kind === "refused") return approval;
	const refusal = await reviewRefusal(approval, request);
	if (refusal) return refusal;
	const { planned, identityId, bound, guard } = approval;
	const returns = planned.numbered(Date.now());
	if (!returns) return refuse("coordinator_clock_wrong");

	const { groupId, destinationId: scopeId, invitationId, signedBy } = request;
	const authorization = authorizationFor(context, bound);
	const plan = { ...planned.plan, revision: planned.plan.revision + 1 };
	const write = {
		plan,
		commitId: globalThis.crypto.randomUUID(),
		signedBy: signedBy.deviceId,
		now: authorization.now,
		entries: JSON.stringify(plan.entries.map((entry) => Object.values(entryRow(entry)))),
	};
	const written = await writeGuarded(
		context.backend,
		[
			snapshotGuard(authorization.guard),
			snapshotGuard(guard),
			...planned.guards,
			filedProjectsGuard({ groupId, scopeId }, request.reviewedProjects),
		],
		[
			...audienceStatements(write),
			...membershipStatements({ ...write, actor: editor(write), spaces: [{ ...plan, returns }] }),
			...approveStatements({ ...write, invitationId, identityId }),
		],
	);
	if (written !== "committed") return writeRefusal(context, approval, request);
	const revisions = { scopeId, from: planned.plan.revision, to: plan.revision };
	await carryKeptAccess(context.backend, revisions, context.options);
	return { kind: "approved", commitId: write.commitId, identityId };
}

function accessOf(
	{ plan, refusedInGroup }: PinnedAudiencePlan,
	{ deviceId, enabled, keyRefused }: PinnedAudiencePlan["enrollments"][number],
): ReviewedDevice["access"] {
	if (plan.gains.includes(deviceId)) return "gains";
	if (plan.unchanged.includes(deviceId)) return "has";
	if (refusedInGroup.includes(deviceId) || keyRefused === 1) return "removed_or_blocked";
	if (plan.staysRemoved.includes(deviceId)) return "lost_earlier";
	return enabled === 1 ? "kept_out" : "turned_off";
}

async function reviewedDevices(
	{ backend }: ApprovalContext,
	groupId: string,
	{ planned, identityId }: Planned,
): Promise<ReviewedDevice[]> {
	const [rows] = await backend.readBatch<{ deviceId: string; name: string | null }>([
		{
			sql: `SELECT device_id AS deviceId, display_name AS name FROM main.enrolled_devices
			 WHERE group_id = ? AND identity_id = ?`,
			values: [groupId, identityId],
		},
	]);
	const names = new Map(rows?.map((row) => [row.deviceId, row.name]));
	return planned.enrollments
		.filter((row) => row.identityId === identityId)
		.map((row) => ({
			deviceId: row.deviceId,
			name: names.get(row.deviceId) ?? null,
			access: accessOf(planned, row),
		}));
}

/** What the admin is shown. Other people's lost devices can't return here, so they're left out. */
async function previewOf(
	context: ApprovalContext,
	groupId: string,
	approval: Planned,
): Promise<PersonSpaceApprovalPreview> {
	const { backend } = context;
	const { digest, device, identityId, planned, returning, teamRemovals } = approval;
	const own = devicesOf(planned, identityId);
	const canReturn = planned.plan.canReturn?.filter(({ deviceId }) => own.has(deviceId));
	const plan = { ...planned.plan, canReturn };
	const reviewedProjects = await readFiledProjects(backend, { groupId, scopeId: plan.scopeId });
	const shown = { digest, device, identityId, plan, returning, teamRemovals };
	const devices = await reviewedDevices(context, groupId, approval);
	return { kind: "preview", ...shown, reviewedProjects, devices };
}

export function personSpaceApprovalOperations(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: StorageLayoutOptions = {},
): PersonSpaceApprovalOperations {
	const atomic: ApprovalBackend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	const context = { backend: atomic, invitations, options };
	return {
		preview: async (request) => {
			const approval = await planApproval(context, request);
			if (approval.kind === "refused")
				return explainEndedInvitation(invitations, request, approval);
			return previewOf(context, request.groupId, approval);
		},
		commit: async (request) =>
			explainEndedInvitation(invitations, request, await commitApproval(context, request)),
	};
}
