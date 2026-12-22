import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

const MAX_READERS = 8;
/** About 12 MB of vectors. Fewer than this read quickly enough in order. */
const MIN_VECTORS = 8_000;
/** The operating system rarely drops pages this soon after a search read them. */
const IDLE_MS = 60_000;

export interface VectorReadahead {
	/** Call before each search. Does nothing if another search ran recently. */
	start(vectorCount: number): void;
	close(): Promise<void>;
}

/**
 * Load the vectors into the disk cache with several threads.
 *
 * SQLite reads a search's vectors one 4 KB page at a time and waits for each. For 340 MB of
 * vectors that took 3.3 seconds from a cold disk, and 0.65 seconds with eight readers. Only the
 * timing of a search depends on this, so a reader that fails is ignored.
 */
export function createVectorReadahead(
	path: string,
	options: { now?: () => number; onReaderExit?: (code: number) => void } = {},
): VectorReadahead {
	const now = options.now ?? Date.now;
	const workers = new Set<Worker>();
	let lastSearch = Number.NEGATIVE_INFINITY;

	function read(reader: number, readers: number): void {
		// Whole literals, because Vite rewrites a templated worker URL to one that does not resolve.
		const entry = import.meta.url.endsWith(".ts")
			? "./semantic-worker-entry.ts"
			: "./semantic-worker-entry.js";
		const worker = new Worker(new URL(entry, import.meta.url), {
			workerData: { readahead: true, path, reader, readers },
			env: {},
			execArgv: [],
		});
		workers.add(worker);
		worker.unref();
		worker.on("error", () => {});
		worker.on("exit", (code) => {
			workers.delete(worker);
			options.onReaderExit?.(code);
		});
	}

	return {
		start(vectorCount) {
			const idle = now() - lastSearch >= IDLE_MS;
			lastSearch = now();
			if (!idle || workers.size > 0 || vectorCount < MIN_VECTORS) return;
			const readers = Math.min(MAX_READERS, availableParallelism());
			for (let reader = 0; reader < readers; reader++) read(reader, readers);
		},
		async close() {
			await Promise.all([...workers].map((worker) => worker.terminate()));
		},
	};
}
