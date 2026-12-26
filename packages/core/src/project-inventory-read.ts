import type { Database } from "./db.js";
import { type LocalReader, readContextOf } from "./local-read-context.js";
import { listProjectScopeInventory } from "./project-scope-settings.js";
import { readRepositoryIdentitySnapshots } from "./shown-repository-identities.js";

export interface ProjectInventoryReadRequest {
	filters: Omit<
		NonNullable<Parameters<typeof listProjectScopeInventory>[1]>,
		"repositoryIdentitySnapshots" | "readContext"
	>;
	/** The device that reads. The list names only Projects of memories that it may read. */
	reader: LocalReader;
}

export function readProjectInventory(db: Database, request: ProjectInventoryReadRequest) {
	const readContext = readContextOf(db, request.reader);
	const repositoryIdentitySnapshots = readRepositoryIdentitySnapshots(db, readContext);
	const inventory = listProjectScopeInventory(db, {
		...request.filters,
		readContext,
		repositoryIdentitySnapshots,
	});
	return { listing: { inventory, repositoryIdentitySnapshots } };
}
