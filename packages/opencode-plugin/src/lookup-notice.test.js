import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withLookupNotice } from "../.opencode/lib/lookup-notice.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function delayed(ms, outcome = () => "pack") {
	return () => new Promise((resolve) => setTimeout(resolve, ms)).then(outcome);
}

it("says nothing about a lookup that finishes within a second", async () => {
	const notify = vi.fn();
	const lookup = withLookupNotice(notify, "s", delayed(900));
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(lookup).resolves.toBe("pack");
	expect(notify).not.toHaveBeenCalled();
});

it("reports the start and end of a slow lookup", async () => {
	const notify = vi.fn();
	const lookup = withLookupNotice(notify, "s", delayed(3_000));
	await vi.advanceTimersByTimeAsync(1_000);
	expect(notify.mock.calls).toEqual([[{ sessionId: "s", active: true }]]);
	await vi.advanceTimersByTimeAsync(2_000);
	await lookup;
	expect(notify).toHaveBeenLastCalledWith({ sessionId: "s", active: false });
});

it("reports the end when a slow lookup fails", async () => {
	const notify = vi.fn();
	const lookup = withLookupNotice(
		notify,
		"s",
		delayed(3_000, () => Promise.reject(new Error("no viewer"))),
	);
	const failed = expect(lookup).rejects.toThrow("no viewer");
	await vi.advanceTimersByTimeAsync(3_000);
	await failed;
	expect(notify).toHaveBeenLastCalledWith({ sessionId: "s", active: false });
});

it("returns the result when the notice cannot be sent", async () => {
	const notify = () => {
		throw new Error("no client");
	};
	const lookup = withLookupNotice(notify, "s", delayed(3_000));
	await vi.advanceTimersByTimeAsync(3_000);
	await expect(lookup).resolves.toBe("pack");
});
