import type { Database } from "./db.js";
import { EXACT_PROJECT_SHARES_PAUSED } from "./project-share-policy.js";
import { approvedRemoteForm } from "./project-space-filing.js";
import { reviewedRecipientKeys } from "./recipient-policy-identifiers.js";
import { directProjectRecipientKey } from "./recipient-policy-onboarding.js";
import {
	canonicalRepositoryProjectIdentity,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";

const FINISHED_STATE = "active";
/** What a share is in after its invitation was accepted. Only the first state finished it. */
const ACCEPTED_STATES = [
	FINISHED_STATE,
	"accepted",
	"provisioning",
	"initial_sync",
	"waiting_for_device",
	"needs_attention",
];

/** One Project of a share that this person accepted. */
interface AcceptedShare {
	operationId: string;
	state: string;
	identityId: string;
	acceptedAt: string | null;
	project: string;
}

interface ProjectRecipient {
	project: string;
	identityId: string;
	status: string;
	provenance: string;
	key: string;
	createdAt: string;
	savedReview: string | null;
}

function acceptedShares(db: Database): AcceptedShare[] {
	return db
		.prepare(
			`SELECT share.operation_id AS operationId, share.state,
			 share.recipient_actor_id AS identityId, share.acceptance_consumed_at AS acceptedAt,
			 project.canonical_project_identity AS project
			 FROM share_operations share
			 JOIN share_operation_projects project ON project.operation_id = share.operation_id
			 WHERE share.recipient_actor_id IS NOT NULL
			 AND share.state IN (SELECT value FROM json_each(?))`,
		)
		.all(JSON.stringify(ACCEPTED_STATES)) as AcceptedShare[];
}

function projectRecipients(db: Database): ProjectRecipient[] {
	return db
		.prepare(
			`SELECT canonical_project_identity AS project, recipient_id AS identityId, status,
			 provenance, idempotency_key AS key, created_at AS createdAt,
			 (SELECT review.source_fingerprint FROM recipient_policy_review_resolutions review
			  WHERE review.source_fingerprint = recipient.source_fingerprint LIMIT 1) AS savedReview
			 FROM project_recipients recipient
			 WHERE recipient_kind = 'identity'`,
		)
		.all() as ProjectRecipient[];
}

/**
 * Whether something other than an exact share made this person a recipient. Migration and merging
 * two people both record `review_resolution`. Only migration's row matches a review saved here,
 * because a merge replaces the row's key and fingerprint. A merged recipient could have come from
 * an unfinished share, so it doesn't count.
 */
function addedWithoutShare({
	project,
	identityId,
	provenance,
	key,
	savedReview,
}: ProjectRecipient): boolean {
	if (provenance === "exact_project_invite") return false;
	if (provenance !== "review_resolution") return true;
	return (
		savedReview !== null && reviewedRecipientKeys(project, identityId, savedReview).includes(key)
	);
}

/**
 * Whether accepting this share may have written this row. That holds after the share's folder stops
 * naming the Project. A merge replaces the key, but the row keeps the time the share was accepted,
 * even if the person is removed afterwards. Another share can have the same time, so this can
 * withhold access but never justify it.
 */
function wroteRecipient(share: AcceptedShare, recipient: ProjectRecipient): boolean {
	if (recipient.key === directProjectRecipientKey(share.operationId, recipient.project))
		return true;
	return (
		recipient.provenance !== "exact_project_invite" && recipient.createdAt === share.acceptedAt
	);
}

/**
 * The Project that provisioning mapped to the Space of a share that named a folder, or null when
 * the saved records don't show exactly one. Shares of one folder use the same Space even when the
 * folder named different Projects. So the Space must hold only this Project, and nothing may have
 * changed the mapping after this share's own assignment step completed.
 */
function assignedProject(db: Database, share: AcceptedShare): string | null {
	const mappings = db
		.prepare(
			`SELECT mapping.workspace_identity AS project, mapping.project_pattern AS pattern,
			 mapping.updated_at <= assignment.completed_at AS mappedByThen
			 FROM share_operation_steps space
			 JOIN share_operation_steps assignment ON assignment.operation_id = space.operation_id
			 JOIN project_scope_mappings mapping ON mapping.scope_id = space.effect_id
			 WHERE space.operation_id = ? AND space.step_key = ? AND assignment.step_key = ?`,
		)
		.all(
			share.operationId,
			`managed_boundary:${share.project}`,
			`project_assignment:${share.project}`,
		) as Array<{ project: string | null; pattern: string; mappedByThen: number | null }>;
	const names = new Set(mappings.flatMap((mapping) => [mapping.project, mapping.pattern]));
	const [project = null] = names;
	return names.size === 1 && mappings.every((mapping) => mapping.mappedByThen === 1)
		? project
		: null;
}

/**
 * The Project this finished share gave its recipient, or null when the saved records don't show it.
 * A Git remote always names the same Project. A folder can name another one later, so its Project
 * counts only when provisioning assigned it and accepting this share made the person its recipient.
 * Accepting leaves a row for each Project it was for, but keeps a row that something else wrote.
 * Then the records show which Project it was for only if the person never had a row for another one.
 */
function finishedProject(
	db: Database,
	share: AcceptedShare,
	recipients: ProjectRecipient[],
): string | null {
	if (approvedRemoteForm(share.project) !== null) return share.project;
	const project = assignedProject(db, share);
	if (project === null) return null;
	const key = directProjectRecipientKey(share.operationId, project);
	const madeRecipient =
		recipients.some((recipient) => recipient.key === key) ||
		recipients.every((recipient) => recipient.project === project);
	return madeRecipient ? project : null;
}

/**
 * The people who are recipients of this Project only because they accepted an exact share that
 * never finished. Scheduled reconciliation would otherwise grant them the access that the paused
 * share did not. Someone who was added another way, or who finished a share of this same Project, is
 * not here.
 */
export function pausedShareRecipientIds(db: Database, projectId: string): ReadonlySet<string> {
	if (!EXACT_PROJECT_SHARES_PAUSED) return new Set();
	const shares = acceptedShares(db);
	if (shares.every((share) => share.state === FINISHED_STATE)) return new Set();
	const repositories = repositoryIdentitiesByWorkspace(db);
	const isThisProject = (project: string) =>
		canonicalRepositoryProjectIdentity(repositories, project) === projectId;
	const recipients = projectRecipients(db);
	const active = recipients.filter(
		(recipient) => recipient.status === "active" && isThisProject(recipient.project),
	);

	const onlyFromUnfinishedShare = (identityId: string) => {
		const rows = active.filter((recipient) => recipient.identityId === identityId);
		if (rows.some(addedWithoutShare)) return false;
		const theirShares = shares.filter((share) => share.identityId === identityId);
		const hasUnfinished = theirShares.some(
			(share) =>
				share.state !== FINISHED_STATE &&
				(isThisProject(share.project) || rows.some((row) => wroteRecipient(share, row))),
		);
		if (!hasUnfinished) return false;
		// Removed recipients count here too: a share may have been accepted for one of them.
		const theirRows = recipients.filter((recipient) => recipient.identityId === identityId);
		return !theirShares.some(
			(share) =>
				share.state === FINISHED_STATE && finishedProject(db, share, theirRows) === projectId,
		);
	};
	return new Set(active.map((recipient) => recipient.identityId).filter(onlyFromUnfinishedShare));
}
