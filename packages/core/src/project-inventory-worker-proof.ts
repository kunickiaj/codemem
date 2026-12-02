import type { DatabaseFileIdentity } from "./database-file-identity.js";
import type { LocalIdentityGenerationMarker } from "./local-identity-generation.js";
import type { ProjectInventoryReadRequest } from "./project-inventory-read.js";

export interface ProjectInventoryWorkerJob {
	file: DatabaseFileIdentity;
	identityGeneration: LocalIdentityGenerationMarker | null;
	request: ProjectInventoryReadRequest;
}

export function sameInventoryIdentityGeneration(
	left: LocalIdentityGenerationMarker | null,
	right: LocalIdentityGenerationMarker | null,
): boolean {
	return left?.generation === right?.generation && left?.actorId === right?.actorId;
}
