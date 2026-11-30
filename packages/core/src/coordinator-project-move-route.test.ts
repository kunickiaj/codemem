import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { CommitProjectMoveResult, ProjectMove } from "./coordinator-project-moves.js";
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
function app(
	result: CommitProjectMoveResult,
	moves: ProjectMove[] | null = [move],
	verified = true,
) {
	const store = {
		close: vi.fn(async () => undefined),
		getEnrollment: vi.fn(async () => caller),
		getGroup: vi.fn(async () => ({ group_id: "g1", archived_at: null })),
		recordAuthorizedNonce: vi.fn(async () => "recorded" as const),
		cleanupNonces: vi.fn(async () => undefined),
		commitProjectMove: vi.fn(async () => result),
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

const body = {
	source_scope_id: "team:g1:default",
	boundary_scope_id: BOUNDARY,
	device_id: "device-admin",
	excluded_device_ids: ["device-removed"],
	team_removal_seq: 4,
};

describe("Project move admin route", () => {
	it("refuses a request without the admin secret and moves nothing", async () => {
		const { store, post } = app({ kind: "moved", move, repeated: false });
		expect((await post(body, {})).status).toBe(401);
		expect(store.commitProjectMove).not.toHaveBeenCalled();
	});

	it("passes the group from the path and the body's fields to the store", async () => {
		const { store, post } = app({ kind: "moved", move, repeated: false });
		const response = await post(body);

		expect([response.status, await response.json()]).toEqual([200, { move, repeated: false }]);
		expect(store.commitProjectMove).toHaveBeenCalledWith({
			groupId: "g1",
			sourceScopeId: "team:g1:default",
			boundaryScopeId: BOUNDARY,
			deviceId: "device-admin",
			excludedDeviceIds: ["device-removed"],
			teamRemovalSeq: 4,
		});
	});

	it.each([
		[{ ...body, source_scope_id: "" }, "source_scope_id_required"],
		[{ ...body, boundary_scope_id: 7 }, "boundary_scope_id_required"],
		[{ ...body, device_id: undefined }, "device_id_required"],
		[{ ...body, excluded_device_ids: undefined }, "excluded_device_ids_invalid"],
		[{ ...body, team_removal_seq: undefined }, "team_removal_seq_required"],
		[{ ...body, team_removal_seq: -1 }, "team_removal_seq_required"],
		[{ ...body, team_removal_seq: 1.5 }, "team_removal_seq_required"],
		[{ ...body, excluded_device_ids: ["ok", ""] }, "excluded_device_ids_invalid"],
		[{ ...body, excluded_device_ids: [7] }, "excluded_device_ids_invalid"],
		[
			{ ...body, excluded_device_ids: Array.from({ length: 1001 }, (_, i) => `d${i}`) },
			"excluded_device_ids_invalid",
		],
	])("answers 400 for a malformed body", async (bad, error) => {
		const { store, post } = app({ kind: "moved", move, repeated: false });
		const response = await post(bad);

		expect([response.status, await response.json()]).toEqual([400, { error }]);
		expect(store.commitProjectMove).not.toHaveBeenCalled();
	});

	it("answers 409 with the refusal and the devices it names", async () => {
		const { post } = app({ kind: "refused", reason: "devices_not_updated", deviceIds: ["d1"] });
		const response = await post(body);

		expect([response.status, await response.json()]).toEqual([
			409,
			{ error: "project_move_refused", reason: "devices_not_updated", device_ids: ["d1"] },
		]);
	});

	it("answers 503 when the coordinator has no move storage", async () => {
		const response = await app({ kind: "unavailable" }).post(body);
		expect([response.status, await response.json()]).toEqual([
			503,
			{ error: "project_moves_unavailable" },
		]);
	});
});

it("verifies inventory writes and keeps reads admin-only", async () => {
	const { store, coordinator } = app({ kind: "unavailable" });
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
		const { store, list } = app({ kind: "unavailable" });
		const response = await list();

		expect([response.status, await response.json()]).toEqual([200, { moves: [move] }]);
		expect(store.listProjectMoves).toHaveBeenCalledWith("g1");
	});

	it("refuses an unsigned request and a missing group, and reads nothing", async () => {
		const unsigned = app({ kind: "unavailable" }, [move], false);
		expect((await unsigned.list()).status).toBe(401);
		expect(unsigned.store.listProjectMoves).not.toHaveBeenCalled();
		const missing = app({ kind: "unavailable" });
		expect((await missing.list("")).status).toBe(400);
	});

	it("answers 503 without move storage", async () => {
		const response = await app({ kind: "unavailable" }, null).list();
		expect([response.status, await response.json()]).toEqual([
			503,
			{ error: "project_moves_unavailable" },
		]);
	});
});
