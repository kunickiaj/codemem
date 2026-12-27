import { currentIdentity } from "./current-identity.js";
import type { Database } from "./db.js";
import { authorKeyState, pinnedKey } from "./memory-author-keys.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { ownerOf } from "./memory-owner.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { keptPerson, type ReadVersion } from "./sent-memory-person.js";

/*
 * Whether an export may still say that a received memory is by the person stored with it. That person
 * was confirmed here for the device it came from. Ending the pairing or the assignment doesn't take
 * that back, because the confirmation was right when the memory arrived. Another person's name on the
 * device does, and so does another key.
 */

/** What an export has read of a memory. */
export interface StoredPersonOf extends ReadVersion {
	id: number;
	actor_id: string | null;
	origin_device_id: string | null;
}

/** Reads only. Always true without the check, which is what confirms a person. */
export function storedPersonStands(db: Database, memory: StoredPersonOf): boolean {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return true;
	const { actorId: person, deviceId: device } = ownerOf({ ...memory });
	if (!person) return true;
	const localDevice = db.prepare("SELECT device_id FROM sync_device").pluck().get();
	if (memoryWrittenHere(db, memory.id, String(localDevice ?? ""))) return true;
	const known = currentIdentity(db, person);
	const evidence = receivedEvidence(db, memory.id);
	if (!evidence) {
		if (!device || device === "local" || device === localDevice) return true;
		return !mayHaveEnded(db, { device, person: known, memory });
	}
	// One of this person's devices can vouch for what another one wrote. Then both have to be theirs.
	const { creatorDeviceId, creatorFingerprint, voucherDeviceId, voucherFingerprint } = evidence;
	if (hasEnded(db, voucherDeviceId, voucherFingerprint, known)) return false;
	return (
		!creatorDeviceId ||
		!creatorFingerprint ||
		!hasEnded(db, creatorDeviceId, creatorFingerprint, known)
	);
}

/** With evidence, which covers the stored person and names the key that the memory came with. */
function hasEnded(db: Database, device: string, fingerprint: string, person: string): boolean {
	const pinned = pinnedKey(db, device)?.fingerprint ?? fingerprint;
	return (
		pinned !== fingerprint ||
		authorKeyState(db, device, fingerprint) === "changed" ||
		isSomebodyElses(db, device, person)
	);
}

/**
 * Without evidence, which an edit on this device ends. Nothing says when the memory arrived or with
 * which key, so any change since the person was confirmed counts. A person who never was is only what
 * the sender named, before this device checked that. It stays, as everywhere else.
 */
function mayHaveEnded(
	db: Database,
	{ device, person, memory }: { device: string; person: string; memory: StoredPersonOf },
): boolean {
	const devices = devicesHistory(db, device, person);
	if (devices.changedSince) return true;
	if (!devices.confirmed && !keptPerson(db, memory.id, memory)) return false;
	return isSomebodyElses(db, device, person) || keyWasReplaced(db, device);
}

function isSomebodyElses(db: Database, device: string, person: string): boolean {
	// The row outlives the pairing and says who had the device last.
	const last = db
		.prepare("SELECT identity_id FROM identity_devices WHERE device_id = ?")
		.pluck()
		.get(device) as string | undefined;
	return last !== undefined && currentIdentity(db, last) !== person;
}

function keyWasReplaced(db: Database, device: string): boolean {
	const pinned = pinnedKey(db, device);
	if (pinned && authorKeyState(db, device, pinned.fingerprint) === "changed") return true;
	const approved = db.prepare(
		"SELECT 1 FROM memory_author_keys WHERE device_id = ? AND source = 'approved'",
	);
	return approved.get(device) !== undefined;
}

/** What the assignments made in Devices show: the person had the device, and somebody else did later. */
function devicesHistory(db: Database, device: string, person: string) {
	const assignments = db
		.prepare(`SELECT previous_identity_id AS before, target_identity_id AS after
			FROM device_identity_binding_audit WHERE device_id = ?
			ORDER BY created_at, resulting_assignment_version`)
		.all(device) as Array<{ before: string | null; after: string }>;
	const holders = assignments
		.flatMap(({ before, after }) => (before === null ? [after] : [before, after]))
		.map((identity) => currentIdentity(db, identity));
	const first = holders.indexOf(person);
	const confirmed = first !== -1;
	return { confirmed, changedSince: confirmed && holders.slice(first).some((id) => id !== person) };
}
