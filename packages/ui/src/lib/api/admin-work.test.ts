import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followWork, type WorkProgress } from "./admin-work";

const progress = (changes: Partial<WorkProgress> = {}): WorkProgress => ({
	...{ step: "removing", done: 7, total: 20, isWaiting: true, requests: 30 },
	...changes,
});

let asked: string[];
let answer: () => Response;

beforeEach(() => {
	vi.useFakeTimers();
	asked = [];
	answer = () => Response.json({ progress: progress() });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (path: string) => {
			asked.push(path);
			return answer();
		}),
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** Follows a request that ends only with its signal, and says how it ended. */
function follow(options: Parameters<typeof followWork>[1] = {}) {
	const ended = vi.fn();
	let id = "";
	void followWork(
		({ headers, signal }) => {
			id = headers["X-Codemem-Work-Id"] ?? "";
			return new Promise((_, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason)),
			);
		},
		options,
		45_000,
	).catch(ended);
	return { ended, id };
}

describe("a request that the page follows", () => {
	it("reports how far it is, and goes on while the server waits", async () => {
		const onProgress = vi.fn();
		const { ended, id } = follow({ onProgress });

		await vi.advanceTimersByTimeAsync(180_000);

		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(new Set(asked)).toEqual(new Set([`/api/sync/admin-work/${id}`]));
		expect(onProgress).toHaveBeenLastCalledWith(progress());
		expect(ended).not.toHaveBeenCalled();
	});

	it("goes on while the coordinator gets more requests", async () => {
		let requests = 0;
		answer = () => {
			requests += 1;
			return Response.json({ progress: progress({ isWaiting: false, requests }) });
		};
		const { ended } = follow();
		await vi.advanceTimersByTimeAsync(180_000);
		expect(ended).not.toHaveBeenCalled();
	});

	it.each([
		[
			"nothing more happens",
			() => Response.json({ progress: progress({ isWaiting: false }) }),
			92_000,
		],
		["the server doesn't know it", () => Response.json({ progress: null }), 45_000],
		["the server is older", () => new Response("", { status: 404 }), 45_000],
	])("ends when %s", async (_name, given, ms) => {
		answer = given;
		const { ended } = follow();
		await vi.advanceTimersByTimeAsync(ms - 1);
		expect(ended).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(ended).toHaveBeenCalledOnce();
	});

	it("ends with the dialog, and then asks no more", async () => {
		const dialog = new AbortController();
		const { ended } = follow({ signal: dialog.signal });
		await vi.advanceTimersByTimeAsync(2_000);
		dialog.abort();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(ended).toHaveBeenCalledOnce();
		expect(asked).toHaveLength(1);
	});
});
