/* What an admin reviewed of a Project record change, checked by D1 itself in the write. */
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { closeGroup } from "../../core/src/coordinator-group-access-gate-test-harness.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "../../core/src/coordinator-project-space-store.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

const GROUP = "project-audience";
const SPACE = "project-audience-space";
/** Enough members to need a large bound value. */
const MEMBERS = Array.from({ length: 40 }, (_, index) => `audience-member-${index}`);

it("writes a reviewed change only while the Space has the reviewed members", async () => {
	const store = new D1CoordinatorStore(env.COORDINATOR_DB);
	const join = async (deviceId: string) => {
		await store.enrollDevice(GROUP, {
			deviceId,
			fingerprint: `${deviceId}-fp`,
			publicKey: `${deviceId}-key`,
		});
		await store.upsertPresence({
			groupId: GROUP,
			deviceId,
			addresses: [],
			ttlS: 300,
			capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
		});
		await store.grantScopeMembership({
			scopeId: SPACE,
			deviceId,
			effectId: `grant:${SPACE}:${deviceId}`,
			membershipEpoch: 1,
		});
	};
	const garden = { groupId: GROUP, projectName: "garden", approvedRemotes: [] };
	const write = (deviceIds: string[], effectId: string, reviewedLastChange: number | null) =>
		store.setProjectSpace({
			...garden,
			scopeId: SPACE,
			effectId,
			expectedRevision: null,
			reviewedLastChange,
			reviewedAudience: deviceIds.map((deviceId) => ({
				scope_id: SPACE,
				device_id: deviceId,
				public_key: `${deviceId}-key`,
				identity_id: null,
				receives: true,
			})),
		});
	await store.createGroup(GROUP);
	await store.createScope({ scopeId: SPACE, label: SPACE, groupId: GROUP, membershipEpoch: 1 });
	for (const deviceId of MEMBERS) await join(deviceId);

	// One member replaces another, so the Space has as many as reviewed.
	await store.revokeScopeMembership({ scopeId: SPACE, deviceId: MEMBERS[0], effectId: "revoke" });
	await join("audience-visitor");

	await expect(write(MEMBERS, "stale", null)).rejects.toMatchObject({
		code: "project_space_audience_changed",
	});
	expect(await store.listProjectSpaces(GROUP)).toEqual([]);

	// Another admin writes and deletes the record, so it is absent again, as reviewed.
	const members = [...MEMBERS.slice(1), "audience-visitor"];
	await store.setProjectSpace({ ...garden, scopeId: SPACE, effectId: "other-set" });
	await store.setProjectSpace({ ...garden, scopeId: null, effectId: "other-delete" });
	await expect(write(members, "recreated", null)).rejects.toMatchObject({
		code: "project_space_revision_conflict",
	});
	expect(await store.listProjectSpaces(GROUP)).toEqual([]);

	const lastChange = await store.lastProjectSpaceChange(GROUP, "garden");
	expect(lastChange).toBe(2);
	await expect(write(members, "fresh", lastChange)).resolves.toMatchObject({
		revision: 3,
		to_scope_id: SPACE,
	});
});

it("takes a Space in an adopted group only from a write that checks access", async () => {
	const store = new D1CoordinatorStore(env.COORDINATOR_DB);
	const groupId = "project-adopted";
	const scopeId = "project-adopted-space";
	await store.createGroup(groupId);
	await store.createScope({ scopeId, label: scopeId, groupId, membershipEpoch: 1 });
	const exec = (sql: string, ...values: string[]) =>
		env.COORDINATOR_DB.prepare(sql)
			.bind(...values)
			.run();
	await closeGroup(exec, groupId, "adopted");
	const change = { groupId, projectName: "garden", scopeId, approvedRemotes: [] };

	await expect(store.setProjectSpace({ ...change, effectId: "adopted-old" })).rejects.toMatchObject(
		{ code: "codemem_update_required" },
	);
	await expect(
		store.setProjectSpace({
			...change,
			effectId: "adopted-new",
			reviewedAudience: [],
			reviewedLastChange: null,
			reviewedAccessRevisions: [{ scope_id: scopeId, revision: null }],
		}),
	).resolves.toMatchObject({ to_scope_id: scopeId });
});
