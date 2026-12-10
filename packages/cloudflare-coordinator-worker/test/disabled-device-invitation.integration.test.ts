import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "../../core/src/coordinator-enrollment-revocation-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { fingerprintPublicKey } from "../../core/src/sync-fingerprint.js";

// The same rule runs on SQLite in core's disabled-device-invitation.test.ts. These cases
// run its write and its refusal read on D1 itself.
describe("native D1 older invitation and a disabled device", () => {
	const GROUP = "disabled-invitation-group";
	const DEVICE = "disabled-invitation-device";
	const enrolled = {
		deviceId: DEVICE,
		publicKey: CANONICAL_PUBLIC_KEY,
		fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
	};
	const joining = {
		deviceId: DEVICE,
		publicKey: UNRELATED_PUBLIC_KEY,
		fingerprint: fingerprintPublicKey(UNRELATED_PUBLIC_KEY),
	};

	it("leaves the device off, then enrolls a device that is not enrolled yet", async () => {
		// Arrange
		const store = new D1CoordinatorStore(env.COORDINATOR_DB);
		await store.createGroup(GROUP);
		await store.enrollDevice(GROUP, enrolled);
		await store.setDeviceEnabled(GROUP, DEVICE, false);
		const invite = await store.createInvite({
			groupId: GROUP,
			policy: "auto_admit",
			expiresAt: "2099-01-01T00:00:00Z",
		});
		// Act
		const refused = store.enrollDevice(GROUP, joining, { inviteId: invite.invite_id });
		// Assert
		await expect(refused).rejects.toThrow("device_disabled");
		expect(await store.getEnrollment(GROUP, DEVICE, true)).toMatchObject({
			enabled: 0,
			public_key: enrolled.publicKey,
		});
		await store.enrollDevice(
			GROUP,
			{ ...joining, deviceId: `${DEVICE}-new` },
			{ inviteId: invite.invite_id },
		);
		expect(await store.getEnrollment(GROUP, `${DEVICE}-new`)).toMatchObject({ enabled: 1 });
	});
});
