/**
 * An admin's reviewed approval of a person invitation to a Team, for a person whose account is
 * already linked and whose device is already enrolled. It only adds that person to the Team's
 * roster. It links no account, enrolls no device, changes no ownership and readmits nobody: a
 * write that readmits has to check `teamReadmissionGateOpen` itself. Nothing routes here yet, and
 * the caller authenticates the admin.
 */
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import {
	changedRows,
	requireReadBatch,
	snapshotGuard,
	writeGuarded,
} from "./coordinator-auth-read-set.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	filedProjectsGuard,
	filedProjectsProblem,
	readFiledProjects,
	type SpaceFiledProjects,
} from "./coordinator-filed-projects.js";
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
	readRemovalKeyIds,
} from "./coordinator-person-invitation-removal-checks.js";
import { PERSON_INVITATION_ENDED_COLUMNS } from "./coordinator-person-invitation-schema.js";
import type { PersonSignInConfig } from "./coordinator-person-invitation-sign-in.js";
import {
	type TeamApprovalConditionRefusal,
	teamApprovalAuthorization,
} from "./coordinator-person-invitation-team-approval-checks.js";
import { editor, signerIsCurrent } from "./coordinator-space-audience-commit.js";
import { membershipStatements } from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import { teamMembershipHistoryInstalled } from "./coordinator-team-membership-history-read.js";
import { rosterStatements } from "./coordinator-team-roster-commit.js";
import {
	type PinnedTeamRosterPlan,
	planTeamRoster,
	readTeamRoster,
	type TeamRosterEdit,
	type TeamRosterPlan,
	type TeamRosterRefusal,
} from "./coordinator-team-roster-plan.js";

export interface PersonTeamApprovalRequest {
	readonly groupId: string;
	readonly invitationId: string;
	readonly destinationKind: "team" | "space";
	readonly destinationId: string;
	/** The admin device that signed the request. */
	readonly signedBy: { readonly deviceId: string; readonly publicKey: string };
	/** The sign-in settings in force now. */
	readonly config: Pick<PersonSignInConfig, "coordinatorId" | "issuer" | "revision">;
}

export interface PersonTeamApprovalCommit extends PersonTeamApprovalRequest {
	readonly digest: string;
	/** The Project records naming each Space of the plan, as the admin reviewed them. */
	readonly reviewedProjects: readonly SpaceFiledProjects[];
	readonly adminDevicesUpgraded?: boolean;
}

export interface PersonTeamApprovalRefusal {
	readonly kind: "refused";
	readonly reason:
		| TeamApprovalConditionRefusal
		| TeamRosterRefusal["reason"]
		| "space_approval_unsupported"
		/** Saving the roster now would also change another person's access, or end some. */
		| "approval_would_change_others"
		/** One of the person's devices would stay without a Space that it lost earlier. */
		| "space_access_not_restored"
		| "approval_plan_changed"
		| "audience_projects_changed"
		| "upgrade_confirmation_required";
	/** Text for the admin, where the reason alone doesn't say what to do. */
	readonly message?: string;
}

export interface PersonTeamApprovalPreview {
	readonly kind: "preview";
	readonly digest: string;
	/** The name and short key that the recipient confirmed. */
	readonly device: PersonInvitationDevice;
	readonly identityId: string;
	/** `plan.spaces` lists every active Space that the person would get through the Team. */
	readonly plan: TeamRosterPlan;
	readonly reviewedProjects: readonly SpaceFiledProjects[];
}

export interface PersonTeamApproved {
	readonly kind: "approved";
	readonly commitId: string;
	readonly identityId: string;
}

export interface PersonTeamApprovalOperations {
	/** Writes nothing. */
	preview(
		request: PersonTeamApprovalRequest,
	): Promise<PersonTeamApprovalPreview | PersonTeamApprovalRefusal>;
	/** Writes the roster, its effects and the approval in one transaction or batch, or nothing. */
	commit(
		request: PersonTeamApprovalCommit,
	): Promise<PersonTeamApproved | PersonTeamApprovalRefusal>;
}

const MESSAGES: Partial<Record<PersonTeamApprovalRefusal["reason"], string>> = {
	access_removed_after_invitation: ACCESS_REMOVED_MESSAGE,
	coordinator_removal_key_unverified: REMOVAL_KEY_UNVERIFIED_MESSAGE,
	space_approval_unsupported: "Space invitations can't be approved yet.",
	space_access_not_restored:
		"A device previously lost access to a Space this Team shares. Cancel this invitation, then add the person from the Team roster and review the Space access to restore.",
};

const refuse = (reason: PersonTeamApprovalRefusal["reason"]): PersonTeamApprovalRefusal => ({
	kind: "refused",
	reason,
	...(MESSAGES[reason] && { message: MESSAGES[reason] }),
});

export type ApprovalBackend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;

export interface ApprovalContext {
	readonly backend: ApprovalBackend;
	readonly invitations: PersonInvitationOperations;
	readonly options: StorageLayoutOptions;
}

/** The authorization of one reviewed claim, at the current time. */
export function authorizationFor({ invitations, options }: ApprovalContext, bound: object) {
	const now = new Date(invitations.storage().clock()).toISOString();
	const json = JSON.stringify({ ...bound, now });
	return { now, ...teamApprovalAuthorization(json, options.checkTemp === true) };
}

type Authorization = ReturnType<typeof authorizationFor>;

export async function failedCondition({ backend }: ApprovalContext, authorization: Authorization) {
	const [rows] = await backend.readBatch<{ held: string; proven: number }>([authorization.read]);
	const [row] = rows ?? [];
	if (!row) throw new Error("person_team_approval_unavailable");
	return authorization.reason(row);
}

/** The history condition names tables, so it can't even be prepared without them. */
export async function historyInstalled({
	backend,
	options,
}: Pick<ApprovalContext, "backend" | "options">) {
	const installed = await backend.first<{ present: number }>({
		sql: `SELECT ${teamMembershipHistoryInstalled(options.checkTemp === true)} AS present`,
		values: [],
	});
	return installed?.present === 1;
}

/**
 * The values that the authorization reads, with the key IDs of older removals looked up now. A
 * removal made after this lookup refuses. Null when a key has no key ID.
 */
export async function boundValues(
	{ invitations }: Pick<ApprovalContext, "invitations">,
	claim: PersonApprovalClaim,
	{ signedBy, config }: PersonTeamApprovalRequest,
) {
	const keyId = await ed25519KeyId(claim.claim_public_key);
	const adminKeyId = await ed25519KeyId(signedBy.publicKey);
	if (keyId === null || adminKeyId === null) return null;
	return {
		...claim,
		key_id: keyId,
		removal_key_ids: await readRemovalKeyIds(invitations.storage().backend, claim),
		admin_device_id: signedBy.deviceId,
		admin_public_key: signedBy.publicKey,
		admin_key_id: adminKeyId,
		config_coordinator_id: config.coordinatorId,
		config_issuer: config.issuer,
		config_revision: config.revision,
	};
}

/** The stored roster with this person added. Device mode and choices stay as they are. */
export async function rosterAdding(
	{ backend, options }: Pick<ApprovalContext, "backend" | "options">,
	{ groupId, destinationId }: PersonTeamApprovalRequest,
	identityId: string,
): Promise<TeamRosterEdit | TeamRosterRefusal | PersonTeamApprovalRefusal> {
	const target = { groupId, teamId: destinationId };
	const stored = await readTeamRoster(backend, target, options);
	if (stored.kind === "refused") return stored;
	const { contents, revision } = stored;
	if (!contents) return refuse("team_not_found");
	const memberIdentityIds = [...new Set([...contents.memberIdentityIds, identityId])];
	const edit = { ...target, revision, contents: { ...contents, memberIdentityIds } };
	return edit;
}

async function rosterWith(
	context: ApprovalContext,
	request: PersonTeamApprovalRequest,
	identityId: string,
) {
	const edit = await rosterAdding(context, request, identityId);
	return "kind" in edit ? edit : planTeamRoster(context.backend, edit, context.options);
}

/** Why the roster write can't stand for an approval of this person, if it can't. */
export function effectRefusal({ plan, enrollments }: PinnedTeamRosterPlan, identityId: string) {
	const own = new Set(
		enrollments.filter((row) => row.identityId === identityId).map((row) => row.deviceId),
	);
	const changesOthers = plan.spaces.some(
		({ loses, gains }) => loses.length > 0 || gains.some((deviceId) => !own.has(deviceId)),
	);
	if (changesOthers) return "approval_would_change_others";
	// The plan admits these devices, and a lost Space comes back only when a roster save names it.
	const staysRemoved = plan.spaces.some((space) =>
		space.staysRemoved.some((deviceId) => own.has(deviceId)),
	);
	return staysRemoved ? "space_access_not_restored" : null;
}

/** Names this claim and this exact roster plan. */
async function approvalDigest(claim: PersonApprovalClaim, plan: TeamRosterPlan) {
	const text = JSON.stringify(["person-team-approval-v1", plan.digest, claim]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The Project records that name each Space of the plan. */
export const filedProjectsOf = (
	backend: Pick<ApprovalBackend, "readBatch">,
	groupId: string,
	{ spaces }: TeamRosterPlan,
): Promise<SpaceFiledProjects[]> =>
	Promise.all(
		spaces.map(async ({ scopeId }) => ({
			scopeId,
			projects: await readFiledProjects(backend, { groupId, scopeId }),
		})),
	);

/** Everything a preview shows and a write needs, or why this invitation can't be approved. */
async function planApproval(context: ApprovalContext, request: PersonTeamApprovalRequest) {
	if (request.destinationKind !== "team") return refuse("space_approval_unsupported");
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
	const planned = await rosterWith(context, request, identityId);
	if ("kind" in planned) return planned;
	const effect = effectRefusal(planned, identityId);
	if (effect) return refuse(effect);
	const digest = await approvalDigest(claim, planned.plan);
	return { kind: "planned" as const, bound, claim, digest, device, identityId, planned };
}

interface Approval {
	readonly invitationId: string;
	readonly commitId: string;
	readonly identityId: string;
	readonly now: string;
}

/** Ends the invitation as approved, keeping only the receipt. */
export function approveStatements({ invitationId, commitId, identityId, now }: Approval) {
	const cleared = PERSON_INVITATION_ENDED_COLUMNS.map((column) => `${column} = NULL`);
	return [
		{
			sql: `UPDATE main.coordinator_person_invitations SET state = 'approved', approved_at = ?,
			 approval_commit_id = ?, approved_identity_id = ?, ${cleared.join(", ")}
			 WHERE invitation_id = ? AND state = 'claimed'`,
			values: [now, commitId, identityId, invitationId],
		},
		changedRows(),
	];
}

/** Whether there is one valid reviewed list for each Space of the plan, and no other. */
function reviewedEverySpace(
	{ spaces }: TeamRosterPlan,
	reviewed: PersonTeamApprovalCommit["reviewedProjects"],
) {
	const listed = new Set(reviewed.map(({ scopeId }) => scopeId));
	return (
		listed.size === reviewed.length &&
		listed.size === spaces.length &&
		spaces.every(({ scopeId }) => listed.has(scopeId)) &&
		reviewed.every(({ projects }) => !filedProjectsProblem(projects))
	);
}

async function commitApproval(
	context: ApprovalContext,
	request: PersonTeamApprovalCommit,
): Promise<PersonTeamApproved | PersonTeamApprovalRefusal> {
	const approval = await planApproval(context, request);
	if (approval.kind === "refused") return approval;
	const { planned, identityId, bound, claim } = approval;
	if (!(await signerIsCurrent(planned, request.signedBy))) return refuse("signer_not_current");
	if (approval.digest !== request.digest) return refuse("approval_plan_changed");
	if (planned.plan.needsUpgradeConfirmation && request.adminDevicesUpgraded !== true)
		return refuse("upgrade_confirmation_required");
	if (!reviewedEverySpace(planned.plan, request.reviewedProjects))
		return refuse("audience_projects_changed");

	const { groupId, invitationId, signedBy, reviewedProjects } = request;
	const authorization = authorizationFor(context, bound);
	const write = {
		plan: { ...planned.plan, revision: planned.plan.revision + 1 },
		commitId: globalThis.crypto.randomUUID(),
		signedBy: signedBy.deviceId,
		now: authorization.now,
	};
	const filed = reviewedProjects.map(({ scopeId, projects }) =>
		filedProjectsGuard({ groupId, scopeId }, projects),
	);
	const endedNames = await context.invitations.storage().endedNames(write.now);
	const written = await writeGuarded(
		context.backend,
		[snapshotGuard(authorization.guard), ...planned.guards, ...filed],
		[
			...rosterStatements(write),
			...membershipStatements({ ...write, actor: editor(write), spaces: write.plan.spaces }),
			...approveStatements({ ...write, invitationId, identityId }),
			...endedNames,
		],
	);
	if (written === "committed") return { kind: "approved", commitId: write.commitId, identityId };
	// Looked up again, so that a removal made since is judged by its own key.
	const latest = await boundValues(context, claim, request);
	const failed = latest && (await failedCondition(context, authorizationFor(context, latest)));
	return refuse(failed || "approval_plan_changed");
}

export function personTeamApprovalOperations(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: StorageLayoutOptions = {},
): PersonTeamApprovalOperations {
	const atomic: ApprovalBackend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	const context = { backend: atomic, invitations, options };
	return {
		preview: async (request) => {
			const approval = await planApproval(context, request);
			if (approval.kind === "refused")
				return explainEndedInvitation(invitations, request, approval);
			const { digest, device, identityId, planned } = approval;
			const reviewedProjects = await filedProjectsOf(atomic, request.groupId, planned.plan);
			const { plan } = planned;
			return { kind: "preview", digest, device, identityId, plan, reviewedProjects };
		},
		commit: async (request) =>
			explainEndedInvitation(invitations, request, await commitApproval(context, request)),
	};
}
