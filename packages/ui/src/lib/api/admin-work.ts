/* Requests whose answer can take minutes, because the server waits for the coordinator's request
 * limit. While one runs, the page asks how far it is. */

import { createReadDeadline } from "../read-request";

const PATH = "/api/sync/admin-work";
const ASK_AGAIN_MS = 2_000;
/** Longer than the server waits for one request to the coordinator. */
const WORKING_DEADLINE_MS = 90_000;

export interface WorkProgress {
	step: "checking" | "removing" | null;
	/** How many Spaces of this step are done. */
	done: number;
	total: number;
	isWaiting: boolean;
	/** Goes up with every request to the coordinator. */
	requests: number;
}

export interface Follow {
	/** Ends the request. A server that had to wait then sends nothing more. */
	signal?: AbortSignal;
	onProgress?: (progress: WorkProgress) => void;
}

async function readProgress(id: string, signal: AbortSignal): Promise<WorkProgress | null> {
	const response = await fetch(`${PATH}/${id}`, { signal });
	const { progress } = (await response.json()) as { progress?: WorkProgress | null };
	return typeof progress?.requests === "number" ? progress : null;
}

/**
 * `deadlineMs` is the time for the first sign of progress. After that, the request may take as
 * long as the server goes on with it.
 */
export async function followWork<T>(
	send: (init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<T>,
	{ signal: parent, onProgress }: Follow,
	deadlineMs: number,
): Promise<T> {
	// Not randomUUID, which a page opened over plain HTTP from another device lacks.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	const deadline = createReadDeadline(deadlineMs, parent);
	const { signal } = deadline;
	let requests = 0;
	const ask = async () => {
		const progress = await readProgress(id, signal).catch(() => null);
		if (!progress || signal.aborted) return;
		if (progress.isWaiting || progress.requests > requests) deadline.restart(WORKING_DEADLINE_MS);
		requests = progress.requests;
		onProgress?.(progress);
	};
	const asking = window.setInterval(() => void ask(), ASK_AGAIN_MS);
	try {
		return await send({ headers: { "X-Codemem-Work-Id": id }, signal });
	} finally {
		window.clearInterval(asking);
		deadline.dispose();
	}
}
