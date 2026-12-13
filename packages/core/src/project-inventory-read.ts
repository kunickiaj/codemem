import type { Database } from "./db.js";
import { listProjectScopeInventory } from "./project-scope-settings.js";
import { readRepositoryIdentitySnapshot } from "./repository-mapping-aliases.js";

export interface ProjectInventoryReadRequest {
	filters: Omit<
		NonNullable<Parameters<typeof listProjectScopeInventory>[1]>,
		"repositoryIdentitySnapshot"
	>;
}

export function readProjectInventory(db: Database, request: ProjectInventoryReadRequest) {
	const repositoryIdentitySnapshot = readRepositoryIdentitySnapshot(db);
	const inventory = listProjectScopeInventory(db, {
		...request.filters,
		repositoryIdentitySnapshot,
	});
	return { listing: { inventory, repositoryIdentitySnapshot } };
}
