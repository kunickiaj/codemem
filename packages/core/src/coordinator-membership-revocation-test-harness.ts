import { expect } from "vitest";
import {
	enroll,
	type RemovalFixture,
	type RemovalTest,
	target,
} from "./coordinator-device-removal-test-harness.js";
import { revokeMembershipEffectRequestJson } from "./coordinator-membership-effects.js";

const REFUSED = { code: "scope_membership_revoked" };

/** A device whose Space access was revoked stays out, whatever grant arrives afterward. */
export function registerMembershipRevocationContract(test: RemovalTest) {
	registerRefusedGrants(test);
	registerRefusedReplay(test);
	registerUnaffectedGrants(test);
	registerFinalRevocations(test);
	registerUnknownReasons(test);
	registerLargeEpochs(test);
}

async function activeMember(f: RemovalFixture) {
	const device = await target(f);
	await enroll(f, device);
	const scopeId = `${f.prefix}-space`;
	await f.store.createScope({
		scopeId,
		label: "Space",
		groupId: device.groupId,
		membershipEpoch: 1,
	});
	const request = (effect: string, membershipEpoch?: number) => ({
		effectId: `${f.prefix}-${effect}`,
		scopeId,
		deviceId: device.deviceId,
		membershipEpoch,
	});
	const original = { ...request("original", 1), role: "admin" };
	const granted = await f.store.grantScopeMembership(original);
	return { device, scopeId, request, original, granted, records: () => records(f, scopeId) };
}

async function revokedMember(f: RemovalFixture) {
	const member = await activeMember(f);
	expect(await f.store.revokeScopeMembership(member.request("revoke"))).toBe(true);
	return { ...member, revoked: await member.records() };
}

/** The Space's memberships, effect receipts and audit rows. */
async function records(f: RemovalFixture, scopeId: string) {
	const read = (table: string) =>
		f.rows(`SELECT * FROM ${table} WHERE scope_id = ? ORDER BY rowid`, scopeId);
	return {
		memberships: await read("coordinator_scope_memberships"),
		receipts: await read("coordinator_scope_membership_effect_receipts"),
		audit: await read("coordinator_scope_membership_audit_log"),
	};
}

/** Only `reasons` says why access ended, so without it nobody can take the ending for reversible. */
function registerUnknownReasons(test: RemovalTest) {
	for (const ending of ["direct revoke", "device removal"] as const) {
		test(`a ${ending} stores no reasons, even when the caller sends some`, async ({
			fixture: f,
		}) => {
			const c = await activeMember(f);
			const reasons = [["team", "team", "device_excluded"]];
			if (ending === "device removal")
				await f.store.removeDevice(c.device.groupId, c.device.deviceId);
			else
				await f.store.revokeScopeMembership({ ...c.request("revoke"), reasons } as ReturnType<
					typeof c.request
				>);
			const { memberships, receipts } = await c.records();
			expect(memberships).toMatchObject([{ status: "revoked" }]);
			const requests = (receipts as { action: string; request_json: string }[])
				.filter(({ action }) => action === "revoke")
				.map((row) => JSON.parse(row.request_json) as object);
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toHaveProperty("reasons");
		});
	}
}

function registerRefusedGrants(test: RemovalTest) {
	for (const [name, epoch] of [
		["no epoch", undefined],
		["the original epoch", 1],
		["the epoch of the revocation", 2],
		["a later epoch", 50],
	] as const) {
		test(`a grant with ${name} is refused after a revocation, again on retry, and writes nothing`, async ({
			fixture: f,
		}) => {
			const c = await revokedMember(f);
			expect(c.revoked.memberships).toMatchObject([{ status: "revoked", membership_epoch: 2 }]);
			for (const _attempt of ["first", "retry"]) {
				await expect(
					f.store.grantScopeMembership(c.request("restore", epoch)),
				).rejects.toMatchObject(REFUSED);
			}
			expect(await c.records()).toEqual(c.revoked);
		});
	}
}

function registerRefusedReplay(test: RemovalTest) {
	test("replaying the original grant after a revocation is refused instead of reporting active access", async ({
		fixture: f,
	}) => {
		const c = await revokedMember(f);
		await expect(f.store.grantScopeMembership(c.original)).rejects.toMatchObject(REFUSED);
		// A different request under the same effect ID is still reported as a conflict.
		await expect(f.store.grantScopeMembership({ ...c.original, role: "member" })).rejects.toThrow(
			"scope_membership_effect_conflict",
		);
		expect(await c.records()).toEqual(c.revoked);
	});
}

function registerUnaffectedGrants(test: RemovalTest) {
	test("a revocation leaves first grants open to another device and in another Space", async ({
		fixture: f,
	}) => {
		const c = await revokedMember(f);
		const peer = await target(f, "peer");
		await enroll(f, peer);
		const otherSpace = `${f.prefix}-other-space`;
		await f.store.createScope({
			scopeId: otherSpace,
			label: "Other",
			groupId: c.device.groupId,
		});
		const grants = [
			{ ...c.request("peer-grant"), deviceId: peer.deviceId },
			{ ...c.request("other-space-grant"), scopeId: otherSpace },
		];
		for (const grant of grants) {
			expect(await f.store.grantScopeMembership(grant)).toMatchObject({ status: "active" });
		}
		expect((await c.records()).memberships).toMatchObject([
			{ device_id: c.device.deviceId, status: "revoked" },
			{ device_id: peer.deviceId, status: "active" },
		]);
	});

	test("an active member still takes role changes and later epochs, keeps its epoch, and replays its first grant", async ({
		fixture: f,
	}) => {
		const c = await activeMember(f);
		const update = (effect: string, role: string, epoch?: number) =>
			f.store.grantScopeMembership({ ...c.request(effect, epoch), role });
		expect(await update("lower-role", "member")).toMatchObject({
			role: "member",
			status: "active",
			membership_epoch: 1,
		});
		expect(await update("later-epoch", "admin", 5)).toMatchObject({
			role: "admin",
			status: "active",
			membership_epoch: 5,
		});
		expect(await update("earlier-epoch", "member", 4)).toMatchObject({
			role: "member",
			status: "active",
			membership_epoch: 5,
		});
		expect(await f.store.grantScopeMembership(c.original)).toEqual(c.granted);
	});
}

function registerFinalRevocations(test: RemovalTest) {
	test("another revoke of a revoked member adds only its own records", async ({ fixture: f }) => {
		const c = await revokedMember(f);
		for (const epoch of [undefined, 1, 50]) {
			const again = { ...c.request(`again-${epoch}`, epoch), manifestHash: "other-hash" };
			expect(await f.store.revokeScopeMembership(again)).toBe(true);
		}
		const { memberships, receipts, audit } = await c.records();
		expect(memberships).toEqual(c.revoked.memberships);
		const [{ status, membership_epoch }] = memberships as [Record<string, unknown>];
		for (const [rows, before] of [
			[receipts, c.revoked.receipts],
			[audit, c.revoked.audit],
		] as const) {
			expect(rows.slice(0, before.length)).toEqual(before);
			// They have the ended membership's epoch, whatever the request asked for.
			const added = { action: "revoke", status, membership_epoch };
			expect(rows.slice(before.length)).toMatchObject([added, added, added]);
		}
	});

	test("a revoke or grant with a value that later reads reject writes nothing", async ({
		fixture: f,
	}) => {
		const c = await activeMember(f);
		const before = await c.records();
		for (const epoch of [2 ** 52 + 1, Number.MAX_SAFE_INTEGER, 1e300]) {
			await expect(f.store.revokeScopeMembership(c.request("revoke", epoch))).rejects.toThrow(
				"membershipEpoch is too large.",
			);
			await expect(f.store.grantScopeMembership(c.request("grant", epoch))).rejects.toThrow(
				"membershipEpoch is too large.",
			);
		}
		await expect(
			f.store.revokeScopeMembership({ ...c.request("revoke"), manifestHash: "a\0b" }),
		).rejects.toThrow("manifestHash must not contain a null character.");
		expect(await c.records()).toEqual(before);
	});
}

function registerLargeEpochs(test: RemovalTest) {
	test("epochs derived from the largest accepted one can still be read", async ({ fixture: f }) => {
		const c = await activeMember(f);
		const peer = await target(f, "peer");
		await enroll(f, peer);
		await f.store.grantScopeMembership(c.request("largest", 2 ** 52));
		expect(await f.store.revokeScopeMembership(c.request("revoke"))).toBe(true);
		// A new binding moves the Space past every membership, and the next grant inherits that.
		await f.store.updateScope({ scopeId: c.scopeId, coordinatorId: "https://other.example.test" });
		const inherited = { ...c.request("inherited"), deviceId: peer.deviceId };
		await f.store.grantScopeMembership(inherited);
		await f.store.revokeScopeMembership({ ...inherited, effectId: `${f.prefix}-peer-revoke` });
		const spaces = await f.rows<{ membership_epoch: number }>(
			"SELECT membership_epoch FROM coordinator_scopes WHERE scope_id = ?",
			c.scopeId,
		);
		const members = (await c.records()).memberships as { membership_epoch: number }[];
		const epochs = [...spaces, ...members].map((row) => row.membership_epoch - 2 ** 52);
		expect(epochs).toEqual([2, 1, 3]);
	});

	test("a revoke ends an older membership that is already at the largest readable epoch", async ({
		fixture: f,
	}) => {
		const c = await activeMember(f);
		await f.exec(
			"UPDATE coordinator_scope_memberships SET membership_epoch = ? WHERE scope_id = ?",
			Number.MAX_SAFE_INTEGER,
			c.scopeId,
		);
		expect(await f.store.revokeScopeMembership(c.request("revoke"))).toBe(true);
		const { memberships, audit } = await c.records();
		expect(memberships).toMatchObject([
			{ status: "revoked", membership_epoch: Number.MAX_SAFE_INTEGER },
		]);
		expect(audit).toHaveLength(2);
	});

	test("an exact retry of a revoke saved before the epoch limit still gets its answer", async ({
		fixture: f,
	}) => {
		const c = await revokedMember(f);
		const saved = c.request("revoke", Number.MAX_SAFE_INTEGER);
		await f.exec(
			"UPDATE coordinator_scope_membership_effect_receipts SET request_json = ? WHERE effect_id = ?",
			revokeMembershipEffectRequestJson(saved),
			saved.effectId,
		);
		expect(await f.store.revokeScopeMembership(saved)).toBe(true);
	});
}

/**
 * D1 reads first and writes in a later batch, so another request can commit in
 * between. SQLite reads and writes in one immediate transaction.
 */
export function registerMembershipRevocationRaces(test: RemovalTest) {
	for (const change of ["revocation", "device removal"] as const) {
		test(`a ${change} that commits after the grant read its active row wins`, async ({
			fixture: f,
		}) => {
			const c = await activeMember(f);
			let committed: Awaited<ReturnType<typeof c.records>> | undefined;
			const store = f.interleave(["INSERT INTO coordinator_scope_memberships"], async () => {
				if (change === "revocation") await f.store.revokeScopeMembership(c.request("revoke"));
				else await f.store.removeDevice(c.device.groupId, c.device.deviceId);
				committed = await c.records();
			});
			await expect(store.grantScopeMembership(c.request("overlapping", 50))).rejects.toMatchObject(
				REFUSED,
			);
			expect(committed?.memberships).toMatchObject([{ status: "revoked", membership_epoch: 2 }]);
			expect(await c.records()).toEqual(committed);
		});
	}

	test("an update to a later epoch that commits after the grant read its row is not overwritten", async ({
		fixture: f,
	}) => {
		const c = await activeMember(f);
		let committed: Awaited<ReturnType<typeof c.records>> | undefined;
		const store = f.interleave(["INSERT INTO coordinator_scope_memberships"], async () => {
			await f.store.grantScopeMembership(c.request("later", 60));
			committed = await c.records();
		});
		await expect(store.grantScopeMembership(c.request("overlapping", 50))).rejects.toThrow(
			"scope membership grant was not applied.",
		);
		expect(committed?.memberships).toMatchObject([{ status: "active", membership_epoch: 60 }]);
		expect(await c.records()).toEqual(committed);
	});

	test("a duplicate grant is refused when the first copy was granted and revoked before its batch", async ({
		fixture: f,
	}) => {
		const c = await activeMember(f);
		const peer = await target(f, "peer");
		await enroll(f, peer);
		const grant = { ...c.request("peer-grant"), deviceId: peer.deviceId };
		let committed: Awaited<ReturnType<typeof c.records>> | undefined;
		const store = f.interleave(["INSERT INTO coordinator_scope_memberships"], async () => {
			await f.store.grantScopeMembership(grant);
			await f.store.revokeScopeMembership({ ...grant, effectId: `${f.prefix}-peer-revoke` });
			committed = await c.records();
		});
		await expect(store.grantScopeMembership(grant)).rejects.toMatchObject(REFUSED);
		expect(committed?.receipts).toHaveLength(3);
		expect(await c.records()).toEqual(committed);
	});
	registerRevokeRaces(test);
}

function registerRevokeRaces(test: RemovalTest) {
	for (const [change, epoch, role] of [
		["later epoch", 60, "admin"],
		["new role at the same epoch", 1, "member"],
	] as const) {
		test(`a revoke still ends access when a grant with a ${change} commits before its batch`, async ({
			fixture: f,
		}) => {
			const c = await activeMember(f);
			const store = f.interleave(["UPDATE coordinator_scope_memberships"], async () => {
				await f.store.grantScopeMembership({ ...c.request("overlapping", epoch), role });
			});
			for (const _attempt of ["first", "retry"]) {
				expect(await store.revokeScopeMembership(c.request("revoke"))).toBe(true);
			}
			const { memberships, audit } = await c.records();
			expect(memberships).toMatchObject([{ status: "revoked", membership_epoch: epoch + 1 }]);
			expect(audit).toHaveLength(3);
			expect(audit[2]).toMatchObject({
				action: "revoke",
				previous_role: role,
				previous_membership_epoch: epoch,
			});
		});
	}

	test("a revoke ends a first grant that commits before its batch", async ({ fixture: f }) => {
		const c = await activeMember(f);
		const peer = await target(f, "peer");
		await enroll(f, peer);
		const request = (effect: string) => ({ ...c.request(effect), deviceId: peer.deviceId });
		const store = f.interleave(["UPDATE coordinator_scope_memberships"], async () => {
			await f.store.grantScopeMembership(request("peer-grant"));
		});
		expect(await store.revokeScopeMembership(request("peer-revoke"))).toBe(true);
		expect((await c.records()).memberships).toMatchObject([
			{ device_id: c.device.deviceId, status: "active" },
			{ device_id: peer.deviceId, status: "revoked" },
		]);
	});
}
