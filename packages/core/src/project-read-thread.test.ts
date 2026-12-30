import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectReadAnswer, ProjectReadWorkerJob } from "./project-inventory-worker-proof.js";
import { ProjectReadThread } from "./project-read-thread.js";

/** A thread that does only what a test tells it to. */
class FakeThread extends EventEmitter {
	jobs: unknown[] = [];
	/** Whether the process waits for it. */
	holdsProcess = true;
	postMessage = (job: unknown) => this.jobs.push(job);
	terminate = vi.fn(async () => 1);
	ref = () => {
		this.holdsProcess = true;
	};
	unref = () => {
		this.holdsProcess = false;
	};
	answer(name: string) {
		this.emit("message", { name });
	}
}

const LIMIT_MS = 15_000;
const IDLE_MS = 30_000;
let threads: FakeThread[];
let readThread: ProjectReadThread;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	threads = [];
	readThread = new ProjectReadThread(() => {
		const thread = new FakeThread();
		threads.push(thread);
		return thread as never;
	});
});

afterEach(() => vi.useRealTimers());

/** Asks for a read. `answer` stays undefined until the request has been answered. */
function read(name: string, signal = new AbortController().signal) {
	const request = { answer: undefined as ProjectReadAnswer | null | undefined };
	const begin = () => ({ name }) as unknown as ProjectReadWorkerJob;
	void readThread.read(begin, signal).then((answer) => {
		request.answer = answer;
	});
	return request;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const jobsOf = (thread: FakeThread) => thread.jobs.map((job) => (job as { name: string }).name);

it("uses one thread for reads that follow each other", async () => {
	const first = read("first");
	threads[0].answer("first");
	await pass(IDLE_MS - 1);
	const second = read("second");
	threads[0].answer("second");
	await pass(0);

	expect(threads).toHaveLength(1);
	expect([first.answer, second.answer]).toEqual([{ name: "first" }, { name: "second" }]);
});

it("gives the thread one read at a time, in the order they came", async () => {
	const requests = ["first", "second"].map((name) => read(name));
	expect(jobsOf(threads[0])).toEqual(["first"]);
	threads[0].answer("first");
	expect(jobsOf(threads[0])).toEqual(["first", "second"]);
	threads[0].answer("second");
	await pass(0);
	expect(requests.map(({ answer }) => answer)).toEqual([{ name: "first" }, { name: "second" }]);
});

it("ends the thread after an idle time, and starts one again for a later read", async () => {
	read("first");
	expect(threads[0].holdsProcess).toBe(true);
	threads[0].answer("first");
	expect(threads[0].holdsProcess).toBe(false);

	await pass(IDLE_MS - 1);
	expect(threads[0].terminate).not.toHaveBeenCalled();
	await pass(1);
	expect(threads[0].terminate).toHaveBeenCalledOnce();

	read("second");
	expect(jobsOf(threads[1])).toEqual(["second"]);
});

it("keeps the thread while a read runs, however long it was idle before", async () => {
	read("first");
	threads[0].answer("first");
	await pass(IDLE_MS - 1);
	read("second");
	expect(threads[0].holdsProcess).toBe(true);
	await pass(LIMIT_MS - 1);
	expect(threads[0].terminate).not.toHaveBeenCalled();
});

it("replaces a thread that is stuck, and answers the reads behind it", async () => {
	const stuck = read("stuck");
	await pass(5_000);
	const next = read("next");
	await pass(LIMIT_MS - 5_000);

	expect(stuck.answer).toBeNull();
	expect(threads[0].terminate).toHaveBeenCalledOnce();
	expect(jobsOf(threads[1])).toEqual(["next"]);
	threads[0].answer("too late");
	threads[0].emit("exit", 1);
	await pass(0);
	expect(next.answer).toBeUndefined();
	expect(threads).toHaveLength(2);
	threads[1].answer("next");
	await pass(0);
	expect(next.answer).toEqual({ name: "next" });
});

it("counts the time a read waits for the thread", async () => {
	read("first");
	const waiting = read("waiting");
	await pass(LIMIT_MS - 1);
	threads[0].answer("first");
	await pass(1);
	expect(waiting.answer).toBeNull();
});

it("reads again in a new thread when a used one has died", async () => {
	read("first");
	threads[0].answer("first");
	const second = read("second");
	threads[0].emit("exit", 1);

	expect(jobsOf(threads[1])).toEqual(["second"]);
	threads[1].answer("second");
	await pass(0);
	expect(second.answer).toEqual({ name: "second" });
});

it("doesn't read again for a cancelled request when the thread has died", async () => {
	read("first");
	threads[0].answer("first");
	const request = new AbortController();
	read("cancelled", request.signal);
	request.abort();
	threads[0].emit("exit", 1);
	expect(threads).toHaveLength(1);
});

it("keeps the reads that wait when the time of an answered one is over", async () => {
	read("first");
	threads[0].answer("first");
	await pass(5_000);
	read("second");
	const third = read("third");
	await pass(LIMIT_MS - 5_000);
	threads[0].answer("second");
	threads[0].answer("third");
	await pass(0);
	expect(third.answer).toEqual({ name: "third" });
});

it.each(["error", "exit", "messageerror"])(
	"has no answer when a new thread fails with %s, and the next read gets another",
	async (event) => {
		const failed = read("failed");
		const next = read("next");
		threads[0].emit(event, new Error("failed"));
		await pass(0);
		expect(failed.answer).toBeNull();
		expect(jobsOf(threads[1])).toEqual(["next"]);
		threads[1].answer("next");
		await pass(0);
		expect(next.answer).toEqual({ name: "next" });
	},
);

it("starts a new thread after one died while idle", async () => {
	read("first");
	threads[0].answer("first");
	threads[0].emit("exit", 1);
	expect(threads).toHaveLength(1);
	read("second");
	expect(jobsOf(threads[1])).toEqual(["second"]);
});

it("answers a cancelled request at once, and the running read keeps its thread and limit", async () => {
	const request = new AbortController();
	const cancelled = read("cancelled", request.signal);
	const next = read("next");
	request.abort();
	await pass(0);
	expect(cancelled.answer).toBeNull();
	expect(jobsOf(threads[0])).toEqual(["cancelled"]);
	expect(threads[0].terminate).not.toHaveBeenCalled();

	await pass(LIMIT_MS);
	expect(threads[0].terminate).toHaveBeenCalledOnce();
	expect(next.answer).toBeNull();
});

it("doesn't start a waiting read whose request was cancelled", async () => {
	const request = new AbortController();
	read("first");
	const cancelled = read("cancelled", request.signal);
	read("next");
	request.abort();
	threads[0].answer("first");
	await pass(0);
	expect(cancelled.answer).toBeNull();
	expect(jobsOf(threads[0])).toEqual(["first", "next"]);
});

it("turns a read away while eight others need the thread", async () => {
	const requests = Array.from({ length: 9 }, (_, index) => read(`${index}`));
	await pass(0);
	expect(requests.map(({ answer }) => answer)).toEqual([...Array(8).fill(undefined), null]);
});

it("has room again at once when waiting requests are cancelled", async () => {
	const page = new AbortController();
	read("running");
	for (const name of ["a", "b", "c", "d", "e"]) read(name, page.signal);
	page.abort();
	const next = read("next");
	await pass(0);
	expect(next.answer).toBeUndefined();
});

it("waits for a stuck thread to end when two of them haven't yet", async () => {
	for (const name of ["one", "two"]) {
		read(name);
		await pass(LIMIT_MS);
	}
	const third = read("three");
	expect(threads).toHaveLength(2);
	threads[0].emit("exit", 1);
	expect(jobsOf(threads[2])).toEqual(["three"]);
	threads[2].answer("three");
	await pass(0);
	expect(third.answer).toEqual({ name: "three" });
});

it("forgets a read whose time ran out before there was a thread for it", async () => {
	for (const name of ["one", "two"]) {
		read(name);
		await pass(LIMIT_MS);
	}
	const third = read("three");
	await pass(LIMIT_MS);
	expect(third.answer).toBeNull();
	threads[0].emit("exit", 1);
	expect(threads).toHaveLength(2);
});

it("skips a read that nobody needs any more when its turn comes", async () => {
	const answer = readThread.read(() => null, new AbortController().signal);
	expect(await answer).toBeNull();
	expect(threads).toHaveLength(0);
});
