import { afterEach, describe, expect, it, vi } from "vitest";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import { channelStore, signedRequest } from "./sync-channel-dispatch-test-fixtures.js";

/* The requests of the single exchange exist only in core until sync switches to it. */

vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe.each(["relay", "noise-direct"] as const)("a %s channel", (mode) => {
	it("serves no request of the single exchange", async () => {
		const f = await channelStore();
		cleanups.push(f.cleanup);
		const dispatch = createSyncChannelDispatcher({ storeFactory: f.storeFactory, mode });

		for (const kind of ["authorize", "read", "notices", "write"]) {
			const request = signedRequest(f, {
				method: "POST",
				target: `/v3/exchange/${kind}`,
				bodyBytes: Buffer.from("{}"),
			});
			const response = await dispatch({ ...request, peerDeviceId: f.peerDeviceId });
			expect(response.status, kind).toBe(404);
		}
	});
});
