import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { MemoryStore } from "./store.js";

// Only a fresh private connection can enter the pilot. A path check alone
// would allow an existing in-memory Viewer store to change roles.
const pilotConnections = new WeakSet<PackDeliveryStore["db"]>();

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
