/* The coordinator refuses exact Project shares itself, because a device on an earlier version still
 * asks for them. Both stores back the same routes: SQLite locally and D1 in the Worker. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { type Backend, type Store, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { exactShareAcceptance, exactSharePlan } from "./exact-share-test-fixtures.js";
import { PROJECT_SHARES_PAUSED_REFUSAL } from "./project-share-policy.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const plan = exactSharePlan();
const { projects, ...acceptance } = exactShareAcceptance(plan);
const NOW = "2026-12-24T00:00:00.000Z";
const TABLES = [
	"coordinator_invites",
	"coordinator_bootstrap_grants",
	"coordinator_join_requests",
	"enrolled_devices",
];

const createRequest = {
	group_id: plan.coordinatorGroupId,
	policy: "auto_admit",
	expires_at: "2099-01-01T00:00:00.000Z",
	coordinator_url: "https://coord.example.test",
};
const projectInviteRequest = {
	...createRequest,
	operation_id: plan.operationId,
	reviewed_project_set_digest: plan.reviewedProjectSetDigest,
	inviter_actor_id: plan.inviterActorId,
	inviter_display_name: "Owner",
	inviter_device_id: "owner-device",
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
	display_name: "Mate laptop",
	recipient_actor_id: plan.personId,
	recipient_display_name: "Mate",
	device_display_name: "Mate laptop",
});

describe.each<Backend>(["SQLite", "D1"])("exact shares on a %s coordinator", (backend) => {
	let coordinator: ReturnType<typeof setupStore>;
	let store: Store;
	const verify = vi.fn(async () => true);

	beforeEach(async () => {
		coordinator = setupStore(backend);
		store = coordinator.store;
		await store.createGroup(plan.coordinatorGroupId, "Team");
		verify.mockClear();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await store.close();
		if (coordinator.db.open) coordinator.db.close();
	});

	const rows = () =>
		TABLES.map((table) => coordinator.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

	/** Each request closes its store, so the test's own store stays open behind it. */
	function request(path: string, body?: Record<string, unknown>) {
		vi.spyOn(store, "close").mockResolvedValue(undefined);
		return createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "admin", now: () => NOW },
			requestVerifier: verify,
		}).request(path, {
			method: body ? "POST" : "GET",
			headers: {
				"X-Codemem-Coordinator-Admin": "admin",
				"Content-Type": "application/json",
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
	}

	async function expectRefused(send: () => Response | Promise<Response>) {
		const before = rows();
		const response = await send();
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual(PROJECT_SHARES_PAUSED_REFUSAL);
		expect(rows()).toEqual(before);
	}

	/** An invitation that an earlier version created. */
	const storedInvite = () =>
		store.createInvite({
			groupId: plan.coordinatorGroupId,
			policy: "auto_admit",
			expiresAt: createRequest.expires_at,
			operationId: plan.operationId,
			reviewedProjectSetDigest: plan.reviewedProjectSetDigest,
			inviterActorId: plan.inviterActorId,
			inviterDeviceId: "owner-device",
			inviterDisplayName: "Owner",
			pendingPersonId: plan.personId,
			projectSummaries: projects,
			projectIntent: projects,
		});

	it.each([
		["by its share", projectInviteRequest],
		["by its kind", { ...createRequest, invite_kind: "project_share" }],
	])("creates no invitation asked for %s", async (_how, body) => {
		await expectRefused(() => request("/v1/admin/invites", body));
	});

	it("renews no invitation that an earlier version created", async () => {
		await storedInvite();
		coordinator.db
			.prepare("UPDATE coordinator_invites SET expires_at = '2026-01-01T00:00:00.000Z'")
			.run();

		await expectRefused(() => request("/v1/admin/invites", projectInviteRequest));
	});

	it("accepts no invitation that an earlier version created", async () => {
		const { token } = await storedInvite();

		await expectRefused(() => request("/v1/invites/inspect", { token }));
		await expectRefused(() => request("/v1/join", joinRequest(token)));
		expect(verify).not.toHaveBeenCalled();
	});

	it("repeats no earlier acceptance to the recipient or the owner", async () => {
		await store.enrollDevice(plan.coordinatorGroupId, {
			deviceId: "owner-device",
			publicKey: UNRELATED_PUBLIC_KEY,
			fingerprint: fingerprintPublicKey(UNRELATED_PUBLIC_KEY),
			displayName: "Owner laptop",
			identityId: plan.inviterActorId,
		});
		const { token } = await storedInvite();
		await store.consumeProjectInvite({
			token,
			operationId: plan.operationId,
			deviceId: acceptance.recipientDeviceId,
			publicKey: acceptance.recipientPublicKey,
			fingerprint: acceptance.recipientFingerprint,
			recipientActorId: plan.personId,
			recipientDisplayName: "Mate",
			deviceDisplayName: "Mate laptop",
			now: NOW,
		});

		await expectRefused(() => request("/v1/join", joinRequest(token)));
		await expectRefused(() =>
			request(`/v1/admin/project-invites/${plan.operationId}?group_id=${plan.coordinatorGroupId}`),
		);
	});

	it("gives the owner no link to an open invitation", async () => {
		await storedInvite();

		await expectRefused(() =>
			request(`/v1/admin/project-invites/${plan.operationId}?group_id=${plan.coordinatorGroupId}`),
		);
	});

	it("still creates and accepts an invitation that shares no Projects", async () => {
		const created = await request("/v1/admin/invites", createRequest);
		const { payload } = (await created.json()) as { payload: { token: string } };

		const joined = await request("/v1/join", {
			token: payload.token,
			device_id: acceptance.recipientDeviceId,
			public_key: acceptance.recipientPublicKey,
			fingerprint: acceptance.recipientFingerprint,
		});

		expect([created.status, joined.status]).toEqual([200, 200]);
		expect(await store.listEnrolledDevices(plan.coordinatorGroupId)).toHaveLength(1);
	});
});
