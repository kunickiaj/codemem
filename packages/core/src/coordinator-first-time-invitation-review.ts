/**
 * An admin's staged review of a first-time Team or Space invitation. The row names who approved which plan
 * for which claim, until the invitation expires. It gives no access: it enrolls no device, links no
 * account and changes no ownership, Team or Space. Off unless a caller turns it on. The caller
 * authenticates the admin and verifies the claimant.
 *
 * A review that reads as current is not permission to finish: the write that completes it has to
 * run its guards. A Space review needs 0074. No route stages one yet.
 */
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	changedRows,
	guardsHold,
	readSnapshot,
	requireReadBatch,
	snapshotGuard,
	writeGuarded,
} from "./coordinator-auth-read-set.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { endSelectedAttempt } from "./coordinator-first-time-invitation-attempt-end.js";
import {
	type FirstTimeTeamPlan,
	type FirstTimeTeamRefusal,
	type FirstTimeTeamRequest,
	firstTimeInvitationPlanner,
	refuse,
} from "./coordinator-first-time-invitation-plan.js";
import {
	type FirstTimeSpacePlan,
	type FirstTimeSpaceRequest,
	firstTimeSpaceInvitationPlanner,
	refuseSpace,
} from "./coordinator-first-time-invitation-space-plan.js";
import {
	INVITATION_LINK_REVIEW_PRESENT_SQL,
	SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL,
} from "./coordinator-invitation-link-review-schema.js";
import { invitationSpacesPresent } from "./coordinator-invitation-space-migration.js";
import {
	deleteEndedTeamNames,
	INVITATION_TEAM_NAME_TABLE,
	invitationTeamNamesPresent,
} from "./coordinator-invitation-team-name.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	explainEndedInvitation,
	readPersonApprovalEvidence,
} from "./coordinator-person-invitation-approval.js";
import type { PersonTeamApprovalRequest } from "./coordinator-person-invitation-team-approval.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/** What the admin confirmed on top of the request that showed them the plan. */
export interface ReviewConfirmation {
	/** The plan that the admin reviewed. */
	readonly digest: string;
	/** The staged review that the admin saw and replaces, or null when there was none. */
	readonly replaces: string | null;
	/** The admin confirmed that every admin device is updated. Needed when the plan says so. */
	readonly adminDevicesUpgraded?: boolean;
}

export type FirstTimeReviewRequest = FirstTimeTeamRequest & ReviewConfirmation;
export type FirstTimeSpaceReviewRequest = FirstTimeSpaceRequest & ReviewConfirmation;

/** Who signed in, on which device, as the caller has verified it. */
export interface FirstTimeReviewClaimant {
	readonly groupId: string;
	readonly invitationId: string;
	readonly config: PersonTeamApprovalRequest["config"];
	readonly claimant: {
		readonly issuer: string;
		readonly subject: string;
		readonly deviceId: string;
		readonly publicKey: string;
	};
}

export interface FirstTimeStagedReview {
	readonly approvalId: string;
	readonly identityId: string;
	readonly digest: string;
	readonly approvedByDeviceId: string;
	readonly expiresAt: string;
}

export interface FirstTimeCurrentReview extends FirstTimeStagedReview {
	readonly kind: "current";
	/** `destinationKind` says whether the invitation is to a Team or to a Space. */
	readonly plan: FirstTimeTeamPlan | FirstTimeSpacePlan;
	/** Abort a write batch unless this review and everything that lets it count still hold. */
	readonly guards: readonly AuthLinkStatement[];
}

/** The claim still waits, but its review has to be approved again. It never says why. */
export interface FirstTimeStaleReview {
	readonly kind: "stale";
}

/** A saved approval whose person still has to sign in again. For the admin only. */
export interface WaitingApproval {
	readonly invitationId: string;
	readonly approvalId: string;
	readonly digest: string;
	readonly approvedByDeviceId: string;
	readonly approvedAt: string;
	readonly expiresAt: string;
}

export interface ReviewState {
	readonly approval: WaitingApproval | null;
	/** The staged review that staging this plan would replace. */
	readonly replaces: string | null;
	/** For the admin: that review no longer matches, so it can't be finished. */
	readonly needsApprovalAgain: boolean;
}

export type FirstTimeReviewPreview = FirstTimeTeamPlan & ReviewState;
export type FirstTimeSpaceReviewPreview = FirstTimeSpacePlan & ReviewState;
type Staged = (FirstTimeStagedReview & { readonly kind: "staged" }) | FirstTimeTeamRefusal;

export interface FirstTimeInvitationReviewOperations {
	/** Writes nothing. */
	preview(request: FirstTimeTeamRequest): Promise<FirstTimeReviewPreview | FirstTimeTeamRefusal>;
	/**
	 * Saves the reviewed approval, or nothing. Replacing an earlier one ends the sign-in attempt
	 * that it selected, in the same write, so nothing that started on it can finish on the new one.
	 * An error from the write means that its outcome is unknown.
	 */
	stage(request: FirstTimeReviewRequest): Promise<Staged>;
	/** As `preview`, for a Space invitation. */
	previewSpace(
		request: FirstTimeSpaceRequest,
	): Promise<FirstTimeSpaceReviewPreview | FirstTimeTeamRefusal>;
	/** As `stage`, for a Space invitation. */
	stageSpace(request: FirstTimeSpaceReviewRequest): Promise<Staged>;
	/**
	 * The review of this exact claimant's waiting claim. Null doesn't tell a missing, expired,
	 * cancelled or concurrently replaced review from another claimant's.
	 */
	read(
		claim: FirstTimeReviewClaimant,
	): Promise<FirstTimeCurrentReview | FirstTimeStaleReview | null>;
	/**
	 * The approvals of a group that still wait for their person, newest first. Each may have to be
	 * approved again, which only a preview finds out. Null without the storage.
	 */
	waiting(groupId: string): Promise<readonly WaitingApproval[] | null>;
	/**
	 * Deletes unstarted reviews whose claim has ended or expired. A review with a selected attempt
	 * is kept. False when the cleanup didn't run.
	 */
	clearDead(): Promise<boolean>;
}

export interface FirstTimeReviewOptions extends StorageLayoutOptions {
	/** Only the exact value `true` turns staging on. */
	readonly enabled?: boolean;
}

interface Context {
	readonly backend: Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;
	readonly invitations: PersonInvitationOperations;
	/** Aborts a batch unless the tables for reviews and Team names are exactly as shipped. */
	readonly storageGuard: AuthLinkStatement;
}

/** What a review needs of a plan, whatever its destination. */
interface Reviewable {
	readonly kind: "planned";
	readonly identityId: string;
	readonly digest: string;
	readonly plan: { readonly needsUpgradeConfirmation: boolean };
	readonly guards: readonly AuthLinkStatement[];
}

/** A Team or a Space, as far as staging a review differs between them. */
interface Destination<Plan extends Reviewable> {
	/** Abort a batch unless this destination's reviews can be stored. */
	readonly storageGuards: readonly AuthLinkStatement[];
	/** Why they can't be, or null when they can. */
	unavailable(): Promise<FirstTimeTeamRefusal | null>;
	plan(
		approval: PersonTeamApprovalRequest,
		name: string | null,
	): Promise<Plan | FirstTimeTeamRefusal>;
}

const TABLE = "main.coordinator_invitation_link_reviews";
const TEAM_NAMES = `main.${INVITATION_TEAM_NAME_TABLE}`;
const TEAM_NAME = `(SELECT n.team_name FROM ${TEAM_NAMES} n WHERE n.invitation_id = r.invitation_id)`;

const storageReady = ({ backend, storageGuard }: Context) => guardsHold(backend, [storageGuard]);

const now = ({ invitations }: Context) => new Date(invitations.storage().clock()).toISOString();

const storedReview = ({ backend }: Context, invitationId: string) =>
	backend.first<{
		approvalId: string;
		identityId: string;
		digest: string;
		approvedByDeviceId: string;
		approvedAt: string;
		expiresAt: string;
		teamName: string | null;
	}>({
		sql: `SELECT approval_id AS approvalId, identity_id AS identityId, review_digest AS digest,
		 approved_by_device_id AS approvedByDeviceId, approved_at AS approvedAt,
		 expires_at AS expiresAt, ${TEAM_NAME} AS teamName
		 FROM ${TABLE} r WHERE invitation_id = ?`,
		values: [invitationId],
	});

/** The approving device's key, while its enrollment still has the key that it approved with. */
const approverRead = (invitationId: string) => ({
	sql: `SELECT json_object('publicKey', e.public_key) AS row FROM ${TABLE} r
	 JOIN main.coordinator_person_invitations p ON p.invitation_id = r.invitation_id
	 JOIN main.enrolled_devices e ON e.group_id = p.group_id
	  AND e.device_id = r.approved_by_device_id AND e.key_id = r.approved_by_key_id
	 WHERE r.invitation_id = ? ORDER BY r.invitation_id`,
	values: [invitationId],
});

interface Reviewed {
	readonly identityId: string;
	readonly digest: string;
	readonly approvedByDeviceId: string;
	/** As stored with the review. Another admin's device can show another name. */
	readonly teamName: string | null;
}

/** The fresh plan, while the stored approver still qualifies and it is what that admin reviewed. */
async function matchingPlan<Plan extends Reviewable>(
	destination: Destination<Plan>,
	target: Omit<PersonTeamApprovalRequest, "signedBy">,
	review: Reviewed,
	approver: { publicKey: string } | undefined,
) {
	if (!approver) return null;
	const signedBy = { deviceId: review.approvedByDeviceId, publicKey: approver.publicKey };
	const plan = await destination.plan({ ...target, signedBy }, review.teamName);
	if (plan.kind === "refused") return null;
	const same = plan.digest === review.digest && plan.identityId === review.identityId;
	return same ? plan : null;
}

async function previewReview<Plan extends Reviewable>(
	context: Context,
	destination: Destination<Plan>,
	request: PersonTeamApprovalRequest,
	name: string | null,
): Promise<(Plan & ReviewState) | FirstTimeTeamRefusal> {
	const unavailable = await destination.unavailable();
	if (unavailable) return unavailable;
	const plan = await destination.plan(request, name);
	if (plan.kind === "refused") return plan;
	const stored = await storedReview(context, request.invitationId);
	if (!stored) return { ...plan, approval: null, replaces: null, needsApprovalAgain: false };
	const seen = await readSnapshot<{ approver: { publicKey: string }[] }>(context.backend, {
		approver: approverRead(request.invitationId),
	});
	const matching = await matchingPlan(destination, request, stored, seen.rows.approver[0]);
	const { approvalId, digest, approvedByDeviceId, approvedAt, expiresAt } = stored;
	const { invitationId } = request;
	const approval = { invitationId, approvalId, digest, approvedByDeviceId, approvedAt, expiresAt };
	return { ...plan, approval, replaces: approvalId, needsApprovalAgain: !matching };
}

const WAITING_SQL = `SELECT json_object('invitationId', r.invitation_id, 'approvalId', r.approval_id,
 'digest', r.review_digest, 'approvedByDeviceId', r.approved_by_device_id,
 'approvedAt', r.approved_at, 'expiresAt', r.expires_at) AS row
 FROM ${TABLE} r
 JOIN main.coordinator_person_invitations p
  ON p.invitation_id = r.invitation_id AND p.claimed_at = r.claimed_at
 WHERE p.group_id = ? AND p.state = 'claimed' AND r.expires_at > ?
 ORDER BY r.approved_at DESC, r.invitation_id`;

async function waitingApprovals(context: Context, groupId: string) {
	if (!(await storageReady(context))) return null;
	const read = { sql: WAITING_SQL, values: [groupId, now(context)] };
	const seen = await readSnapshot<{ waiting: WaitingApproval[] }>(context.backend, {
		waiting: read,
	});
	return seen.rows.waiting;
}

/** Only the review that the admin saw may be replaced. */
function replaceable({ invitationId, replaces }: PersonTeamApprovalRequest & ReviewConfirmation) {
	if (replaces === null)
		return snapshotGuard({
			sql: `NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE invitation_id = ?)`,
			values: [invitationId],
		});
	return snapshotGuard({
		sql: `EXISTS (SELECT 1 FROM ${TABLE} WHERE invitation_id = ? AND approval_id = ?)`,
		values: [invitationId, replaces],
	});
}

interface NewReview extends FirstTimeStagedReview {
	readonly approvedByKeyId: string;
	readonly claimedAt: string;
	readonly approvedAt: string;
}

function reviewStatements(
	{ invitationId, replaces, config }: PersonTeamApprovalRequest & ReviewConfirmation,
	name: string | null,
	review: NewReview,
) {
	const { coordinatorId } = config;
	const now = Date.parse(review.approvedAt);
	return [
		...(replaces === null
			? []
			: endSelectedAttempt({ coordinatorId, invitationId, approvalId: replaces, now })),
		{
			sql: `DELETE FROM ${TABLE} WHERE invitation_id = ? AND approval_id IS ?`,
			values: [invitationId, replaces],
		},
		changedRows(replaces === null ? 0 : 1),
		{
			sql: `INSERT INTO ${TABLE} (invitation_id, approval_id, identity_id, approved_by_device_id,
			 approved_by_key_id, review_digest, claimed_at, approved_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			values: [
				invitationId,
				review.approvalId,
				review.identityId,
				review.approvedByDeviceId,
				review.approvedByKeyId,
				review.digest,
				review.claimedAt,
				review.approvedAt,
				review.expiresAt,
			],
		},
		changedRows(),
		{ sql: `DELETE FROM ${TEAM_NAMES} WHERE invitation_id = ?`, values: [invitationId] },
		{
			sql: `INSERT INTO ${TEAM_NAMES} (invitation_id, team_name) VALUES (?, ?)`,
			values: [invitationId, name],
		},
		changedRows(),
	];
}

/** Why a write whose checks failed was refused, judged again from what is stored now. */
async function lostWrite<Plan extends Reviewable>(
	context: Context,
	destination: Destination<Plan>,
	request: PersonTeamApprovalRequest & ReviewConfirmation,
	name: string | null,
) {
	const unavailable = await destination.unavailable();
	if (unavailable) return unavailable;
	const plan = await destination.plan(request, name);
	if (plan.kind === "refused") return plan;
	const stored = await storedReview(context, request.invitationId);
	if ((stored?.approvalId ?? null) !== request.replaces) return refuse("review_changed");
	return refuse("approval_plan_changed");
}

async function stageReview<Plan extends Reviewable>(
	context: Context,
	destination: Destination<Plan>,
	request: PersonTeamApprovalRequest & ReviewConfirmation,
	name: string | null,
): Promise<Staged> {
	const unavailable = await destination.unavailable();
	if (unavailable) return unavailable;
	const plan = await destination.plan(request, name);
	if (plan.kind === "refused") return plan;
	// A smaller plan is stale too: the admin approves exactly what completion will write.
	if (plan.digest !== request.digest) return refuse("approval_plan_changed");
	// The digest covers whether this was needed, so completion doesn't have to ask again.
	if (plan.plan.needsUpgradeConfirmation && request.adminDevicesUpgraded !== true)
		return refuse("upgrade_confirmation_required");
	// The plan's guards pin this claim and the admin's key, so a change after this read aborts.
	const evidence = await readPersonApprovalEvidence(context.invitations, request);
	const approvedByKeyId = await ed25519KeyId(request.signedBy.publicKey);
	const approvedAt = now(context);
	if (!evidence || approvedByKeyId === null || evidence.claim.expires_at <= approvedAt)
		return explainEndedInvitation(context.invitations, request, refuse("claim_not_approvable"));
	const staged = {
		approvalId: globalThis.crypto.randomUUID(),
		identityId: plan.identityId,
		digest: plan.digest,
		approvedByDeviceId: request.signedBy.deviceId,
		expiresAt: evidence.claim.expires_at,
	};
	const review = { ...staged, approvedByKeyId, approvedAt, claimedAt: evidence.claim.claimed_at };
	const written = await writeGuarded(
		context.backend,
		[...destination.storageGuards, replaceable(request), ...plan.guards],
		reviewStatements(request, name, review),
	);
	if (written === "committed") return { kind: "staged", ...staged };
	return lostWrite(context, destination, request, name);
}

interface ReviewRow extends FirstTimeStagedReview {
	readonly destinationKind: "team" | "space";
	readonly destinationId: string;
	readonly teamName: string | null;
}

/**
 * The review of this exact claimant's waiting claim, whether or not its approver still qualifies.
 * A row alone never counts.
 */
const REVIEW_SQL = `SELECT json_object('approvalId', r.approval_id, 'identityId', r.identity_id,
 'digest', r.review_digest, 'approvedByDeviceId', r.approved_by_device_id,
 'expiresAt', r.expires_at, 'destinationKind', p.destination_kind, 'destinationId', p.destination_id,
 'teamName', ${TEAM_NAME}) AS row
 FROM ${TABLE} r
 JOIN main.coordinator_person_invitations p
  ON p.invitation_id = r.invitation_id AND p.claimed_at = r.claimed_at
 WHERE r.invitation_id = ? AND p.group_id = ? AND p.destination_kind IN ('team', 'space')
  AND p.state = 'claimed' AND p.claim_issuer = ? AND p.claim_subject = ?
  AND p.claim_device_id = ? AND p.claim_public_key = ?
  AND r.expires_at <= p.expires_at AND r.expires_at > ?
 ORDER BY r.invitation_id`;

/** Read at the current time, each time. */
function claimantReviewRead(
	context: Context,
	{ groupId, invitationId, claimant }: FirstTimeReviewClaimant,
) {
	const { issuer, subject, deviceId, publicKey } = claimant;
	const values = [invitationId, groupId, issuer, subject, deviceId, publicKey, now(context)];
	return { sql: REVIEW_SQL, values };
}

/** Stale only while that same review still waits for this claimant. */
async function staleUnlessGone(
	context: Context,
	wanted: FirstTimeReviewClaimant,
	approvalId: string,
): Promise<FirstTimeStaleReview | null> {
	const latest = await readSnapshot<{ review: ReviewRow[] }>(context.backend, {
		review: claimantReviewRead(context, wanted),
	});
	return latest.rows.review[0]?.approvalId === approvalId ? { kind: "stale" } : null;
}

type Destinations = Record<
	ReviewRow["destinationKind"],
	Destination<FirstTimeTeamPlan | FirstTimeSpacePlan>
>;

async function readReview(
	context: Context,
	destinations: Destinations,
	wanted: FirstTimeReviewClaimant,
): ReturnType<FirstTimeInvitationReviewOperations["read"]> {
	if (!(await storageReady(context))) return null;
	const { groupId, invitationId, config } = wanted;
	const seen = await readSnapshot<{ review: ReviewRow[]; approver: { publicKey: string }[] }>(
		context.backend,
		{ review: claimantReviewRead(context, wanted), approver: approverRead(invitationId) },
	);
	const [row] = seen.rows.review;
	if (!row) return null;
	const { destinationKind, destinationId, teamName, ...review } = row;
	const destination = destinations[destinationKind];
	const target = { groupId, invitationId, config, destinationKind, destinationId };
	const named = { ...review, teamName };
	const plan = await matchingPlan(destination, target, named, seen.rows.approver[0]);
	if (!plan) return staleUnlessGone(context, wanted, review.approvalId);
	const guards = [
		...destination.storageGuards,
		seen.guards.review,
		seen.guards.approver,
		...plan.guards,
	];
	// The same rows and the same plan conditions, checked together in one batch.
	if (!(await guardsHold(context.backend, guards)))
		return staleUnlessGone(context, wanted, review.approvalId);
	// The guards hold the times that they were planned at, so the clock is read again.
	if (review.expiresAt <= now(context)) return null;
	return { kind: "current", ...review, plan, guards };
}

/** An ended claim never becomes pending again, so its review can never count. */
const CLEAR_DEAD_SQL = `DELETE FROM ${TABLE} AS r
 WHERE r.attempt_id IS NULL AND (r.expires_at <= ? OR NOT EXISTS (
  SELECT 1 FROM main.coordinator_person_invitations p
  WHERE p.invitation_id = r.invitation_id AND p.state = 'claimed' AND p.claimed_at = r.claimed_at))`;

async function clearDead(context: Context) {
	if (!(await storageReady(context)) || !(await context.invitations.storage().ready()))
		return false;
	const written = await writeGuarded(
		context.backend,
		[context.storageGuard],
		[{ sql: CLEAR_DEAD_SQL, values: [now(context)] }, deleteEndedTeamNames(now(context))],
	);
	return written === "committed";
}

const DISABLED: FirstTimeInvitationReviewOperations = {
	preview: async () => refuse("invitation_review_disabled"),
	stage: async () => refuse("invitation_review_disabled"),
	previewSpace: async () => refuse("invitation_review_disabled"),
	stageSpace: async () => refuse("invitation_review_disabled"),
	read: async () => null,
	waiting: async () => null,
	clearDead: async () => false,
};

function teamDestination(
	context: Context,
	planner: ReturnType<typeof firstTimeInvitationPlanner>,
): Destination<FirstTimeTeamPlan> {
	return {
		storageGuards: [context.storageGuard],
		unavailable: async () =>
			(await storageReady(context)) ? null : refuse("review_storage_unavailable"),
		plan: (approval, teamName) => planner.plan({ ...approval, teamName }),
	};
}

/** Its reviews need what 0074 changed, on top of what a Team's need. */
function spaceDestination(
	context: Context,
	planner: ReturnType<typeof firstTimeSpaceInvitationPlanner>,
	checkTemp: boolean | undefined,
): Destination<FirstTimeSpacePlan> {
	const spaces = snapshotGuard({ sql: invitationSpacesPresent(checkTemp), values: [] });
	const storageGuards = [context.storageGuard, spaces];
	return {
		storageGuards,
		unavailable: async () => {
			if (!(await storageReady(context))) return refuse("review_storage_unavailable");
			const held = await guardsHold(context.backend, storageGuards);
			return held ? null : refuseSpace("space_review_storage_unavailable");
		},
		plan: (approval, spaceName) => planner.plan({ ...approval, spaceName }),
	};
}

export function firstTimeInvitationReviewOperations(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: FirstTimeReviewOptions = {},
): FirstTimeInvitationReviewOperations {
	if (options.enabled !== true) return DISABLED;
	const present =
		options.checkTemp === true
			? SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL
			: INVITATION_LINK_REVIEW_PRESENT_SQL;
	const context = {
		backend: { ...backend, readBatch: requireReadBatch(backend).readBatch },
		invitations,
		storageGuard: snapshotGuard({
			sql: `(SELECT present FROM (${present})) IS 1
			 AND ${invitationTeamNamesPresent(options.checkTemp)} IS 1`,
			values: [],
		}),
	};
	const team = teamDestination(context, firstTimeInvitationPlanner(backend, invitations, options));
	const spaces = firstTimeSpaceInvitationPlanner(backend, invitations, options);
	const space = spaceDestination(context, spaces, options.checkTemp);
	return {
		preview: (request) => previewReview(context, team, request, request.teamName),
		stage: (request) => stageReview(context, team, request, request.teamName),
		previewSpace: (request) => previewReview(context, space, request, request.spaceName),
		stageSpace: (request) => stageReview(context, space, request, request.spaceName),
		read: (claim) => readReview(context, { team, space }, claim),
		waiting: (groupId) => waitingApprovals(context, groupId),
		clearDead: () => clearDead(context),
	};
}
