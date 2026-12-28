import { afterEach, describe, expect, it, vi } from "vitest";
import { addNewRecord, previewNewRecord } from "./new-project";
import type { ProjectRecordPreview } from "./project-records";

const PREVIEW = {
	review_digest: "digest",
	proposed: { approved_remotes: [] },
} as unknown as ProjectRecordPreview;

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("a new Project request that gets no answer", () => {
	it.each([
		["review", () => previewNewRecord("setup", []), "Couldn't review the Project. Try again."],
		[
			"save",
			() => addNewRecord("setup", PREVIEW),
			"Couldn't confirm whether the Project was added.",
		],
	])("ends the %s with its own message", async (_, call, message) => {
		vi.useFakeTimers();
		vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));

		const failed = expect(call()).rejects.toThrow(message);
		await vi.advanceTimersByTimeAsync(90_000);
		await failed;
	});
});
