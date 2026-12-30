/**
 * The admin side of a Project's coordinator record (ADR 0009 Decision 2): read the evidence the
 * preview needs, compute it, and write the change for the revision and recipients it showed.
 */
import { randomUUID } from "node:crypto";
import type { AdminWork } from "./admin-work.js";
import {
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
	coordinatorReadProjectSpaceAction,
	coordinatorSetProjectSpaceAction,
	RemoteCoordinatorRequestError,
} from "./coordinator-actions.js";
import type { ReviewedSpaceMember } from "./coordinator-project-space-audience.js";
import type { ReviewedSpaceRevision } from "./coordinator-project-space-store.js";
import type { CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import type { CheckedReadContext } from "./filters.js";
import { inOneSnapshot } from "./memory-reads.js";
import {
	type ProjectRecordEvidence,
	type ProjectRecordPreview,
	type ProjectRecordProposal,
	previewProjectRecordChange,
	projectMemorySpaces,
} from "./project-record-preview.js";
import {
	affectedAccessRevisions,
	affectedMembers,
	projectRecordDeletionDigest,
	projectRecordReviewDigest,
} from "./project-record-review.js";
import { approvedRemoteForm } from "./project-space-filing.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";

export interface ProjectRecordAdminTarget {
	remoteUrl: string;
	adminSecret: string;
	groupId: string;
	/** The change that the requests belong to. They don't wait, and none is sent once it stopped. */
	work?: AdminWork;
}

/** The coordinator has no active Space by this id. `scopeId` names which one. */
export class ProjectSpaceNotFoundError extends Error {
	constructor(readonly scopeId: string) {
		super("project_space_scope_not_found");
	}
}

export type ProjectRecordWriteResult =
	| "recorded"
	| "unchanged"
	| "conflict"
	| "older_clients"
	/** The devices or people that receive the Project are not the ones the preview showed. */
	| "recipients_changed"
	/** The coordinator's evidence does not say who receives the Project. */
	| "recipients_unverified"
	/** The coordinator can't check the reviewed recipients when it writes. */
	| "coordinator_outdated"
	/** The group manages access, and this write doesn't check it. A newer codemem does. */
	| "update_required";

async function listMemberships(target: ProjectRecordAdminTarget, scopeId: string) {
	target.work?.countRequest();
	return coordinatorListScopeMembershipsAction({ ...target, scopeId });
}

/**
 * Memberships of the Spaces this device's memories of the Project sit in beyond the old and new
 * ones, as before a first record. A Space whose memberships fail to read is reported, so the
 * preview marks its counts unknown instead of failing.
 */
async function sourceSpaceMemberships(
	target: ProjectRecordAdminTarget,
	scopeIds: readonly string[],
): Promise<{ memberships: CoordinatorScopeMembership[]; unreadableScopeIds: string[] }> {
	const reads = await Promise.allSettled(
		scopeIds.map((scopeId) => listMemberships(target, scopeId)),
	);
	return {
		memberships: reads.flatMap((read) => (read.status === "fulfilled" ? read.value : [])),
		unreadableScopeIds: scopeIds.filter((_, index) => reads[index]?.status === "rejected"),
	};
}

/** Reads the coordinator's records, Spaces, memberships of the affected Spaces, and devices. */
export async function readProjectRecordEvidence(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: ProjectRecordProposal,
): Promise<ProjectRecordEvidence> {
	const { projectName } = proposal;
	// Read before the members, so a later change of access shows as another revision.
	target.work?.countRequest();
	const { records, lastChange, accessRevisions } = await coordinatorReadProjectSpaceAction({
		...target,
		projectName,
	});
	target.work?.countRequest();
	const scopes = await coordinatorListScopesAction({ ...target, includeInactive: true });
	// An older coordinator may list a Space with a reserved ID, which no Project may enter.
	const usable = scopes.filter((scope) => !isReservedSpaceId(scope.scope_id));
	if (proposal.scopeId && !usable.some((scope) => scope.scope_id === proposal.scopeId))
		throw new Error("project_space_scope_not_found");
	const current = records.find((record) => record.project_name === projectName);
	const affected = [...new Set([current?.scope_id, proposal.scopeId])].filter(
		(scopeId): scopeId is string => !!scopeId,
	);
	const memberships = (
		await Promise.all(affected.map((scopeId) => listMemberships(target, scopeId)))
	).flat();
	const listed = new Set(scopes.map((scope) => scope.scope_id));
	const extras = proposal.extraSourceScopeIds ?? [];
	const active = new Set(
		usable.filter((scope) => scope.status === "active").map((scope) => scope.scope_id),
	);
	const unknown = extras.find((scopeId) => !active.has(scopeId));
	if (unknown) throw new ProjectSpaceNotFoundError(unknown);
	const sources = await sourceSpaceMemberships(
		target,
		[...new Set([...projectMemorySpaces(db, projectName), ...extras])].filter(
			(scopeId) => listed.has(scopeId) && !affected.includes(scopeId),
		),
	);
	target.work?.countRequest();
	const devices = await coordinatorListDevicesAction({ ...target, includeDisabled: true });
	const localDeviceId =
		(db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get() as string | undefined) ??
		null;
	return {
		localDeviceId,
		records,
		lastChange,
		accessRevisions,
		scopes,
		memberships: [...memberships, ...sources.memberships],
		unreadableScopeIds: sources.unreadableScopeIds,
		devices,
		now: new Date().toISOString(),
	};
}

/** A preview an admin can confirm. The digest names the change and the recipients it showed. */
export type ReviewableProjectRecordPreview = ProjectRecordPreview & {
	review_digest: string;
	/** The coordinator is older: writing this record won't check the Spaces' access revisions. */
	access_unchecked?: true;
};

export interface ProjectRecordReview {
	preview: ReviewableProjectRecordPreview;
	members: ReviewedSpaceMember[];
	lastChange: number | null;
	accessRevisions: ReviewedSpaceRevision[] | undefined;
}

export async function reviewProjectRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: ProjectRecordProposal,
	readContext?: () => CheckedReadContext,
): Promise<ProjectRecordReview> {
	const evidence = await readProjectRecordEvidence(db, target, proposal);
	const preview = inOneSnapshot(db, () =>
		previewProjectRecordChange(db, proposal, evidence, readContext?.()),
	);
	const members = affectedMembers(preview, evidence);
	const { lastChange } = evidence;
	const accessRevisions = affectedAccessRevisions(preview, evidence);
	const reviewed = { members, lastChange, accessRevisions };
	const review_digest = projectRecordReviewDigest(target, preview, reviewed);
	// A deletion only withdraws access, so it checks no revision on any coordinator.
	const unchecked = proposal.scopeId !== null && !accessRevisions;
	const access = unchecked ? { access_unchecked: true as const } : {};
	return { preview: { ...preview, review_digest, ...access }, ...reviewed };
}

/** `readContext` says what this device may read. It is asked once the coordinator has answered. */
export async function previewProjectRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: ProjectRecordProposal,
	readContext: () => CheckedReadContext,
): Promise<ReviewableProjectRecordPreview> {
	return (await reviewProjectRecord(db, target, proposal, readContext)).preview;
}

/** A change an admin confirmed, with the preview it was confirmed from. */
export interface ConfirmedProjectRecordChange {
	proposal: ProjectRecordProposal;
	/** The record revision the preview read, or null when it read no record. */
	expectedRevision: number | null;
	/** The preview's `source_scope_ids`. A deletion notifies these. A set reads them again. */
	sourceScopeIds: readonly string[];
	/** The preview's `review_digest`. */
	reviewDigest: string;
}

/**
 * Writes a confirmed change only while its preview still holds. To file a Project, it previews the
 * change again and writes nothing when the record moved on, the recipients are not the reviewed
 * ones, or they can't be verified. The coordinator then checks the same members and last change in
 * the statement that writes, so a change in between refuses the write too. The admin confirms a new
 * preview to continue: this never accepts recipients on their behalf.
 */
export async function applyConfirmedProjectRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	change: ConfirmedProjectRecordChange,
): Promise<ProjectRecordWriteResult> {
	if (change.proposal.scopeId === null) return deleteConfirmedProjectRecord(target, change);
	const { preview, members, lastChange, accessRevisions } = await reviewProjectRecord(
		db,
		target,
		change.proposal,
	);
	if ((preview.current?.revision ?? null) !== change.expectedRevision) return "conflict";
	if (!preview.recipients_verified) return "recipients_unverified";
	if (preview.review_digest !== change.reviewDigest) return "recipients_changed";
	return writeRecord(target, {
		projectName: preview.project_name,
		scopeId: preview.proposed.scope_id,
		approvedRemotes: preview.proposed.approved_remotes,
		expectedRevision: change.expectedRevision,
		sourceScopeIds: preview.source_scope_ids,
		reviewedAudience: members,
		reviewedLastChange: lastChange,
		// An older coordinator gives no revisions, and checks only the members.
		reviewedAccessRevisions: accessRevisions,
	});
}

/**
 * Deletes the reviewed record. Deleting only withdraws access, so it reads nothing again: a listing
 * that fails or members that changed must not keep a Project shared. The digest proves the Project,
 * revision and source Spaces are the previewed ones, and the coordinator checks the revision.
 * It needs no local database, so a caller doesn't open one after the confirmation.
 */
export async function deleteConfirmedProjectRecord(
	target: ProjectRecordAdminTarget,
	{ proposal, expectedRevision, sourceScopeIds, reviewDigest }: ConfirmedProjectRecordChange,
): Promise<ProjectRecordWriteResult> {
	const { projectName, approvedRemotes } = proposal;
	const reviewed = { projectName, revision: expectedRevision, sourceScopeIds };
	if (projectRecordDeletionDigest(target, reviewed) !== reviewDigest) return "conflict";
	const change = { projectName, scopeId: null, approvedRemotes, expectedRevision, sourceScopeIds };
	return writeRecord(target, change);
}

/** What the coordinator's refusal of a write means for the admin, if it is one. */
function writeRefusal(
	error: unknown,
	{ deletes }: { deletes: boolean },
): ProjectRecordWriteResult | null {
	if (!(error instanceof RemoteCoordinatorRequestError)) return null;
	if (error.code === "project_space_older_members") return "older_clients";
	if (error.code === "project_space_audience_changed") return "recipients_changed";
	if (error.code === "codemem_update_required") return "update_required";
	// A deletion names no new Space, so the missing one is a source Space that closed since.
	if (error.code === "project_space_scope_not_found") return deletes ? "conflict" : null;
	// Only a coordinator without this route answers 404 for anything but a missing Space.
	return error.status === 404 ? "coordinator_outdated" : null;
}

export type RecordWrite = Omit<
	Parameters<typeof coordinatorSetProjectSpaceAction>[0],
	keyof ProjectRecordAdminTarget | "effectId"
>;

/**
 * A write that the coordinator didn't answer for, so it may or may not have been made. Its message
 * is the failure's own.
 */
export class ProjectRecordUnconfirmedError extends Error {
	constructor(cause: unknown) {
		const answered = cause instanceof RemoteCoordinatorRequestError ? cause.code : null;
		super(answered ?? (cause instanceof Error ? cause.message : String(cause)), { cause });
		this.name = "ProjectRecordUnconfirmedError";
	}
}

/** A refusal in the 4xx range wrote nothing. */
const isRefusal = (error: unknown) =>
	error instanceof RemoteCoordinatorRequestError && error.status >= 400 && error.status < 500;

export async function writeRecord(
	target: ProjectRecordAdminTarget,
	change: RecordWrite,
	effectId = `project-record:${randomUUID()}`,
): Promise<ProjectRecordWriteResult> {
	// Outside of the try, because a write that was never sent isn't an unconfirmed one.
	target.work?.countRequest();
	try {
		return await coordinatorSetProjectSpaceAction({ ...target, ...change, effectId });
	} catch (error) {
		const refusal = writeRefusal(error, { deletes: change.scopeId === null });
		if (refusal) return refusal;
		if (isRefusal(error)) throw error;
		throw new ProjectRecordUnconfirmedError(error);
	}
}

/** An approved form: a host with an optional port, then a path, with no scheme or user. */
const APPROVED_FORM = /^[a-z0-9.-]+(?::\d+)?(?:\/[^/\s:@]+)+$/u;

/**
 * The approved form of a remote an admin enters for a record: a Git remote URL, or a form already
 * approved, such as one a preview returned. A form is read first, because `example.test:2222/x`
 * would otherwise read as an SCP remote whose path starts with the port. It is checked as an
 * `ssh:` URL, which keeps every port: an `https:` URL drops 443, the form of an SSH remote on 443.
 */
export function projectRecordRemoteForm(remote: string): string | null {
	const value = remote.trim();
	if (APPROVED_FORM.test(value) && approvedRemoteForm(`ssh://${value}`) === value) return value;
	return approvedRemoteForm(value);
}
