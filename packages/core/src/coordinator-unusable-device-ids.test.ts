import { describe, expect, it } from "vitest";
import {
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
} from "./coordinator-actions.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { projectMoveProvisioningStatements } from "./coordinator-project-move-commit.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import { lookupCoordinatorPeers, readCoordinatorSyncConfig } from "./coordinator-runtime.js";
import {
	ADMIN,
	COORDINATOR,
	type Device,
	GROUP,
	newDevice,
	SPACE,
	spaceWithTwoMembers,
} from "./coordinator-stored-device-test-fixture.js";
import {
	getCachedScopeAuthorization,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";

const NOBODY = "no\0body";
const ADMIN_TARGET = { groupId: GROUP, remoteUrl: COORDINATOR, adminSecret: "fixture-admin" };

/** The Space has two devices, and an entry for an ID that no device can sign in with. */
async function spaceWithNobody(backend: "SQLite" | "D1") {
	const f = await spaceWithTwoMembers(backend);
	const refresh = async () =>
		(
			await refreshScopeMembershipCache(f.reader.db, {
				groupIds: [GROUP],
				remoteUrl: COORDINATOR,
				coordinatorId: COORDINATOR,
				keysDir: f.reader.keysDir,
			})
		).groups;
	const hasAccess = ({ deviceId }: Pick<Device, "deviceId">) =>
		getCachedScopeAuthorization(f.reader.db, { deviceId, scopeId: SPACE }).authorized;
	// The device has a list from before the entry was stored.
	await refresh();
	const { deviceId, publicKey, fingerprint } = newDevice("nobody");
	await f.store.enrollDevice(GROUP, { deviceId, publicKey, fingerprint, displayName: "Laptop" });
	await f.store.grantScopeMembership({ scopeId: SPACE, deviceId, effectId: "grant-nobody" });
	const rename = (table: string, id: unknown) =>
		f.db.prepare(`UPDATE ${table} SET device_id = ? WHERE device_id = ?`).run(id, deviceId);
	rename("enrolled_devices", NOBODY);
	rename("coordinator_scope_memberships", NOBODY);
	const expected = [f.reader.deviceId, f.other.deviceId].sort();
	return { ...f, refresh, hasAccess, expected };
}
type Fixture = Awaited<ReturnType<typeof spaceWithNobody>>;

const ids = (rows: unknown) =>
	(rows as { device_id: string }[]).map(({ device_id }) => device_id).sort();

async function listedMembers(f: Fixture) {
	const { body } = await f.get(`/v1/scopes/${SPACE}/members`);
	const view = (await f.get("/v1/group-view")).body as {
		devices: { enrollment: { device_id: string } }[];
		items: { members: { device_id: string }[] }[];
	};
	return {
		list: ids(
			(body.items as { enrollment: unknown }[] | undefined)?.map((row) => row.enrollment) ?? [],
		),
		viewDevices: ids(view.devices?.map(({ enrollment }) => enrollment) ?? []),
		viewMembers: ids(view.items?.[0]?.members ?? []),
	};
}

describe.each(["SQLite", "D1"] as const)("an ID with a null character on %s", (backend) => {
	it("is left out of the lists, and the devices keep getting them", async () => {
		const f = await spaceWithNobody(backend);
		expect(await listedMembers(f)).toEqual({
			list: f.expected,
			viewDevices: f.expected,
			viewMembers: f.expected,
		});
		expect(await f.refresh()).toMatchObject([
			{ status: "refreshed", membershipCount: 2, error: null },
		]);
		expect([f.reader, f.other].map(f.hasAccess)).toEqual([true, true]);
		expect(f.hasAccess({ deviceId: NOBODY })).toBe(false);

		const { deviceId } = f.other;
		await f.store.revokeScopeMembership({ scopeId: SPACE, deviceId, effectId: "end-other" });
		const late = newDevice("late");
		await f.store.enrollDevice(GROUP, late);
		await f.store.grantScopeMembership({
			scopeId: SPACE,
			deviceId: late.deviceId,
			effectId: "grant-late",
		});
		expect(await f.refresh()).toMatchObject([{ status: "refreshed", membershipCount: 2 }]);
		expect([f.reader, f.other, late].map(f.hasAccess)).toEqual([true, false, true]);
	});

	it("doesn't stop a device from finding the others", async () => {
		const f = await spaceWithNobody(backend);
		const config = readCoordinatorSyncConfig({
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_group: GROUP,
		});
		const store = { db: f.reader.db, dbPath: ":memory:" };
		const peers = await lookupCoordinatorPeers(store, config, { keysDir: f.reader.keysDir });
		expect(peers).toContainEqual(expect.objectContaining({ device_id: f.other.deviceId }));
	});

	it.each([
		["the entry is stored", "stored"],
		["the entry was removed", "removed"],
		["the ID was blocked", "blocked"],
	])(
		"gets no access when the coordinator works out who a Space admits: %s",
		async (_case, state) => {
			const f = await spaceWithNobody(backend);
			if (state === "removed")
				await f.post("/v1/admin/devices/remove", { group_id: GROUP, device_id: NOBODY }, ADMIN);
			if (state === "blocked")
				f.db
					.prepare(
						`INSERT INTO coordinator_device_revocations (subject_kind, subject_value, revocation_id,
						  evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
						 VALUES ('device_id', ?, 'block', ?, ?, 'key', 'print', 'then')`,
					)
					.run(NOBODY, GROUP, NOBODY);
			const run = async (sql: string, ...values: unknown[]) => f.db.prepare(sql).run(...values);
			await closeGroup(run, GROUP, "adopted");
			await run("UPDATE coordinator_scopes SET coordinator_id = 'coordinator'");
			await run("UPDATE coordinator_scope_memberships SET coordinator_id = 'coordinator'");
			await run(
				"INSERT INTO coordinator_managed_scopes VALUES (?, 'coordinator', ?, 1)",
				SPACE,
				GROUP,
			);
			const target = { groupId: GROUP, scopeId: SPACE };
			const audience = await f.store.spaceAudiences?.read(target);
			expect(audience).toMatchObject({ kind: "audience" });
			expect(JSON.stringify(audience)).not.toContain("body");
		},
	);
});

describe.each(["SQLite", "D1"] as const)("admin work with such an ID on %s", (backend) => {
	it("doesn't stop a change to a Project's Space", async () => {
		const f = await spaceWithNobody(backend);
		for (const { deviceId } of [f.reader, f.other])
			await f.store.upsertPresence({
				groupId: GROUP,
				deviceId,
				addresses: [],
				ttlS: 300,
				capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
			});
		const reviewed = [f.reader, f.other].map(({ deviceId, publicKey }) => ({
			scope_id: SPACE,
			device_id: deviceId,
			public_key: publicKey,
			identity_id: null,
			receives: true,
		}));
		const change = await f.store.setProjectSpace({
			groupId: GROUP,
			projectName: "garden-api",
			scopeId: SPACE,
			approvedRemotes: [],
			effectId: "file-project",
			actorId: "admin",
			reviewedAudience: reviewed,
			reviewedLastChange: null,
		});
		expect(change).toMatchObject({ to_scope_id: SPACE });
	});

	it("isn't copied to a Space that is made from this one", async () => {
		const f = await spaceWithNobody(backend);
		const { create } = projectMoveProvisioningStatements({
			boundary: "space-b",
			sourceScopeId: SPACE,
			groupId: GROUP,
			deviceId: "admin",
			excluded: "[]",
			now: "then",
		});
		for (const { sql, values } of create) f.db.prepare(sql).run(...values);
		expect(ids(await f.store.listScopeMemberships("space-b"))).toEqual(f.expected);
		const copied = "SELECT COUNT(*) FROM coordinator_scope_memberships WHERE scope_id = 'space-b'";
		expect(f.db.prepare(copied).pluck().get()).toBe(2);
	});

	it("doesn't stop the admin's lists, also after the entry was removed", async () => {
		const f = await spaceWithNobody(backend);
		const lists = async () => [
			ids(await coordinatorListDevicesAction({ ...ADMIN_TARGET, includeDisabled: true })),
			ids(await coordinatorListScopeMembershipsAction({ ...ADMIN_TARGET, scopeId: SPACE })),
		];
		expect(await lists()).toEqual([f.expected, f.expected]);
		const body = { group_id: GROUP, device_id: NOBODY };
		expect(await f.post("/v1/admin/devices/remove", body, ADMIN)).toMatchObject({ status: 200 });
		expect(await lists()).toEqual([f.expected, f.expected]);
		expect((await listedMembers(f)).list).toEqual(f.expected);
	});
});

describe.each(["SQLite", "D1"] as const)("other damaged entries on %s", (backend) => {
	it.each([
		["a device ID that is bytes", "device_id", Buffer.from("device")],
		["an empty device ID", "device_id", ""],
		["a role with a null character", "role", "mem\0ber"],
	])("doesn't hide %s, which still stops the list", async (_case, column, value) => {
		const f = await spaceWithNobody(backend);
		f.db
			.prepare(`UPDATE coordinator_scope_memberships SET ${column} = ? WHERE device_id = ?`)
			.run(value, f.other.deviceId);
		expect((await f.get(`/v1/scopes/${SPACE}/members`)).status).toBe(503);
	});
});
