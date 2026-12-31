/* codemem-qv7pf: a failed relay pass must report without waiting for a locked store. */
import { afterEach, expect, it, vi } from "vitest";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import * as activity from "../../core/src/sync-transfer-activity.js";
import { bytes, SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

it.each(["answers the pull with an error", "stops answering the pull"])(
	"records a failed receive without waiting when the peer %s",
	async (how) => {
		const f = await passFixture();
		cleanups.push(f.cleanup);
		await syncScopedChannelOnce({ ...f.options, servedScopeIds: [SCOPE] });
		const waits: unknown[] = [];
		const record = activity.recordSyncTransferObservation;
		vi.spyOn(activity, "recordSyncTransferObservation").mockImplementation((db, ...args) => {
			if (args[2]?.errorCode) waits.push(db.pragma("busy_timeout", { simple: true }));
			record(db, ...args);
		});
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname !== "/v1/ops") return response;
			if (how === "stops answering the pull") throw new Error("connection dropped");
			return { status: 500, bodyBytes: bytes({ error: "controlled_failure" }) };
		};

		const result = await syncScopedChannelOnce({ ...f.options, servedScopeIds: [SCOPE] });

		expect(result.ok).toBe(false);
		expect(waits.length).toBeGreaterThan(0);
		expect(new Set(waits)).toEqual(new Set([0]));
	},
);
