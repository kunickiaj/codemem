import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { revocationInput } from "../../core/src/coordinator-device-revocation-test-harness.js";
import { projectInvite } from "../../core/src/coordinator-project-revocation-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

// The same rule runs on SQLite in core's project-invite-identity-claim.test.ts. These
// cases run its statements on D1 itself, which limits the values one statement binds.
describe("native D1 Project invitation Identity", () => {
	const db = env.COORDINATOR_DB;
	const fixture = (name: string) => ({
		store: new D1CoordinatorStore(db),
		input: revocationInput(`identity-claim-${name}`),
		exec: async (sql: string, ...values: unknown[]) => {
			await db.prepare(sql).bind(...values).run();
		},
		rows: async (table: string) => (await db.prepare(`SELECT * FROM ${table}`).all()).results,
	});

	it("accepts an Identity no other device uses", async () => {
		// Arrange
		const f = fixture("fresh");
		const { input, invite } = await projectInvite(f, `share_${"b".repeat(40)}`);
		// Act
		const result = await f.store.consumeProjectInvite({
			...input,
			recipientActorId: "identity-claim-fresh-recipient",
		});
		// Assert
		expect(result.status).toBe("accepted");
		expect(await f.store.getEnrollment(invite.group_id, input.deviceId)).toMatchObject({
			identity_id: "identity-claim-fresh-recipient",
		});
	});

	it("refuses the Identity of the device that sent the invitation and writes nothing", async () => {
		// Arrange
		const f = fixture("in-use");
		const { input, invite, seed } = await projectInvite(f, `share_${"c".repeat(40)}`);
		// Act
		const refused = f.store.consumeProjectInvite({ ...input, recipientActorId: seed.identityId });
		// Assert
		await expect(refused).rejects.toThrow("recipient_identity_in_use");
		expect(await f.store.getEnrollment(invite.group_id, input.deviceId)).toBeNull();
		expect(
			await db
				.prepare("SELECT consumed_at FROM coordinator_invites WHERE invite_id = ?")
				.bind(invite.invite_id)
				.first("consumed_at"),
		).toBeNull();
	});
});
