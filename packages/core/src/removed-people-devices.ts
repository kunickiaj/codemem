import type { CoordinatorEnrollment } from "./coordinator-store-contract.js";
import type { CoordinatorTeamMemberRemoval } from "./coordinator-team-member-removals.js";
import type { Database } from "./db.js";

/** A device bound to a person here, unless it's in use by somebody else now. */
const OWNERS_HERE_SQL = `SELECT device_id, identity_id FROM identity_devices AS binding
	WHERE NOT EXISTS (SELECT 1 FROM identity_devices AS other
	 WHERE other.device_id = binding.device_id AND other.status = 'active'
	  AND other.identity_id <> binding.identity_id)`;

export interface RemovedPersonsDevice {
	readonly identityId: string;
	/** When the coordinator recorded the person's latest removal from a Team. */
	readonly removedAt: string;
}

/**
 * The devices of the people whom these removals name. The coordinator's records and this device's
 * both count, because the coordinator doesn't know the owner of every device.
 */
export function devicesOfRemovedPeople(
	db: Database,
	enrolled: readonly CoordinatorEnrollment[],
	removals: readonly Pick<CoordinatorTeamMemberRemoval, "identity_id" | "removed_at">[],
): ReadonlyMap<string, RemovedPersonsDevice> {
	const people = new Map<string, string>();
	for (const { identity_id: id, removed_at: at } of removals)
		if (at > (people.get(id) ?? "")) people.set(id, at);
	const devices = new Map<string, RemovedPersonsDevice>();
	const add = (deviceId: string, identityId: string | null | undefined) => {
		const removedAt = identityId && people.get(identityId);
		if (!removedAt || removedAt <= (devices.get(deviceId)?.removedAt ?? "")) return;
		devices.set(deviceId, { identityId, removedAt });
	};
	for (const row of enrolled) {
		add(row.device_id, row.identity_id);
		add(row.device_id, row.ownership_identity_id);
	}
	for (const [deviceId, identityId] of db.prepare(OWNERS_HERE_SQL).raw().all() as string[][])
		add(deviceId ?? "", identityId);
	return devices;
}
