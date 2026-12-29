import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { isDatabaseFileUnchanged } from "./database-file-identity.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import {
	type ProjectInventoryReadRequest,
	readProjectInventory,
} from "./project-inventory-read.js";
import {
	type ProjectReadAnswer,
	type ProjectReadRequest,
	type ProjectReadWorkerJob,
	readRecipientPolicyReviewFor,
	sameInventoryIdentityGeneration,
	sameReadableSpaces,
} from "./project-inventory-worker-proof.js";
import { readProjectSplitReview, splitReviewInput } from "./project-split-review.js";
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

/**
 * Resolves with the thread's answer once it has ended, or with null when it gave none in time.
 *
 * After its answer the thread ends by itself. Stopping it right then would cut off what it still
 * writes: from source, tsx saves its compiled files in the background, and each later thread would
 * find them empty and compile everything again. The limit still applies until the thread has ended.
 */
function waitForRead(
	worker: Worker,
	signal: AbortSignal,
	remainingMs: number,
): Promise<ProjectReadAnswer | null> {
	return new Promise((resolve) => {
		let answer: ProjectReadAnswer | null = null;
		const finish = () => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", stop);
			resolve(answer);
		};
		const stop = () => {
			void worker.terminate().catch(() => undefined);
			finish();
		};
		const timeout = setTimeout(stop, remainingMs);
		worker.once("message", (message: ProjectReadAnswer) => {
			answer = message;
		});
		worker.once("messageerror", stop);
		worker.once("error", stop);
		worker.once("exit", finish);
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
	});
}

function inventoryDelivery({ listing }: Inventory, isCurrent: () => boolean) {
	return { listing, isCurrent };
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

/** Reserve room for a second tab without doubling the number of active workers. */
function projectReadSlots(limit: number) {
	let activeWorkers = 0;
	const waiting = new Set<() => void>();

	function release() {
		const next = waiting.values().next().value;
		if (next) next();
		else activeWorkers -= 1;
	}

	function acquire(signal: AbortSignal) {
		if (activeWorkers < limit) {
			activeWorkers += 1;
			return true;
		}
		if (waiting.size >= limit) return false;
		return new Promise<boolean>((resolve) => {
			const finish = (granted: boolean) => {
				waiting.delete(grant);
				clearTimeout(timeout);
				signal.removeEventListener("abort", cancel);
				resolve(granted);
			};
			const grant = () => finish(true);
			const cancel = () => finish(false);
			const timeout = setTimeout(cancel, WORKER_TIMEOUT_MS);
			waiting.add(grant);
			signal.addEventListener("abort", cancel, { once: true });
		});
	}
	return { acquire, release };
}

function startProjectRead(store: MemoryStore, job: ProjectReadWorkerJob, release: () => void) {
	if (job.request.kind === "inventory") ensureScopeBackfillScopes(store.db);
	const worker = startWorker(job);
	// Termination can wait for a native call to finish. Keep the slot until exit.
	worker.once("exit", release);
	return worker;
}

/** An answer may leave only while exactly the Spaces that the worker could read are readable. */
function currentAnswer(
	store: MemoryStore,
	storeUnchanged: () => boolean,
	result: ProjectReadAnswer | null,
) {
	if (!result) return null;
	const isCurrent = () =>
		storeUnchanged() && sameReadableSpaces(result.readableSpaces, store.visibleScopeIds());
	return isCurrent() ? { result, isCurrent } : null;
}

/** Each Viewer admits a small number of reads. A file-backed read never runs inline. */
function createFileReader(limit: number) {
	const slots = projectReadSlots(limit);
	return async function readFromFile(
		store: MemoryStore,
		request: ProjectReadRequest,
		signal: AbortSignal,
	) {
		if (signal.aborted) return null;
		let reserved = false;
		try {
			const read = captureProjectRead(store, request);
			if (!read) return null;
			const deadline = performance.now() + WORKER_TIMEOUT_MS;
			const canRead = () => !signal.aborted && performance.now() < deadline && read.isCurrent();
			reserved = await slots.acquire(signal);
			if (!reserved || !canRead()) return null;
			const worker = startProjectRead(store, read.job, slots.release);
			reserved = false;
			const result = await waitForRead(worker, signal, deadline - performance.now());
			return signal.aborted ? null : currentAnswer(store, read.isCurrent, result);
		} catch {
			return null;
		} finally {
			if (reserved) slots.release();
		}
	};
}

export function createProjectReaders() {
	const readFromFile = createFileReader(MAX_ACTIVE_WORKERS);
	async function readInventory(
		store: MemoryStore,
		request: Omit<ProjectInventoryReadRequest, "reader">,
		signal: AbortSignal,
	) {
		if (signal.aborted) return null;
		const input = { ...request, reader: store.localReader() };
		if (store.db.memory) {
			return inventoryDelivery(readProjectInventory(store.db, input), () => true);
		}
		const read = await readFromFile(store, { kind: "inventory", input }, signal);
		if (read?.result.kind !== "inventory") return null;
		try {
			return inventoryDelivery(read.result.value, read.isCurrent);
		} catch {
			return null;
		}
	}

	async function readRecipientPolicyReview(store: MemoryStore, signal: AbortSignal) {
		if (signal.aborted) return null;
		// The worker can't read this process's environment, where the coordinator may be configured.
		const input = {
			localActorId: store.actorId,
			localDeviceId: store.deviceId,
			reader: store.localReader(),
			coordinatorEnabled: coordinatorEnabled(readCoordinatorSyncConfig()),
		};
		if (store.db.memory) {
			return { value: readRecipientPolicyReviewFor(store.db, input), isCurrent: () => true };
		}
		const read = await readFromFile(store, { kind: "recipientPolicyReview", input }, signal);
		if (read?.result.kind !== "recipientPolicyReview") return null;
		return { value: read.result.value, isCurrent: read.isCurrent };
	}

	return { readInventory, readRecipientPolicyReview };
}

/** Projects also loads inventory and recipient policy concurrently. Reserve one slot for splits. */
export function createSplitReviewReader() {
	const readFromFile = createFileReader(1);
	return async function readSplitReview(
		store: MemoryStore,
		config: CoordinatorSyncConfig,
		signal: AbortSignal,
	) {
		if (signal.aborted) return null;
		const input = splitReviewInput(config, store.localReader());
		if (!input) return { value: { items: [], unreadable: 0 }, isCurrent: () => true };
		if (store.db.memory) {
			return { value: readProjectSplitReview(store.db, input), isCurrent: () => true };
		}
		const read = await readFromFile(store, { kind: "splitReview", input }, signal);
		if (read?.result.kind !== "splitReview") return null;
		return { value: read.result.value, isCurrent: read.isCurrent };
	};
}

export function createProjectInventoryReader() {
	return createProjectReaders().readInventory;
}
