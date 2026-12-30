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
	readRecipientPolicyReviewFor,
	readSpacePlacementFor,
	sameInventoryIdentityGeneration,
	sameReadableSpaces,
} from "./project-inventory-worker-proof.js";
import { ProjectReadThread } from "./project-read-thread.js";
import { readProjectSplitReview, splitReviewInput } from "./project-split-review.js";
import { ensureScopeBackfillScopes } from "./scope-backfill.js";
import { deviceCoordinatorConfigured } from "./space-display-label.js";
import type { MemoryStore } from "./store.js";

type Inventory = ReturnType<typeof readProjectInventory>;

function startWorker(): Worker {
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

/** One thread for all reads of this process, so that a page's reads share it. */
const readThread = new ProjectReadThread(startWorker);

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

/** Reads a file-backed store in the thread, never inline. */
async function readFromFile(store: MemoryStore, request: ProjectReadRequest, signal: AbortSignal) {
	if (signal.aborted) return null;
	try {
		const read = captureProjectRead(store, request);
		if (!read) return null;
		const begin = () => {
			if (!read.isCurrent()) return null;
			if (request.kind === "inventory") ensureScopeBackfillScopes(store.db);
			return read.job;
		};
		const result = await readThread.read(begin, signal);
		return signal.aborted ? null : currentAnswer(store, read.isCurrent, result);
	} catch {
		return null;
	}
}

export function createProjectReaders() {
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

export function createSplitReviewReader() {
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

/** The Spaces list of the Sharing page, which counts every memory that this device shows. */
export async function readSpacePlacement(store: MemoryStore, signal: AbortSignal) {
	if (signal.aborted) return null;
	// The worker can't read this process's environment, where the coordinator may be configured.
	const input = {
		coordinatorConfigured: deviceCoordinatorConfigured(),
		reader: store.localReader(),
	};
	if (store.db.memory) return readSpacePlacementFor(store.db, input);
	const read = await readFromFile(store, { kind: "spacePlacement", input }, signal);
	return read?.result.kind === "spacePlacement" ? read.result.value : null;
}

export function createProjectInventoryReader() {
	return createProjectReaders().readInventory;
}
