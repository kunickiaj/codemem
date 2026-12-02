import type { Database } from "./db.js";
import { readProjectMoveIssueSnapshot } from "./project-move-admin.js";
import { listProjectMoveInventory } from "./project-move-plan.js";
import { listProjectScopeInventory } from "./project-scope-settings.js";
import { readRepositoryIdentitySnapshot } from "./repository-mapping-aliases.js";

export interface ProjectInventoryReadRequest {
	filters: Omit<
		NonNullable<Parameters<typeof listProjectScopeInventory>[1]>,
		"repositoryIdentitySnapshot"
	>;
	includeMigrationDetails: boolean;
}

export function readProjectInventory(db: Database, request: ProjectInventoryReadRequest) {
	const repositoryIdentitySnapshot = readRepositoryIdentitySnapshot(db);
	const inventory = listProjectScopeInventory(db, {
		...request.filters,
		repositoryIdentitySnapshot,
	});
	const migration = request.includeMigrationDetails
		? {
				unmatchedReceived: listProjectMoveInventory(db, { repositoryIdentitySnapshot })
					.unmatchedReceived,
				issues: readProjectMoveIssueSnapshot(db),
			}
		: null;
	return { repositoryIdentitySnapshot, inventory, migration };
}
