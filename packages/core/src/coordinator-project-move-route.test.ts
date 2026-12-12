import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { ProjectMove } from "./coordinator-project-moves.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

const BOUNDARY = `managed-project:${"a".repeat(64)}`;
const ADMIN = { "X-Codemem-Coordinator-Admin": "test-secret" };
const move = { version: 1, boundary_scope_id: BOUNDARY } as ProjectMove;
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

/** Only what a signed request and these routes use. Anything else would throw. */
function app(moves: ProjectMove[] | null = [move], verified = true) {
	const store = {
		close: vi.fn(async () => undefined),
		getEnrollment: vi.fn(async () => caller),
		getGroup: vi.fn(async () => ({ group_id: "g1", archived_at: null })),
		recordAuthorizedNonce: vi.fn(async () => "recorded" as const),
		cleanupNonces: vi.fn(async () => undefined),
		listProjectMoves: vi.fn(async () => moves),
		putProjectInventory: vi.fn(async () => "stored"),
		listProjectInventory: vi.fn(async () => []),
	};
	const coordinator = createCoordinatorApp({
		storeFactory: () => store as unknown as CoordinatorStore,
		runtime: { adminSecret: () => "test-secret", now: () => "2026-11-29T00:00:00Z" },
		requestVerifier: async () => verified,
	});
	const post = (body: unknown, headers: Record<string, string> = ADMIN) =>
		coordinator.request("/v1/admin/groups/g1/project-moves", {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	const list = (query = "?group_id=g1") =>
		coordinator.request(`/v1/project-moves${query}`, { headers: signed });
	return { store, post, list, coordinator };
}

describe("Project move admin route", () => {
	it("is gone: a released admin device's move request gets 404 and reads nothing", async () => {
		const { store, post } = app();
		const response = await post({
			source_scope_id: "team:g1:default",
			boundary_scope_id: BOUNDARY,
			device_id: "device-admin",
			excluded_device_ids: [],
			team_removal_seq: 0,
		});

		expect(response.status).toBe(404);
		expect(store.getEnrollment).not.toHaveBeenCalled();
		expect(store.listProjectMoves).not.toHaveBeenCalled();
	});
});

it("verifies inventory writes and keeps reads admin-only", async () => {
	const { store, coordinator } = app();
	const report = JSON.stringify({ group_id: "g1", projects: [] });
	const send = (body: string, headers: Record<string, string>) =>
		coordinator.request("/v1/project-inventory", { method: "PUT", body, headers });
	expect((await send(report, {})).status).toBe(401);
	expect((await send(" ".repeat(64 * 1024 + 1), signed)).status).toBe(413);
	expect(store.putProjectInventory).not.toHaveBeenCalled();
	expect((await send(report, signed)).status).toBe(200);
	expect(store.putProjectInventory).toHaveBeenCalledWith({
		groupId: "g1",
		deviceId: caller.device_id,
		publicKey: caller.public_key,
		enrollmentCreatedAt: caller.created_at,
		projects: [],
	});
	const path = "/v1/admin/groups/g1/project-inventory";
	expect((await coordinator.request(path, { headers: signed })).status).toBe(401);
	expect(store.listProjectInventory).not.toHaveBeenCalled();
	expect((await coordinator.request(path, { headers: ADMIN })).status).toBe(200);
});

describe("Project move device read", () => {
	it("answers a signed device of the group with every move", async () => {
		const { store, list } = app();
		const response = await list();

		expect([response.status, await response.json()]).toEqual([200, { moves: [move] }]);
		expect(store.listProjectMoves).toHaveBeenCalledWith("g1");
	});

	it("refuses an unsigned request and a missing group, and reads nothing", async () => {
		const unsigned = app([move], false);
		expect((await unsigned.list()).status).toBe(401);
		expect(unsigned.store.listProjectMoves).not.toHaveBeenCalled();
		const missing = app();
		expect((await missing.list("")).status).toBe(400);
	});

	it("answers 503 without move storage", async () => {
		const response = await app(null).list();
		expect([response.status, await response.json()]).toEqual([
			503,
			{ error: "project_moves_unavailable" },
		]);
	});
});
