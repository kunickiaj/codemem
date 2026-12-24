/* Invitations to specific Projects are paused. These tests cover how the routes create and accept
 * them without the pause. coordinator-project-share-pause.test.ts covers the pause. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { type Backend, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { exactShareAcceptance, exactSharePlan } from "./exact-share-test-fixtures.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

vi.mock("./project-share-policy.js", async (original) => ({
	...(await original<typeof import("./project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

const plan = exactSharePlan();
const { projects, ...acceptance } = exactShareAcceptance(plan);
const GROUP = plan.coordinatorGroupId;
const OWNER_DEVICE = {
	group_id: GROUP,
	device_id: "owner-device",
	public_key: UNRELATED_PUBLIC_KEY,
	fingerprint: fingerprintPublicKey(UNRELATED_PUBLIC_KEY),
	display_name: "Owner laptop",
};
const INVITE_REQUEST = {
	group_id: GROUP,
	policy: "auto_admit",
	expires_at: "2099-01-01T00:00:00.000Z",
	coordinator_url: "https://coord.example.test",
	operation_id: plan.operationId,
	reviewed_project_set_digest: plan.reviewedProjectSetDigest,
	inviter_actor_id: plan.inviterActorId,
	inviter_display_name: "Owner",
	inviter_device_id: OWNER_DEVICE.device_id,
	pending_person_id: plan.personId,
	project_summaries: [{ display_name: "api", existing_memory_count: 1 }],
	project_intent: projects,
};
const joinRequest = (token: string) => ({
	token,
	operation_id: plan.operationId,
	device_id: acceptance.recipientDeviceId,
	public_key: acceptance.recipientPublicKey,
	fingerprint: acceptance.recipientFingerprint,
	recipient_actor_id: plan.personId,
	recipient_display_name: "Mate",
	device_display_name: "Mate laptop",
});

describe.each<Backend>(["SQLite", "D1"])("Project invitations on a %s coordinator", (backend) => {
	let coordinator: ReturnType<typeof setupStore>;

	beforeEach(async () => {
		coordinator = setupStore(backend);
		await coordinator.store.createGroup(GROUP, "Team");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await coordinator.store.close();
		if (coordinator.db.open) coordinator.db.close();
	});

	const rows = () =>
		["coordinator_invites", "coordinator_bootstrap_grants", "enrolled_devices"].map((table) =>
			coordinator.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
		);

	/** Each request closes its store, so the test's own store stays open behind it. */
	async function post(path: string, body: Record<string, unknown>) {
		vi.spyOn(coordinator.store, "close").mockResolvedValue(undefined);
		const response = await createCoordinatorApp({
			storeFactory: () => coordinator.store,
			runtime: { adminSecret: () => "admin", now: () => "2026-12-24T00:00:00.000Z" },
			requestVerifier: async () => false,
		}).request(path, {
			method: "POST",
			headers: { "X-Codemem-Coordinator-Admin": "admin", "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	}

	async function createdToken() {
		const { status, body } = await post("/v1/admin/invites", INVITE_REQUEST);
		expect(status, JSON.stringify(body)).toBe(200);
		return (body.payload as { token: string }).token;
	}

	it("creates one invitation for each share and refuses a different reviewed set", async () => {
		const token = await createdToken();

		const repeated = await createdToken();
		const before = rows();
		const conflicting = await post("/v1/admin/invites", {
			...INVITE_REQUEST,
			reviewed_project_set_digest: "c".repeat(64),
		});

		expect(repeated).toBe(token);
		expect(conflicting).toEqual({
			status: 409,
			body: { error: "invite_operation_intent_conflict" },
		});
		expect(rows()).toEqual(before);
	});

	it.each([
		[
			"names its own Projects",
			{ projects: [{ canonical_identity: "attacker-controlled" }] },
			"unexpected_project_invite_fields",
		],
		["has another key's fingerprint", OWNER_DEVICE.fingerprint, "fingerprint_mismatch"],
	])("refuses an acceptance that %s", async (_how, change, error) => {
		const request = joinRequest(await createdToken());
		const before = rows();

		const refused = await post("/v1/join", {
			...request,
			...(typeof change === "string" ? { fingerprint: change } : change),
		});

		expect(refused).toEqual({ status: 400, body: { error } });
		expect(rows()).toEqual(before);
	});

	it("waits for the owner's device, then grants access once to the device that accepted", async () => {
		const request = joinRequest(await createdToken());

		const waiting = await post("/v1/join", request);
		const enrolled = await post("/v1/admin/devices", OWNER_DEVICE);
		const granted = await post("/v1/join", request);
		const before = rows();
		const repeated = await post("/v1/join", request);
		const otherDevice = await post("/v1/join", { ...request, device_id: "mate-second-device" });

		expect(waiting).toMatchObject({
			status: 200,
			body: {
				status: "pending_setup",
				operation_id: plan.operationId,
				trust_state: "pending_inviter_device",
				bootstrap_grant_id: null,
			},
		});
		expect(enrolled.status).toBe(200);
		expect(granted).toMatchObject({
			status: 200,
			body: {
				status: "pending_setup",
				trust_state: "bootstrap_grant_created",
				bootstrap_grant_id: expect.any(String),
				inviter_device: {
					device_id: OWNER_DEVICE.device_id,
					public_key: OWNER_DEVICE.public_key,
					fingerprint: OWNER_DEVICE.fingerprint,
				},
			},
		});
		expect(repeated).toEqual(granted);
		expect(otherDevice).toEqual({ status: 409, body: { error: "invite_already_bound" } });
		expect(rows()).toEqual(before);
		expect(await coordinator.store.listBootstrapGrants(GROUP)).toHaveLength(1);
	});
});
