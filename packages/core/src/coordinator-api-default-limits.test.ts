import { expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

// The end-to-end tests raise these limits, so nothing else notices a change of them.
it.each([
	["GET", "/v1/admin/devices?group_id=g1", 120],
	["POST", "/v1/admin/devices/remove", 30],
])("takes %s %s %i times a minute from all admins together", async (method, path, limit) => {
	const store = { listEnrolledDevices: vi.fn(async () => []), close: vi.fn() };
	const app = createCoordinatorApp({
		storeFactory: () => store as unknown as CoordinatorStore,
		runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
		requestVerifier: async () => true,
	});
	const ask = async () => {
		const headers = { "X-Codemem-Coordinator-Admin": "test-secret" };
		return (await app.request(path, { method, headers })).status;
	};
	for (let sent = 0; sent < limit; sent++) expect(await ask()).not.toBe(429);
	expect(await ask()).toBe(429);
});
