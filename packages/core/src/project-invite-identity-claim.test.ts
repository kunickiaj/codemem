import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { insertOwnership, ownedRow } from "./coordinator-device-ownership-test-harness.js";
import {
	type RevocationFixture,
	revocationInput,
} from "./coordinator-device-revocation-test-harness.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { projectInvite } from "./coordinator-project-revocation-test-harness.js";
import { fingerprintPublicKey } from "./sync-identity.js";

// Invitations to specific Projects are paused. The tests here that use them cover how they work
// without the pause, which has its own tests.
vi.mock("./project-share-policy.js", async (original) => ({
	...(await original<typeof import("./project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

const IN_USE = "recipient_identity_in_use";
const OTHER_GROUP = "another-group";

describe.each(["SQLite", "D1"] as const)("%s Project invitation Identity", (backend) => {
	async function withFixture(run: (f: RevocationFixture) => Promise<void>) {
		const local = setupStore(backend);
		const f: RevocationFixture = {
			store: local.store,
			input: revocationInput(),
			exec: async (sql, ...values) => {
				local.db.prepare(sql).run(...values);
			},
			rows: async (table) => local.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
		};
		try {
			await run(f);
		} finally {
			await local.store.close();
			if (local.db.open) local.db.close();
		}
	}

	/** Enrolls a device that is not the joining one under `identityId`. */
	async function enrollOtherDevice(f: RevocationFixture, groupId: string, identityId: string) {
		await f.store.createGroup(groupId);
		await f.store.enrollDevice(groupId, {
			deviceId: "someone-elses-device",
			publicKey: UNRELATED_PUBLIC_KEY,
			fingerprint: fingerprintPublicKey(UNRELATED_PUBLIC_KEY),
			identityId,
		});
	}

	async function expectRefusedWithoutWrites(
		f: RevocationFixture,
		input: Awaited<ReturnType<typeof projectInvite>>["input"],
	) {
		const before = await Promise.all([f.rows("coordinator_invites"), f.rows("enrolled_devices")]);
		await expect(f.store.consumeProjectInvite(input)).rejects.toThrow(IN_USE);
		expect(await Promise.all([f.rows("coordinator_invites"), f.rows("enrolled_devices")])).toEqual(
			before,
		);
	}

	it("accepts an Identity no other device uses, and accepts the retry", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);

			const first = await f.store.consumeProjectInvite(input);
			const retry = await f.store.consumeProjectInvite(input);

			expect(first.invite.recipient_actor_id).toBe(input.recipientActorId);
			expect(retry.invite.recipient_actor_id).toBe(input.recipientActorId);
			expect(await f.store.getEnrollment(f.input.groupId, input.deviceId)).toMatchObject({
				identity_id: input.recipientActorId,
			});
		}));

	it("refuses the Identity of the device that sent the invitation", () =>
		withFixture(async (f) => {
			const { input, seed } = await projectInvite(f);

			await expectRefusedWithoutWrites(f, { ...input, recipientActorId: seed.identityId });
		}));

	it("refuses an Identity that another device uses in a different group", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);
			await enrollOtherDevice(f, OTHER_GROUP, input.recipientActorId);

			await expectRefusedWithoutWrites(f, input);
		}));

	it("refuses an Identity that another device uses while disabled", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);
			await enrollOtherDevice(f, OTHER_GROUP, input.recipientActorId);
			await f.store.setDeviceEnabled(OTHER_GROUP, "someone-elses-device", false);

			await expectRefusedWithoutWrites(f, input);
		}));

	it("refuses an Identity that the ownership record assigns to another device", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);
			await insertOwnership(
				{ store: f.store, exec: f.exec, query: async () => [] },
				{
					...ownedRow,
					device_id: "someone-elses-device",
					key_id: "c".repeat(64),
					identity_id: input.recipientActorId,
				},
			);

			await expectRefusedWithoutWrites(f, input);
		}));

	it("accepts an Identity this device already holds in another group under the same key", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);
			await enrollOtherDevice(f, OTHER_GROUP, input.recipientActorId);
			await f.store.enrollDevice(OTHER_GROUP, {
				deviceId: input.deviceId,
				publicKey: input.publicKey,
				fingerprint: input.fingerprint,
				identityId: input.recipientActorId,
			});

			const accepted = await f.store.consumeProjectInvite(input);

			expect(accepted.invite.bound_device_id).toBe(input.deviceId);
		}));

	/** Enrolls the joining device's ID under a key that is not the joining one. */
	function enrollJoiningDeviceIdUnderAnotherKey(
		f: RevocationFixture,
		groupId: string,
		input: Awaited<ReturnType<typeof projectInvite>>["input"],
	) {
		return f.exec(
			`INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, identity_id,
				display_name, enabled, created_at)
			 VALUES (?, ?, ?, ?, ?, NULL, 1, ?)`,
			groupId,
			input.deviceId,
			UNRELATED_PUBLIC_KEY,
			fingerprintPublicKey(UNRELATED_PUBLIC_KEY),
			input.recipientActorId,
			"2026-10-05T00:00:00.000Z",
		);
	}

	it("refuses a device ID that holds the Identity in another group under a different key", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);
			await f.store.createGroup(OTHER_GROUP);
			await enrollJoiningDeviceIdUnderAnotherKey(f, OTHER_GROUP, input);

			await expectRefusedWithoutWrites(f, input);
		}));

	it("keeps the key mismatch refusal for this device's enrollment in the invitation's group", () =>
		withFixture(async (f) => {
			const { input } = await projectInvite(f);
			await enrollJoiningDeviceIdUnderAnotherKey(f, f.input.groupId, input);

			await expect(f.store.consumeProjectInvite(input)).rejects.toThrow("invite_identity_conflict");
		}));
});

describe("POST /v1/join for a Project invitation", () => {
	it("answers 409 with the refusal and enrolls nothing when the Identity is in use", async () => {
		// Arrange
		const local = setupStore("SQLite");
		const close = vi.spyOn(local.store, "close").mockResolvedValue();
		const f: RevocationFixture = {
			store: local.store,
			input: revocationInput(),
			exec: async () => {},
			rows: async () => [],
		};
		try {
			const { input, seed } = await projectInvite(f);
			const app = createCoordinatorApp({
				storeFactory: () => local.store,
				runtime: { adminSecret: () => "disposable-test-credential", now: () => input.now },
				requestVerifier: async () => true,
			});

			// Act
			const response = await app.request("/v1/join", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					token: input.token,
					operation_id: input.operationId,
					device_id: input.deviceId,
					public_key: input.publicKey,
					fingerprint: input.fingerprint,
					recipient_actor_id: seed.identityId,
					recipient_display_name: input.recipientDisplayName,
					device_display_name: input.deviceDisplayName,
				}),
			});

			// Assert
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ error: IN_USE });
			expect(await local.store.getEnrollment(f.input.groupId, input.deviceId)).toBeNull();
		} finally {
			close.mockRestore();
			await local.store.close();
		}
	});
});
