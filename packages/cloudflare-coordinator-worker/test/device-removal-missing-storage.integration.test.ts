import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	DEVICE_REMOVAL_MIGRATION_NAME,
	hasDeviceRemovalSchema,
} from "../../core/src/coordinator-device-removal.js";
import { revocationInput } from "../../core/src/coordinator-device-revocation-test-harness.js";
import { INVITE_TOKEN_SEAL_MIGRATION_NAME } from "../../core/src/coordinator-invite-token-seal.js";
import { projectInvite } from "../../core/src/coordinator-project-revocation-test-harness.js";
import { recipientInvite } from "../../core/src/coordinator-recipient-revocation-test-harness.js";
import { TEAM_GROUP_BINDING_MIGRATION_NAME } from "../../core/src/coordinator-team-group-bindings.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { resetNativeAuthStage } from "./native-auth-stage.js";

// A deployment on the current auth stage that has applied every migration except 0048.
beforeAll(async () => {
	await resetNativeAuthStage("prior_extension");
	await applyD1Migrations(
		env.COORDINATOR_DB,
		// Neither the storage migration nor a later one that builds on it. Team
		// invitations need the Team group bindings of 0053, and every invitation the
		// sealed token columns of 0054. Neither depends on 0048.
		env.TEST_MIGRATIONS.filter(
			({ name }) =>
				name < DEVICE_REMOVAL_MIGRATION_NAME ||
				name === TEAM_GROUP_BINDING_MIGRATION_NAME ||
				name === INVITE_TOKEN_SEAL_MIGRATION_NAME,
		),
	);
});

describe("native D1 without device removal storage", () => {
	const db = env.COORDINATOR_DB;
	it("peer removal lookup is unavailable before migration 0048", async () => {
		await expect(new D1CoordinatorStore(db).lookupPeerRemovals({ peers: [] }))
			.rejects.toThrow("device_removal_unavailable");
	});
	it("D6 removal listing is unavailable before migration 0048", async () => {
		await expect(new D1CoordinatorStore(db).listDeviceRemovals()).rejects.toThrow(
			"device_removal_unavailable",
		);
	});
	const fixture = (name: string) => ({
		store: new D1CoordinatorStore(db),
		input: revocationInput(`no-storage-${name}`),
		exec: async (sql: string, ...values: unknown[]) => {
			await db.prepare(sql).bind(...values).run();
		},
		rows: async (table: string) => (await db.prepare(`SELECT * FROM ${table}`).all()).results,
	});

	it("names the refusal when a disabled device accepts a legacy invitation", async () => {
		// Arrange
		const f = fixture("disabled");
		await f.store.createGroup(f.input.groupId);
		await f.store.enrollDevice(f.input.groupId, f.input);
		await f.store.setDeviceEnabled(f.input.groupId, f.input.deviceId, false);
		const invite = await f.store.createInvite({
			groupId: f.input.groupId,
			policy: "auto_admit",
			expiresAt: "2099-01-01T00:00:00Z",
		});
		// Act
		const refused = f.store.enrollDevice(f.input.groupId, f.input, { inviteId: invite.invite_id });
		// Assert
		await expect(refused).rejects.toThrow("device_disabled");
		expect(await f.store.getEnrollment(f.input.groupId, f.input.deviceId, true)).toMatchObject({
			enabled: 0,
		});
	});

	it.each([
		["recipient", "new"],
		["recipient", "enrolled"],
		["Project", "new"],
		["Project", "enrolled"],
	] as const)("accepts a %s invitation for a device that is %s, in rows of the earlier shape", async (family, state) => {
		// Arrange
		const f = fixture(`${family}-${state}`.toLowerCase());
		expect(
			await hasDeviceRemovalSchema({ first: ({ sql }) => db.prepare(sql).first() }),
		).toBe(false);
		await db.prepare("DELETE FROM coordinator_invites").run();
		const { input, invite } =
			family === "recipient"
				? await recipientInvite(f, "team_member")
				: await projectInvite(f);
		if (state === "enrolled") await f.store.enrollDevice(invite.group_id, input);
		// Act: the insert form for a new device, the update form for an enrolled one. Each
		// Project case names its own Identity, because the cases share one database and an
		// Identity that an earlier case's device holds is refused.
		const result =
			"inviteKind" in input
				? await f.store.consumeRecipientInvite(input)
				: await f.store.consumeProjectInvite({
						...input,
						recipientActorId: `${input.deviceId}-identity`,
					});
		// Assert
		expect(result.status).toBe("accepted");
		const { results } = await db
			.prepare("SELECT * FROM enrolled_devices WHERE group_id = ? AND device_id = ?")
			.bind(invite.group_id, input.deviceId)
			.all<Record<string, unknown>>();
		expect(results).toMatchObject([{ public_key: input.publicKey, enabled: 1 }]);
		expect(results.every((row) => row.identity_id !== null && !("key_id" in row))).toBe(true);
	});
});
