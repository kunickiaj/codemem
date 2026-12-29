import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProjectReaders } from "./project-inventory-worker.js";
import { MemoryStore } from "./store.js";

/** A thread that does only what a test tells it to. */
class FakeWorker extends EventEmitter {
	terminate = vi.fn(async () => {
		this.emit("exit", 1);
		return 1;
	});
}

const threads = vi.hoisted(() => ({ started: [] as unknown[] }));
vi.mock("node:worker_threads", async (original) => ({
	...(await original<typeof import("node:worker_threads")>()),
	Worker: function StartedWorker() {
		const worker = new FakeWorker();
		threads.started.push(worker);
		return worker;
	},
}));

const LIMIT_MS = 15_000;
let directory: string;
let store: MemoryStore;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	threads.started.length = 0;
	directory = mkdtempSync(join(tmpdir(), "inventory-worker-"));
	store = new MemoryStore(join(directory, "db.sqlite"));
});

afterEach(() => {
	vi.useRealTimers();
	store.close();
	rmSync(directory, { recursive: true, force: true });
});

/** Starts a read, and returns its thread and what the read has come to so far. */
async function startRead(signal = new AbortController().signal) {
	const { readRecipientPolicyReview } = createProjectReaders();
	const outcome = { settled: false, value: undefined as unknown };
	void readRecipientPolicyReview(store, signal).then((review) => {
		outcome.settled = true;
		outcome.value = review?.value;
	});
	await vi.advanceTimersByTimeAsync(0);
	return { worker: threads.started[0] as FakeWorker, outcome };
}

const review = { items: [] };
const answer = () => ({
	kind: "recipientPolicyReview",
	value: review,
	readableSpaces: store.visibleScopeIds(),
});

it("lets a thread end by itself after its answer", async () => {
	const { worker, outcome } = await startRead();

	worker.emit("message", answer());
	await vi.advanceTimersByTimeAsync(100);
	expect(outcome.settled).toBe(false);
	worker.emit("exit", 0);
	await vi.advanceTimersByTimeAsync(0);

	expect(outcome).toEqual({ settled: true, value: review });
	expect(worker.terminate).not.toHaveBeenCalled();
});

it("stops a thread that has answered but doesn't end, and keeps the answer", async () => {
	const { worker, outcome } = await startRead();

	worker.emit("message", answer());
	await vi.advanceTimersByTimeAsync(LIMIT_MS);

	expect(worker.terminate).toHaveBeenCalledOnce();
	expect(outcome).toEqual({ settled: true, value: review });
});

it("stops a thread that doesn't answer in time", async () => {
	const { worker, outcome } = await startRead();

	await vi.advanceTimersByTimeAsync(LIMIT_MS);

	expect(worker.terminate).toHaveBeenCalledOnce();
	expect(outcome).toEqual({ settled: true, value: undefined });
});

it("stops a thread whose request was cancelled, also after its answer", async () => {
	const request = new AbortController();
	const { worker, outcome } = await startRead(request.signal);

	worker.emit("message", answer());
	request.abort();
	await vi.advanceTimersByTimeAsync(0);

	expect(worker.terminate).toHaveBeenCalledOnce();
	expect(outcome).toEqual({ settled: true, value: undefined });
});

it("has no answer from a thread that fails", async () => {
	const { worker, outcome } = await startRead();

	worker.emit("error", new Error("project_inventory_file_changed"));
	await vi.advanceTimersByTimeAsync(0);

	expect(outcome).toEqual({ settled: true, value: undefined });
});
