import { isMainThread, parentPort } from "node:worker_threads";
import { isDatabaseFileUnchanged } from "./database-file-identity.js";
import { connectReadOnly, type Database } from "./db.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { readContextOf } from "./local-read-context.js";
import { readProjectInventory } from "./project-inventory-read.js";
import {
	type ProjectReadAnswer,
	type ProjectReadRequest,
	type ProjectReadResult,
	type ProjectReadWorkerJob,
	readRecipientPolicyReviewFor,
	readSpacePlacementFor,
	sameInventoryIdentityGeneration,
} from "./project-inventory-worker-proof.js";
import { readProjectSplitReview } from "./project-split-review.js";
import { forgetGitIdentities } from "./repository-mapping-aliases.js";

function readProjects(db: Database, request: ProjectReadRequest): ProjectReadResult {
	if (request.kind === "splitReview") {
		return { kind: request.kind, value: readProjectSplitReview(db, request.input) };
	}
	if (request.kind === "recipientPolicyReview") {
		return { kind: request.kind, value: readRecipientPolicyReviewFor(db, request.input) };
	}
	if (request.kind === "spacePlacement") {
		return { kind: request.kind, value: readSpacePlacementFor(db, request.input) };
	}
	return { kind: request.kind, value: readProjectInventory(db, request.input) };
}

function run({ file, identityGeneration, request }: ProjectReadWorkerJob): ProjectReadAnswer {
	// The thread stays for later reads, and each of them has to see the repositories as they are now.
	forgetGitIdentities();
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
				const { visibleScopeIds } = readContextOf(db, request.input.reader);
				return { ...readProjects(db, request), readableSpaces: visibleScopeIds };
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

/** Null when the store changed or couldn't be read. The thread is still good for the next read. */
function answerTo(job: ProjectReadWorkerJob): ProjectReadAnswer | null {
	try {
		return run(job);
	} catch {
		return null;
	}
}

if (isMainThread || !parentPort) throw new Error("project_inventory_worker_parent_required");
const port = parentPort;
port.on("message", (job: ProjectReadWorkerJob) => port.postMessage(answerTo(job)));
