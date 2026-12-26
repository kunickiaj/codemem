import { expect } from "vitest";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

export interface FenceFixture {
	store: CoordinatorStore;
	exec(sql: string, ...values: unknown[]): Promise<void>;
	rows(sql: string, ...values: unknown[]): Promise<unknown[]>;
}

export async function seedFenceScope(f: FenceFixture, scopeId: string) {
	const groupId = `${scopeId}-group`;
	await f.store.createGroup(groupId);
	for (const deviceId of ["device", "second-device", "active-device"]) {
		await f.store.enrollDevice(groupId, {
			deviceId,
			fingerprint: `${deviceId}-fingerprint`,
			publicKey: `${deviceId}-key`,
		});
	}
	await f.store.createScope({ scopeId, label: scopeId, groupId, coordinatorId: "coordinator" });
	const request = (effect: string, deviceId = "device") => ({
		effectId: `${scopeId}-${effect}`,
		scopeId,
		deviceId,
		groupId,
	});
	return {
		oldGrant: request("old-grant"),
		oldRevoke: request("old-revoke"),
		oldNoop: request("old-noop", "missing"),
		newGrant: request("new-grant", "second-device"),
		newRevoke: request("new-revoke", "active-device"),
		newNoop: request("new-noop", "missing"),
		mark: (coordinatorId = "coordinator") =>
			f.exec(
				`INSERT INTO coordinator_managed_scopes (scope_id, coordinator_id, group_id, revision)
				 VALUES (?, ?, ?, 1)`,
				scopeId,
				coordinatorId,
				groupId,
			),
	};
}

export function membershipFenceSnapshot(f: FenceFixture, scopeId: string) {
	return Promise.all([
		f.rows("SELECT * FROM coordinator_scopes WHERE scope_id = ?", scopeId),
		f.rows(
			"SELECT * FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
			scopeId,
		),
		f.rows(
			"SELECT * FROM coordinator_scope_membership_effect_receipts WHERE scope_id = ? ORDER BY effect_id",
			scopeId,
		),
		f.rows(
			"SELECT * FROM coordinator_scope_membership_audit_log WHERE scope_id = ? ORDER BY effect_id",
			scopeId,
		),
	]);
}

export async function checkLegacyMembershipReplay(f: FenceFixture, scopeId: string) {
	const req = await seedFenceScope(f, scopeId);
	const original = await f.store.grantScopeMembership(req.oldGrant);
	expect(original).toMatchObject({ status: "active" });
	expect(await f.store.grantScopeMembership(req.oldGrant)).toEqual(original);
	expect(await f.store.revokeScopeMembership(req.oldRevoke)).toBe(true);
	expect(await f.store.revokeScopeMembership(req.oldNoop)).toBe(false);
	const before = await membershipFenceSnapshot(f, scopeId);
	await expect(f.store.grantScopeMembership(req.oldGrant)).rejects.toMatchObject({
		code: "scope_membership_revoked",
	});
	expect(await f.store.revokeScopeMembership(req.oldRevoke)).toBe(true);
	expect(await f.store.revokeScopeMembership(req.oldNoop)).toBe(false);
	expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
	// Leave an active membership for a later revoke to end.
	await f.store.grantScopeMembership({
		...req.newRevoke,
		effectId: `${scopeId}-active-grant`,
	});
	return req;
}

/** Grants and their old receipts are refused with `code`, and a revoke still ends access. */
export async function checkGrantsRefusedAndRevokesWork(
	f: FenceFixture,
	req: Awaited<ReturnType<typeof seedFenceScope>>,
	code:
		| "group_access_frozen"
		| "scope_membership_managed"
		| "scope_membership_authority_unavailable",
) {
	const { scopeId } = req.oldGrant;
	const before = await membershipFenceSnapshot(f, scopeId);
	for (const grant of [req.oldGrant, req.newGrant]) {
		await expect(f.store.grantScopeMembership(grant)).rejects.toMatchObject({ code });
	}
	expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);

	const { effectId, deviceId } = req.newRevoke;
	for (const _attempt of ["first", "retry"]) {
		expect(await f.store.revokeScopeMembership(req.newRevoke)).toBe(true);
		expect(await f.store.revokeScopeMembership(req.oldRevoke)).toBe(true);
		expect(await f.store.revokeScopeMembership(req.oldNoop)).toBe(false);
		expect(await f.store.revokeScopeMembership(req.newNoop)).toBe(false);
	}
	const [scopes, members] = await membershipFenceSnapshot(f, scopeId);
	expect(scopes).toEqual(before[0]);
	expect(members).toContainEqual(
		expect.objectContaining({ device_id: deviceId, status: "revoked" }),
	);
	const audit = "SELECT action, device_id FROM coordinator_scope_membership_audit_log";
	expect(await f.rows(`${audit} WHERE effect_id = ?`, effectId)).toEqual([
		{ action: "revoke", device_id: deviceId },
	]);
	const receipt =
		"SELECT action, outcome_applied FROM coordinator_scope_membership_effect_receipts";
	expect(await f.rows(`${receipt} WHERE effect_id = ?`, effectId)).toEqual([
		{ action: "revoke", outcome_applied: 1 },
	]);
	await expect(f.store.grantScopeMembership(req.newGrant)).rejects.toMatchObject({ code });
}
