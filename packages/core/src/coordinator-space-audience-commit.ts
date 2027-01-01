import type { AudienceEnrollment } from "./coordinator-audience-derivation.js";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type FiledProject,
	filedProjectsAsReviewed,
	filedProjectsGuard,
	filedProjectsProblem,
} from "./coordinator-filed-projects.js";
import { carryKeptAccess } from "./coordinator-kept-access.js";
import {
	type AudienceEdit,
	type AudiencePlan,
	type AudienceRefusal,
	planSpaceAudience,
} from "./coordinator-space-audience-plan.js";
import { entryRow } from "./coordinator-space-audience-read.js";
import { AUDIENCE_ACTOR_TYPE, membershipStatements } from "./coordinator-space-membership-write.js";
import {
	cancelledBySave,
	type SpaceSaveCancellation,
	type SpaceSaveInvitations,
	spaceSaveCancellation,
} from "./coordinator-space-save-invitations.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import { matchesEnrollmentKeyEvidence } from "./coordinator-team-roster-choice-evidence.js";

/** What an admin sends with an edit they have previewed. */
export interface ReviewedEdit {
	/** The digest of the plan the admin reviewed. */
	readonly digest: string;
	/** The admin's word that every admin device runs 0.55 or newer. */
	readonly adminDevicesUpgraded: boolean;
	/** The device that signed the request, with the key that was checked. */
	readonly signedBy: { readonly deviceId: string; readonly publicKey: string };
}

export interface AudienceCommit extends AudienceEdit, ReviewedEdit {
	/**
	 * The Project records naming the Space, as the admin reviewed them. When given, the edit is
	 * written only while they are the same.
	 */
	readonly reviewedProjects?: readonly FiledProject[];
}

export interface CommitRefusal {
	readonly kind: "refused";
	readonly reason: "audience_plan_changed" | "upgrade_confirmation_required" | "signer_not_current";
}

/** The number of a membership that returns comes from the coordinator's clock. */
export interface ClockRefusal {
	readonly kind: "refused";
	readonly reason: "coordinator_clock_wrong";
}

export interface ProjectsRefusal {
	readonly kind: "refused";
	readonly reason: "audience_projects_changed";
}

/** Nobody records that this person was taken out, so their invitations have to be cancelled. */
export interface InvitationsRefusal {
	readonly kind: "refused";
	readonly reason: "audience_invitations_unchecked";
}

export type AudienceCommitRefusal =
	| AudienceRefusal
	| InvitationsRefusal
	| CommitRefusal
	| ProjectsRefusal
	| ClockRefusal;

export interface CommittedAudience extends Omit<AudiencePlan, "kind"> {
	readonly kind: "committed";
	readonly commitId: string;
	/** Left out when the save takes nobody out. */
	readonly invitations?: SpaceSaveInvitations;
}

const refuse = (reason: CommitRefusal["reason"]): CommitRefusal => ({ kind: "refused", reason });

interface PlannedEdit {
	readonly plan: { readonly digest: string; readonly needsUpgradeConfirmation: boolean };
	readonly enrollments: readonly AudienceEnrollment[];
	readonly refusedInGroup: readonly string[];
}

/**
 * The guards pin the enrollments, so a signer that is current here still is when it is written.
 * A block by key is matched through the stored key ID, so a device without a correct one is
 * refused.
 */
export async function signerIsCurrent(
	{ enrollments, refusedInGroup }: Pick<PlannedEdit, "enrollments" | "refusedInGroup">,
	{ deviceId, publicKey }: ReviewedEdit["signedBy"],
): Promise<boolean> {
	const row = enrollments.find((candidate) => candidate.deviceId === deviceId);
	return (
		row?.enabled === 1 &&
		row.keyRefused === 0 &&
		row.publicKey === publicKey &&
		!refusedInGroup.includes(deviceId) &&
		(await matchesEnrollmentKeyEvidence(row, row.keyFingerprint))
	);
}

/** Why the plan, worked out again for the write, may not be written. */
export async function reviewRefusal(
	planned: PlannedEdit,
	{ digest, adminDevicesUpgraded, signedBy }: ReviewedEdit,
): Promise<CommitRefusal | null> {
	if (!(await signerIsCurrent(planned, signedBy))) return refuse("signer_not_current");
	if (planned.plan.digest !== digest) return refuse("audience_plan_changed");
	if (planned.plan.needsUpgradeConfirmation && adminDevicesUpgraded !== true)
		return refuse("upgrade_confirmation_required");
	return null;
}

interface Write {
	readonly plan: AudiencePlan;
	readonly commitId: string;
	readonly signedBy: string;
	readonly now: string;
	/** `[kind, subject ID, key fingerprint, ownership record ID]`, as JSON. */
	readonly entries: string;
}

export function audienceStatements(write: Write): AuthLinkStatement[] {
	const { plan, commitId, signedBy, now, entries } = write;
	const denials = {
		sql: `INSERT INTO main.coordinator_space_device_denials
		 (scope_id, device_id, source, recorded_by_device_id, recorded_at)
		 SELECT ?, value, 'team_taken_out', ?, ? FROM json_each(?)`,
		values: [plan.scopeId, signedBy, now, JSON.stringify(plan.deniedForGood)],
	};
	return [
		{
			sql: `INSERT INTO main.coordinator_access_commits
			 (commit_id, group_id, kind, subject_id, revision, plan_digest, signed_by_device_id, created_at)
			 VALUES (?, ?, 'audience_edit', ?, ?, ?, ?, ?)`,
			values: [commitId, plan.groupId, plan.scopeId, plan.revision, plan.digest, signedBy, now],
		},
		{
			sql: "UPDATE main.coordinator_managed_scopes SET revision = ? WHERE scope_id = ?",
			values: [plan.revision, plan.scopeId],
		},
		{
			sql: "DELETE FROM main.coordinator_space_audience_entries WHERE scope_id = ?",
			values: [plan.scopeId],
		},
		{
			sql: `INSERT INTO main.coordinator_space_audience_entries
			 (scope_id, kind, subject_id, key_fingerprint, ownership_binding_id)
			 SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
			  json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)`,
			values: [plan.scopeId, entries],
		},
		...(plan.deniedForGood.length > 0 ? [denials] : []),
	];
}

/** What the audit rows of an audience or roster edit name. */
export const editor = ({ signedBy }: { readonly signedBy: string }) => ({
	type: AUDIENCE_ACTOR_TYPE,
	id: signedBy,
});

export type CommitBackend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;

/** Why the reviewed list of Projects can't be checked, if it can't. */
function projectsFormRefusal({ reviewedProjects }: AudienceCommit): AudienceRefusal | null {
	const problem = reviewedProjects && filedProjectsProblem(reviewedProjects);
	if (!problem) return null;
	const reason = problem === "too_large" ? "audience_too_large" : "audience_invalid";
	return { kind: "refused", reason };
}

/** Which of the batch's guards a refused write is reported as. */
async function writeRefusal(
	backend: CommitBackend,
	{ reviewedProjects, ...space }: AudienceCommit,
): Promise<CommitRefusal | ProjectsRefusal> {
	if (!reviewedProjects) return refuse("audience_plan_changed");
	const { sql, values } = filedProjectsAsReviewed(space, reviewedProjects);
	const row = await backend.first<{ held: number }>({ sql: `SELECT (${sql}) AS held`, values });
	if (row?.held === 1) return refuse("audience_plan_changed");
	return { kind: "refused", reason: "audience_projects_changed" };
}

/**
 * Writes the save together with the invitations it cancels. A save that records who it takes out
 * must not fail because of invitations, so it is then written without them.
 *
 * A failed batch may still have been written, when only its answer was lost. The second write then
 * finds the reviewed state gone, and the first error propagates, so the outcome stays unknown.
 */
async function writeWithInvitations(
	backend: CommitBackend,
	[guards, writes]: readonly [AuthLinkStatement[], AuthLinkStatement[]],
	{ invitations, statements }: SpaceSaveCancellation,
) {
	try {
		const written = await writeGuarded(backend, guards, [...writes, ...statements]);
		return { written, invitations };
	} catch (error) {
		if (!invitations || invitations.may_be_others || statements.length === 0) throw error;
		const written = await writeGuarded(backend, guards, writes);
		if (written !== "committed") throw error;
		return { written, invitations: { checked: false, may_be_others: false } as const };
	}
}

const invitationsMissing = ({ invitations }: SpaceSaveCancellation) =>
	invitations?.checked === false && invitations.may_be_others;

/** The count of what the write cancelled. Invitations can change after they were first counted. */
async function answeredInvitations(
	backend: CommitBackend,
	space: AudiencePlan,
	invitations: SpaceSaveInvitations | null,
	now: string,
) {
	if (!invitations?.checked) return invitations;
	const cancelled = await cancelledBySave(backend, space, now).catch(() => invitations.cancelled);
	return { ...invitations, cancelled };
}

/**
 * Replaces a Space's audience and brings its memberships in line, in one transaction or batch.
 * It works the plan out again, and writes only the plan the admin reviewed.
 */
export async function commitSpaceAudience(
	backend: CommitBackend,
	input: AudienceCommit,
	options: StorageLayoutOptions = {},
): Promise<CommittedAudience | AudienceCommitRefusal> {
	const malformed = projectsFormRefusal(input);
	if (malformed) return malformed;
	const planned = await planSpaceAudience(backend, input, options);
	if ("kind" in planned) return planned;
	const { plan: reviewed, guards } = planned;
	const refusal = await reviewRefusal(planned, input);
	if (refusal) return refusal;
	const now = new Date().toISOString();
	const cancelling = await spaceSaveCancellation(backend, planned, options, now);
	if (invitationsMissing(cancelling))
		return { kind: "refused", reason: "audience_invitations_unchecked" };
	const returns = planned.numbered(Date.now());
	if (!returns) return { kind: "refused", reason: "coordinator_clock_wrong" };

	const plan = { ...reviewed, revision: reviewed.revision + 1 };
	const commitId = globalThis.crypto.randomUUID();
	const write: Write = {
		plan,
		commitId,
		signedBy: input.signedBy.deviceId,
		now,
		entries: JSON.stringify(plan.entries.map((entry) => Object.values(entryRow(entry)))),
	};
	const filed = input.reviewedProjects ? [filedProjectsGuard(input, input.reviewedProjects)] : [];
	const batch: [AuthLinkStatement[], AuthLinkStatement[]] = [
		[...guards, ...filed],
		[
			...audienceStatements(write),
			...membershipStatements({ ...write, actor: editor(write), spaces: [{ ...plan, returns }] }),
		],
	];
	const { written, invitations } = await writeWithInvitations(backend, batch, cancelling);
	if (written !== "committed") return writeRefusal(backend, input);
	const { scopeId, revision: to } = plan;
	const answered = await answeredInvitations(backend, plan, invitations, now);
	await carryKeptAccess(backend, { scopeId, from: reviewed.revision, to }, options);
	return { ...plan, kind: "committed", commitId, ...(answered && { invitations: answered }) };
}
