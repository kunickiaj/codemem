import { currentIdentity } from "./current-identity.js";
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
 * A person without the coordinator's admin secret has no assignment of their other device on this
 * one, so a device without an active assignment can be confirmed too. The confirmation assigns
 * nothing.
 *
 * The confirmation names the key, the pairing and the assignment it was given for. Triggers in
 * memory-author-schema.ts delete it when one of them changes, and when the device gets assigned.
 */

interface Assignment {
	identityGeneration: number;
	assignmentVersion: number;
}

/** Stands in a confirmation for no assignment. Stored assignment versions start at 0. */
const NO_ASSIGNMENT = -1;

/**
 * What a confirmation of the device by the Identity that this device uses now would rest on: its
 * active assignment to them, or no assignment. Null when the device is assigned to somebody else,
 * or nothing assigns it and its pairing names somebody else.
 */
function confirmableAs(db: Database, deviceId: string, localActorId: string): Assignment | null {
	const marker = readLocalIdentityGenerationMarker(db);
	if (marker && marker.actorId !== localActorId) return null;
	if (!activeActor(db, localActorId)) return null;
	const identityGeneration = marker?.generation ?? 0;
	const assigned = db
		.prepare(`SELECT identity_id AS identityId, assignment_version AS assignmentVersion
			FROM identity_devices WHERE device_id = ? AND status = 'active'`)
		.get(deviceId) as { identityId: string; assignmentVersion: number } | undefined;
	if (assigned)
		return assigned.identityId === localActorId
			? { identityGeneration, assignmentVersion: assigned.assignmentVersion }
			: null;
	const named = pairingPerson(db, deviceId);
	if (named && currentIdentity(db, named) !== localActorId) return null;
	return { identityGeneration, assignmentVersion: NO_ASSIGNMENT };
}

/** The Identity that the device's pairing names, or null. */
export function pairingPerson(db: Database, deviceId: string): string | null {
	const named = db
		.prepare("SELECT NULLIF(TRIM(actor_id), '') FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(deviceId) as string | null | undefined;
	return named ?? null;
}

/** Whether the device has an active assignment to this Identity. */
export function assignedTo(db: Database, deviceId: string, localActorId: string): boolean {
	const found = db.prepare(`SELECT 1 FROM identity_devices
		WHERE device_id = ? AND identity_id = ? AND status = 'active'`);
	return found.get(deviceId, localActorId) !== undefined;
}

export interface OwnDeviceConfirmation {
	deviceId: string;
	localActorId: string;
	/** Fingerprint of the key the person was shown. */
	shownFingerprint: string;
}

/**
 * Records that the person confirmed the device as their own. Returns false and changes nothing
 * when the device is somebody else's or its key isn't the one they were shown.
 */
export function confirmOwnDevice(db: Database, input: OwnDeviceConfirmation): boolean {
	return db
		.transaction(() => {
			// The read would refuse the answer, so it isn't stored.
			if (!ownDeviceGrantTriggersPresent(db)) return false;
			const key = pinnedKey(db, input.deviceId);
			const assignment = confirmableAs(db, input.deviceId, input.localActorId);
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
			return true;
		})
		.immediate();
}

/** Whether this person can confirm the device and hasn't. Reads only. */
export function unconfirmedOwnDevice(
	db: Database,
	deviceId: string,
	localActorId: string,
): boolean {
	return (
		// Checked first, because a missing table takes its triggers with it.
		ownDeviceGrantTriggersPresent(db) &&
		confirmableAs(db, deviceId, localActorId) !== null &&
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
	const assignment = confirmableAs(db, deviceId, localActorId);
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
