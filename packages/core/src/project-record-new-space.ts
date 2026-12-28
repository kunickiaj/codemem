/**
 * The first record of a Project in a Space that an admin just gave access to. The record is
 * written only while that Space is as their save left it: the same access revision and the same
 * members with the same keys. The coordinator checks both again in the statement that writes, so
 * a coordinator that can't check access revisions gets no write at all.
 *
 * A record that already exists counts as added only when the coordinator says that one of the
 * writes sent here made it. Sending a write again with its effect ID answers that: it returns
 * the change if it was made, and otherwise writes nothing over the record.
 */
import { createHash } from "node:crypto";
import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import type { Database } from "./db.js";
import type { CheckedReadContext } from "./filters.js";
import {
	type ProjectRecordAdminTarget,
	type ProjectRecordReview,
	type ProjectRecordWriteResult,
	type RecordWrite,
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
type Existing = "recorded" | "conflict" | "unconfirmed";

/** The writes sent for one setup, by effect ID, each exactly as it was confirmed. */
export type SentRecordWrites = Map<string, RecordWrite>;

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

/** A refusal in the 4xx range wrote nothing. Anything else may have. */
const wroteNothing = (error: unknown) =>
	error instanceof RemoteCoordinatorRequestError && error.status >= 400 && error.status < 500;

async function send(target: ProjectRecordAdminTarget, effectId: string, write: RecordWrite) {
	try {
		return await writeRecord(target, write, effectId);
	} catch (error) {
		if (wroteNothing(error)) throw error;
		return "unconfirmed";
	}
}

const remotesKey = (remotes: readonly string[]) => JSON.stringify([...remotes].sort());

/** What a Project's existing record means for this setup. Never changes the record. */
async function existingRecord(
	target: ProjectRecordAdminTarget,
	current: NonNullable<ReviewableProjectRecordPreview["current"]>,
	{ scopeId, sent }: { scopeId: string; sent: SentRecordWrites },
): Promise<Existing> {
	if (current.scope_id !== scopeId) return "conflict";
	const remotes = remotesKey(current.approved_remotes);
	for (const [effectId, write] of sent) {
		if (remotesKey(write.approvedRemotes) !== remotes) continue;
		// A refusal says that this write never happened, so the record is somebody else's.
		const result = await send(target, effectId, write).catch(() => "conflict" as const);
		if (result === "recorded" || result === "unconfirmed") return result;
	}
	return "conflict";
}

export async function previewNewSpaceRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: NewSpaceRecordProposal,
	{
		saved,
		sent,
		readContext,
	}: { saved: SavedSpaceAccess; sent: SentRecordWrites; readContext: () => CheckedReadContext },
): Promise<ReviewableProjectRecordPreview | Unwritable | Existing> {
	const review = await reviewProjectRecord(db, target, proposal, readContext);
	const { current } = review.preview;
	if (current) return existingRecord(target, current, { scopeId: proposal.scopeId, sent });
	return asSaved(review, proposal.scopeId, saved) ?? review.preview;
}

export async function applyNewSpaceRecord(
	db: Database,
	target: ProjectRecordAdminTarget,
	proposal: NewSpaceRecordProposal,
	{
		saved,
		sent,
		reviewDigest,
	}: { saved: SavedSpaceAccess; sent: SentRecordWrites; reviewDigest: string },
): Promise<ProjectRecordWriteResult | Unwritable | "unconfirmed"> {
	const review = await reviewProjectRecord(db, target, proposal);
	const { preview, members, lastChange, accessRevisions } = review;
	if (preview.current)
		return existingRecord(target, preview.current, { scopeId: proposal.scopeId, sent });
	const refused = asSaved(review, proposal.scopeId, saved);
	if (refused) return refused;
	if (!preview.recipients_verified) return "recipients_unverified";
	if (preview.review_digest !== reviewDigest) return "recipients_changed";
	const write: RecordWrite = {
		projectName: preview.project_name,
		scopeId: proposal.scopeId,
		approvedRemotes: preview.proposed.approved_remotes,
		expectedRevision: null,
		sourceScopeIds: preview.source_scope_ids,
		reviewedAudience: members,
		reviewedLastChange: lastChange,
		reviewedAccessRevisions: accessRevisions,
	};
	const request = createHash("sha256").update(JSON.stringify(write)).digest("hex");
	const effectId = `project-record:${request}`;
	sent.set(effectId, write);
	return send(target, effectId, write);
}
