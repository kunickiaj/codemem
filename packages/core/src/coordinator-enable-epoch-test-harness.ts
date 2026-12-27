import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	THIRD_PUBLIC_KEY,
	UNRELATED_PUBLIC_KEY,
} from "./coordinator-enrollment-revocation-test-harness.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { MAX_SCOPE_EPOCH } from "./coordinator-legacy-device-ownership.js";
import type { FenceFixture } from "./coordinator-legacy-membership-fence-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type WithFixture = (use: (f: FenceFixture) => Promise<void>) => Promise<void>;

const enrollment = (deviceId: string, publicKey: string) => ({
	deviceId,
	publicKey,
	fingerprint: fingerprintPublicKey(publicKey),
});

interface SpaceRow {
	space?: number;
	member?: number;
	status?: string;
	groupId?: string;
	deviceId?: string;
}

/** A group with one device that is turned off. */
async function arrange(f: FenceFixture, name: string, publicKey = CANONICAL_PUBLIC_KEY) {
	const groupId = `${name}-group`;
	const deviceId = `${name}-device`;
	await f.store.createGroup(groupId);
	await f.store.enrollDevice(groupId, enrollment(deviceId, publicKey));
	const turn = (on: boolean, store: CoordinatorStore = f.store) =>
		store.setDeviceEnabled(groupId, deviceId, on);
	await turn(false);
	return {
		groupId,
		deviceId,
		turn,
		/** Adds a Space with a stored membership, of this device unless `row` says otherwise. */
		space: (label: string, row: SpaceRow) =>
			storeSpace(f, `${name}-${label}`, { groupId, deviceId, ...row }),
		/** Every stored membership as "<Space> <status> <epoch>", without the test's prefix. */
		members: async () => {
			const rows = await f.rows(
				`SELECT scope_id, status, membership_epoch FROM coordinator_scope_memberships
				 WHERE scope_id LIKE ? ORDER BY scope_id`,
				`${name}-%`,
			);
			return (rows as { scope_id: string; status: string; membership_epoch: number }[]).map(
				(m) => `${m.scope_id.slice(name.length + 1)} ${m.status} ${m.membership_epoch}`,
			);
		},
	};
}

async function storeSpace(
	f: FenceFixture,
	scopeId: string,
	row: SpaceRow & { groupId: string; deviceId: string },
) {
	const { groupId, deviceId, space = 3, member = 3, status = "active" } = row;
	await f.store.createScope({
		scopeId,
		label: scopeId,
		groupId,
		coordinatorId: "coordinator",
		membershipEpoch: space,
	});
	await f.exec(
		`INSERT INTO coordinator_scope_memberships
		(scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
		VALUES (?, ?, ?, ?, 'coordinator', ?, 'then')`,
		scopeId,
		deviceId,
		status,
		member,
		groupId,
	);
	return scopeId;
}

/** The rules that both stores share. `prefix` keeps IDs apart in a database shared by tests. */
export function registerEnableEpochContract(withFixture: WithFixture, prefix: string) {
	registerRaises(withFixture, prefix);
	registerWhichMemberships(withFixture, prefix);
	registerEndings(withFixture, prefix);
	registerRefusedTurnOns(withFixture, prefix);
}

function registerRaises(withFixture: WithFixture, prefix: string) {
	it("raises the device's active memberships by one when it is turned on, and only then", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-once`);
			await t.space("a", {});
			await t.space("b", { space: 3, member: 7 });
			const before = ["a active 3", "b active 7"];
			expect(await t.members()).toEqual(before);
			const after = ["a active 4", "b active 8"];

			expect(await t.turn(true)).toBe(true);
			expect(await t.members()).toEqual(after);
			expect(await t.turn(true)).toBe(true);
			expect(await t.members()).toEqual(after);
			expect(await t.turn(false)).toBe(true);
			expect(await t.members()).toEqual(after);
			expect(await t.turn(true)).toBe(true);
			expect(await t.members()).toEqual(["a active 5", "b active 9"]);
		}));

	it("raises nothing for a device that was never off", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-on`);
			await f.exec("UPDATE enrolled_devices SET enabled = 1 WHERE device_id = ?", t.deviceId);
			await t.space("a", {});

			expect(await t.turn(true)).toBe(true);
			expect(await t.members()).toEqual(["a active 3"]);
		}));
}

function registerWhichMemberships(withFixture: WithFixture, prefix: string) {
	it("includes archived Spaces, and leaves every membership that doesn't come back", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-which`);
			const elsewhere = `${t.groupId}-elsewhere`;
			await f.store.createGroup(elsewhere);
			const archived = await t.space("archived", {});
			await f.store.updateScope({ scopeId: archived, status: "archived" });
			await t.space("behind-its-space", { space: 5, member: 4 });
			await t.space("other-device", { deviceId: `${t.deviceId}-other` });
			await t.space("other-group", { groupId: elsewhere });
			await t.space("at-the-limit", { member: MAX_SCOPE_EPOCH });
			await t.space("below-the-limit", { member: MAX_SCOPE_EPOCH - 1 });

			expect(await t.turn(true)).toBe(true);
			expect(await t.members()).toEqual([
				"archived active 4",
				`at-the-limit active ${MAX_SCOPE_EPOCH}`,
				"behind-its-space active 4",
				`below-the-limit active ${MAX_SCOPE_EPOCH}`,
				"other-device active 3",
				"other-group active 3",
			]);
		}));

	it("writes no receipt and no audit row", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-records`);
			const scopeId = await t.space("a", {});

			await t.turn(true);
			for (const table of ["effect_receipts", "audit_log"])
				expect(
					await f.rows(
						`SELECT * FROM coordinator_scope_membership_${table} WHERE scope_id = ?`,
						scopeId,
					),
				).toEqual([]);
		}));
}

/** What the coordinator stores with the ending, for each kind of ending that keeps a reason. */
const REASONED_ENDINGS = ["space_audience", "team_member_removal", "device_block"];

function registerEndings(withFixture: WithFixture, prefix: string) {
	it("doesn't touch access that an admin ended directly", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-revoked`);
			const scopeId = await t.space("ended", {});
			await t.space("kept", {});
			await f.store.revokeScopeMembership({
				effectId: `${scopeId}-end`,
				scopeId,
				deviceId: t.deviceId,
			});

			expect(await t.turn(true)).toBe(true);
			expect(await t.members()).toEqual(["ended revoked 4", "kept active 4"]);
		}));

	it("ends raised access with a revoke that names no epoch or a later one", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-revoke-after`);
			const { deviceId } = t;
			const [a, b] = [await t.space("a", {}), await t.space("b", {})];
			await t.turn(true);
			const revoke = (scopeId: string, effect: string, membershipEpoch?: number) =>
				f.store.revokeScopeMembership({
					effectId: `${scopeId}-${effect}`,
					scopeId,
					deviceId,
					membershipEpoch,
				});

			await expect(revoke(a, "stale", 4)).rejects.toThrow("membershipEpoch must increase");
			expect(await t.members()).toEqual(["a active 4", "b active 4"]);
			expect(await revoke(a, "plain")).toBe(true);
			expect(await revoke(b, "later", 5)).toBe(true);
			expect(await t.members()).toEqual(["a revoked 5", "b revoked 5"]);
		}));

	it.each(REASONED_ENDINGS)(
		"doesn't touch access that ended in an adopted group: %s",
		(actorType) =>
			withFixture(async (f) => {
				const t = await arrange(f, `${prefix}-${actorType}`);
				const scopeId = await t.space("ended", { status: "revoked", member: 4 });
				await f.exec(
					`INSERT INTO coordinator_scope_membership_effect_receipts
					(effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
					 membership_epoch, updated_at, created_at)
					VALUES (?, 'revoke', json_object('actorType', ?, 'reasons', json_array()), 1, ?, ?,
					 'member', 'revoked', 4, 'then', 'then')`,
					`${scopeId}-end`,
					actorType,
					scopeId,
					t.deviceId,
				);
				await closeGroup(f.exec, t.groupId, "adopted");

				expect(await t.turn(true)).toBe(true);
				expect(await t.members()).toEqual(["ended revoked 4"]);
			}),
	);
}

/** Everything that keeps a device off. The device's memberships must then keep their epochs. */
const REFUSED: Record<
	string,
	(f: FenceFixture, groupId: string, deviceId: string) => Promise<unknown>
> = {
	"its ID is blocked": (f, _groupId, deviceId) =>
		f.exec(
			`INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
			 evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
			VALUES ('device_id', ?, 'block', 'group', 'device', 'key', 'fingerprint', 'then')`,
			deviceId,
		),
	"another person owns its ID": (f, groupId, deviceId) =>
		f.exec(
			`INSERT INTO coordinator_device_ownership_bindings
			(device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			VALUES (?, ?, 'someone-else', 'coordinator', ?, 'owner_enrollment', 'source', 'then')`,
			deviceId,
			createHash("sha256").update(groupId).digest("hex"),
			`${groupId}-binding`,
		),
	"it was removed from the group": (f, groupId, deviceId) =>
		f.store.removeDevice(groupId, deviceId),
};

function registerRefusedTurnOns(withFixture: WithFixture, prefix: string) {
	it.each(Object.keys(REFUSED))("raises nothing when the device stays off because %s", (reason) =>
		withFixture(async (f) => {
			// A removal refuses the key in every group of a shared database, so these use their own.
			const name = `${prefix}-refused-${Object.keys(REFUSED).indexOf(reason)}`;
			const t = await arrange(f, name, THIRD_PUBLIC_KEY);
			await t.space("a", {});
			await REFUSED[reason]?.(f, t.groupId, t.deviceId);
			const before = await t.members();

			const answer = await t.turn(true).catch((error: Error) => error.message);
			expect(answer).not.toBe(true);
			expect(await t.members()).toEqual(before);
		}),
	);
}

/** D1 reads the key before its batch, so it can change in between. */
export function registerEnableEpochRace(
	withFixture: WithFixture,
	racing: (f: FenceFixture, beforeBatch: () => Promise<void>) => CoordinatorStore,
	prefix: string,
) {
	it("raises nothing when the device's key changes first", () =>
		withFixture(async (f) => {
			const t = await arrange(f, `${prefix}-race`);
			await t.space("a", {});
			const store = racing(f, async () =>
				f.exec(
					"UPDATE enrolled_devices SET public_key = ?, key_id = ? WHERE device_id = ?",
					UNRELATED_PUBLIC_KEY,
					await ed25519KeyIdForRevocation(UNRELATED_PUBLIC_KEY),
					t.deviceId,
				),
			);

			expect(await t.turn(true, store)).toBe(false);
			expect(await t.members()).toEqual(["a active 3"]);
		}));
}
