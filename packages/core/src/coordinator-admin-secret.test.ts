import { describe, expect, it, vi } from "vitest";

const timingSafeEqual = vi.hoisted(() => vi.fn());
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	timingSafeEqual.mockImplementation(actual.timingSafeEqual);
	return { ...actual, timingSafeEqual };
});

import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { adminSecretMatches } from "./coordinator-admin-secret.js";
import { createCoordinatorApp } from "./coordinator-api.js";

const SECRET = "disposable-test-credential";

describe("adminSecretMatches", () => {
	it.each([
		["the same secret", SECRET, true],
		["a secret of the same length", "disposable-test-credentiaL", false],
		["a prefix of the secret", SECRET.slice(0, -1), false],
		["a longer value that starts with the secret", `${SECRET}x`, false],
		["an empty value", "", false],
		["a non-ASCII value", "sécret-ünïcode", false],
	])("answers for %s", (_name, supplied, expected) => {
		expect(adminSecretMatches(supplied, SECRET)).toBe(expected);
	});
});

describe("coordinator admin routes", () => {
	async function listDevices(secret: string) {
		const store = new BetterSqliteCoordinatorStore(":memory:");
		const close = vi.spyOn(store, "close").mockResolvedValue();
		try {
			await store.createGroup("group-a");
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => SECRET, now: () => "2026-12-10T00:00:00.000Z" },
				requestVerifier: async () => true,
			});
			return await app.request("/v1/admin/devices?group_id=group-a", {
				headers: { "X-Codemem-Coordinator-Admin": secret },
			});
		} finally {
			close.mockRestore();
			await store.close();
		}
	}

	it("refuses a wrong secret after a constant-time comparison", async () => {
		timingSafeEqual.mockClear();

		const response = await listDevices("disposable-test-credentiaL");

		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ error: "invalid_admin_secret" });
		expect(timingSafeEqual).toHaveBeenCalledTimes(1);
	});

	it("accepts the configured secret", async () => {
		const response = await listDevices(SECRET);

		expect(response.status).toBe(200);
	});
});
