import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import type { FenceFixture } from "./coordinator-legacy-membership-fence-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type WithFixture = (use: (f: FenceFixture) => Promise<void>) => Promise<void>;

/** A Space at epoch 1 whose member was turned off and on, so that its own epoch is 2. */
async function arrange(f: FenceFixture, name: string, publicKey = UNRELATED_PUBLIC_KEY) {
	const [groupId, scopeId, deviceId] = [`${name}-group`, `${name}-space`, `${name}-device`];
	await f.store.createGroup(groupId);
	await f.store.enrollDevice(groupId, {
		deviceId,
		publicKey,
		fingerprint: fingerprintPublicKey(publicKey),
	});
	await f.store.createScope({
		scopeId,
		label: "Space",
		groupId,
		coordinatorId: "coordinator",
		membershipEpoch: 1,
	});
	const grant = (effect: string, membershipEpoch: number | null, role = "admin") =>
		f.store.grantScopeMembership({
			effectId: `${name}-${effect}`,
			scopeId,
			deviceId,
			role,
			membershipEpoch,
			coordinatorId: "coordinator",
			groupId,
			actorType: "admin",
			actorId: "admin-device",
		});
	const original = await grant("original", 1, "member");
	await f.store.setDeviceEnabled(groupId, deviceId, false);
	await f.store.setDeviceEnabled(groupId, deviceId, true);
	/** Everything stored about the Space's members, without this test's names. */
	const stored = async () => {
		const read = async (table: string, order: string) => {
			const rows = await f.rows(
				`SELECT * FROM coordinator_scope_membership${table} WHERE scope_id = ? ORDER BY ${order}`,
				scopeId,
			);
			// Tests can share a database, so the number of an audit row says nothing here.
			return (rows as Record<string, unknown>[]).map(({ event_id: _, ...row }) => row);
		};
		const everything = {
			members: await read("s", "device_id"),
			receipts: await read("_effect_receipts", "effect_id"),
			audit: await read("_audit_log", "event_id"),
		};
		return JSON.parse(JSON.stringify(everything).replaceAll(name, "test")) as typeof everything;
	};
	return { groupId, scopeId, deviceId, grant, original, stored };
}

/** The rules that both stores share. `prefix` keeps IDs apart in a database shared by tests. */
export function registerLowerEpochGrantContract(withFixture: WithFixture, prefix: string) {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05.000Z") });
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	registerSameAsNoEpoch(withFixture, prefix);
	registerRepeats(withFixture, prefix);
	registerRefusals(withFixture, prefix);
}

const blockId = (f: FenceFixture, deviceId: string) =>
	f.exec(
		`INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
		 evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
		VALUES ('device_id', ?, 'block', 'group', 'device', 'key', 'fingerprint', 'then')`,
		deviceId,
	);

function registerSameAsNoEpoch(withFixture: WithFixture, prefix: string) {
	it.each([
		{ who: "an active member", role: "admin" },
		{ who: "an active member", role: "member" },
		// A block doesn't refuse grants. It keeps the device out of every list, also afterwards.
		{ who: "a blocked member", role: "admin" },
	])(
		"stores and answers for $who what a grant without an epoch does: $role",
		async ({ who, role }) => {
			const run = async (name: string, epoch: number | null) => {
				let outcome: unknown;
				await withFixture(async (f) => {
					const t = await arrange(f, name);
					if (who === "a blocked member") await blockId(f, t.deviceId);
					const answer = await t.grant("again", epoch, role);
					expect(Object.keys(answer)).toEqual(Object.keys(t.original));
					expect(await t.grant("again", epoch, role)).toEqual(answer);
					outcome = {
						answer: JSON.parse(JSON.stringify(answer).replaceAll(name, "test")),
						...(await t.stored()),
					};
				});
				return outcome as Awaited<ReturnType<Awaited<ReturnType<typeof arrange>>["stored"]>> & {
					answer: Record<string, unknown>;
				};
			};
			const name = `${prefix}-${who.replaceAll(" ", "-")}-${role}`;
			const without = await run(`${name}-without`, null);
			const lower = await run(`${name}-lower`, 1);

			// The receipt also keeps the request as it was sent. Nothing else may differ.
			const requested = (outcome: typeof lower) =>
				outcome.receipts.map((row) => JSON.parse(String(row.request_json)).membershipEpoch);
			expect([requested(without), requested(lower)]).toEqual([
				[null, 1],
				[1, 1],
			]);
			const sent = (outcome: typeof lower) => ({
				...outcome,
				receipts: outcome.receipts.map((row) => ({
					...row,
					request_json: { ...JSON.parse(String(row.request_json)), membershipEpoch: "as sent" },
				})),
			});
			expect(sent(lower)).toEqual(sent(without));
			expect(lower.answer).toMatchObject({ role, status: "active", membership_epoch: 2 });
			expect(lower.members).toEqual([lower.answer]);
			expect(lower.receipts).toHaveLength(2);
			expect(lower.audit).toHaveLength(2);
		},
	);
}

type Arranged = Awaited<ReturnType<typeof arrange>>;

const REFUSED: Record<string, { by: string; prepare: (f: FenceFixture, t: Arranged) => unknown }> =
	{
		"access that ended": {
			by: "scope_membership_revoked",
			prepare: (f, { scopeId, deviceId }) =>
				f.store.revokeScopeMembership({ effectId: `${scopeId}-end`, scopeId, deviceId }),
		},
		"a device that was removed": {
			by: "device_not_enrolled",
			prepare: (f, { groupId, deviceId }) => f.store.removeDevice(groupId, deviceId),
		},
		"a device that is off": {
			by: "device_not_enrolled",
			prepare: (f, { groupId, deviceId }) => f.store.setDeviceEnabled(groupId, deviceId, false),
		},
		"an epoch below the Space's": {
			by: "membershipEpoch must not be lower than the scope membershipEpoch.",
			prepare: (f, { scopeId }) => f.store.updateScope({ scopeId, membershipEpoch: 2 }),
		},
		"a membership in any other state": {
			by: "membershipEpoch must not move backwards.",
			prepare: (f, { scopeId }) =>
				f.exec(
					"UPDATE coordinator_scope_memberships SET status = 'other' WHERE scope_id = ?",
					scopeId,
				),
		},
		"a frozen group": {
			by: "group_access_frozen",
			prepare: (f, { groupId }) => closeGroup(f.exec, groupId, "frozen"),
		},
		"an adopted group": {
			by: "scope_membership_managed",
			prepare: (f, { groupId }) => closeGroup(f.exec, groupId, "adopted"),
		},
	};

const LATER_CHANGES: Record<string, (f: FenceFixture, t: Arranged) => unknown> = {
	"the device was turned off": (f, { groupId, deviceId }) =>
		f.store.setDeviceEnabled(groupId, deviceId, false),
	"the Space's epoch rose": (f, { scopeId }) =>
		f.store.updateScope({ scopeId, membershipEpoch: 5 }),
};

function registerRepeats(withFixture: WithFixture, prefix: string) {
	const cases = Object.keys(LATER_CHANGES).flatMap((change) => [
		{ change, epoch: 1 },
		{ change, epoch: null },
	]);
	it.each(cases)(
		"repeats its answer and writes nothing after $change: $epoch",
		({ change, epoch }) =>
			withFixture(async (f) => {
				const index = Object.keys(LATER_CHANGES).indexOf(change);
				const t = await arrange(f, `${prefix}-repeat-${index}-${epoch}`);
				const answer = await t.grant("again", epoch);
				await LATER_CHANGES[change]?.(f, t);
				const before = await t.stored();

				expect(await t.grant("again", epoch)).toEqual(answer);
				expect(await t.stored()).toEqual(before);
				await expect(t.grant("new", 1)).rejects.toThrow();
				expect(await t.stored()).toEqual(before);
			}),
	);
}

function registerRefusals(withFixture: WithFixture, prefix: string) {
	it.each(Object.entries(REFUSED))("refuses %s and writes nothing", (what, { by, prepare }) =>
		withFixture(async (f) => {
			const name = `${prefix}-refused-${Object.keys(REFUSED).indexOf(what)}`;
			// A removal refuses the key in every group of a shared database.
			const t = await arrange(f, name, `${name}-key`);
			await prepare(f, t);
			const before = await t.stored();

			const answer = await t.grant("again", 1).catch((error) => error.code ?? error.message);
			expect(answer).toBe(by);
			expect(await t.stored()).toEqual(before);
		}),
	);
}
