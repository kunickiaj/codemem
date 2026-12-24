import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { hash, identifier } from "./coordinator-device-ownership-evidence-classify.js";
import {
	type EvidenceRecord,
	enrollmentPairStatement,
	requireEvidence,
	verifyEnrollment,
} from "./coordinator-verified-enrollment.js";

/** A device and key that the caller authenticated itself, not values it read from this store. */
export interface AuthenticatedDevice {
	readonly deviceId: string;
	/** Canonical Ed25519 key ID. */
	readonly keyId: string;
}

export interface DevicePairOwnerInput {
	readonly coordinatorId: string;
	readonly groupId: string;
	readonly devices: readonly [AuthenticatedDevice, AuthenticatedDevice];
}

export type DevicePairOwnerResult =
	| { readonly kind: "same_identity"; readonly identityId: string }
	/** Both devices are verified, and their Identities differ. */
	| { readonly kind: "different_identity" }
	| { readonly kind: "unproven" };

const unproven = { kind: "unproven" } as const;
const GROUP_SQL = "SELECT group_id, archived_at FROM main.groups WHERE group_id = ?";

function captureInput(raw: DevicePairOwnerInput): DevicePairOwnerInput {
	const { coordinatorId, groupId, devices } = raw;
	requireEvidence(devices.length === 2);
	const [first, second] = devices.map(({ deviceId, keyId }) => ({ deviceId, keyId }));
	requireEvidence(
		first &&
			second &&
			[coordinatorId, groupId, first.deviceId, second.deviceId].every(identifier) &&
			[first.keyId, second.keyId].every(hash) &&
			first.deviceId !== second.deviceId &&
			first.keyId !== second.keyId,
	);
	return { coordinatorId, groupId, devices: [first, second] };
}

function isActiveGroup(rows: EvidenceRecord[] | undefined, groupId: string): boolean {
	return rows?.length === 1 && rows[0]?.group_id === groupId && rows[0].archived_at === null;
}

async function currentPin(
	rows: EvidenceRecord[],
	device: AuthenticatedDevice,
	{ coordinatorId, groupId }: DevicePairOwnerInput,
) {
	const { pin, denial } = await verifyEnrollment(rows, device.deviceId, {
		coordinator_id: coordinatorId,
		group_id: groupId,
	});
	requireEvidence(denial === null && pin.keyId === device.keyId);
	return pin;
}

/**
 * Internal read-only evidence that two authenticated devices belong to one verified Identity
 * when the snapshot is read. It does not permit a transfer or show who wrote any data.
 */
export async function readDevicePairOwner(
	readBatch: AuthLinkBackend["readBatch"],
	raw: DevicePairOwnerInput,
): Promise<DevicePairOwnerResult> {
	try {
		const input = captureInput(raw);
		if (!readBatch) return unproven;
		const [first, second] = input.devices;
		const [groups, enrollments] = await readBatch<EvidenceRecord>([
			{ sql: GROUP_SQL, values: [input.groupId] },
			enrollmentPairStatement(input.groupId, [first.deviceId, second.deviceId]),
		]);
		requireEvidence(isActiveGroup(groups, input.groupId) && enrollments?.length === 2);
		const [firstPin, secondPin] = await Promise.all([
			currentPin(enrollments, first, input),
			currentPin(enrollments, second, input),
		]);
		requireEvidence(firstPin.bindingId !== secondPin.bindingId);
		if (firstPin.identityId !== secondPin.identityId) return { kind: "different_identity" };
		return { kind: "same_identity", identityId: firstPin.identityId };
	} catch {
		return unproven;
	}
}
