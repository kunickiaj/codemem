import { expect } from "vitest";
import {
	enroll,
	type RemovalFixture,
	type RemovalTest,
	target,
} from "./coordinator-device-removal-test-harness.js";

/** A17: enrollment and the scope's group must still authorize the writing statement. */
export function registerMembershipEnrollmentContract(test: RemovalTest) {
	registerGrantRaces(test);
	registerScopeRaces(test);
	registerSuppressedScopeUpdate(test);
	registerGrantPreconditions(test);
	registerGrantReplay(test);
	registerConflictAuthority(test);
	registerRetiredReadinessTest(test);
}

function registerSuppressedScopeUpdate(test: RemovalTest) {
	test("a skipped scope update reports a conflict and keeps the live group", async ({
		fixture: f,
	}) => {
		const c = await fixture(f, {});
		const destination = `${f.prefix}-destination`;
		await f.store.createGroup(destination);
		await f.exec(
			"CREATE TRIGGER skip_scope_write BEFORE UPDATE ON coordinator_scopes BEGIN SELECT RAISE(IGNORE); END",
		);
		try {
			await expect(
				f.store.updateScope({ scopeId: c.scopeId, groupId: destination }),
			).rejects.toThrow("scope_update_conflict");
			expect(
				await f.rows("SELECT group_id FROM coordinator_scopes WHERE scope_id = ?", c.scopeId),
			).toEqual([{ group_id: c.device.groupId }]);
		} finally {
			await f.exec("DROP TRIGGER skip_scope_write");
		}
	});
}

function registerRetiredReadinessTest(test: RemovalTest) {
	test("membership grants and revokes leave retired migration readiness untouched", async ({
		fixture: f,
	}) => {
		const c = await fixture(f, {});
		if (
			!(
				await f.rows(
					"SELECT 1 FROM pragma_table_info('groups') WHERE name = 'readiness_generation'",
				)
			).length
		)
			await f.exec("ALTER TABLE groups ADD COLUMN readiness_generation TEXT");
		await f.exec(
			`CREATE TABLE IF NOT EXISTS coordinator_boundary_readiness (
				group_id TEXT NOT NULL, device_id TEXT NOT NULL, sequence INTEGER NOT NULL,
				record_id TEXT NOT NULL, omitted_projects INTEGER NOT NULL, invalid_boundary_entries INTEGER NOT NULL,
				unauthorized_source_scope_ids_json TEXT NOT NULL, updated_at TEXT NOT NULL,
				PRIMARY KEY (group_id, device_id))`,
		);
		const { groupId, deviceId } = c.device;
		await f.exec("UPDATE groups SET readiness_generation = 'prepared' WHERE group_id = ?", groupId);
		await f.exec(
			`INSERT INTO coordinator_boundary_readiness
			VALUES (?, ?, 1, 'legacy-record', 0, 0, '[]', '2026-11-01')`,
			groupId,
			deviceId,
		);
		const snapshot = () =>
			f.rows(
				`SELECT g.readiness_generation, r.* FROM groups g
			 JOIN coordinator_boundary_readiness r USING (group_id) WHERE g.group_id = ?`,
				groupId,
			);
		const before = await snapshot();
		expect(await f.store.grantScopeMembership(c.request)).toMatchObject({ status: "active" });
		expect(await snapshot()).toEqual(before);
		expect(
			await f.store.revokeScopeMembership({
				scopeId: c.scopeId,
				deviceId,
				effectId: `${f.prefix}-revoke`,
			}),
		).toBe(true);
		expect(await snapshot()).toEqual(before);
	});
}

async function fixture(
	f: RemovalFixture,
	options: { previous?: "absent" | "active"; groupLess?: boolean } = {},
) {
	const device = await target(f);
	await enroll(f, device);
	const scopeId = `${f.prefix}-scope`;
	await f.store.createScope({
		scopeId,
		label: "Membership",
		groupId: options.groupLess ? null : device.groupId,
	});
	if (options.previous === "active") {
		await f.store.grantScopeMembership({
			effectId: `${f.prefix}-initial`,
			scopeId,
			deviceId: device.deviceId,
		});
	}
	const request = {
		effectId: `${f.prefix}-new-grant`,
		scopeId,
		deviceId: device.deviceId,
		membershipEpoch: 10,
	};
	const membership = () =>
		f.rows(
			"SELECT * FROM coordinator_scope_memberships WHERE scope_id = ? AND device_id = ?",
			scopeId,
			device.deviceId,
		);
	const effects = () =>
		Promise.all([
			f.rows(
				"SELECT * FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?",
				request.effectId,
			),
			f.rows(
				"SELECT * FROM coordinator_scope_membership_audit_log WHERE effect_id = ?",
				request.effectId,
			),
		]);
	return { device, scopeId, request, membership, effects };
}

function registerGrantRaces(test: RemovalTest) {
	// A removal also revokes an active row, so the revocation races cover that pair.
	for (const [previous, change] of [
		["absent", "removal"],
		["absent", "disable"],
		["active", "disable"],
	] as const) {
		test(`A17 ${change} after the read prevents the ${previous} membership grant and writes no receipt or audit`, async ({
			fixture: f,
		}) => {
			const c = await fixture(f, { previous });
			const before = await c.membership();
			let changed: Promise<unknown> | undefined;
			const store = f.interleave(["INSERT INTO coordinator_scope_memberships"], () => {
				changed =
					change === "removal"
						? f.store.removeDevice(c.device.groupId, c.device.deviceId)
						: f.store.setDeviceEnabled(c.device.groupId, c.device.deviceId, false);
				return changed;
			});
			const result = await store.grantScopeMembership(c.request).then(
				() => "granted",
				(error: Error) => error.message,
			);
			expect(await changed).toBe(true);
			expect(result).toBe("scope membership grant was not applied.");
			expect(await c.membership()).toEqual(before);
			expect(await c.effects()).toEqual([[], []]);
		});
	}
}

function registerScopeRaces(test: RemovalTest) {
	for (const change of ["new group", "no group", "scope missing"] as const) {
		test(`a scope changed to ${change} at the grant statement cannot use its old group or caller assertion`, async ({
			fixture: f,
		}) => {
			const c = await fixture(f, { previous: "active" });
			// Even an enrollment in the new group does not authorize silently
			// changing which scope/group proof this grant writes.
			if (change === "new group") await enroll(f, { ...c.device, groupId: `${f.prefix}-other` });
			const before = await c.membership();
			const store = f.interleave(["INSERT INTO coordinator_scope_memberships"], () => {
				if (change === "scope missing")
					return f.exec("DELETE FROM coordinator_scopes WHERE scope_id = ?", c.scopeId);
				const group = change === "no group" ? null : `${f.prefix}-other`;
				return f.exec(
					"UPDATE coordinator_scopes SET group_id = ? WHERE scope_id = ?",
					group,
					c.scopeId,
				);
			});
			await expect(
				store.grantScopeMembership({ ...c.request, groupId: c.device.groupId }),
			).rejects.toThrow("scope membership grant was not applied.");
			expect(await c.membership()).toEqual(before);
			expect(await c.effects()).toEqual([[], []]);
		});
	}
	test("a formerly group-less scope cannot grant after it acquires a group at the write boundary", async ({
		fixture: f,
	}) => {
		const c = await fixture(f, { groupLess: true });
		const store = f.interleave(["INSERT INTO coordinator_scope_memberships"], () =>
			f.exec(
				"UPDATE coordinator_scopes SET group_id = ? WHERE scope_id = ?",
				`${f.prefix}-other`,
				c.scopeId,
			),
		);
		await expect(store.grantScopeMembership(c.request)).rejects.toThrow(
			"scope membership grant was not applied.",
		);
		expect(await c.membership()).toEqual([]);
		expect(await c.effects()).toEqual([[], []]);
	});
}

function registerGrantPreconditions(test: RemovalTest) {
	for (const state of ["disabled", "not enrolled"] as const) {
		test(`a grouped scope refuses a device that is ${state} with device_not_enrolled`, async ({
			fixture: f,
		}) => {
			const c = await fixture(f);
			if (state === "disabled")
				await f.store.setDeviceEnabled(c.device.groupId, c.device.deviceId, false);
			else await f.store.removeDevice(c.device.groupId, c.device.deviceId);
			await expect(f.store.grantScopeMembership(c.request)).rejects.toMatchObject({
				code: "device_not_enrolled",
			});
			expect(await c.membership()).toEqual([]);
			expect(await c.effects()).toEqual([[], []]);
		});
	}
	test("a stale membership group copy cannot replace the scope's live group", async ({
		fixture: f,
	}) => {
		const c = await fixture(f, { previous: "active" });
		await f.exec(
			"UPDATE coordinator_scope_memberships SET group_id = ? WHERE scope_id = ?",
			`${f.prefix}-stale-copy`,
			c.scopeId,
		);
		const result = await f.store.grantScopeMembership(c.request);
		expect(result).toMatchObject({
			group_id: c.device.groupId,
			status: "active",
			membership_epoch: 10,
		});
	});
}

function registerConflictAuthority(test: RemovalTest) {
	test("the conflict-update branch repeats live group authorization after a BEFORE INSERT trigger changes the scope", async ({
		fixture: f,
	}) => {
		const c = await fixture(f, { previous: "active" });
		const before = await c.membership();
		await f.exec(`CREATE TRIGGER membership_scope_drift BEFORE INSERT ON coordinator_scope_memberships
			BEGIN UPDATE coordinator_scopes SET group_id = 'changed-group' WHERE scope_id = NEW.scope_id; END`);
		try {
			await expect(f.store.grantScopeMembership(c.request)).rejects.toThrow(
				"scope membership grant was not applied.",
			);
			expect(await c.membership()).toEqual(before);
			expect(await c.effects()).toEqual([[], []]);
		} finally {
			await f.exec("DROP TRIGGER membership_scope_drift");
		}
	});
}

function registerGrantReplay(test: RemovalTest) {
	test("ordinary grants and historical effect replay keep their receipt and audit semantics", async ({
		fixture: f,
	}) => {
		const c = await fixture(f);
		const granted = await f.store.grantScopeMembership(c.request);
		const effects = await c.effects();
		await f.store.setDeviceEnabled(c.device.groupId, c.device.deviceId, false);
		expect(await f.store.grantScopeMembership(c.request)).toEqual(granted);
		expect(await c.effects()).toEqual(effects);
		expect((await c.membership())[0]).toMatchObject({ status: "active", membership_epoch: 10 });
		// The removal revokes the membership, so the old receipt no longer proves access.
		await f.store.removeDevice(c.device.groupId, c.device.deviceId);
		await expect(f.store.grantScopeMembership(c.request)).rejects.toMatchObject({
			code: "scope_membership_revoked",
		});
		expect(await c.effects()).toEqual(effects);
		expect((await c.membership())[0]).toMatchObject({ status: "revoked", membership_epoch: 11 });
	});
	test("a standalone group-less scope still grants without any enrollment", async ({
		fixture: f,
	}) => {
		const scopeId = `${f.prefix}-standalone`;
		await f.store.createScope({ scopeId, label: "Standalone" });
		const request = {
			effectId: `${f.prefix}-standalone-grant`,
			scopeId,
			deviceId: `${f.prefix}-absent`,
		};
		const granted = await f.store.grantScopeMembership(request);
		expect(granted).toMatchObject({
			group_id: null,
			device_id: request.deviceId,
			status: "active",
		});
		expect(await f.store.grantScopeMembership(request)).toEqual(granted);
	});
}
