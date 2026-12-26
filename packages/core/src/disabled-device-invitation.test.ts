import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { opaqueKey } from "./coordinator-device-removal-test-harness.js";
import { revocationInput } from "./coordinator-device-revocation-test-harness.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { projectGuardedD1, projectInvite } from "./coordinator-project-revocation-test-harness.js";
import {
	recipientGuardedD1,
	recipientInvite,
} from "./coordinator-recipient-revocation-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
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

		it.each(["an invitation", "an admin enrollment"])(
			"%s refuses a disabled key under a new device ID until an admin turns it on",
			(by) =>
				withGroup(backend, "auto_admit", async ({ store, invite }) => {
					const publicKey = `${CANONICAL_PUBLIC_KEY} other-comment`;
					const invitation = by === "an invitation" ? { inviteId: invite.invite_id } : undefined;
					const joining = {
						deviceId: "device-new",
						publicKey,
						fingerprint: fingerprintPublicKey(publicKey),
					};
					await store.setDeviceEnabled(GROUP, DEVICE, false);

					for (const device of [joining, ENROLLED])
						await expect(store.enrollDevice(GROUP, device, invitation)).rejects.toThrow(
							"device_disabled",
						);
					expect(await store.listEnrolledDevices(GROUP, true)).toMatchObject([
						{ device_id: DEVICE, enabled: 0 },
					]);

					expect(await store.setDeviceEnabled(GROUP, DEVICE, true)).toBe(true);
					await store.enrollDevice(GROUP, joining, invitation);
					expect(await store.getEnrollment(GROUP, "device-new")).toMatchObject({ enabled: 1 });
				}),
		);

		// Such a key has no key ID, so only its text can match.
		it("refuses a disabled key that isn't Ed25519 under a new device ID", () =>
			withGroup(backend, "auto_admit", async ({ store }) => {
				const { publicKey, fingerprint } = opaqueKey("shared");
				await store.enrollDevice(GROUP, { deviceId: "opaque", publicKey, fingerprint });
				await store.setDeviceEnabled(GROUP, "opaque", false);

				const enrolling = store.enrollDevice(GROUP, {
					deviceId: "device-new",
					publicKey,
					fingerprint,
				});

				await expect(enrolling).rejects.toThrow("device_disabled");
				expect(await store.getEnrollment(GROUP, "device-new", true)).toBeNull();
			}));

		it.each([
			["its own device ID", ENROLLED],
			["a new device ID", { ...ENROLLED, deviceId: "device-new" }],
		])("creates no join request for a disabled key under %s", (_name, joining) =>
			withGroup(backend, "approval_required", async ({ store, invite }) => {
				const request = {
					...joining,
					groupId: GROUP,
					inviteId: invite.invite_id,
					token: invite.token,
				};
				await store.setDeviceEnabled(GROUP, DEVICE, false);

				await expect(store.createJoinRequest(request)).rejects.toThrow("device_disabled");
				expect(await store.listJoinRequests(GROUP)).toEqual([]);

				await store.setDeviceEnabled(GROUP, DEVICE, true);
				expect(await store.createJoinRequest(request)).toMatchObject({ status: "pending" });
			}),
		);

		it("does not apply to another group", () =>
			withGroup(backend, "auto_admit", async ({ store }) => {
				await store.setDeviceEnabled(GROUP, DEVICE, false);
				await store.createGroup("group-b");

				await store.enrollDevice("group-b", ENROLLED);

				expect(await store.getEnrollment("group-b", DEVICE)).toMatchObject({ enabled: 1 });
			}));
	},
);

// D1 reads the reason after the insert, so an admin can act in between.
it("D1 names the disabled device when an admin turns it on before the answer", async () => {
	const local = setupStore("D1");
	try {
		await local.store.createGroup(GROUP);
		await local.store.enrollDevice(GROUP, ENROLLED);
		const invite = await local.store.createInvite({
			groupId: GROUP,
			policy: "approval_required",
			expiresAt: "2099-01-01T00:00:00Z",
		});
		await local.store.setDeviceEnabled(GROUP, DEVICE, false);
		const enable = local.db.prepare("UPDATE enrolled_devices SET enabled = 1");
		const racing = recipientGuardedD1(
			sqliteD1(local.db),
			async () => {},
			(query) => {
				if (query.includes("INSERT INTO coordinator_join_requests")) enable.run();
			},
		);

		const requesting = racing.createJoinRequest({
			...ENROLLED,
			groupId: GROUP,
			inviteId: invite.invite_id,
			token: invite.token,
		});

		await expect(requesting).rejects.toThrow("device_disabled");
		expect(await local.store.getEnrollment(GROUP, DEVICE)).toMatchObject({ enabled: 1 });
		expect(await local.store.listJoinRequests(GROUP)).toEqual([]);
	} finally {
		await local.store.close();
		if (local.db.open) local.db.close();
	}
});

// D1 commits the acceptance before the last check. SQLite does both in one transaction.
describe("D1 acceptance of a device that is turned off right after it", () => {
	it.each(["recipient", "Project"] as const)(
		"refuses the %s answer, and the same device can finish once it is on",
		async (family) => {
			// Arrange
			const local = setupStore("D1");
			const fixture = {
				store: local.store,
				input: revocationInput("turned-off-after"),
				exec: async (sql: string, ...values: unknown[]) => {
					local.db.prepare(sql).run(...values);
				},
				rows: async (table: string) => local.db.prepare(`SELECT * FROM ${table}`).all(),
			};
			try {
				const { input, invite } =
					family === "recipient"
						? await recipientInvite(fixture, "team_member")
						: await projectInvite(fixture);
				const accept = (store: CoordinatorStore) =>
					"inviteKind" in input
						? store.consumeRecipientInvite(input)
						: store.consumeProjectInvite(input);
				const enrollment = () => local.store.getEnrollment(invite.group_id, input.deviceId, true);
				const racing = projectGuardedD1(
					sqliteD1(local.db),
					async () => {},
					async () => {
						if (await enrollment())
							await local.store.setDeviceEnabled(invite.group_id, input.deviceId, false);
					},
				);

				// Act
				await expect(accept(racing)).rejects.toThrow("device_disabled");

				// Assert
				expect(await enrollment()).toMatchObject({ enabled: 0 });
				await expect(accept(local.store)).rejects.toThrow("device_disabled");
				await local.store.setDeviceEnabled(invite.group_id, input.deviceId, true);
				expect(await accept(local.store)).toMatchObject({ status: "existing" });
				expect(await enrollment()).toMatchObject({ enabled: 1 });
			} finally {
				await local.store.close();
				if (local.db.open) local.db.close();
			}
		},
	);
});

describe("admin routes for a disabled device", () => {
	it("answers 403 to an enrollment and an approval, and leaves the device off", () =>
		withGroup("SQLite", "approval_required", async ({ store, invite }) => {
			// Arrange: the request was pending before the admin turned the device off.
			const request = await store.createJoinRequest({
				...ENROLLED,
				groupId: GROUP,
				token: invite.token,
			});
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
			const post = (path: string, body: object) =>
				app.request(path, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Codemem-Coordinator-Admin": "disposable-test-credential",
					},
					body: JSON.stringify(body),
				});

			// Act
			const responses = [
				await post("/v1/admin/devices", {
					group_id: GROUP,
					device_id: DEVICE,
					public_key: ENROLLED.publicKey,
					fingerprint: ENROLLED.fingerprint,
				}),
				await post("/v1/admin/join-requests/approve", { request_id: request.request_id }),
			];
			close.mockRestore();

			// Assert
			for (const response of responses) {
				expect(response.status).toBe(403);
				expect(await response.json()).toEqual({ error: "device_disabled" });
			}
			expect(await store.getEnrollment(GROUP, DEVICE, true)).toMatchObject({ enabled: 0 });
			expect(await store.listJoinRequests(GROUP)).toMatchObject([{ status: "pending" }]);
		}));
});

describe.each(["auto_admit", "approval_required"] as const)(
	"POST /v1/join with an older %s invitation",
	(policy) => {
		it.each([
			["a disabled device", OTHER_KEY],
			["a disabled key under a new device ID", { ...ENROLLED, deviceId: "device-new" }],
		])("answers 403 for %s and leaves it off", (_name, joining) =>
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
						device_id: joining.deviceId,
						public_key: joining.publicKey,
						fingerprint: joining.fingerprint,
					}),
				});
				close.mockRestore();

				// Assert
				expect(response.status).toBe(403);
				expect(await response.json()).toEqual({ error: "device_disabled" });
				expect(await store.listEnrolledDevices(GROUP, true)).toMatchObject([
					{ device_id: DEVICE, enabled: 0, public_key: ENROLLED.publicKey },
				]);
				expect(await store.listJoinRequests(GROUP)).toEqual([]);
			}),
		);
	},
);
