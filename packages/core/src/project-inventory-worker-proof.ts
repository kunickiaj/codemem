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
import { readSpacePlacementPanel, type SpacePlacementPanel } from "./space-placement-projection.js";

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

interface SpacePlacementInput {
	coordinatorConfigured: boolean;
	reader: LocalReader;
}

/** The Spaces that this device belongs to, in the transaction or thread of the caller. */
export function readSpacePlacementFor(
	db: Database,
	{ reader, coordinatorConfigured }: SpacePlacementInput,
): SpacePlacementPanel {
	return readSpacePlacementPanel(db, {
		coordinatorConfigured,
		deviceId: reader.deviceId,
		loadExpectedPublicKey: () => reader.publicKey ?? undefined,
	});
}

export type ProjectReadRequest =
	| { kind: "spacePlacement"; input: SpacePlacementInput }
	| { kind: "splitReview"; input: Parameters<typeof readProjectSplitReview>[1] }
	| { kind: "inventory"; input: ProjectInventoryReadRequest }
	| {
			kind: "recipientPolicyReview";
			input: RecipientPolicyReviewInput;
	  };

export type ProjectReadResult =
	| { kind: "spacePlacement"; value: SpacePlacementPanel }
	| { kind: "splitReview"; value: ProjectSplitReview }
	| { kind: "inventory"; value: ReturnType<typeof readProjectInventory> }
	| { kind: "recipientPolicyReview"; value: RecipientPolicyReviewListV1 };

/** What a worker posts, with the Spaces that were readable in the snapshot that it read. */
export type ProjectReadAnswer = ProjectReadResult & { readableSpaces: readonly string[] };

/** Whether the same Spaces are readable, in any order. */
export function sameReadableSpaces(left: readonly string[], right: readonly string[]): boolean {
	const spaces = new Set(left);
	return spaces.size === new Set(right).size && right.every((space) => spaces.has(space));
}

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
