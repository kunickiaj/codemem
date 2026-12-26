import { requestAuthorRecovery } from "./author-recovery.js";
import type { Database } from "./db.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { type PinnedKey, pinnedKey } from "./memory-author-keys.js";
import {
	ownDeviceGrantTriggersPresent,
	ownDeviceGrantTriggersPresentSql,
} from "./memory-author-schema.js";
import { activeActor } from "./same-actor-peers.js";

/*
 * A person's confirmation, on this device, that another device is theirs. An own device may pass
 * on memories that this person's other devices wrote. An assignment alone doesn't allow that,
 * because a coordinator or an older version can have supplied it.
 *
 * The confirmation names the key, the pairing and the assignment it was given for. Triggers in
 * memory-author-schema.ts delete it when one of them changes.
 */

interface Assignment {
	identityGeneration: number;
	assignmentVersion: number;
}

/** The device's active assignment to the Identity that this device uses now, or null. */
function ownAssignment(db: Database, deviceId: string, localActorId: string): Assignment | null {
	const marker = readLocalIdentityGenerationMarker(db);
	if (marker && marker.actorId !== localActorId) return null;
	const assignmentVersion = db
		.prepare(`SELECT assignment_version FROM identity_devices
			WHERE device_id = ? AND identity_id = ? AND status = 'active'`)
		.pluck()
		.get(deviceId, localActorId) as number | undefined;
	if (assignmentVersion === undefined || !activeActor(db, localActorId)) return null;
	return { identityGeneration: marker?.generation ?? 0, assignmentVersion };
}

export interface OwnDeviceConfirmation {
	deviceId: string;
	localActorId: string;
	/** Fingerprint of the key the person was shown. */
	shownFingerprint: string;
}

/**
 * Records that the person confirmed the device as their own. Returns false and changes nothing
 * when the device isn't assigned to them now or its key isn't the one they were shown.
 */
export function confirmOwnDevice(db: Database, input: OwnDeviceConfirmation): boolean {
	return db
		.transaction(() => {
			// The read would refuse the answer, so it isn't stored.
			if (!ownDeviceGrantTriggersPresent(db)) return false;
			const key = pinnedKey(db, input.deviceId);
			const assignment = ownAssignment(db, input.deviceId, input.localActorId);
			if (!assignment || key?.fingerprint !== input.shownFingerprint) return false;
			db.prepare(`INSERT OR REPLACE INTO own_device_grants(device_id, identity_id,
				identity_generation, assignment_version, fingerprint, pairing_instance_id, confirmed_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
				input.deviceId,
				input.localActorId,
				assignment.identityGeneration,
				assignment.assignmentVersion,
				key.fingerprint,
				key.pairingInstanceId,
				new Date().toISOString(),
			);
			requestAuthorRecovery(db, { ...key, deviceId: input.deviceId }, "device_confirmed");
			return true;
		})
		.immediate();
}

/** Whether the device is assigned to this person and still waits for their confirmation. Reads only. */
export function unconfirmedOwnDevice(
	db: Database,
	deviceId: string,
	localActorId: string,
): boolean {
	return (
		// Checked first, because a missing table takes its triggers with it.
		ownDeviceGrantTriggersPresent(db) &&
		ownAssignment(db, deviceId, localActorId) !== null &&
		confirmedOwnDevice(db, deviceId, localActorId) === null &&
		// No answer could count, so there is nothing to ask. Checked again: a trigger dropped
		// during the reads above also makes the confirmation read as absent.
		ownDeviceGrantTriggersPresent(db)
	);
}

/** The device's pinned key while a person's confirmation covers it, or null. Reads only. */
export function confirmedOwnDevice(
	db: Database,
	deviceId: string,
	localActorId: string,
): PinnedKey | null {
	if (!ownDeviceGrantTriggersPresent(db)) return null;
	const key = pinnedKey(db, deviceId);
	const assignment = ownAssignment(db, deviceId, localActorId);
	if (!key || !assignment) return null;
	// Without its triggers, a confirmation may have outlived what it was given for.
	const confirmed = db
		.prepare(`SELECT 1 FROM own_device_grants WHERE device_id = ? AND identity_id = ?
			AND identity_generation = ? AND assignment_version = ? AND fingerprint = ?
			AND pairing_instance_id = ? AND ${ownDeviceGrantTriggersPresentSql()}`)
		.get(
			deviceId,
			localActorId,
			assignment.identityGeneration,
			assignment.assignmentVersion,
			key.fingerprint,
			key.pairingInstanceId,
		);
	return confirmed ? key : null;
}
