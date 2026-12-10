import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const GROUP = "group-a";
const DEVICE = "device-a";
const ENROLLED = {
	deviceId: DEVICE,
	publicKey: CANONICAL_PUBLIC_KEY,
	fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
};
const OTHER_KEY = {
	deviceId: DEVICE,
	publicKey: UNRELATED_PUBLIC_KEY,
	fingerprint: fingerprintPublicKey(UNRELATED_PUBLIC_KEY),
};

type Policy = "auto_admit" | "approval_required";

/** A group with one enrolled device and a multi-use invitation of the older kind. */
async function withGroup(
	backend: "SQLite" | "D1",
	policy: Policy,
	run: (f: {
		store: ReturnType<typeof setupStore>["store"];
		invite: { invite_id: string; token: string };
	}) => Promise<void>,
) {
	const local = setupStore(backend);
	try {
		await local.store.createGroup(GROUP);
		await local.store.enrollDevice(GROUP, ENROLLED);
		const invite = await local.store.createInvite({
			groupId: GROUP,
			policy,
			expiresAt: "2099-01-01T00:00:00Z",
		});
		await run({ store: local.store, invite });
	} finally {
		await local.store.close();
		if (local.db.open) local.db.close();
	}
}

describe.each(["SQLite", "D1"] as const)(
	"%s older invitation and an enrolled device",
	(backend) => {
		it.each([
			["a new key", OTHER_KEY],
			["its own key", ENROLLED],
		])("leaves a disabled device off when it enrolls again under %s", (_name, joining) =>
			withGroup(backend, "auto_admit", async ({ store, invite }) => {
				await store.setDeviceEnabled(GROUP, DEVICE, false);

				const enrolling = store.enrollDevice(GROUP, joining, { inviteId: invite.invite_id });

				await expect(enrolling).rejects.toThrow("device_disabled");
				expect(await store.getEnrollment(GROUP, DEVICE, true)).toMatchObject({
					enabled: 0,
					public_key: ENROLLED.publicKey,
				});
			}),
		);

		it("does not replace the key of a device that is on", () =>
			withGroup(backend, "auto_admit", async ({ store, invite }) => {
				const enrolling = store.enrollDevice(GROUP, OTHER_KEY, { inviteId: invite.invite_id });

				await expect(enrolling).rejects.toThrow("invite_identity_conflict");
				expect(await store.getEnrollment(GROUP, DEVICE)).toMatchObject({
					public_key: ENROLLED.publicKey,
				});
			}));

		it("still enrolls a device that is not enrolled yet", () =>
			withGroup(backend, "auto_admit", async ({ store, invite }) => {
				await store.enrollDevice(
					GROUP,
					{ ...OTHER_KEY, deviceId: "device-new" },
					{ inviteId: invite.invite_id },
				);

				expect(await store.getEnrollment(GROUP, "device-new")).toMatchObject({ enabled: 1 });
			}));

		it("lets an admin enrollment turn a disabled device back on", () =>
			withGroup(backend, "auto_admit", async ({ store }) => {
				await store.setDeviceEnabled(GROUP, DEVICE, false);

				await store.enrollDevice(GROUP, ENROLLED);

				expect(await store.getEnrollment(GROUP, DEVICE)).toMatchObject({ enabled: 1 });
			}));
	},
);

describe.each(["auto_admit", "approval_required"] as const)(
	"POST /v1/join with an older %s invitation",
	(policy) => {
		it("answers 403 for a disabled device and leaves it off", () =>
			withGroup("SQLite", policy, async ({ store, invite }) => {
				// Arrange
				await store.setDeviceEnabled(GROUP, DEVICE, false);
				const close = vi.spyOn(store, "close").mockResolvedValue();
				const app = createCoordinatorApp({
					storeFactory: () => store,
					runtime: {
						adminSecret: () => "disposable-test-credential",
						now: () => "2026-12-10T00:00:00.000Z",
					},
					requestVerifier: async () => true,
				});

				// Act
				const response = await app.request("/v1/join", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						token: invite.token,
						device_id: DEVICE,
						public_key: OTHER_KEY.publicKey,
						fingerprint: OTHER_KEY.fingerprint,
					}),
				});
				close.mockRestore();

				// Assert
				expect(response.status).toBe(403);
				expect(await response.json()).toEqual({ error: "device_disabled" });
				expect(await store.getEnrollment(GROUP, DEVICE, true)).toMatchObject({
					enabled: 0,
					public_key: ENROLLED.publicKey,
				});
				expect(await store.listJoinRequests(GROUP)).toEqual([]);
			}));
	},
);
