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
	type CommittedGiveBack,
	commitGiveBack,
	type GiveBackCommit,
	type GiveBackPlan,
	type GiveBackRefusal,
	planGiveBack,
} from "./coordinator-space-give-back.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/** What a store offers the audience routes. */
export interface SpaceAudienceOperations {
	read(target: SpaceTarget): Promise<SpaceAudience | AudienceRefusal>;
	/** Writes nothing. */
	preview(edit: AudienceEdit): Promise<AudiencePlan | AudienceRefusal>;
	/** The Project records that name the Space. */
	filedProjects(target: SpaceTarget): Promise<FiledProject[]>;
	commit(request: AudienceCommit): Promise<CommittedAudience | AudienceCommitRefusal>;
	/** Which devices can get the Space back, and which can't. Writes nothing. */
	previewGiveBack(target: SpaceTarget): Promise<GiveBackPlan | AudienceRefusal>;
	commitGiveBack(request: GiveBackCommit): Promise<CommittedGiveBack | GiveBackRefusal>;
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
			return "plan" in planned ? planned.plan : planned;
		},
		filedProjects: (target) => readFiledProjects(atomic, target),
		commit: (request) => commitSpaceAudience(atomic, request, options),
		previewGiveBack: async (target) => {
			const planned = await planGiveBack(atomic, target, options);
			return "plan" in planned ? planned.plan : planned;
		},
		commitGiveBack: (request) => commitGiveBack(atomic, request, options),
	};
}
