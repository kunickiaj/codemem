import { closeSync, lstatSync, mkdtempSync, openSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { MemoryStore } from "./store.js";

// Only a fresh private connection can enter the pilot. A path check alone
// would allow an existing in-memory Viewer store to change roles.
const pilotConnections = new WeakSet<PackDeliveryStore["db"]>();
const comparisonConnections = new WeakSet<PackDeliveryStore["db"]>();

class PilotStore extends MemoryStore {
	readonly #keysDir: string;
	#released = false;

	constructor() {
		const keysDir = mkdtempSync(join(tmpdir(), "learning-pilot-"));
		try {
			super(":memory:", { keysDir });
		} catch (error) {
			rmdirSync(keysDir);
			throw error;
		}
		this.#keysDir = keysDir;
	}

	get pilotKeysDir() {
		return this.#keysDir;
	}

	#release() {
		if (this.db.open || this.#released) return;
		// Key lookup is read-only. Never recursively remove unexpected files.
		rmdirSync(this.#keysDir);
		this.#released = true;
	}

	override close() {
		try {
			super.close();
		} finally {
			this.#release();
		}
	}

	override async closeAsync() {
		try {
			await super.closeAsync();
		} finally {
			this.#release();
		}
	}
}

export function openLearningPilotStore(): MemoryStore & { readonly pilotKeysDir: string } {
	const store = new PilotStore();
	pilotConnections.add(store.db);
	return store;
}

export function isLearningPilotStore(store: PackDeliveryStore) {
	return pilotConnections.has(store.db);
}

/** The caller owns the disposable directory. Never accept an existing database path
 * or enroll a reopened ordinary connection in the subscription pilot. */
export function createComparisonPilot(directory: string) {
	const root = mkdtempSync(join(directory, "comparison-"));
	const path = join(root, "pilot.sqlite");
	closeSync(openSync(path, "wx", 0o600));
	const original = lstatSync(path, { bigint: true });
	let current: MemoryStore | undefined;
	return function open() {
		if (current?.db.open) throw new Error("Comparison pilot already open");
		const file = lstatSync(path, { bigint: true });
		if (
			!file.isFile() ||
			file.nlink !== 1n ||
			file.ino !== original.ino ||
			file.dev !== original.dev ||
			file.birthtimeNs !== original.birthtimeNs
		)
			throw new Error("Comparison pilot file changed");
		current = new MemoryStore(path, { keysDir: join(root, "keys") });
		comparisonConnections.add(current.db);
		return current;
	};
}

export function isComparisonPilotStore(store: PackDeliveryStore) {
	return isLearningPilotStore(store) || comparisonConnections.has(store.db);
}
