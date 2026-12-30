import type { Worker } from "node:worker_threads";
import type { ProjectReadAnswer, ProjectReadWorkerJob } from "./project-inventory-worker-proof.js";

const READ_LIMIT_MS = 15_000;
/** The Viewer's pages refresh every 5 seconds. A slow computer needs longer for one refresh. */
const IDLE_LIMIT_MS = 30_000;
/** A Projects page needs three reads at once, and two tabs can be open. */
const MAX_READS = 6;
/** Threads that were told to stop but are still inside a native call. */
const MAX_STOPPING = 2;

type StartedThread = Pick<Worker, "on" | "postMessage" | "terminate" | "ref" | "unref">;

interface Read {
	/** Makes the job just before the thread gets it, or null when nobody needs the answer now. */
	begin: () => ProjectReadWorkerJob | null;
	settle: (answer: ProjectReadAnswer | null) => void;
	limit: ReturnType<typeof setTimeout>;
}

/**
 * Runs reads one after the other in a thread that it starts for the first one and ends once it has
 * been idle for a while. Starting a thread loads all of its modules again, which takes much longer
 * than most reads, and keeping it for good would hold its memory.
 */
export class ProjectReadThread {
	private readonly waiting: Read[] = [];
	private readonly stopping = new Set<StartedThread>();
	private thread: StartedThread | null = null;
	private threadHasAnswered = false;
	private running: Read | null = null;
	private idle: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly startThread: () => StartedThread) {}

	/** The thread's answer, or null when the request was cancelled or got none in time. */
	read(begin: Read["begin"], signal: AbortSignal): Promise<ProjectReadAnswer | null> {
		const admitted = this.waiting.length + (this.running ? 1 : 0) < MAX_READS;
		if (signal.aborted || !admitted) return Promise.resolve(null);
		return new Promise((resolve) => {
			const abort = () => this.cancel(read);
			const settle = (answer: ProjectReadAnswer | null) => {
				signal.removeEventListener("abort", abort);
				resolve(answer);
			};
			const limit = setTimeout(() => this.expire(read), READ_LIMIT_MS);
			const wanted = () => (signal.aborted ? null : begin());
			const read: Read = { begin: wanted, settle, limit };
			signal.addEventListener("abort", abort, { once: true });
			this.waiting.push(read);
			this.runNext();
		});
	}

	private runNext() {
		clearTimeout(this.idle);
		while (!this.running && this.waiting.length > 0) {
			if (!this.thread && this.stopping.size >= MAX_STOPPING) return;
			this.start(this.waiting.shift() as Read);
		}
		if (!this.running) this.waitForReads();
	}

	private start(read: Read) {
		try {
			const job = read.begin();
			if (!job) return this.finish(read, null);
			const thread = this.thread ?? this.openThread();
			this.running = read;
			thread.ref();
			thread.postMessage(job);
		} catch {
			this.finish(read, null);
		}
	}

	private openThread(): StartedThread {
		const started = this.startThread();
		this.thread = started;
		this.threadHasAnswered = false;
		started.on("message", (answer: ProjectReadAnswer | null) => {
			if (started !== this.thread || !this.running) return;
			this.threadHasAnswered = true;
			this.finish(this.running, answer);
			this.runNext();
		});
		const failed = () => {
			if (started === this.thread) this.threadFailed();
		};
		started.on("messageerror", failed);
		started.on("error", failed);
		started.on("exit", () => {
			failed();
			if (this.stopping.delete(started)) this.runNext();
		});
		return started;
	}

	private finish(read: Read, answer: ProjectReadAnswer | null) {
		clearTimeout(read.limit);
		if (this.running === read) this.running = null;
		read.settle(answer);
	}

	private waitForReads() {
		if (!this.thread) return;
		// An idle thread must not keep the process running.
		this.thread.unref();
		this.idle = setTimeout(() => this.stopThread(), IDLE_LIMIT_MS);
		this.idle.unref();
	}

	private stopThread() {
		if (!this.thread) return;
		const stopped = this.thread;
		this.thread = null;
		this.stopping.add(stopped);
		void stopped.terminate().catch(() => undefined);
	}

	/** A thread can die while it has nothing to do. The read that finds out gets a new thread. */
	private threadFailed() {
		const read = this.running;
		this.running = null;
		this.stopThread();
		if (read && this.threadHasAnswered) this.waiting.unshift(read);
		else if (read) this.finish(read, null);
		this.runNext();
	}

	private stopWaiting(read: Read) {
		this.waiting.splice(this.waiting.indexOf(read), 1);
		this.finish(read, null);
	}

	/** Ends a read that takes too long. The time it waited for the thread counts too. */
	private expire(read: Read) {
		if (this.running !== read) return this.stopWaiting(read);
		this.stopThread();
		this.finish(read, null);
		this.runNext();
	}

	/** Lets a running read finish, because the next one needs the thread. Its limit still applies. */
	private cancel(read: Read) {
		if (this.running === read) read.settle(null);
		else this.stopWaiting(read);
	}
}
