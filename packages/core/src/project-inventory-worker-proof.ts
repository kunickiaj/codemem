import type { DatabaseFileIdentity } from "./database-file-identity.js";
import type { LocalIdentityGenerationMarker } from "./local-identity-generation.js";
import type {
	ProjectInventoryReadRequest,
	readProjectInventory,
} from "./project-inventory-read.js";
import type { ProjectSplitReviewItem, readProjectSplitReview } from "./project-split-review.js";
import type { RecipientPolicyReviewListV1 } from "./recipient-policy-review.js";

export type ProjectReadRequest =
	| { kind: "splitReview"; input: Parameters<typeof readProjectSplitReview>[1] }
	| { kind: "inventory"; input: ProjectInventoryReadRequest }
	| {
			kind: "recipientPolicyReview";
			input: { localActorId: string; localDeviceId: string; coordinatorEnabled: boolean };
	  };

export type ProjectReadResult =
	| { kind: "splitReview"; value: ProjectSplitReviewItem[] }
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
