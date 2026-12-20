/**
 * The admin side of a Project's coordinator record (ADR 0009 Decision 2): read the evidence the
 * preview needs, compute it, and write the change at the revision the preview read.
 */
import { randomUUID } from "node:crypto";
import {
	coordinatorListDevicesAction,
	coordinatorListProjectSpacesAction,
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
	coordinatorSetProjectSpaceAction,
	RemoteCoordinatorRequestError,
} from "./coordinator-actions.js";
import type { CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import {
	type ProjectRecordEvidence,
	type ProjectRecordPreview,
	type ProjectRecordProposal,
	previewProjectRecordChange,
	projectMemorySpaces,
} from "./project-record-preview.js";
import { approvedRemoteForm } from "./project-space-filing.js";

export interface ProjectRecordAdminTarget {
	remoteUrl: string;
	adminSecret: string;
	groupId: string;
}

/** The coordinator has no active Space by this id. `scopeId` names which one. */
export class ProjectSpaceNotFoundError extends Error {
	constructor(readonly scopeId: string) {
		super("project_space_scope_not_found");
	}
}

export type ProjectRecordWriteResult = "recorded" | "unchanged" | "conflict" | "older_clients";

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
		scopeIds.map((scopeId) => coordinatorListScopeMembershipsAction({ ...target, scopeId })),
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
	const records = await coordinatorListProjectSpacesAction(target);
	const scopes = await coordinatorListScopesAction({ ...target, includeInactive: true });
	if (proposal.scopeId && !scopes.some((scope) => scope.scope_id === proposal.scopeId))
		throw new Error("project_space_scope_not_found");
	const current = records.find((record) => record.project_name === proposal.projectName);
	const affected = [...new Set([current?.scope_id, proposal.scopeId])].filter(
		(scopeId): scopeId is string => !!scopeId,
	);
	const memberships = (
		await Promise.all(
			affected.map((scopeId) => coordinatorListScopeMembershipsAction({ ...target, scopeId })),
		)
	).flat();
	const listed = new Set(scopes.map((scope) => scope.scope_id));
	const extras = proposal.extraSourceScopeIds ?? [];
	const active = new Set(
		scopes.filter((scope) => scope.status === "active").map((scope) => scope.scope_id),
	);
	const unknown = extras.find((scopeId) => !active.has(scopeId));
	if (unknown) throw new ProjectSpaceNotFoundError(unknown);
	const sources = await sourceSpaceMemberships(
		target,
		[...new Set([...projectMemorySpaces(db, proposal.projectName), ...extras])].filter(
			(scopeId) => listed.has(scopeId) && !affected.includes(scopeId),
		),
	);
	const devices = await coordinatorListDevicesAction({ ...target, includeDisabled: true });
	const localDeviceId =
		(db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get() as string | undefined) ??
		null;
	return {
		localDeviceId,
		records,
		scopes,
		memberships: [...memberships, ...sources.memberships],
		unreadableScopeIds: sources.unreadableScopeIds,
		devices,
		now: new Date().toISOString(),
	};
}

export async function previewProjectRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: ProjectRecordProposal,
): Promise<ProjectRecordPreview> {
	const evidence = await readProjectRecordEvidence(db, target, proposal);
	return previewProjectRecordChange(db, proposal, evidence);
}

/** A change to write, at the record revision its preview read (null: no record). */
export interface ProjectRecordChange {
	projectName: string;
	scopeId: string | null;
	approvedRemotes: string[];
	expectedRevision: number | null;
	/** The other Spaces the Project's memories sit in, which the change also notifies. */
	sourceScopeIds: string[];
}

/**
 * Writes the previewed change only while the record is at the revision the preview read, so a
 * change someone made after the preview comes back as "conflict" instead of being overwritten.
 */
export async function writeProjectRecord(
	target: ProjectRecordAdminTarget,
	preview: ProjectRecordPreview,
): Promise<ProjectRecordWriteResult> {
	return writeProjectRecordChange(target, {
		projectName: preview.project_name,
		scopeId: preview.proposed.scope_id,
		approvedRemotes: preview.proposed.approved_remotes,
		expectedRevision: preview.current?.revision ?? null,
		sourceScopeIds: preview.source_scope_ids,
	});
}

/** Writes a change a preview showed earlier, such as one the Viewer sends back to confirm. */
export async function writeProjectRecordChange(
	target: ProjectRecordAdminTarget,
	change: ProjectRecordChange,
): Promise<ProjectRecordWriteResult> {
	try {
		return await coordinatorSetProjectSpaceAction({
			...target,
			projectName: change.projectName,
			scopeId: change.scopeId,
			approvedRemotes: change.approvedRemotes,
			effectId: `project-record:${randomUUID()}`,
			expectedRevision: change.expectedRevision,
			sourceScopeIds: change.sourceScopeIds,
		});
	} catch (error) {
		if (
			error instanceof RemoteCoordinatorRequestError &&
			error.code === "project_space_older_members"
		)
			return "older_clients";
		throw error;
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
