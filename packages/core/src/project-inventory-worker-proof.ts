import type { DatabaseFileIdentity } from "./database-file-identity.js";
import type { Database } from "./db.js";
import type { LocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { type LocalReader, readContextOf } from "./local-read-context.js";
import type {
	ProjectInventoryReadRequest,
	readProjectInventory,
} from "./project-inventory-read.js";
import type { ProjectSplitReview, readProjectSplitReview } from "./project-split-review.js";
import {
	listRecipientPolicyReview,
	type RecipientPolicyReviewListV1,
} from "./recipient-policy-review.js";

interface RecipientPolicyReviewInput {
	localActorId: string;
	localDeviceId: string;
	coordinatorEnabled: boolean;
	reader: LocalReader;
}

/** The policy review as this device may see it, in the transaction or thread of the caller. */
export function readRecipientPolicyReviewFor(
	db: Database,
	{ reader, ...context }: RecipientPolicyReviewInput,
): RecipientPolicyReviewListV1 {
	return listRecipientPolicyReview(db, {
		...context,
		readContext: () => readContextOf(db, reader),
	});
}

export type ProjectReadRequest =
	| { kind: "splitReview"; input: Parameters<typeof readProjectSplitReview>[1] }
	| { kind: "inventory"; input: ProjectInventoryReadRequest }
	| {
			kind: "recipientPolicyReview";
			input: RecipientPolicyReviewInput;
	  };

export type ProjectReadResult =
	| { kind: "splitReview"; value: ProjectSplitReview }
	| { kind: "inventory"; value: ReturnType<typeof readProjectInventory> }
	| { kind: "recipientPolicyReview"; value: RecipientPolicyReviewListV1 };

export interface ProjectReadWorkerJob {
	file: DatabaseFileIdentity;
	identityGeneration: LocalIdentityGenerationMarker | null;
	request: ProjectReadRequest;
}

export function sameInventoryIdentityGeneration(
	left: LocalIdentityGenerationMarker | null,
	right: LocalIdentityGenerationMarker | null,
): boolean {
	return left?.generation === right?.generation && left?.actorId === right?.actorId;
}
