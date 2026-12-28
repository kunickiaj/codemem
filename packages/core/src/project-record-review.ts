/**
 * What confirming a Project record preview covers: one change, on one coordinator and record
 * revision, and who receives the Project's memories. Memory counts, names and presence are left
 * out, so a new memory or a renamed device doesn't end a review.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { ReviewedSpaceMember } from "./coordinator-project-space-audience.js";
import type { ReviewedSpaceRevision } from "./coordinator-project-space-store.js";
import {
	currentMembers,
	type ProjectRecordEvidence,
	type ProjectRecordPreview,
	personOf,
} from "./project-record-preview.js";

/** The coordinator and group a review holds for. */
export interface ReviewedCoordinator {
	remoteUrl: string;
	groupId: string;
}

/** The old, new and source Spaces of the previewed change. */
function affectedScopeIds(preview: ProjectRecordPreview): string[] {
	const affected = [
		preview.current?.scope_id,
		preview.proposed.scope_id,
		...preview.source_scope_ids,
	];
	return [...new Set(affected)].filter((scopeId): scopeId is string => !!scopeId).sort();
}

/** The access revision of each affected Space, or undefined when the coordinator gives none. */
export function affectedAccessRevisions(
	preview: ProjectRecordPreview,
	{ accessRevisions }: ProjectRecordEvidence,
): ReviewedSpaceRevision[] | undefined {
	if (!accessRevisions) return undefined;
	return affectedScopeIds(preview).map((scope_id) => ({
		scope_id,
		revision: accessRevisions.get(scope_id) ?? null,
	}));
}

/**
 * Every current member of the old, new and source Spaces. A member the coordinator does not list
 * as a device is left out: the preview marks its recipients unverified, which refuses the change.
 */
export function affectedMembers(
	preview: ProjectRecordPreview,
	evidence: ProjectRecordEvidence,
): ReviewedSpaceMember[] {
	const devices = new Map(evidence.devices.map((device) => [device.device_id, device]));
	return affectedScopeIds(preview).flatMap((scopeId) =>
		[...currentMembers(evidence, scopeId)].sort().flatMap((deviceId) => {
			const device = devices.get(deviceId);
			if (!device) return [];
			return {
				scope_id: scopeId,
				device_id: deviceId,
				public_key: device.public_key,
				identity_id: personOf(device),
				receives: device.enabled === 1 && !device.revoked,
			};
		}),
	);
}

/** Who gets the Project's memories. */
function reviewedRecipients(
	preview: ProjectRecordPreview,
	members: readonly ReviewedSpaceMember[],
): unknown {
	return {
		source_scope_ids: preview.source_scope_ids,
		members: members.map((member) => [
			member.scope_id,
			member.device_id,
			member.public_key,
			member.identity_id,
			member.receives,
		]),
		devices: preview.devices.map((device) => [device.device_id, device.identity_id, device.access]),
		people: preview.people.map((person) => [person.identity_id, person.access, person.devices]),
		unknown: [...preview.unknown].sort(),
	};
}

/**
 * Only this process can make a digest, so one that matches proves a preview here produced what it
 * covers. A preview ends with the process: after a restart the admin previews again.
 */
const DIGEST_KEY = randomBytes(32);

const digestOf = (
	{ remoteUrl, groupId }: ReviewedCoordinator,
	kind: "set" | "delete",
	reviewed: unknown,
) =>
	createHmac("sha256", DIGEST_KEY)
		.update(JSON.stringify([kind, remoteUrl, groupId, reviewed]))
		.digest("hex");

/** What an admin reviewed to delete a record: which one, and the Spaces to notify besides its own. */
export interface ReviewedDeletion {
	projectName: string;
	/** The record's revision, or null when there was none to delete. */
	revision: number | null;
	sourceScopeIds: readonly string[];
}

/**
 * Identifies a reviewed deletion. It leaves out who loses access, because deleting only withdraws
 * it. The confirmed change repeats everything here, so confirming needs no second read.
 */
export function projectRecordDeletionDigest(
	coordinator: ReviewedCoordinator,
	{ projectName, revision, sourceScopeIds }: ReviewedDeletion,
): string {
	return digestOf(coordinator, "delete", [projectName, revision, sourceScopeIds]);
}

/** Identifies what an admin reviewed. The same change with other recipients has another digest. */
export function projectRecordReviewDigest(
	coordinator: ReviewedCoordinator,
	preview: ProjectRecordPreview,
	{
		members,
		lastChange,
		accessRevisions,
	}: {
		members: readonly ReviewedSpaceMember[];
		lastChange: number | null;
		accessRevisions?: readonly ReviewedSpaceRevision[];
	},
): string {
	const { current, proposed } = preview;
	if (proposed.scope_id === null)
		return projectRecordDeletionDigest(coordinator, {
			projectName: preview.project_name,
			revision: current?.revision ?? null,
			sourceScopeIds: preview.source_scope_ids,
		});
	return digestOf(coordinator, "set", {
		project_name: preview.project_name,
		current: current && [current.scope_id, [...current.approved_remotes].sort(), current.revision],
		last_change: lastChange,
		proposed: [proposed.scope_id, proposed.approved_remotes],
		recipients: reviewedRecipients(preview, members),
		access_revisions: accessRevisions ?? null,
	});
}
