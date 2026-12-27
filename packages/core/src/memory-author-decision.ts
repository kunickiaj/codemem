import type { Database } from "./db.js";
import { authorKeyState, type PinnedKey, pinnedKey } from "./memory-author-keys.js";
import { blankPlaceholderSql } from "./memory-author-schema.js";
import { localAuthorSourceIds } from "./memory-copy-provenance.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { confirmedOwnDevice } from "./own-device-grants.js";

/*
 * Decides whether text that arrives for a memory comes from the device that wrote the memory. An ID
 * made since memories carry their source names that device. An older ID names nobody, so what
 * is known about it stays provisional.
 */

/** The device at the other end, as the transport authenticated it when the exchange started. */
export interface AuthenticatedSender {
	deviceId: string;
	/** Fingerprint of the key it used. */
	fingerprint: string;
	pairingInstanceId: string;
}

/** What a caller knows about the sender. Anything missing makes it nobody. */
export type ClaimedSender = {
	[Field in keyof AuthenticatedSender]: AuthenticatedSender[Field] | null | undefined;
};

/** Whether this device is still paired with the sender under that key and pairing. Reads only. */
export function isAuthenticatedSender(
	db: Database,
	sender: ClaimedSender,
): sender is AuthenticatedSender {
	const key = sender.deviceId ? pinnedKey(db, sender.deviceId) : null;
	return (
		key !== null &&
		key.fingerprint === sender.fingerprint &&
		key.pairingInstanceId === sender.pairingInstanceId
	);
}

export interface ArrivingText {
	entityId: string;
	/** The origin that the item names. It's only a claim. */
	claimedOriginDeviceId: string | null;
	sender: AuthenticatedSender;
}

/** Why the text may be stored, and who vouches for it. */
export interface AuthorEvidence {
	accepted: true;
	kind: "creator" | "own_device" | "provisional";
	/** Null for provisional evidence, which proves no creator. */
	creatorDeviceId: string | null;
	/** Null when the creator is this device or isn't proven. */
	creatorFingerprint: string | null;
	voucherDeviceId: string;
	voucherFingerprint: string;
	pairingInstanceId: string;
}

export type AuthorRefusal =
	| "pairing_changed"
	| "key_not_approved"
	| "creator_not_confirmed"
	| "creator_unknown"
	| "not_from_creator";

export type AuthorDecision = AuthorEvidence | { accepted: false; reason: AuthorRefusal };

interface LocalDevice {
	deviceId: string;
	/** Null when its Identity is unclear. Then no device counts as its own. */
	actorId: string | null;
}

const refused = (reason: AuthorRefusal): AuthorDecision => ({ accepted: false, reason });

/** Reads only. Call it in the transaction that would store the text. */
export function decideMemoryAuthor(
	db: Database,
	local: LocalDevice,
	item: ArrivingText,
): AuthorDecision {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const { sender } = item;
	if (!isAuthenticatedSender(db, sender)) return refused("pairing_changed");
	const evidence = (
		kind: AuthorEvidence["kind"],
		creatorDeviceId: string | null,
		creatorFingerprint: string | null,
	): AuthorEvidence => ({
		accepted: true,
		kind,
		creatorDeviceId,
		creatorFingerprint,
		voucherDeviceId: sender.deviceId,
		voucherFingerprint: sender.fingerprint,
		pairingInstanceId: sender.pairingInstanceId,
	});
	const senderKeyChanged = authorKeyState(db, sender.deviceId, sender.fingerprint) === "changed";
	/** A new key that nobody approved can be another device's, so nothing is taken from it. */
	const unlessKeyChanged = (decision: AuthorDecision) =>
		senderKeyChanged ? refused("key_not_approved") : decision;

	const creator = verifiedMemoryCreator(db, item.entityId);
	if (creator === null) {
		const reason = provisionalRefusal(db, item);
		if (reason) return refused(reason);
		return unlessKeyChanged(evidence("provisional", null, null));
	}
	if (creator === sender.deviceId)
		return unlessKeyChanged(evidence("creator", creator, sender.fingerprint));
	const { actorId } = local;
	if (!actorId || !confirmedOwnDevice(db, sender.deviceId, actorId))
		return refused("not_from_creator");
	// Confirming a device as one's own doesn't approve a key that replaced another one, neither
	// the sender's nor the creator's.
	if (senderKeyChanged) return refused("key_not_approved");
	if (localAuthorSourceIds(db, local.deviceId).includes(creator))
		return evidence("own_device", local.deviceId, null);
	const creatorKey = otherOwnCreatorKey(db, creator, actorId);
	if (typeof creatorKey === "string") return refused(creatorKey);
	return evidence("own_device", creator, creatorKey.fingerprint);
}

/** The key of another device of this person that wrote a passed-on memory, or why it can't count. */
function otherOwnCreatorKey(
	db: Database,
	creator: string,
	actorId: string,
): PinnedKey | "creator_not_confirmed" | "key_not_approved" {
	const key = confirmedOwnDevice(db, creator, actorId);
	if (!key) return "creator_not_confirmed";
	return authorKeyState(db, creator, key.fingerprint) === "changed" ? "key_not_approved" : key;
}

/**
 * Why text for an ID that names no creator is refused, or null. The stored copies' origin counts, or
 * the sender's own claim while no copy is here. An own device doesn't count for these.
 */
function provisionalRefusal(db: Database, item: ArrivingText): AuthorRefusal | null {
	const stored = storedOrigins(db, item.entityId);
	const origins = stored.length > 0 ? stored : [knownOrigin(item.claimedOriginDeviceId)];
	const origin = origins[0] ?? null;
	if (origin === null || origins.some((other) => other !== origin)) return "creator_unknown";
	return origin === item.sender.deviceId ? null : "not_from_creator";
}

/** The origin of every stored copy, except a blank placeholder. */
function storedOrigins(db: Database, entityId: string): Array<string | null> {
	const origins = db
		.prepare(`SELECT origin_device_id FROM memory_items AS memory
			WHERE import_key = ? AND NOT ${blankPlaceholderSql("memory")}`)
		.pluck()
		.all(entityId) as Array<string | null>;
	return origins.map(knownOrigin);
}

/** Releases wrote an empty origin or `local` when they didn't know it. */
export function knownOrigin(deviceId: string | null): string | null {
	const origin = deviceId?.trim() ?? "";
	return origin === "" || origin === "local" ? null : origin;
}
