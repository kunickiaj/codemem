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
	type ProjectInventoryWorkerJob,
	sameInventoryIdentityGeneration,
} from "./project-inventory-worker-proof.js";
import { mergeProjectMoveIssues } from "./project-move-admin.js";
import { ensureScopeBackfillScopes } from "./scope-backfill.js";
import type { MemoryStore } from "./store.js";

type Inventory = ReturnType<typeof readProjectInventory>;

const MAX_ACTIVE_WORKERS = 2;
const WORKER_TIMEOUT_MS = 15_000;

function startWorker(job: ProjectInventoryWorkerJob): Worker {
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

function waitForInventory(worker: Worker, signal: AbortSignal): Promise<Inventory | null> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: Inventory | null) => {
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
	const { inventory, repositoryIdentitySnapshot, migration } = result;
	return {
		inventory,
		repositoryIdentitySnapshot,
		unmatchedReceived: migration?.unmatchedReceived ?? [],
		// Some migration issues exist only on the Viewer store's connection.
		migrationIssues: migration ? mergeProjectMoveIssues(store.db, migration.issues) : [],
		isCurrent,
	};
}

function captureInventoryRead(store: MemoryStore, request: ProjectInventoryReadRequest) {
	const file = store.databaseFile();
	if (!file || !isDatabaseFileUnchanged(file)) return null;
	const identityGeneration = readLocalIdentityGenerationMarker(store.db);
	const actorId = store.actorId;
	const identityChangeCount = store.identityChangeCount();
	if (identityGeneration && identityGeneration.actorId !== actorId) return null;
	return {
		job: { file, identityGeneration, request },
		isCurrent: () => {
			try {
				return (
					store.db.open &&
					store.actorId === actorId &&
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
export function createProjectInventoryReader() {
	let activeWorkers = 0;
	return async (store: MemoryStore, request: ProjectInventoryReadRequest, signal: AbortSignal) => {
		if (signal.aborted) return null;
		if (store.db.memory)
			return inventoryDelivery(store, readProjectInventory(store.db, request), () => true);
		if (activeWorkers >= MAX_ACTIVE_WORKERS) return null;
		try {
			const read = captureInventoryRead(store, request);
			if (!read) return null;
			// Repair missing system scopes on the writer before opening a read-only connection.
			ensureScopeBackfillScopes(store.db);
			const worker = startWorker(read.job);
			activeWorkers += 1;
			// Termination can wait for a native call to finish. Keep the slot until exit.
			worker.once("exit", () => {
				activeWorkers -= 1;
			});
			const result = await waitForInventory(worker, signal);
			if (!result || signal.aborted || !read.isCurrent()) return null;
			return inventoryDelivery(store, result, read.isCurrent);
		} catch {
			return null;
		}
	};
}
