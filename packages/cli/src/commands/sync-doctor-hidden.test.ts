import { afterEach, expect, it, vi } from "vitest";
import { printHiddenMemories, withheldSessionLines } from "./sync-doctor-hidden.js";

afterEach(() => vi.restoreAllMocks());

it("prints one line for each Space with the reason, and nothing without any", () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	printHiddenMemories({ hidden: [], unclear: [] });
	expect(log).not.toHaveBeenCalled();

	printHiddenMemories({
		hidden: [
			{ space_id: "space-a", memories: 3, reason: "device_removed" },
			{ space_id: "space-b", memories: 1, reason: "no_access" },
		],
		unclear: [{ space_id: "space-c", memories: 2 }],
	});
	expect(log.mock.calls.map(([line]) => line)).toEqual([
		"- Hidden memories: 3 in Space space-a, because the coordinator removed this device",
		"- Hidden memories: 1 in Space space-b, because this device has no confirmed access to the Space",
		"- Still shown: 2 in Space space-c. A coordinator refused this device, but it's unclear whether it manages this Space.",
	]);
});

it("says how many sessions wait for access to each Space, and why", () => {
	expect(
		withheldSessionLines([
			{ space_id: "space-a", sessions: 1, reason: "device_removed" },
			{ space_id: "space-b", sessions: 2, reason: "no_access" },
			{ space_id: null, sessions: 1, reason: "uses_unknown" },
		]),
	).toEqual([
		"1 session waits for access to Space space-a, because the coordinator removed this device",
		"2 sessions wait for access to Space space-b, because this device has no confirmed access to the Space",
		"1 session waits, because a memory used there isn't stored any more or wasn't recorded, so its Space can't be checked",
	]);
});
