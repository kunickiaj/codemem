import { compiledRead } from "./compiled-read.js";
import type { Database } from "./db.js";
import { tableExists } from "./schema-lookups.js";
import type { EffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";

interface DenialRow {
	coordinator_id: string;
	group_id: string;
	key_id: string;
	/** Empty when the denial covers every Space of the group. */
	scope_id: string;
	reason: string;
}

/** This device's proven access to a Space. The proof names the coordinator, the group and the key. */
type ProvenAccess = Pick<EffectiveCachedScopeAuthorization, "scope" | "keyId">;

export interface SpaceReadDenials {
	/** Why the coordinator that manages the Space refuses this device, or null when it doesn't. */
	reasonFor(access: ProvenAccess): string | null;
	/**
	 * Whether another coordinator's denial names this Space or its group. An old coordinator ID can
	 * mean the same coordinator, but nothing here proves it, so the Space stays readable.
	 */
	isUnclear(access: ProvenAccess): boolean;
}

const NONE: SpaceReadDenials = { reasonFor: () => null, isUnclear: () => false };

/** Whether any coordinator refuses this device a Space that it could read before. */
export function hasSpaceReadDenials(db: Database, deviceId: string): boolean {
	if (!tableExists(db, "space_read_denials")) return false;
	const denial = compiledRead(
		db,
		"SELECT 1 FROM space_read_denials WHERE device_id = ? LIMIT 1",
	).get(deviceId);
	return denial !== undefined;
}

/** Whether the denial is for this group, key and Space, whichever coordinator it came from. */
function names(denial: DenialRow, { scope, keyId }: ProvenAccess): boolean {
	return (
		denial.group_id === scope?.group_id &&
		denial.key_id === keyId &&
		(denial.scope_id === "" || denial.scope_id === scope.scope_id)
	);
}

/**
 * The stored denials for this device. A denial hides received copies here. It isn't written into
 * the cached memberships, because cleanup deletes the copies of a membership that those show as
 * ended.
 */
export function readSpaceReadDenials(db: Database, deviceId: string): SpaceReadDenials {
	if (!tableExists(db, "space_read_denials")) return NONE;
	// The denial of the whole group comes first, so its reason is the one that is shown.
	const rows = compiledRead(
		db,
		`SELECT coordinator_id, group_id, key_id, scope_id, reason FROM space_read_denials
		 WHERE device_id = ? ORDER BY scope_id`,
	).all(deviceId) as DenialRow[];
	if (rows.length === 0) return NONE;
	const reasonFor = (access: ProvenAccess) =>
		rows.find((row) => row.coordinator_id === access.scope?.coordinator_id && names(row, access))
			?.reason ?? null;
	return {
		reasonFor,
		isUnclear: (access) => reasonFor(access) === null && rows.some((row) => names(row, access)),
	};
}
