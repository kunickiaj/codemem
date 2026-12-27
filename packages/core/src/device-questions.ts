import { createHash } from "node:crypto";
import { nameEarlierMemories } from "./confirmed-device-memories.js";
import type { Database } from "./db.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import {
	type AuthorKeyState,
	approveAuthorKey,
	authorKeyState,
	earlierAuthorKeys,
	pinnedKey,
} from "./memory-author-keys.js";
import {
	assignedTo,
	confirmOwnDevice,
	pairingPerson,
	unconfirmedOwnDevice,
} from "./own-device-grants.js";
import { readAgainAfterAnswer } from "./read-again-after-answer.js";
import { tableExists } from "./schema-lookups.js";

/*
 * What only a person can answer about a paired device: whether it is really theirs, and whether another key than the known one belongs to the same device. The answers are
 * stored for the check of who wrote an arriving memory. Pairing, assignments and sync don't change.
 */

export type DeviceQuestionKind = "approve_key" | "confirm_own_device";

export interface DeviceQuestion {
	kind: DeviceQuestionKind;
	deviceId: string;
	name: string | null;
	/** Fingerprint of the key that the device is paired with now. */
	fingerprint: string;
	/** Fingerprints that the device was known by before. Empty unless `kind` is `approve_key`. */
	earlierFingerprints: string[];
	/**
	 * Whether the device is assigned to this person. A confirmation of another paired device is
	 * listed apart and no warning counts it, because nothing here shows whose device it is.
	 */
	assigned: boolean;
	/**
	 * Names this question exactly as it is shown, and also the pairing, the assignment and the Identity
	 * it is about. Pairing the device again with the same key, assigning it again or switching the
	 * Identity here makes another question of it. An answer consists of this alone.
	 */
	revision: string;
}

type QuestionContent = Omit<DeviceQuestion, "revision" | "assigned">;

function questionRevision(
	db: Database,
	{ kind, deviceId, name, fingerprint, earlierFingerprints }: QuestionContent,
	{ pairingInstanceId, localActorId }: { pairingInstanceId: string; localActorId: string },
): string {
	const assignment = db
		.prepare(`SELECT identity_id, status, assignment_version FROM identity_devices
			WHERE device_id = ?`)
		.raw()
		.get(deviceId);
	const about = [
		[kind, deviceId, name, fingerprint, earlierFingerprints],
		pairingInstanceId,
		assignment ?? null,
		[localActorId, readLocalIdentityGenerationMarker(db)?.generation ?? 0],
	];
	// Repairing a lost trigger ends confirmations and changes the schema, so an answer given before
	// it can't confirm again.
	const shownWith =
		kind === "confirm_own_device"
			? [...about, pairingPerson(db, deviceId), db.pragma("schema_version", { simple: true })]
			: about;
	return createHash("sha256").update(JSON.stringify(shownWith)).digest("hex");
}

function questionsAbout(
	db: Database,
	{ deviceId, name }: { deviceId: string; name: string | null },
	localActorId: string,
): DeviceQuestion[] {
	const key = pinnedKey(db, deviceId);
	if (!key) return [];
	const { fingerprint, pairingInstanceId } = key;
	const assigned = assignedTo(db, deviceId, localActorId);
	const ask = (kind: DeviceQuestionKind, earlierFingerprints: string[]): DeviceQuestion => {
		const shown = { kind, deviceId, name, fingerprint, earlierFingerprints };
		return {
			...shown,
			assigned,
			revision: questionRevision(db, shown, { pairingInstanceId, localActorId }),
		};
	};
	const questions: DeviceQuestion[] = [];
	const state: AuthorKeyState = authorKeyState(db, deviceId, fingerprint);
	if (state === "changed") questions.push(ask("approve_key", earlierAuthorKeys(db, deviceId)));
	if (unconfirmedOwnDevice(db, deviceId, localActorId))
		questions.push(ask("confirm_own_device", []));
	return questions;
}

/** Every open question about the paired devices, for the Identity this device uses. Reads only. */
export function listDeviceQuestions(db: Database, localActorId: string): DeviceQuestion[] {
	// One snapshot, so a question never shows one pairing and names another in its revision.
	return db.transaction(() => readQuestions(db, localActorId))();
}

function readQuestions(db: Database, localActorId: string): DeviceQuestion[] {
	// A store that an older version wrote has no answers yet, and `status` reads it without upgrading.
	if (!tableExists(db, "own_device_grants") || !tableExists(db, "sync_peers")) return [];
	const peers = db
		.prepare(`SELECT peer_device_id AS deviceId, NULLIF(TRIM(name), '') AS name FROM sync_peers
			ORDER BY COALESCE(NULLIF(TRIM(name), ''), peer_device_id), peer_device_id`)
		.all() as Array<{ deviceId: string; name: string | null }>;
	return peers.flatMap((peer) => questionsAbout(db, peer, localActorId));
}

/**
 * Stores the answer to the question with this revision. Returns false and changes nothing when it
 * isn't open any more exactly as it was shown, or when this process still uses an Identity that the
 * device switched away from.
 */
export function answerDeviceQuestion(
	db: Database,
	revision: string,
	localActorId: string,
): boolean {
	return db
		.transaction(() => {
			const current = readLocalIdentityGenerationMarker(db);
			if (current && current.actorId !== localActorId) return false;
			const question = readQuestions(db, localActorId).find((open) => open.revision === revision);
			return question ? storeAnswer(db, question, localActorId) : false;
		})
		.immediate();
}

function storeAnswer(db: Database, question: DeviceQuestion, localActorId: string): boolean {
	const { kind, deviceId, fingerprint, earlierFingerprints } = question;
	const stored =
		kind === "confirm_own_device"
			? confirmOwnDevice(db, { deviceId, localActorId, shownFingerprint: fingerprint })
			: approveAuthorKey(db, {
					deviceId,
					shownEarlier: earlierFingerprints,
					shownFingerprint: fingerprint,
				});
	if (!stored) return false;
	nameEarlierMemories(db, deviceId);
	readAgainAfterAnswer(db, question, localActorId);
	return true;
}

/** How many questions of each kind are open, for whichever Identity is active on this device. */
export function countDeviceQuestions(db: Database): Record<DeviceQuestionKind, number> {
	// An Identity that isn't active, or was merged into another one, has no assignments that count.
	const actors = tableExists(db, "actors")
		? (db.prepare("SELECT actor_id FROM actors WHERE is_local = 1").pluck().all() as string[])
		: [];
	const open = { approve_key: new Set<string>(), confirm_own_device: new Set<string>() };
	// The empty ID stands for no Identity, and still finds the changed keys.
	for (const actorId of ["", ...actors])
		for (const { kind, deviceId, assigned } of listDeviceQuestions(db, actorId))
			if (assigned || kind === "approve_key") open[kind].add(deviceId);
	return { approve_key: open.approve_key.size, confirm_own_device: open.confirm_own_device.size };
}
