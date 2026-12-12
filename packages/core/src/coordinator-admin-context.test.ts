import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CoordinatorAdminRefusedError,
	coordinatorAdminRefusedHere,
	runWithoutCoordinatorAdmin,
} from "./coordinator-admin-context.js";
import { requestJson } from "./sync-http-client.js";

const URL = "https://coordinator.example.test/v1/admin/devices";
const ADMIN = { headers: { "X-Codemem-Coordinator-Admin": "fixture-admin-secret" } };

describe("work that must not use the coordinator admin secret", () => {
	const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
	beforeEach(() => {
		fetchMock.mockClear();
		vi.stubGlobal("fetch", fetchMock);
	});
	afterEach(() => vi.unstubAllGlobals());

	it("sends an admin request outside it", async () => {
		await expect(requestJson("GET", URL, ADMIN)).resolves.toEqual([200, {}]);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("refuses an admin request inside it, before anything is sent", async () => {
		await expect(
			runWithoutCoordinatorAdmin(() => requestJson("GET", URL, ADMIN)),
		).rejects.toBeInstanceOf(CoordinatorAdminRefusedError);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses whatever the case of the header name", async () => {
		const lower = { headers: { "x-codemem-coordinator-admin": "fixture-admin-secret" } };

		await expect(
			runWithoutCoordinatorAdmin(() => requestJson("POST", URL, { ...lower, body: {} })),
		).rejects.toThrow("coordinator_admin_refused");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("still refuses after an await and in work started for later", async () => {
		const later = await runWithoutCoordinatorAdmin(async () => {
			await new Promise((resolve) => setTimeout(resolve, 1));
			const deferred = new Promise((resolve) => setTimeout(resolve, 1)).then(() =>
				requestJson("GET", URL, ADMIN),
			);
			await expect(requestJson("GET", URL, ADMIN)).rejects.toBeInstanceOf(
				CoordinatorAdminRefusedError,
			);
			return deferred;
		}).catch((error: unknown) => error);

		expect(later).toBeInstanceOf(CoordinatorAdminRefusedError);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("sends a request that carries no admin secret inside it", async () => {
		await runWithoutCoordinatorAdmin(() =>
			requestJson("GET", "https://coordinator.example.test/v1/presence"),
		);

		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("applies to that work only", async () => {
		expect(coordinatorAdminRefusedHere()).toBe(false);
		const inside = runWithoutCoordinatorAdmin(() => coordinatorAdminRefusedHere());

		expect(inside).toBe(true);
		expect(coordinatorAdminRefusedHere()).toBe(false);
		await expect(requestJson("GET", URL, ADMIN)).resolves.toEqual([200, {}]);
	});
});
