import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { isDatabaseFileUnchanged } from "./database-file-identity.js";
import { connectReadOnly } from "./db.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { readProjectInventory } from "./project-inventory-read.js";
import {
	type ProjectInventoryWorkerJob,
	sameInventoryIdentityGeneration,
} from "./project-inventory-worker-proof.js";

function run({ file, identityGeneration, request }: ProjectInventoryWorkerJob) {
	if (!isDatabaseFileUnchanged(file)) throw new Error("project_inventory_file_changed");
	const db = connectReadOnly(file.path);
	try {
		if (!isDatabaseFileUnchanged(file)) throw new Error("project_inventory_file_changed");
		db.pragma("query_only = ON");
		const generationMatches = () =>
			sameInventoryIdentityGeneration(readLocalIdentityGenerationMarker(db), identityGeneration);
		const result = db
			.transaction(() => {
				if (!generationMatches()) throw new Error("project_inventory_identity_changed");
				return readProjectInventory(db, request);
			})
			.deferred();
		if (!generationMatches() || !isDatabaseFileUnchanged(file)) {
			throw new Error("project_inventory_store_changed");
		}
		return result;
	} finally {
		db.close();
	}
}

if (isMainThread || !parentPort) throw new Error("project_inventory_worker_parent_required");
parentPort.postMessage(run(workerData as ProjectInventoryWorkerJob));
