import { expect, it } from "vitest";
import {
	checkGrantsRefusedAndRevokesWork,
	checkLegacyMembershipReplay,
	type FenceFixture,
	membershipFenceSnapshot,
} from "./coordinator-legacy-membership-fence-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

export type ClosedState = "frozen" | "adopted";
type Exec = (sql: string, ...values: string[]) => Promise<unknown>;

/** Nothing in the product writes these rows yet, so tests insert them as adoption will. */
export async function closeGroup(
	exec: Exec,
	groupId: string,
	state: ClosedState,
	coordinatorId = "coordinator",
) {
	await exec(
		`INSERT INTO coordinator_group_access
		(group_id, state, coordinator_id, frozen_by_device_id, frozen_at)
		VALUES (?, 'frozen', ?, 'admin', 'then')`,
		groupId,
		coordinatorId,
	);
	if (state === "frozen") return;
	await exec(
		`UPDATE coordinator_group_access SET state = 'adopted', adopted_by_device_id = 'admin',
		adopted_at = 'then', plan_digest = ? WHERE group_id = ?`,
		"a".repeat(64),
		groupId,
	);
}

export const refusalCode = (state: ClosedState) =>
	state === "frozen" ? "group_access_frozen" : "scope_membership_managed";

const REFUSED_CHANGES = {
	coordinatorId: "other-coordinator",
	manifestIssuerDeviceId: "other-issuer",
	manifestHash: "other-hash",
	membershipEpoch: 7,
	authorityType: "local",
	kind: "managed_project",
};

type WithFixture = (use: (f: FenceFixture) => Promise<void>) => Promise<void>;

/** The rules that both stores share. `prefix` keeps the IDs apart in a database shared by tests. */
export function registerGroupAccessGateContract(withFixture: WithFixture, prefix: string) {
	registerClosedGroupTests(withFixture, prefix);
	registerLaterRevokes(withFixture, prefix);
	registerRevokesWithoutReason(withFixture, prefix);
	registerUpdateRefusals(withFixture, prefix);
	registerCreatedSpaceTests(withFixture, prefix);
	registerRefusedSpaceTests(withFixture, prefix);
	registerJobEndingTests(withFixture, prefix);
	registerOtherJobCases(withFixture, prefix);
	it.each(["open", "frozen", "adopted"] as const)(
		"reads the state of a group that is %s",
		(state) =>
			withFixture(async (f) => {
				const groupId = `${prefix}-read-${state}`;
				await f.store.createGroup(groupId);
				if (state !== "open") await closeGroup(f.exec, groupId, state);
				expect(await f.store.readGroupAccessState(groupId)).toBe(state);
			}),
	);
}

function registerClosedGroupTests(withFixture: WithFixture, prefix: string) {
	it.each(["frozen", "adopted"] as const)(
		"refuses direct grants and their old receipts in a group that is %s, and still revokes",
		(state) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-grant-${state}`;
				const req = await checkLegacyMembershipReplay(f, scopeId);
				await closeGroup(f.exec, `${scopeId}-group`, state);

				await checkGrantsRefusedAndRevokesWork(f, req, refusalCode(state));
				await checkLegacyMembershipReplay(f, `${scopeId}-open`);
			}),
	);

	it.each(["frozen", "adopted"] as const)(
		"still removes a device from a group that is %s, and revokes its access",
		(state) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-remove-${state}`;
				const groupId = `${scopeId}-group`;
				await checkLegacyMembershipReplay(f, scopeId);
				// A removal refuses the device ID and key in every group of a shared database.
				const deviceId = `${scopeId}-device`;
				await f.store.enrollDevice(groupId, {
					deviceId,
					fingerprint: `${deviceId}-fingerprint`,
					publicKey: `${deviceId}-key`,
				});
				await f.store.grantScopeMembership({
					effectId: `${deviceId}-grant`,
					scopeId,
					deviceId,
					groupId,
				});
				await closeGroup(f.exec, groupId, state);

				expect(await f.store.removeDevice(groupId, deviceId)).toBe(true);

				const [, members] = await membershipFenceSnapshot(f, scopeId);
				expect(members).toContainEqual(
					expect.objectContaining({ device_id: deviceId, status: "revoked" }),
				);
			}),
	);

	it("grants again after a freeze is cancelled", () =>
		withFixture(async (f) => {
			const scopeId = `${prefix}-cancelled`;
			const req = await checkLegacyMembershipReplay(f, scopeId);
			await closeGroup(f.exec, `${scopeId}-group`, "frozen");
			await f.exec("DELETE FROM coordinator_group_access WHERE group_id = ?", `${scopeId}-group`);

			expect(await f.store.grantScopeMembership(req.newGrant)).toMatchObject({ status: "active" });
		}));
}

const RECEIPTS = "SELECT * FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?";
const AUDIT = "SELECT * FROM coordinator_scope_membership_audit_log WHERE effect_id = ?";

/** Revokes a membership that has already ended, twice, and returns what that stored. */
export async function revokeAgain(f: FenceFixture, scopeId: string, effectId = `${scopeId}-later`) {
	const before = await membershipFenceSnapshot(f, scopeId);
	const later = {
		effectId,
		scopeId,
		deviceId: "device",
		groupId: `${scopeId}-group`,
		membershipEpoch: 1,
		manifestHash: "new",
		actorType: "admin",
		actorId: "admin-b",
	};
	for (const _attempt of ["first", "retry"])
		expect(await f.store.revokeScopeMembership(later)).toBe(true);
	const after = await membershipFenceSnapshot(f, scopeId);
	expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
	const receipts = await f.rows(RECEIPTS, later.effectId);
	const audit = await f.rows(AUDIT, later.effectId);
	expect(after[2]).toHaveLength(before[2].length + receipts.length);
	expect(after[3]).toHaveLength(before[3].length + audit.length);
	const members = before[1] as { device_id: string }[];
	const member = members.find(({ device_id }) => device_id === later.deviceId);
	return { later, member, receipts, audit };
}

/** The records of one later revoke, with the values of the membership that had already ended. */
export function expectStored({
	later,
	member,
	receipts,
	audit,
}: Awaited<ReturnType<typeof revokeAgain>>) {
	const { scope_id, device_id, role, membership_epoch, manifest_hash } = member as Record<
		string,
		unknown
	>;
	const current = { scope_id, device_id, role, status: "revoked", membership_epoch, manifest_hash };
	expect(receipts).toEqual([
		expect.objectContaining({ ...current, action: "revoke", outcome_applied: 1 }),
	]);
	const request = JSON.parse((receipts[0] as { request_json: string }).request_json);
	expect(request).toMatchObject({ actorType: "admin", actorId: "admin-b", manifestHash: "new" });
	expect(request).not.toHaveProperty("reasons");
	const previous = { previous_status: "revoked", previous_membership_epoch: membership_epoch };
	const actor = { actor_type: "admin", actor_id: "admin-b", effect_id: later.effectId };
	expect(audit).toEqual([
		expect.objectContaining({ ...current, ...previous, ...actor, action: "revoke" }),
	]);
}

/** Makes the ending of `scopeId`'s first membership look like one that an edit stored. */
export const endedByEdit = (f: FenceFixture, scopeId: string, reasons = "json('[]')") =>
	f.exec(
		`UPDATE coordinator_scope_membership_effect_receipts
		 SET request_json = json_set(request_json, '$.reasons', ${reasons}) WHERE effect_id = ?`,
		`${scopeId}-old-revoke`,
	);

function registerLaterRevokes(withFixture: WithFixture, prefix: string) {
	it("stores a direct revoke once when the membership ended for a stored reason", () =>
		withFixture(async (f) => {
			const scopeId = `${prefix}-later-reason`;
			await checkLegacyMembershipReplay(f, scopeId);
			await endedByEdit(f, scopeId);
			await closeGroup(f.exec, `${scopeId}-group`, "adopted");
			const stored = await revokeAgain(f, scopeId);
			expectStored(stored);

			const { later } = stored;
			await expect(
				f.store.revokeScopeMembership({ ...later, actorId: "somebody-else" }),
			).rejects.toThrow("scope_membership_effect_conflict");
			await expect(
				f.store.revokeScopeMembership({ ...later, effectId: `${scopeId}-x`, groupId: "other" }),
			).rejects.toMatchObject({ code: "scope_group_mismatch" });
			const { groupId: _, ...unnamed } = later;
			const effectId = `${scopeId}-no-group`;
			expect(await f.store.revokeScopeMembership({ ...unnamed, effectId })).toBe(true);
			expect(await f.rows(RECEIPTS, effectId)).toHaveLength(1);
		}));

	it("stores a direct revoke when the record of the ending can't be read", () =>
		withFixture(async (f) => {
			const scopeId = `${prefix}-later-unreadable`;
			await checkLegacyMembershipReplay(f, scopeId);
			await f.exec(
				"UPDATE coordinator_scope_membership_effect_receipts SET request_json = '{' WHERE effect_id = ?",
				`${scopeId}-old-revoke`,
			);
			expectStored(await revokeAgain(f, scopeId));
		}));
}

function registerRevokesWithoutReason(withFixture: WithFixture, prefix: string) {
	it.each(["open", "frozen", "adopted"] as const)(
		"stores an admin's revoke after an ending without a reason, in a group that is %s",
		(state) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-later-admin-${state}`;
				await checkLegacyMembershipReplay(f, scopeId);
				if (state !== "open") await closeGroup(f.exec, `${scopeId}-group`, state);
				expectStored(await revokeAgain(f, scopeId));
			}),
	);

	it.each(["open", "frozen"] as const)(
		"stores nothing for the job's revoke after an ending without a reason, in a group that is %s",
		(state) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-later-${state}`;
				await checkLegacyMembershipReplay(f, scopeId);
				// The reasons of another device or Space don't count.
				await checkLegacyMembershipReplay(f, `${scopeId}-other`);
				await endedByEdit(f, `${scopeId}-other`);
				await f.store.revokeScopeMembership({
					effectId: `${scopeId}-active`,
					scopeId,
					deviceId: "active-device",
				});
				await f.exec(
					`UPDATE coordinator_scope_membership_effect_receipts
					 SET request_json = json_set(request_json, '$.reasons', json('[]')) WHERE effect_id = ?`,
					`${scopeId}-active`,
				);
				if (state !== "open") await closeGroup(f.exec, `${scopeId}-group`, state);
				const effectId = jobEffectId(scopeId);
				expect(await revokeAgain(f, scopeId, effectId)).toMatchObject({ receipts: [], audit: [] });
			}),
	);
}

function registerUpdateRefusals(withFixture: WithFixture, prefix: string) {
	it.each(["frozen", "adopted"] as const)(
		"keeps a Space's coordinator, manifest, epoch and group in a group that is %s",
		(state) =>
			withFixture(async (f) => {
				// Arrange
				const scopeId = `${prefix}-update-${state}`;
				await checkLegacyMembershipReplay(f, scopeId);
				const outside = `${scopeId}-outside`;
				await checkLegacyMembershipReplay(f, outside);
				await closeGroup(f.exec, `${scopeId}-group`, state);
				const refused = { code: refusalCode(state) };
				const before = await membershipFenceSnapshot(f, scopeId);
				const outsideBefore = await membershipFenceSnapshot(f, outside);

				// Act and assert: every change of these fields, and a move out of or into the group
				for (const [field, value] of Object.entries(REFUSED_CHANGES)) {
					const change = f.store.updateScope({ scopeId, label: "changed", [field]: value });
					await expect(change, field).rejects.toMatchObject(refused);
				}
				for (const move of [
					{ scopeId, groupId: `${outside}-group` },
					{ scopeId, groupId: null },
					{ scopeId: outside, groupId: `${scopeId}-group` },
				])
					await expect(f.store.updateScope(move)).rejects.toMatchObject(refused);
				expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
				expect(await membershipFenceSnapshot(f, outside)).toEqual(outsideBefore);

				expect(
					await f.store.updateScope({
						scopeId,
						label: "renamed",
						status: "inactive",
						coordinatorId: "coordinator",
					}),
				).toMatchObject({ label: "renamed", status: "inactive" });
			}),
	);
}

function spaceRows(f: FenceFixture, scopeId: string) {
	return Promise.all([
		f.rows("SELECT group_id, coordinator_id FROM coordinator_scopes WHERE scope_id = ?", scopeId),
		f.rows("SELECT * FROM coordinator_managed_scopes WHERE scope_id = ?", scopeId),
		f.rows("SELECT * FROM coordinator_space_audience_entries WHERE scope_id = ?", scopeId),
		f.rows("SELECT device_id FROM coordinator_scope_memberships WHERE scope_id = ?", scopeId),
	]);
}

function registerCreatedSpaceTests(withFixture: WithFixture, prefix: string) {
	it("gives a Space of an adopted group an empty audience, and no direct grants", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-create-adopted`;
			await f.store.createGroup(groupId);
			await f.store.enrollDevice(groupId, {
				deviceId: "device",
				fingerprint: "device-fingerprint",
				publicKey: "device-key",
			});
			await closeGroup(f.exec, groupId, "adopted");

			for (const [index, coordinatorId] of [undefined, "coordinator"].entries()) {
				const scopeId = `${groupId}-${index}`;
				await f.store.createScope({ scopeId, label: "New", groupId, coordinatorId });

				expect(await spaceRows(f, scopeId)).toEqual([
					[{ group_id: groupId, coordinator_id: "coordinator" }],
					[{ scope_id: scopeId, coordinator_id: "coordinator", group_id: groupId, revision: 1 }],
					[],
					[],
				]);
				await expect(
					f.store.grantScopeMembership({
						effectId: `${scopeId}-grant`,
						scopeId,
						deviceId: "device",
						groupId,
					}),
				).rejects.toMatchObject({ code: "scope_membership_managed" });
			}
		}));
}

function registerRefusedSpaceTests(withFixture: WithFixture, prefix: string) {
	it("refuses a Space that an adopted group can't manage", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-create-refused`;
			const scopeId = `${groupId}-space`;
			await f.store.createGroup(groupId);
			await closeGroup(f.exec, groupId, "adopted");
			const create = (extra: Partial<Parameters<CoordinatorStore["createScope"]>[0]> = {}) =>
				f.store.createScope({ scopeId, label: "New", groupId, ...extra });

			await expect(create({ coordinatorId: "other" })).rejects.toThrow("coordinatorId must be");
			await expect(create({ authorityType: "local" })).rejects.toThrow("authorityType must be");
			expect(await spaceRows(f, scopeId)).toEqual([[], [], [], []]);
		}));

	it.each(["frozen", "adopted"] as const)(
		"refuses a Space ID that already has members in a group that is %s",
		(state) =>
			withFixture(async (f) => {
				const groupId = `${prefix}-left-behind-${state}`;
				const scopeId = `${groupId}-space`;
				await f.store.createGroup(groupId);
				await closeGroup(f.exec, groupId, state);
				await f.exec(
					`INSERT INTO coordinator_scope_memberships(scope_id, device_id, updated_at)
					VALUES (?, 'left-behind', 'then')`,
					scopeId,
				);

				const creating = f.store.createScope({ scopeId, label: "New", groupId });

				await expect(creating).rejects.toThrow("scope_create_conflict");
				expect(await spaceRows(f, scopeId)).toEqual([[], [], [], [{ device_id: "left-behind" }]]);
			}),
	);

	it("creates no Space in an adopted group when something else adds an audience entry", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-create-with-entry`;
			const scopeId = `${groupId}-space`;
			await f.store.createGroup(groupId);
			await closeGroup(f.exec, groupId, "adopted");
			await f.exec(`CREATE TRIGGER fixture_adds_entry AFTER INSERT ON coordinator_managed_scopes
				WHEN NEW.scope_id = '${scopeId}' BEGIN
				INSERT INTO coordinator_space_audience_entries(scope_id, kind, subject_id)
				VALUES (NEW.scope_id, 'team', 'team');
				END`);

			const creating = f.store.createScope({ scopeId, label: "New", groupId });

			await expect(creating).rejects.toThrow("scope_create_conflict");
			await f.exec("DROP TRIGGER fixture_adds_entry");
			expect(await spaceRows(f, scopeId)).toEqual([[], [], [], []]);
		}));

	it("creates a Space without an audience in a frozen group", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-create-frozen`;
			await f.store.createGroup(groupId);
			await closeGroup(f.exec, groupId, "frozen");

			await f.store.createScope({ scopeId: `${groupId}-space`, label: "New", groupId });

			expect(await spaceRows(f, `${groupId}-space`)).toEqual([
				[{ group_id: groupId, coordinator_id: null }],
				[],
				[],
				[],
			]);
		}));
}

/** D1 reads before its batch, so the group can close in between. `racing` runs the change then. */
export function registerGroupAccessRaces(withFixture: WithFixture, racing: Racing, prefix: string) {
	registerLaterRevokeRaces(withFixture, racing, prefix);
	registerJobEndingRaces(withFixture, racing, prefix);
	it.each(["frozen", "adopted"] as const)(
		"writes nothing when the group becomes %s between the read and the batch",
		(state) =>
			withFixture(async (f) => {
				const base = `${prefix}-race-${state}`;
				const attempt = async (name: string, act: (s: CoordinatorStore) => Promise<unknown>) => {
					const scopeId = `${base}-${name}`;
					await checkLegacyMembershipReplay(f, scopeId);
					const before = await membershipFenceSnapshot(f, scopeId);
					const store = racing(f, () => closeGroup(f.exec, `${scopeId}-group`, state));
					const error = await act(store).then(
						() => null,
						(reason: { code?: string; message: string }) => reason.code ?? reason.message,
					);
					expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
					return error;
				};

				expect(
					await attempt("grant", (store) =>
						store.grantScopeMembership({
							effectId: `${base}-late`,
							scopeId: `${base}-grant`,
							deviceId: "second-device",
							groupId: `${base}-grant-group`,
						}),
					),
				).toBe(refusalCode(state));
				expect(
					await attempt("update", (store) =>
						store.updateScope({ scopeId: `${base}-update`, manifestHash: "late" }),
					),
				).toBe(refusalCode(state));
				expect(
					await attempt("create", (store) =>
						store.createScope({
							scopeId: `${base}-late-space`,
							label: "Late",
							groupId: `${base}-create-group`,
						}),
					),
				).toBe("scope_create_conflict");
				expect(await spaceRows(f, `${base}-late-space`)).toEqual([[], [], [], []]);
			}),
	);
}

type Racing = (f: FenceFixture, beforeBatch: () => Promise<void>) => CoordinatorStore;

function registerLaterRevokeRaces(withFixture: WithFixture, racing: Racing, prefix: string) {
	it.each([
		["the same request ends", "device", "late", 1],
		["another request ends", "active-device", "first", 2],
	])("stores a direct revoke once when %s the access before its batch", (_n, deviceId, first, n) =>
		withFixture(async (f) => {
			const scopeId = `${prefix}-race-${first}`;
			const groupId = `${scopeId}-group`;
			await checkLegacyMembershipReplay(f, scopeId);
			await endedByEdit(f, scopeId);
			await closeGroup(f.exec, groupId, "adopted");
			const request = { scopeId, groupId, deviceId };
			let calls = 0;
			const store = racing(f, async () => {
				calls++;
				if (calls > 1) return;
				const effectId = `${scopeId}-${first}`;
				await f.store.revokeScopeMembership({ ...request, effectId });
				if (first === "late") return;
				await f.exec(
					`UPDATE coordinator_scope_membership_effect_receipts
					 SET request_json = json_set(request_json, '$.reasons', json('[]')) WHERE effect_id = ?`,
					effectId,
				);
			});

			const late = { ...request, effectId: `${scopeId}-late` };
			expect(await store.revokeScopeMembership(late)).toBe(true);

			for (const table of ["effect_receipts", "audit_log"]) {
				const rows = await f.rows(
					`SELECT status FROM coordinator_scope_membership_${table}
					 WHERE scope_id = ? AND effect_id IN (?, ?)`,
					scopeId,
					`${scopeId}-${first}`,
					late.effectId,
				);
				expect(rows).toEqual(Array(n).fill({ status: "revoked" }));
			}
		}),
	);
}

/** Written out, because released versions send it. A changed prefix has to fail these tests. */
export const jobEffectId = (name: string) => `recipient-policy-reconciliation-effect-v1:${name}`;

/** The memberships that `checkLegacyMembershipReplay` leaves, and what a revoke of each answers. */
const MEMBERSHIPS = [
	{ membership: "an active membership", deviceId: "active-device", revoked: true },
	{ membership: "an ended membership", deviceId: "device", revoked: true },
	{ membership: "a membership ended by an edit", deviceId: "device", revoked: true, edit: true },
	{ membership: "no membership", deviceId: "missing", revoked: false },
];

const EVERY_CELL = (["open", "frozen", "adopted"] as const).flatMap((state) =>
	MEMBERSHIPS.map((cell, index) => ({ ...cell, state, index })),
);

function registerJobEndingTests(withFixture: WithFixture, prefix: string) {
	it.each(EVERY_CELL)(
		"for $membership in a group that is $state, refuses only the job, and only once adopted",
		({ state, deviceId, revoked, edit, index }) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-job-${state}-${index}`;
				const groupId = `${scopeId}-group`;
				await checkLegacyMembershipReplay(f, scopeId);
				if (edit) await endedByEdit(f, scopeId);
				if (state !== "open") await closeGroup(f.exec, groupId, state);
				const request = { scopeId, groupId, deviceId };
				const before = await membershipFenceSnapshot(f, scopeId);

				const job = f.store.revokeScopeMembership({
					...request,
					effectId: jobEffectId(scopeId),
				});

				if (state === "adopted") {
					await expect(job).rejects.toMatchObject({ code: "scope_membership_managed" });
					expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
				} else expect(await job).toBe(revoked);
				expect(
					await f.store.revokeScopeMembership({ ...request, effectId: `${scopeId}-direct` }),
				).toBe(revoked);
			}),
	);
}

function registerOtherJobCases(withFixture: WithFixture, prefix: string) {
	it("answers a repeat of a job request that committed before the adoption", () =>
		withFixture(async (f) => {
			const scopeId = `${prefix}-job-repeat`;
			const groupId = `${scopeId}-group`;
			await checkLegacyMembershipReplay(f, scopeId);
			const request = {
				scopeId,
				groupId,
				deviceId: "active-device",
				effectId: jobEffectId(scopeId),
			};
			expect(await f.store.revokeScopeMembership(request)).toBe(true);
			await closeGroup(f.exec, groupId, "adopted");
			const before = await membershipFenceSnapshot(f, scopeId);

			expect(await f.store.revokeScopeMembership(request)).toBe(true);
			expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
		}));

	it("refuses the job when only the membership's own group is adopted", () =>
		withFixture(async (f) => {
			const scopeId = `${prefix}-job-moved`;
			const other = `${scopeId}-other-group`;
			await checkLegacyMembershipReplay(f, scopeId);
			await f.store.createGroup(other);
			await f.exec(
				"UPDATE coordinator_scope_memberships SET group_id = ? WHERE scope_id = ?",
				other,
				scopeId,
			);
			await closeGroup(f.exec, other, "adopted");

			const job = f.store.revokeScopeMembership({
				scopeId,
				deviceId: "active-device",
				effectId: jobEffectId(scopeId),
			});

			await expect(job).rejects.toMatchObject({ code: "scope_membership_managed" });
		}));
}

function registerJobEndingRaces(withFixture: WithFixture, racing: Racing, prefix: string) {
	registerMovedSpaceRaces(withFixture, racing, prefix);
	const cells = (["frozen", "adopted"] as const).flatMap((state) =>
		MEMBERSHIPS.map((cell, index) => ({ ...cell, state, index })),
	);
	it.each(cells)(
		"rechecks the job for $membership when the group becomes $state before its write",
		({ state, deviceId, revoked, edit, index }) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-job-race-${state}-${index}`;
				const groupId = `${scopeId}-group`;
				await checkLegacyMembershipReplay(f, scopeId);
				if (edit) await endedByEdit(f, scopeId);
				const before = await membershipFenceSnapshot(f, scopeId);
				const store = racing(f, () => closeGroup(f.exec, groupId, state));

				const job = store.revokeScopeMembership({
					scopeId,
					groupId,
					deviceId,
					effectId: jobEffectId(scopeId),
				});

				// An ending that nobody may undo is stored nowhere, so there is no write to race.
				const writes = !(deviceId === "device" && !edit);
				if (state === "frozen" || !writes) expect(await job).toBe(revoked);
				else {
					await expect(job).rejects.toMatchObject({ code: "scope_membership_managed" });
					expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
				}
			}),
	);
}

function registerMovedSpaceRaces(withFixture: WithFixture, racing: Racing, prefix: string) {
	it.each(["active-device", "device"])(
		"rechecks the job for %s when the Space moves to a group that is then adopted",
		(deviceId) =>
			withFixture(async (f) => {
				const scopeId = `${prefix}-job-rebound-${deviceId}`;
				const other = `${scopeId}-other-group`;
				await checkLegacyMembershipReplay(f, scopeId);
				await endedByEdit(f, scopeId);
				await f.store.createGroup(other);
				const before = await membershipFenceSnapshot(f, scopeId);
				const store = racing(f, async () => {
					await f.exec(
						"UPDATE coordinator_scopes SET group_id = ? WHERE scope_id = ?",
						other,
						scopeId,
					);
					await closeGroup(f.exec, other, "adopted");
				});

				const job = store.revokeScopeMembership({
					scopeId,
					deviceId,
					effectId: jobEffectId(scopeId),
				});

				await expect(job).rejects.toMatchObject({ code: "scope_membership_managed" });
				expect((await membershipFenceSnapshot(f, scopeId)).slice(1)).toEqual(before.slice(1));
			}),
	);
}
