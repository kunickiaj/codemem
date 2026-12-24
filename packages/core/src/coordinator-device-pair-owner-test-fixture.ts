import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import type {
	DevicePairOwnerInput,
	DevicePairOwnerResult,
} from "./coordinator-device-pair-owner.js";

const NOW = "2026-12-14T00:00:00.000Z";
const COORDINATOR = "https://coordinator.example.test";
const OWNER = "owner";

type Value = AuthLinkStatement["values"][number];
type Columns = Record<string, Value>;

/** A synthetic key per device ID. Only the encoding matters: nothing signs with these keys. */
export function deviceKey(deviceId: string) {
	const raw = createHash("sha256").update(deviceId).digest("hex");
	const wire = Buffer.from(`0000000b7373682d6564323535313900000020${raw}`, "hex");
	const publicKey = `ssh-ed25519 ${wire.toString("base64")}`;
	return {
		publicKey,
		keyId: createHash("sha256").update(wire).digest("hex"),
		fingerprint: createHash("sha256").update(publicKey).digest("hex"),
	};
}

export interface DevicePairOwnerFixture {
	run(sql: string, ...values: AuthLinkStatement["values"]): Promise<void>;
	read(input: DevicePairOwnerInput): Promise<DevicePairOwnerResult>;
}

interface PairCase {
	readonly name: string;
	readonly expected: DevicePairOwnerResult["kind"];
	/** Stored for both devices' Identity instead of `owner`. */
	readonly identityId?: string;
	/** Columns stored for the second device instead of its verified ones. */
	readonly enrollment?: Columns;
	/** The same for its ownership binding, or null to store no binding. */
	readonly binding?: Columns | null;
	readonly arrange?: (f: DevicePairOwnerFixture, input: DevicePairOwnerInput) => Promise<void>;
	readonly ask?: (input: DevicePairOwnerInput) => DevicePairOwnerInput;
}

function insert(f: DevicePairOwnerFixture, table: string, row: Columns) {
	const columns = Object.keys(row);
	return f.run(
		`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		...Object.values(row),
	);
}

async function seedDevice(
	f: DevicePairOwnerFixture,
	device: { groupId: string; deviceId: string; identityId: string },
	stored: Pick<PairCase, "enrollment" | "binding"> = {},
) {
	const { groupId, deviceId, identityId } = device;
	const { publicKey, keyId, fingerprint } = deviceKey(deviceId);
	await insert(f, "enrolled_devices", {
		group_id: groupId,
		device_id: deviceId,
		public_key: publicKey,
		fingerprint,
		identity_id: identityId,
		created_at: NOW,
		key_id: keyId,
		...stored.enrollment,
	});
	if (stored.binding === null) return;
	await insert(f, "coordinator_device_ownership_bindings", {
		device_id: deviceId,
		key_id: keyId,
		identity_id: identityId,
		coordinator_id: COORDINATOR,
		binding_id: `binding-${deviceId}`,
		provenance: "owner_enrollment",
		source_ref: `source-${deviceId}`,
		bound_at: NOW,
		...stored.binding,
	});
}

/** Two enrollments and bindings only. No Space, membership, or managed marker is stored. */
export async function seedPair(
	f: DevicePairOwnerFixture,
	name: string,
	stored: Pick<PairCase, "identityId" | "enrollment" | "binding"> = {},
): Promise<DevicePairOwnerInput> {
	const groupId = `group-${name}`;
	const [first, second] = [`${name}-first`, `${name}-second`];
	const identityId = stored.identityId ?? OWNER;
	await f.run(
		"INSERT INTO groups (group_id, created_at) VALUES (?, ?), (?, ?)",
		groupId,
		NOW,
		`other-${groupId}`,
		NOW,
	);
	await seedDevice(f, { groupId, deviceId: first, identityId });
	await seedDevice(f, { groupId, deviceId: second, identityId }, stored);
	return {
		coordinatorId: COORDINATOR,
		groupId,
		devices: [
			{ deviceId: first, keyId: deviceKey(first).keyId },
			{ deviceId: second, keyId: deviceKey(second).keyId },
		],
	};
}

const reversed = (input: DevicePairOwnerInput): DevicePairOwnerInput => ({
	...input,
	devices: [input.devices[1], input.devices[0]],
});

function revoke(subject: "device_id" | "ed25519_key"): PairCase["arrange"] {
	return (f, { devices: [, { deviceId, keyId }] }) =>
		insert(f, "coordinator_device_revocations", {
			subject_kind: subject,
			subject_value: subject === "device_id" ? deviceId : keyId,
			revocation_id: `revocation-${deviceId}`,
			evidence_group_id: "elsewhere",
			evidence_device_id: deviceId,
			evidence_public_key: deviceKey(deviceId).publicKey,
			evidence_fingerprint: deviceKey(deviceId).fingerprint,
			created_at: NOW,
		});
}

function remove(changed: { group?: "other"; device?: string; key?: string } = {}) {
	return (f: DevicePairOwnerFixture, { groupId, devices: [, second] }: DevicePairOwnerInput) => {
		const key = deviceKey(changed.key ?? second.deviceId);
		return insert(f, "coordinator_device_removals", {
			removal_id: `removal-${second.deviceId}`,
			group_id: changed.group ? `other-${groupId}` : groupId,
			device_id: changed.device ?? second.deviceId,
			public_key: key.publicKey,
			fingerprint: key.fingerprint,
			key_id: key.keyId,
			removed_at: NOW,
		});
	};
}

const askWithSecondKey =
	(keyId: (input: DevicePairOwnerInput) => string): PairCase["ask"] =>
	(input) => ({
		...input,
		devices: [input.devices[0], { ...input.devices[1], keyId: keyId(input) }],
	});

const OTHER_KEY_ID = deviceKey("another-device").keyId;

/** The device's real key with a comment that makes the stored text too long. */
function oversizedKey(deviceId: string): Columns {
	const publicKey = `${deviceKey(deviceId).publicKey} ${"x".repeat(4096)}`;
	return {
		public_key: publicKey,
		fingerprint: createHash("sha256").update(publicKey).digest("hex"),
	};
}

/** Run on both adapters. Every case is read in both device orders. */
export const PAIR_CASES: readonly PairCase[] = [
	{ name: "one-owner", expected: "same_identity" },
	{
		name: "reviewed-migration",
		binding: { provenance: "reviewed_legacy_migration" },
		expected: "same_identity",
	},
	{
		name: "removed-in-another-group",
		arrange: remove({ group: "other" }),
		expected: "same_identity",
	},
	{
		name: "lifted-removal",
		arrange: async (f, input) => {
			await remove()(f, input);
			await f.run(
				`UPDATE coordinator_device_removals SET lifted_at = ?, lifted_by_invite_id = 'invite'
				 WHERE group_id = ?`,
				NOW,
				input.groupId,
			);
		},
		expected: "same_identity",
	},
	{
		name: "also-enrolled-in-another-group",
		arrange: (f, { groupId, devices: [, { deviceId }] }) =>
			seedDevice(
				f,
				{ groupId: `other-${groupId}`, deviceId, identityId: "other-owner" },
				{ enrollment: { enabled: 0 }, binding: null },
			),
		expected: "same_identity",
	},
	{
		name: "two-owners",
		enrollment: { identity_id: "other-owner" },
		binding: { identity_id: "other-owner" },
		expected: "different_identity",
	},
	{ name: "same-label-other-owner", binding: { identity_id: "other-owner" }, expected: "unproven" },
	{
		name: "same-owner-other-label",
		enrollment: { identity_id: "other-owner" },
		expected: "unproven",
	},
	{ name: "invitation-label-only", binding: null, expected: "unproven" },
	{ name: "no-enrollment-label", enrollment: { identity_id: null }, expected: "unproven" },
	{ name: "malformed-identity", identityId: " owner", expected: "unproven" },
	{
		name: "binding-from-another-coordinator",
		binding: { coordinator_id: "https://other.example.test" },
		expected: "unproven",
	},
	{ name: "stale-binding-key", binding: { key_id: OTHER_KEY_ID }, expected: "unproven" },
	{ name: "empty-stored-key-id", enrollment: { key_id: "" }, expected: "unproven" },
	{
		name: "stored-key-ids-disagree-with-key",
		enrollment: { key_id: deviceKey("stored-id").keyId },
		binding: { key_id: deviceKey("stored-id").keyId },
		ask: askWithSecondKey(() => deviceKey("stored-id").keyId),
		expected: "unproven",
	},
	{ name: "stale-fingerprint", enrollment: { fingerprint: OTHER_KEY_ID }, expected: "unproven" },
	{ name: "malformed-key", enrollment: { public_key: "not-a-key" }, expected: "unproven" },
	{
		name: "oversized-key",
		enrollment: oversizedKey("oversized-key-second"),
		expected: "unproven",
	},
	{ name: "disabled", enrollment: { enabled: 0 }, expected: "unproven" },
	{ name: "malformed-enabled-flag", enrollment: { enabled: 2 }, expected: "unproven" },
	{ name: "revoked-device", arrange: revoke("device_id"), expected: "unproven" },
	{ name: "revoked-key", arrange: revoke("ed25519_key"), expected: "unproven" },
	{
		name: "removed-device",
		arrange: remove({ key: "removed-device-earlier-key" }),
		expected: "unproven",
	},
	{
		name: "removed-key",
		arrange: remove({ device: "removed-key-earlier-device" }),
		expected: "unproven",
	},
	{
		name: "archived-group",
		arrange: (f, { groupId }) =>
			f.run("UPDATE groups SET archived_at = ? WHERE group_id = ?", NOW, groupId),
		expected: "unproven",
	},
	{
		name: "enrolled-in-another-group",
		enrollment: { group_id: "other-group-enrolled-in-another-group" },
		expected: "unproven",
	},
	{
		name: "asked-for-another-group",
		ask: (input) => ({ ...input, groupId: `other-${input.groupId}` }),
		expected: "unproven",
	},
	{
		name: "asked-for-another-coordinator",
		ask: (input) => ({ ...input, coordinatorId: "https://other.example.test" }),
		expected: "unproven",
	},
	{
		name: "asked-with-a-replaced-key",
		ask: askWithSecondKey(() => deviceKey("replaced-key").keyId),
		expected: "unproven",
	},
	{
		name: "asked-with-swapped-keys",
		ask: (input) => ({
			...input,
			devices: [
				{ ...input.devices[0], keyId: input.devices[1].keyId },
				{ ...input.devices[1], keyId: input.devices[0].keyId },
			],
		}),
		expected: "unproven",
	},
];

export async function checkPairCase(f: DevicePairOwnerFixture, pairCase: PairCase) {
	const seeded = await seedPair(f, pairCase.name, pairCase);
	await pairCase.arrange?.(f, seeded);
	const input = pairCase.ask?.(seeded) ?? seeded;
	const expected =
		pairCase.expected === "same_identity"
			? { kind: "same_identity", identityId: OWNER }
			: { kind: pairCase.expected };
	expect(await f.read(input)).toEqual(expected);
	expect(await f.read(reversed(input))).toEqual(expected);
}
