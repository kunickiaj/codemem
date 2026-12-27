import type { Database } from "./db.js";
import { localActorId } from "./memory-author-check.js";
import { authorKeyState } from "./memory-author-keys.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { confirmedOwnDevice } from "./own-device-grants.js";
import { changeUnnamedWithEvidence } from "./received-memory-evidence.js";
import { givePersonToUnnamed } from "./sent-memory-person.js";
import { confirmedPerson } from "./stored-memory-author.js";

/**
 * Stores this user as the person of the memories that a device sent before they confirmed it as
 * theirs, as if they had confirmed it first. Call it in the transaction that stores an answer about
 * the device. While its changed key isn't approved, new memories are refused and earlier ones stay
 * without a person, so the later one of both answers fills them.
 *
 * Only for a memory without a person whose evidence still holds and names the confirmed key, and not
 * when its sender named somebody else. Such a memory can be from the time when the device was another
 * person's, so it waits for its next version. Takes no revision and sends nothing.
 */
export function nameEarlierMemories(db: Database, deviceId: string): void {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return;
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const local = localActorId(db);
	const key = local ? confirmedOwnDevice(db, deviceId, local) : null;
	const person = confirmedPerson(db, { voucherDeviceId: deviceId });
	if (!key || !person?.self) return;
	if (authorKeyState(db, deviceId, key.fingerprint) === "changed") return;
	changeUnnamedWithEvidence(db, { deviceId, fingerprint: key.fingerprint }, (memoryIds) =>
		givePersonToUnnamed(db, memoryIds, person),
	);
}
