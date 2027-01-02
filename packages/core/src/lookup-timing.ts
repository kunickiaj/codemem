/**
 * Says where a slow memory lookup spent its time. The line holds durations and the kinds of
 * maintenance jobs, never the query or any text of a memory.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { Database } from "./db.js";

export const SLOW_LOOKUP_MS = 5_000;

/** In the order of a lookup. Each one is logged without the time of the parts inside it. */
const PARTS = [
	/** Behind other lookups, or until the worker for meaning-based search has started. */
	"semantic_wait",
	"query_vector",
	"semantic_search",
	/** Behind other lookups, until the worker that builds packs has started, or for its failure. */
	"pack_wait",
	"keyword_search",
	"pack_build",
	/** Saving that the lookup happened, with any wait for the database lock. */
	"save",
] as const;
export type LookupPart = (typeof PARTS)[number];
export type LookupTimes = Partial<Record<LookupPart, number>>;

const current = new AsyncLocalStorage<LookupTimes>();

const sum = (times: LookupTimes) =>
	Object.values(times).reduce((total, duration) => total + duration, 0);

/** Adds what a worker measured to the lookup that is running here. */
export function addLookupTimes(added: LookupTimes, times = current.getStore()): void {
	if (!times) return;
	for (const part of PARTS) {
		const duration = added[part];
		if (duration !== undefined) times[part] = (times[part] ?? 0) + duration;
	}
}

/** The times of the lookup that is running here, for a callback that runs outside it. */
export const currentLookupTimes = (): LookupTimes | undefined => current.getStore();

/** Counts the time of `work`, which may return a promise, for the lookup that is running here. */
export function timeLookupPart<T>(part: LookupPart, work: () => T): T {
	const times = current.getStore();
	if (!times) return work();
	const started = performance.now();
	const within = sum(times);
	const stop = () =>
		addLookupTimes({ [part]: performance.now() - started - (sum(times) - within) }, times);
	let waiting = false;
	try {
		const result = work();
		if (!(result instanceof Promise)) return result;
		waiting = true;
		return result.finally(stop) as T;
	} finally {
		if (!waiting) stop();
	}
}

/** Times parts that follow each other when callbacks outside the lookup end them. */
export function startLookupPart(first: LookupPart) {
	const times = current.getStore();
	let part: LookupPart | null = first;
	let started = performance.now();
	return {
		/** Ends the part. Without a next one, later calls count nothing. */
		next(following: LookupPart | null = null) {
			if (!part) return;
			const now = performance.now();
			addLookupTimes({ [part]: now - started }, times);
			part = following;
			started = now;
		},
	};
}

/** Runs `work` in a worker thread, which has no lookup of its own, and returns its times too. */
export function collectLookupTimes<T>(work: () => T): { result: T; times: LookupTimes } {
	const times: LookupTimes = {};
	return { result: current.run(times, work), times };
}

/** Kinds of the jobs that ran at any time since `startedAt`. */
function maintenanceSince(getDb: () => Database, startedAt: string): string {
	try {
		const kinds = getDb()
			.prepare(`SELECT kind FROM maintenance_jobs
				WHERE status = 'running' OR finished_at >= ? ORDER BY kind`)
			.pluck()
			.all(startedAt);
		return kinds.join(",") || "none";
	} catch {
		// The store is closing, or has no such table. The durations still help.
		return "unknown";
	}
}

/** Time in which this thread ran something, and the part of it that wasn't waiting. */
function startThreadClock() {
	const loop = performance.eventLoopUtilization();
	const cpu = process.threadCpuUsage();
	return () => {
		const { user, system } = process.threadCpuUsage(cpu);
		return {
			thread_busy: performance.eventLoopUtilization(loop).active,
			thread_cpu: (user + system) / 1_000,
		};
	};
}

export interface SlowLookupOptions {
	/** Opened only for a slow lookup. */
	getDb(): Database;
	slowMs?: number;
	log?: (line: string) => void;
}

function slowLookupLine(durations: Record<string, number | undefined>, maintenance: string) {
	const fields = Object.entries(durations).flatMap(([name, duration]) =>
		duration === undefined ? [] : `${name}_ms=${Math.max(0, Math.round(duration))}`,
	);
	return `codemem: slow memory lookup: ${fields.join(" ")} maintenance=${maintenance}`;
}

/** Runs a lookup, and logs one line when it took long, also when it failed or was given up. */
export async function logSlowLookup<T>(
	work: () => Promise<T>,
	{ getDb, slowMs = SLOW_LOOKUP_MS, log = console.warn }: SlowLookupOptions,
): Promise<T> {
	const times: LookupTimes = {};
	const startedAt = new Date().toISOString();
	const started = performance.now();
	const readThread = startThreadClock();
	try {
		return await current.run(times, work);
	} finally {
		const total = performance.now() - started;
		if (total >= slowMs) {
			const parts = Object.fromEntries(PARTS.map((part) => [part, times[part]]));
			const durations = { total, ...parts, other: total - sum(times), ...readThread() };
			log(slowLookupLine(durations, maintenanceSince(getDb, startedAt)));
		}
	}
}
