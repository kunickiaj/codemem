import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("fills in and undoes a Space's coordinator ID on native local D1", async () => {
	const db = env.COORDINATOR_DB;
	const store = new D1CoordinatorStore(db);
	const [groupId, scopeId] = ["id-fill-group", "id-fill-space"];
	const target = { groupId, scopeId, coordinatorId: "own-coordinator" };
	const rows = async () =>
		(await db.batch([
			db.prepare("SELECT * FROM coordinator_scopes WHERE scope_id = ?").bind(scopeId),
			db
				.prepare("SELECT * FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id")
				.bind(scopeId),
		])).map(({ results }) => results as Record<string, unknown>[]);
	await store.createGroup(groupId);
	await store.createScope({ scopeId, label: "Space", groupId });
	for (const deviceId of ["id-fill-a", "id-fill-b"]) {
		await store.enrollDevice(groupId, { deviceId, fingerprint: deviceId, publicKey: deviceId });
		await store.grantScopeMembership({ scopeId, deviceId, effectId: deviceId });
	}
	const before = await rows();

	for (const undo of [false, true]) {
		const preview = await store.spaceCoordinatorIds.preview({ ...target, undo });
		if (preview.kind !== "plan") throw new Error(preview.reason);
		const request = { ...target, undo, digest: preview.digest };
		expect(await store.spaceCoordinatorIds.apply(request)).toEqual(preview);
		const coordinator_id = undo ? null : "own-coordinator";
		expect(await rows()).toEqual(
			before.map((table) => table.map((row) => ({ ...row, coordinator_id }))),
		);
	}

	const preview = await store.spaceCoordinatorIds.preview({ ...target, undo: false });
	if (preview.kind !== "plan") throw new Error(preview.reason);
	await store.revokeScopeMembership({ scopeId, deviceId: "id-fill-b", effectId: "id-fill-end" });
	const request = { ...target, undo: false, digest: preview.digest };
	expect(await store.spaceCoordinatorIds.apply(request)).toMatchObject({
		reason: "preview_changed",
	});
});
