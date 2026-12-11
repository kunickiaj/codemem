import type { MemoryStore } from "@codemem/core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./application/sync-status.js", async (original) => ({
	...(await original<typeof import("./application/sync-status.js")>()),
	buildSyncStatusResponse: vi.fn(async () => ({ ok: true })),
}));

import { buildSyncStatusResponse } from "./application/sync-status.js";
import { createApp } from "./index.js";
import { VIEWER_NETWORK_ADMIN_ENV } from "./network-admin-guard.js";

const PORT = 49152;
const STATUS = "/api/sync/status?includeDiagnostics=1&includeJoinRequests=1";

/** Asks the status route for join requests and returns what the route asked the status builder for. */
async function statusInput(listener: { host: string; address: string }) {
	vi.mocked(buildSyncStatusResponse).mockClear();
	const app = createApp({
		storeFactory: () => ({}) as MemoryStore,
		viewerAuthority: { getListenerAddress: () => ({ ...listener, port: PORT }) },
	});
	const authority = `${listener.host === "0.0.0.0" ? "192.0.2.10" : listener.host}:${PORT}`;

	const response = await app.request(`http://${authority}${STATUS}`, {
		headers: { Host: authority },
	});

	expect(response.status).toBe(200);
	return vi.mocked(buildSyncStatusResponse).mock.calls[0]?.[0];
}

describe("join requests in the sync status, which are read with the admin secret", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("are left out on a network listener, and the status is still answered", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");

		const input = await statusInput({ host: "0.0.0.0", address: "0.0.0.0" });

		expect(input).toMatchObject({ showDiagnostics: true, includeJoinRequests: false });
	});

	it("are read on a network listener when the switch is on", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "1");

		const input = await statusInput({ host: "0.0.0.0", address: "0.0.0.0" });

		expect(input).toMatchObject({ includeJoinRequests: true });
	});

	it("are read on a listener on this machine", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");

		const input = await statusInput({ host: "127.0.0.1", address: "127.0.0.1" });

		expect(input).toMatchObject({ includeJoinRequests: true });
	});
});
