import type { AuthLinkStatement } from "./coordinator-auth-link.js";

/** The error for a device that an admin turned off in the coordinator group. */
export const DEVICE_DISABLED = "device_disabled";

/**
 * True while an admin has this device, or this key under any device ID, turned off in
 * the group. Only `setDeviceEnabled` turns a device on, so every other statement that
 * writes an enabled enrollment carries `NOT` of this condition: accepting an
 * invitation, approving a join request and enrolling a device directly. An
 * invitation that needs approval checks it when it creates the join request too.
 *
 * The subject is bound once, because D1 allows 100 bound values in a statement.
 * `storeKeyId` is false on a schema without the `key_id` column.
 */
export function disabledEnrollment(subject: {
	groupId: string;
	deviceId: string;
	publicKey: string;
	/** Canonical key ID, or null for a key that is not SSH Ed25519. */
	keyId: string | null;
	storeKeyId: boolean;
}): AuthLinkStatement & { values: string[] } {
	const { groupId, deviceId, publicKey, keyId, storeKeyId } = subject;
	const sameKeyId = storeKeyId ? " OR off.key_id = json_extract(s.value, '$[3]')" : "";
	return {
		sql: `EXISTS (SELECT 1 FROM json_each(?) s
 JOIN enrolled_devices off ON off.group_id = json_extract(s.value, '$[0]')
 WHERE off.enabled <> 1 AND (off.device_id = json_extract(s.value, '$[1]')
  OR off.public_key = json_extract(s.value, '$[2]')${sameKeyId}))`,
		values: [JSON.stringify([[groupId, deviceId, publicKey, keyId]])],
	};
}
