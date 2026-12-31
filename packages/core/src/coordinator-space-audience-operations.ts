import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { requireReadBatch } from "./coordinator-auth-read-set.js";
import { type FiledProject, readFiledProjects } from "./coordinator-filed-projects.js";
import {
	type AudienceCommit,
	type AudienceCommitRefusal,
	type CommitBackend,
	type CommittedAudience,
	commitSpaceAudience,
} from "./coordinator-space-audience-commit.js";
import {
	type AudienceEdit,
	type AudiencePlan,
	type AudienceRefusal,
	planSpaceAudience,
	readSpaceAudience,
	type SpaceAudience,
	type SpaceTarget,
} from "./coordinator-space-audience-plan.js";
import {
	type SpaceSaveInvitations,
	spaceSaveCancellation,
} from "./coordinator-space-save-invitations.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/** A plan, and the invitations its save would cancel. The digest doesn't cover those. */
export type AudiencePreview = AudiencePlan & { readonly invitations?: SpaceSaveInvitations };

/** What a store offers the audience routes. */
export interface SpaceAudienceOperations {
	read(target: SpaceTarget): Promise<SpaceAudience | AudienceRefusal>;
	/** Writes nothing. */
	preview(edit: AudienceEdit): Promise<AudiencePreview | AudienceRefusal>;
	/** The Project records that name the Space. */
	filedProjects(target: SpaceTarget): Promise<FiledProject[]>;
	commit(request: AudienceCommit): Promise<CommittedAudience | AudienceCommitRefusal>;
}

export function spaceAudienceOperations(
	backend: AuthLinkBackend,
	options: StorageLayoutOptions = {},
): SpaceAudienceOperations {
	const atomic: CommitBackend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	return {
		read: (target) => readSpaceAudience(atomic, target, options),
		preview: async (edit) => {
			const planned = await planSpaceAudience(atomic, edit, options);
			if (!("plan" in planned)) return planned;
			const now = new Date().toISOString();
			const { invitations } = await spaceSaveCancellation(atomic, planned, options, now);
			return { ...planned.plan, ...(invitations && { invitations }) };
		},
		filedProjects: (target) => readFiledProjects(atomic, target),
		commit: (request) => commitSpaceAudience(atomic, request, options),
	};
}
