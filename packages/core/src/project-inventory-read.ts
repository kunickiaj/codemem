import type { Database } from "./db.js";
import { type LocalReader, readContextOf } from "./local-read-context.js";
import { listProjectScopeInventory } from "./project-scope-settings.js";
import { readRepositoryIdentitySnapshot } from "./repository-mapping-aliases.js";

export interface ProjectInventoryReadRequest {
	filters: Omit<
		NonNullable<Parameters<typeof listProjectScopeInventory>[1]>,
		"repositoryIdentitySnapshot" | "readContext"
	>;
	/** The device that reads. The list names only Projects of memories that it may read. */
	reader: LocalReader;
}

export function readProjectInventory(db: Database, request: ProjectInventoryReadRequest) {
	const repositoryIdentitySnapshot = readRepositoryIdentitySnapshot(db);
	const inventory = listProjectScopeInventory(db, {
		...request.filters,
		readContext: readContextOf(db, request.reader),
		repositoryIdentitySnapshot,
	});
	return { listing: { inventory, repositoryIdentitySnapshot } };
}
