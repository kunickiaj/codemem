/**
 * The first record of a Project in a Space that an admin just gave access to. The record is
 * written only while that Space is as their save left it: the same access revision and the same
 * members with the same keys. The coordinator checks both again in the statement that writes, so
 * a coordinator that can't check access revisions gets no write at all.
 */
import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import type { Database } from "./db.js";
import type { CheckedReadContext } from "./filters.js";
import {
	type ProjectRecordAdminTarget,
	type ProjectRecordReview,
	type ProjectRecordWriteResult,
	type ReviewableProjectRecordPreview,
	reviewProjectRecord,
	writeRecord,
} from "./project-record-admin.js";
import type { ProjectRecordProposal } from "./project-record-preview.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/** What the admin's access save left in the Space. */
export interface SavedSpaceAccess {
	/** The access revision that the save returned. */
	revision: number;
	/** The key fingerprint of each device that the review said gets access. */
	members: ReadonlyMap<string, string>;
}

export interface NewSpaceRecordProposal extends ProjectRecordProposal {
	scopeId: string;
}

type Unwritable = "coordinator_outdated" | "destination_changed";

function asSaved(
	{ members, accessRevisions }: ProjectRecordReview,
	scopeId: string,
	saved: SavedSpaceAccess,
): Unwritable | null {
	if (!accessRevisions) return "coordinator_outdated";
	const revision = accessRevisions.find((space) => space.scope_id === scopeId)?.revision;
	const inSpace = members.filter((member) => member.scope_id === scopeId);
	const same =
		revision === saved.revision &&
		inSpace.length === saved.members.size &&
		inSpace.every(
			(member) => saved.members.get(member.device_id) === fingerprintPublicKey(member.public_key),
		);
	return same ? null : "destination_changed";
}

/** "recorded" when the Project's record already names this Space, as after a lost answer. */
export async function previewNewSpaceRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: NewSpaceRecordProposal,
	{ saved, readContext }: { saved: SavedSpaceAccess; readContext: () => CheckedReadContext },
): Promise<ReviewableProjectRecordPreview | Unwritable | "recorded"> {
	const review = await reviewProjectRecord(db, target, proposal, readContext);
	if (review.preview.current?.scope_id === proposal.scopeId) return "recorded";
	return asSaved(review, proposal.scopeId, saved) ?? review.preview;
}

/** A refusal in the 4xx range wrote nothing. Anything else may have. */
const wroteNothing = (error: unknown) =>
	error instanceof RemoteCoordinatorRequestError && error.status >= 400 && error.status < 500;

export async function applyNewSpaceRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: NewSpaceRecordProposal,
	{ saved, reviewDigest }: { saved: SavedSpaceAccess; reviewDigest: string },
): Promise<ProjectRecordWriteResult | Unwritable | "unconfirmed"> {
	const review = await reviewProjectRecord(db, target, proposal);
	const { preview, members, lastChange, accessRevisions } = review;
	if (preview.current) {
		return preview.current.scope_id === proposal.scopeId ? "recorded" : "conflict";
	}
	const refused = asSaved(review, proposal.scopeId, saved);
	if (refused) return refused;
	if (!preview.recipients_verified) return "recipients_unverified";
	if (preview.review_digest !== reviewDigest) return "recipients_changed";
	try {
		return await writeRecord(target, {
			projectName: preview.project_name,
			scopeId: proposal.scopeId,
			approvedRemotes: preview.proposed.approved_remotes,
			expectedRevision: null,
			sourceScopeIds: preview.source_scope_ids,
			reviewedAudience: members,
			reviewedLastChange: lastChange,
			reviewedAccessRevisions: accessRevisions,
		});
	} catch (error) {
		if (wroteNothing(error)) throw error;
		return "unconfirmed";
	}
}
