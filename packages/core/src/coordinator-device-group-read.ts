import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

interface DeviceGroupKey {
	readonly ownerIdentityId: string;
	readonly deviceGroupId: string;
}

interface DeviceGroupPin {
	readonly deviceId: string;
	readonly ownershipBindingId: string;
	readonly keyFingerprint: string;
}

interface DeviceGroupEvidence extends DeviceGroupKey {
	readonly pins: readonly DeviceGroupPin[];
}

type DeviceGroupRead =
	| { readonly kind: "verified"; readonly group: DeviceGroupEvidence }
	| { readonly kind: "missing" }
	| { readonly kind: "unavailable" };

type Statement = Parameters<DeviceRemovalBackend["batch"]>[0][number];

// Start from the group so an existing group with no placement has one null-extended row.
const READ_GROUP = `SELECT g.owner_identity_id AS ownerIdentityId, g.device_group_id AS deviceGroupId,
 m.device_id AS deviceId, m.ownership_binding_id AS ownershipBindingId,
 m.key_fingerprint AS keyFingerprint
 FROM coordinator_device_groups AS g
 LEFT JOIN coordinator_device_group_members AS m
   ON m.owner_identity_id = g.owner_identity_id AND m.device_group_id = g.device_group_id
 WHERE g.owner_identity_id = ? AND g.device_group_id = ?
 ORDER BY m.device_id`;

function isGroupId(value: unknown): value is string {
	return isStrictRecipientPolicyId(value) && value.isWellFormed();
}

function readPins(target: DeviceGroupKey, rows: readonly unknown[]): DeviceGroupPin[] | null {
	const pins = new Map<string, DeviceGroupPin>();
	for (const row of rows) {
		if (!row || typeof row !== "object") return null;
		const { ownerIdentityId, deviceGroupId, deviceId, ownershipBindingId, keyFingerprint } =
			row as Record<string, unknown>;
		if (ownerIdentityId !== target.ownerIdentityId || deviceGroupId !== target.deviceGroupId)
			return null;
		if (
			rows.length === 1 &&
			deviceId === null &&
			ownershipBindingId === null &&
			keyFingerprint === null
		)
			return [];
		if (
			!isGroupId(deviceId) ||
			!isGroupId(ownershipBindingId) ||
			typeof keyFingerprint !== "string" ||
			!/^[a-f0-9]{64}$/u.test(keyFingerprint) ||
			pins.has(deviceId)
		)
			return null;
		pins.set(deviceId, { deviceId, ownershipBindingId, keyFingerprint });
	}
	return [...pins.values()];
}

function decodeGroup(target: DeviceGroupKey, result: unknown): DeviceGroupRead {
	const output = result as { success?: boolean; results?: unknown } | null;
	if (output?.success === false || !Array.isArray(output?.results)) return { kind: "unavailable" };
	if (output.results.length === 0) return { kind: "missing" };
	const pins = readPins(target, output.results);
	return pins ? { kind: "verified", group: { ...target, pins } } : { kind: "unavailable" };
}

/**
 * Disposable storage contract. Include this statement in the same batch as the
 * audience's other inputs. Owner scoping is a lookup key, not caller authorization.
 * A verified read returns stored pins, which still need current ownership checks.
 */
export function planCoordinatorDeviceGroupRead({
	ownerIdentityId,
	deviceGroupId,
}: DeviceGroupKey): {
	readonly statement: Statement;
	decode(result: unknown): DeviceGroupRead;
} {
	if (!isGroupId(ownerIdentityId) || !isGroupId(deviceGroupId))
		throw new Error("device_group_key_invalid");
	const target = { ownerIdentityId, deviceGroupId };
	return {
		statement: { sql: READ_GROUP, values: [ownerIdentityId, deviceGroupId], read: true },
		decode: (result) => decodeGroup(target, result),
	};
}
