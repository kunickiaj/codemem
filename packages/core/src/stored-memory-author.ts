import { type Database, toJson } from "./db.js";
import { localActorId } from "./memory-author-check.js";
import type { AuthorEvidence } from "./memory-author-decision.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { confirmedOwnDevice } from "./own-device-grants.js";

/*
 * The names and device to store with an arriving memory. What the memory says about them itself is
 * only a claim. With evidence, the device is the one that the evidence is about, and the person is
 * the one that somebody confirmed for that device here.
 */

export interface AuthorColumns {
	actor_id: string | null;
	actor_display_name: string | null;
	origin_device_id: string;
}

/**
 * What to store instead of what the memory says. Empty without evidence.
 *
 * Reads only. A caller has to store the result in the same statement as the text. Storing the
 * claim first, even for a moment, ends what this device keeps for the memory's current author.
 */
export function checkedAuthor(
	db: Database,
	entityId: string,
	evidence: AuthorEvidence | null | undefined,
): Partial<AuthorColumns> {
	if (!evidence) return {};
	const person = confirmedPerson(db, evidence);
	return {
		actor_id: person?.actorId ?? null,
		actor_display_name: person?.name ?? null,
		// An ID that names no device is accepted only from the device that the memory is known by.
		origin_device_id: verifiedMemoryCreator(db, entityId) ?? evidence.voucherDeviceId,
	};
}

/** The same, with the metadata to store. Spread it last, so that it replaces what the memory says. */
export function storedAuthor(
	db: Database,
	op: { entity_id: string },
	evidence: AuthorEvidence | null | undefined,
	metadata: Record<string, unknown>,
): Partial<AuthorColumns> & { metadata_json: string } {
	return {
		...checkedAuthor(db, op.entity_id, evidence),
		metadata_json: toJson(evidence ? withoutNames(metadata) : metadata),
	};
}

/** Metadata without the names that readers fall back to when a column is empty. */
export function withoutNames(sent: Record<string, unknown>): Record<string, unknown> {
	const own = dropNames(sent);
	const imported = own.import_metadata;
	// The Feed reads an imported memory's earlier metadata as if it were the memory's own.
	if (!imported || typeof imported !== "object" || Array.isArray(imported)) return own;
	return { ...own, import_metadata: dropNames(imported as Record<string, unknown>) };
}

function dropNames(metadata: Record<string, unknown>): Record<string, unknown> {
	const { actor_id, actor_display_name, origin_device_id, ...rest } = metadata;
	return rest;
}

interface Person {
	actorId: string;
	name: string;
	/** Whether it is this device's own person. */
	self: boolean;
}

/** The person that somebody confirmed here for the device that vouches for a memory. */
export function confirmedPerson(
	db: Database,
	evidence: { voucherDeviceId: string },
): Person | null {
	const local = localActorId(db);
	const deviceId = evidence.voucherDeviceId;
	// An own device vouches only for memories from this person's devices.
	if (local && confirmedOwnDevice(db, deviceId, local))
		return activePerson(db, local, { self: true });
	// Only an assignment that somebody made in Devices here counts, and an own device needs more. A
	// Team setup can give the device to another person later and leaves the provenance as it was.
	const assigned = db
		.prepare(`SELECT identity_id FROM identity_devices AS device JOIN actors ON actor_id = identity_id
			WHERE device_id = ? AND device.status = 'active' AND is_local = 0
				AND provenance = 'user_confirmed_identity_setup'
				AND EXISTS (SELECT 1 FROM device_identity_binding_audit AS made
					WHERE made.device_id = device.device_id AND target_identity_id = identity_id
						AND resulting_assignment_version = assignment_version)`)
		.pluck()
		.get(deviceId) as string | undefined;
	return assigned === undefined ? null : activePerson(db, assigned, { self: false });
}

function activePerson(
	db: Database,
	actorId: string,
	{ self }: Pick<Person, "self">,
): Person | null {
	const person = db
		.prepare(`SELECT actor_id AS actorId, display_name AS name FROM actors
			WHERE actor_id = ? AND status = 'active'`)
		.get(actorId) as Omit<Person, "self"> | undefined;
	return person ? { ...person, self } : null;
}
