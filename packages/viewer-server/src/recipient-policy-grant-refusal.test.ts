import { initTestSchema, type MemoryStore } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRecipientPolicyReconcilerEffects } from "./routes/sync.js";

const ORIGIN = "https://coord.example.test";
const AT = "2026-09-25T00:00:00.000Z";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	db.prepare(`INSERT INTO replication_scopes(
		scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
		status, created_at, updated_at
	) VALUES ('scope-a', 'Project', 'managed_project', 'coordinator', ?, 'group', 1, 'active', ?, ?)`).run(
		ORIGIN,
		AT,
		AT,
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
	db.close();
});

const CONFIG = {
	syncCoordinatorUrl: ORIGIN,
	syncCoordinatorAdminSecret: "synthetic-admin",
	syncCoordinatorGroups: ["group"],
};

function grantWithResponse(status: number, error: string, readConfig = () => CONFIG) {
	const send = vi.fn(async () => Response.json({ error }, { status }));
	vi.stubGlobal("fetch", send);
	const store = { db, deviceId: "device-local" } as unknown as MemoryStore;
	const effects = createRecipientPolicyReconcilerEffects(store, {
		config: CONFIG as never,
		readConfig: readConfig as never,
	});
	const request = effects.grant({
		effectId: "effect-a",
		canonicalProjectIdentity: "project-a",
		generation: 1,
		scopeId: "scope-a",
		deviceId: "device-b",
		role: "member",
	});
	return { request, send };
}

it("names the refusal of a device whose Space access was revoked", async () => {
	await expect(grantWithResponse(409, "scope_membership_revoked").request).rejects.toThrow(
		/^recipient_policy_grant_revoked$/u,
	);
});

it.each([
	[409, "scope_membership_managed"],
	[409, "scope_membership_effect_conflict"],
	[409, "scope_not_active"],
	[404, "device_not_enrolled_for_scope_group"],
	[400, "scope_membership_revoked"],
	[503, "scope_membership_authority_unavailable"],
])("leaves %i %s as an ordinary failure", async (status, error) => {
	await expect(grantWithResponse(status, error).request).rejects.toThrow(
		`Remote coordinator request failed (${status}): ${error}`,
	);
});

it.each([
	["admin secret", () => ({ ...CONFIG, syncCoordinatorAdminSecret: "" })],
	["groups", () => ({ ...CONFIG, syncCoordinatorGroups: ["group", "group-b"] })],
	["address", () => ({ ...CONFIG, syncCoordinatorUrl: "https://other.example.test" })],
	[
		"readable settings",
		() => {
			throw new Error("config_unreadable");
		},
	],
])("sends no grant once the coordinator's %s changed", async (_name, readConfig) => {
	const { request, send } = grantWithResponse(409, "scope_membership_revoked", readConfig);

	await expect(request).rejects.toThrow(/^recipient_policy_effect_failed$/u);
	expect(send).not.toHaveBeenCalled();
});
