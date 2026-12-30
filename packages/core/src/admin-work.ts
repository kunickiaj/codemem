/**
 * A change that an admin started and waits for. The coordinator allows a device only so many
 * requests in a minute, and a change to several Spaces can need more. It then waits and goes on.
 *
 * Only a request that the coordinator refused for its limit is sent again. It checks the limit
 * before it changes anything about access, so nothing was saved. A save without an answer isn't
 * sent again, because it may have been saved.
 */

import { isRequestLimit } from "./coordinator-actions.js";

/**
 * Together 75 seconds. The coordinator counts for 60 seconds. Its `Retry-After` names the time for
 * one request at an even pace, which is far less than the time until it takes the next one.
 */
export const WAITS_MS = [2_000, 4_000, 8_000, 16_000, 16_000, 15_000, 14_000];

export interface AdminWorkProgress {
	/** What is being counted. Null for a change that has nothing to count. */
	readonly step: "checking" | "removing" | null;
	/** How many Spaces of this step are done. */
	readonly done: number;
	readonly total: number;
	readonly isWaiting: boolean;
	/** Goes up with every request, so that a long change can be told from a stuck one. */
	readonly requests: number;
}

export interface AdminWork {
	readonly progress: () => AdminWorkProgress;
	readonly startStep: (step: "checking" | "removing", total: number) => void;
	readonly finishSpace: () => void;
	/** Call it before each request. Throws once the change was stopped, so that nothing is sent. */
	readonly countRequest: () => void;
	/**
	 * Sends again while the coordinator refuses for its limit. `send` has to repeat every check
	 * that a save needs, because this device's records can change during the wait.
	 */
	readonly send: <T>(send: () => Promise<T>) => Promise<T>;
}

export class AdminWorkStoppedError extends Error {
	constructor() {
		super("admin_work_stopped");
		this.name = "AdminWorkStoppedError";
	}
}

/** Ends early when the signal does. */
function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const end = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", end);
			resolve();
		};
		const timer = setTimeout(end, ms);
		signal?.addEventListener("abort", end, { once: true });
	});
}

export interface AdminWorkOptions {
	/**
	 * Nobody waits for the change any more. One that had to wait sends nothing after that. A short
	 * one still finishes, because stopping it halfway helps nobody.
	 */
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: AdminWorkProgress) => void;
	/** Replaced in tests. */
	readonly sleep?: typeof sleepFor;
}

export function createAdminWork(options: AdminWorkOptions = {}): AdminWork {
	const { signal, onProgress, sleep = sleepFor } = options;
	let progress: AdminWorkProgress = {
		step: null,
		done: 0,
		total: 0,
		isWaiting: false,
		requests: 0,
	};
	let hasWaited = false;
	/** The limit held for longer than its minute. The rest of the change doesn't wait again. */
	let hasGivenUp = false;
	const update = (change: Partial<AdminWorkProgress>) => {
		progress = { ...progress, ...change };
		onProgress?.(progress);
	};
	const requireRunning = () => {
		if (hasWaited && signal?.aborted) throw new AdminWorkStoppedError();
	};

	const endWait = () => {
		if (progress.isWaiting) update({ isWaiting: false });
	};

	async function wait(ms: number): Promise<void> {
		hasWaited = true;
		requireRunning();
		if (!progress.isWaiting) update({ isWaiting: true });
		await sleep(ms, signal);
		requireRunning();
	}

	async function send<T>(attempt: () => Promise<T>): Promise<T> {
		for (let turn = 0; ; turn += 1) {
			requireRunning();
			const ms = WAITS_MS[turn];
			try {
				const answer = await attempt();
				endWait();
				return answer;
			} catch (error) {
				const isLimited = isRequestLimit(error);
				// A read inside this one can have given up already.
				if (!isLimited || hasGivenUp || ms === undefined) {
					hasGivenUp ||= isLimited;
					endWait();
					throw error;
				}
			}
			await wait(ms);
		}
	}

	return {
		progress: () => progress,
		startStep: (step, total) => update({ step, done: 0, total }),
		finishSpace: () => update({ done: progress.done + 1 }),
		countRequest: () => {
			requireRunning();
			update({ requests: progress.requests + 1 });
		},
		send,
	};
}

/** Without a change that an admin waits for, as in the service's own checks, it's sent once. */
export const sendWithin = <T>(work: AdminWork | undefined, send: () => Promise<T>): Promise<T> =>
	work ? work.send(send) : send();

/** For a request that doesn't count itself. It has to be a read, or safe to repeat unchecked. */
export const askWithin = <T>(work: AdminWork | undefined, ask: () => Promise<T>): Promise<T> =>
	sendWithin(work, () => {
		work?.countRequest();
		return ask();
	});

/** For requests that the change can do without. They are still not sent once it was stopped. */
export const withoutWaiting = (work: AdminWork | undefined): AdminWork | undefined =>
	work && { ...work, send: (send) => send() };
