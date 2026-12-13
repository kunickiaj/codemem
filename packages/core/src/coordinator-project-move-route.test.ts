import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

const BOUNDARY = `managed-project:${"a".repeat(64)}`;
const ADMIN = { "X-Codemem-Coordinator-Admin": "test-secret" };
const caller: CoordinatorEnrollment = {
	group_id: "g1",
	device_id: "device-a",
	public_key: "pk-a",
	fingerprint: "fp-a",
	identity_id: null,
	display_name: "Laptop",
	enabled: 1,
	created_at: "2026-11-29T00:00:00Z",
};
const signed = {
	"X-Opencode-Device": "device-a",
	"X-Opencode-Signature": "sig",
	"X-Opencode-Timestamp": "2026-11-29T00:00:00Z",
	"X-Opencode-Nonce": "nonce-a",
};

/** Only what a signed request uses. Anything else would throw. */
function app(verified = true) {
	const store = {
		close: vi.fn(async () => undefined),
		getEnrollment: vi.fn(async () => caller),
		getGroup: vi.fn(async () => ({ group_id: "g1", archived_at: null })),
		recordAuthorizedNonce: vi.fn(async () => "recorded" as const),
		cleanupNonces: vi.fn(async () => undefined),
	};
	const storeFactory = vi.fn(() => store as unknown as CoordinatorStore);
	const coordinator = createCoordinatorApp({
		storeFactory,
		runtime: { adminSecret: () => "test-secret", now: () => "2026-11-29T00:00:00Z" },
		requestVerifier: async () => verified,
	});
	return { store, storeFactory, coordinator };
}

// What devices from 0.50.0 to 0.50.7 can still send for the automatic Project moves.
const RETIRED_REQUESTS: [string, string, RequestInit][] = [
	[
		"an admin device's move request",
		"/v1/admin/groups/g1/project-moves",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", ...ADMIN },
			body: JSON.stringify({
				source_scope_id: "team:g1:default",
				boundary_scope_id: BOUNDARY,
				device_id: "device-admin",
				excluded_device_ids: [],
				team_removal_seq: 0,
			}),
		},
	],
	["a device's read of the group's move log", "/v1/project-moves?group_id=g1", { headers: signed }],
	[
		"a device's Project inventory report",
		"/v1/project-inventory",
		{ method: "PUT", headers: signed, body: JSON.stringify({ group_id: "g1", projects: [] }) },
	],
	[
		"an admin device's read of the Project inventory",
		"/v1/admin/groups/g1/project-inventory",
		{ headers: ADMIN },
	],
];

describe("retired Project move routes", () => {
	it.each(RETIRED_REQUESTS)("answers %s with 404 and opens no store", async (_name, path, init) => {
		const { storeFactory, coordinator } = app();
		const response = await coordinator.request(path, init);

		expect(response.status).toBe(404);
		expect(storeFactory).not.toHaveBeenCalled();
	});
});

describe("legacy source history read", () => {
	it("still serves the Space migration's signed read under the same path", async () => {
		const unsigned = app(false);
		const path = "/v1/project-moves?group_id=g1&source_scope_id=team%3Ag1%3Adefault";
		const refused = await unsigned.coordinator.request(path, { headers: signed });
		expect(refused.status).toBe(401);
		expect(refused.headers.get("Cache-Control")).toBe("no-store");
		const missing = await app().coordinator.request("/v1/project-moves?source_scope_id=s", {
			headers: signed,
		});
		expect(missing.status).toBe(400);
	});
});
