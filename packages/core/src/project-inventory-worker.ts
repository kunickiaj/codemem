import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { isDatabaseFileUnchanged } from "./database-file-identity.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import {
	type ProjectInventoryReadRequest,
	readProjectInventory,
} from "./project-inventory-read.js";
import {
	type ProjectReadRequest,
	type ProjectReadResult,
	type ProjectReadWorkerJob,
	sameInventoryIdentityGeneration,
} from "./project-inventory-worker-proof.js";
import { mergeProjectMoveIssues } from "./project-move-admin.js";
import { listRecipientPolicyReview } from "./recipient-policy-review.js";
import { ensureScopeBackfillScopes } from "./scope-backfill.js";
import type { MemoryStore } from "./store.js";

type Inventory = ReturnType<typeof readProjectInventory>;

const MAX_ACTIVE_WORKERS = 2;
const WORKER_TIMEOUT_MS = 15_000;

function startWorker(job: ProjectReadWorkerJob): Worker {
	const fromSource = import.meta.url.endsWith(".ts");
	// A computed name keeps Vite from treating the separate entry as an inline asset.
	const entry = fromSource
		? "./project-inventory-worker-entry.ts"
		: "./project-inventory-worker-entry.js";
	const execArgv = fromSource
		? [
				"--import",
				pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
				"--conditions=source",
			]
		: [];
	return new Worker(new URL(entry, import.meta.url), {
		execArgv,
		workerData: job,
		// Git needs PATH and a home to resolve included repository config files.
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			USERPROFILE: process.env.USERPROFILE,
			SystemRoot: process.env.SystemRoot,
			CODEMEM_TEST_ISOLATION: process.env.CODEMEM_TEST_ISOLATION,
		},
	});
}

function waitForRead(worker: Worker, signal: AbortSignal): Promise<ProjectReadResult | null> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: ProjectReadResult | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			signal.removeEventListener("abort", abort);
			const termination = worker.terminate();
			if (result === null) resolve(null);
			void termination.then(
				() => resolve(result),
				() => resolve(null),
			);
		};
		const abort = () => finish(null);
		const timeout = setTimeout(abort, WORKER_TIMEOUT_MS);
		worker.once("message", finish);
		worker.once("messageerror", abort);
		worker.once("error", abort);
		worker.once("exit", abort);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
	});
}

function inventoryDelivery(store: MemoryStore, result: Inventory, isCurrent: () => boolean) {
	const { listing, migration } = result;
	return {
		listing,
		unmatchedReceived: migration?.unmatchedReceived ?? [],
		// Some migration issues exist only on the Viewer store's connection.
		migrationIssues: migration ? mergeProjectMoveIssues(store.db, migration.issues) : [],
		isCurrent,
	};
}

function captureProjectRead(store: MemoryStore, request: ProjectReadRequest) {
	const file = store.databaseFile();
	if (!file || !isDatabaseFileUnchanged(file)) return null;
	const identityGeneration = readLocalIdentityGenerationMarker(store.db);
	const actorId = store.actorId;
	const deviceId = store.deviceId;
	const identityChangeCount = store.identityChangeCount();
	if (identityGeneration && identityGeneration.actorId !== actorId) return null;
	return {
		job: { file, identityGeneration, request },
		isCurrent: () => {
			try {
				return (
					store.db.open &&
					store.actorId === actorId &&
					store.deviceId === deviceId &&
					store.identityChangeCount() === identityChangeCount &&
					isDatabaseFileUnchanged(file) &&
					sameInventoryIdentityGeneration(
						readLocalIdentityGenerationMarker(store.db),
						identityGeneration,
					)
				);
			} catch {
				return false;
			}
		},
	};
}

/** Each Viewer admits a small number of reads. A file-backed read never runs inline. */
export function createProjectReaders() {
	let activeWorkers = 0;
	async function readFromFile(
		store: MemoryStore,
		request: ProjectReadRequest,
		signal: AbortSignal,
	) {
		if (signal.aborted || activeWorkers >= MAX_ACTIVE_WORKERS) return null;
		try {
			const read = captureProjectRead(store, request);
			if (!read) return null;
			if (request.kind === "inventory") ensureScopeBackfillScopes(store.db);
			const worker = startWorker(read.job);
			activeWorkers += 1;
			// Termination can wait for a native call to finish. Keep the slot until exit.
			worker.once("exit", () => {
				activeWorkers -= 1;
			});
			const result = await waitForRead(worker, signal);
			if (!result || signal.aborted || !read.isCurrent()) return null;
			return { result, isCurrent: read.isCurrent };
		} catch {
			return null;
		}
	}

	async function readInventory(
		store: MemoryStore,
		input: ProjectInventoryReadRequest,
		signal: AbortSignal,
	) {
		if (signal.aborted) return null;
		if (store.db.memory) {
			return inventoryDelivery(store, readProjectInventory(store.db, input), () => true);
		}
		const read = await readFromFile(store, { kind: "inventory", input }, signal);
		if (read?.result.kind !== "inventory") return null;
		try {
			return inventoryDelivery(store, read.result.value, read.isCurrent);
		} catch {
			return null;
		}
	}

	async function readRecipientPolicyReview(store: MemoryStore, signal: AbortSignal) {
		if (signal.aborted) return null;
		const input = { localActorId: store.actorId, localDeviceId: store.deviceId };
		if (store.db.memory) {
			return { value: listRecipientPolicyReview(store.db, input), isCurrent: () => true };
		}
		const read = await readFromFile(store, { kind: "recipientPolicyReview", input }, signal);
		if (read?.result.kind !== "recipientPolicyReview") return null;
		return { value: read.result.value, isCurrent: read.isCurrent };
	}

	return { readInventory, readRecipientPolicyReview };
}

export function createProjectInventoryReader() {
	return createProjectReaders().readInventory;
}
