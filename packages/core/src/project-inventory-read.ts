import type { Database } from "./db.js";
import { readProjectMoveIssueSnapshot } from "./project-move-admin.js";
import { listProjectMoveInventory } from "./project-move-plan.js";
import { listProjectScopeInventory } from "./project-scope-settings.js";
import { readRepositoryIdentitySnapshot } from "./repository-mapping-aliases.js";

interface ProjectInventoryPageRequest {
	filters: Omit<
		NonNullable<Parameters<typeof listProjectScopeInventory>[1]>,
		"repositoryIdentitySnapshot"
	>;
	includeMigrationDetails: boolean;
}

export type ProjectInventoryReadRequest = ProjectInventoryPageRequest | { migrationOnly: true };

function readMigrationDetails(
	db: Database,
	repositoryIdentitySnapshot: ReturnType<typeof readRepositoryIdentitySnapshot>,
) {
	return {
		unmatchedReceived: listProjectMoveInventory(db, { repositoryIdentitySnapshot })
			.unmatchedReceived,
		issues: readProjectMoveIssueSnapshot(db),
	};
}

export function readProjectInventory(db: Database, request: ProjectInventoryReadRequest) {
	const repositoryIdentitySnapshot = readRepositoryIdentitySnapshot(db);
	if ("migrationOnly" in request) {
		return { listing: null, migration: readMigrationDetails(db, repositoryIdentitySnapshot) };
	}
	const inventory = listProjectScopeInventory(db, {
		...request.filters,
		repositoryIdentitySnapshot,
	});
	const migration = request.includeMigrationDetails
		? readMigrationDetails(db, repositoryIdentitySnapshot)
		: null;
	return { listing: { inventory, repositoryIdentitySnapshot }, migration };
}
