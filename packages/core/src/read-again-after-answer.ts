import { COORDINATOR_FREE_CURSOR_SCOPE } from "./coordinator-free-lane.js";
import { saveCoordinatorFreeSnapshot } from "./coordinator-free-snapshot-state.js";
import type { Database } from "./db.js";
import { countDeviceAnswer } from "./device-answers.js";
import type { DeviceQuestion } from "./device-questions.js";
import { asExchangeWrite } from "./exchange-log.js";
import { forgetExchangePositions, forgetReaderStarts, spaceStream } from "./exchange-positions.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { confirmedOwnDevice } from "./own-device-grants.js";
import { takeSpacesRefusedSinceReadAgain, UNKNOWN_SPACE } from "./refused-memory-text.js";
import { tableExists } from "./schema-lookups.js";
import { clearSyncChannelProgress } from "./sync-channel-progress.js";
import { clearReplicationCursorLastApplied, DEFAULT_SYNC_SCOPE_ID } from "./sync-replication.js";

/**
 * Lets the next sync read again what a person's answer about a device can make acceptable: every
 * Space in which something from that device was refused since its last reading from the start. Call it
 * in the transaction that stores the answer.
 *
 * An own device also passes on what the others wrote, so an answer about one reads all of them again.
 * What is read again goes through every check that an arriving memory goes through.
 */
export function readAgainAfterAnswer(
	db: Database,
	{ kind, deviceId }: Pick<DeviceQuestion, "kind" | "deviceId">,
	localActorId: string,
): void {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return;
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	countDeviceAnswer(db, kind);
	const own = ownDevices(db, localActorId);
	const devices = own.includes(deviceId) ? own : [deviceId];
	for (const device of devices)
		for (const space of takeSpacesRefusedSinceReadAgain(db, device))
			forgetReadPosition(db, device, space);
}

function ownDevices(db: Database, localActorId: string): string[] {
	const confirmed = db
		.prepare("SELECT device_id FROM own_device_grants ORDER BY device_id")
		.pluck()
		.all() as string[];
	return confirmed.filter((deviceId) => confirmedOwnDevice(db, deviceId, localActorId));
}

/**
 * Lets the next sync read again where a listed change came from. One that was listed without a Space
 * can be from any that this device reads from the sender.
 */
export function readStreamAgain(db: Database, deviceId: string, stream: string): void {
	forgetReadPosition(db, deviceId, stream);
	// The exchange always lists the Space.
	if (stream === UNKNOWN_SPACE) return;
	forgetExchangePositions(db, { peerDeviceId: deviceId, stream: spaceStream(stream) });
}

function forgetReadPosition(db: Database, deviceId: string, space: string): void {
	// Refusals that name no Space this device knows can be from any of them.
	const spaces = space === UNKNOWN_SPACE ? readSpaces(db, deviceId) : [space];
	for (const scopeId of spaces) {
		if (scopeId === DEFAULT_SYNC_SCOPE_ID) continue;
		forgetSpacePosition(db, deviceId, scopeId);
	}
	if (space === UNKNOWN_SPACE || space === DEFAULT_SYNC_SCOPE_ID)
		forgetCoordinatorFreePosition(db, deviceId);
}

/**
 * Lets the next pass read this Space from the start, in a direct pull and through the relay. For
 * what a person asked for, so no earlier start makes it wait.
 */
export function forgetSpacePosition(db: Database, deviceId: string, scopeId: string): void {
	clearReplicationCursorLastApplied(db, deviceId, scopeId);
	forgetReaderStarts(db, { peerDeviceId: deviceId, stream: spaceStream(scopeId) });
	// Creating a missing table would make every other question that a person still sees outdated.
	if (tableExists(db, "sync_channel_progress")) clearSyncChannelProgress(db, deviceId, scopeId);
}

/** The devices from which this device has read any of this Space. */
export function devicesReadInSpace(db: Database, scopeId: string): string[] {
	return db
		.prepare(`SELECT DISTINCT peer_device_id FROM (${positionsSql(db)}) WHERE scope_id = @scopeId`)
		.pluck()
		.all({ scopeId }) as string[];
}

/**
 * The devices and Spaces that have a position. A snapshot that is half read has one before the Space
 * does, and a device that only ever used the exchange has one there alone.
 */
function positionsSql(db: Database): string {
	const earlier = ["replication_cursors_v2", "sync_snapshot_resume", "sync_channel_progress"]
		.filter((table) => tableExists(db, table))
		.map((table) => `SELECT peer_device_id, scope_id FROM ${table}`);
	const exchange = tableExists(db, "exchange_positions")
		? [
				`SELECT peer_device_id, substr(stream, 7) AS scope_id FROM exchange_positions
				WHERE stream LIKE 'space:%'`,
			]
		: [];
	return [...earlier, ...exchange].join(" UNION ALL ");
}

function readSpaces(db: Database, deviceId: string): string[] {
	return db
		.prepare(`SELECT DISTINCT scope_id FROM (${positionsSql(db)})
			WHERE peer_device_id = @deviceId AND scope_id <> @without`)
		.pluck()
		.all({ deviceId, without: COORDINATOR_FREE_CURSOR_SCOPE }) as string[];
}

/** Without a coordinator, the same rows also hold what this device has sent. That stays. */
function forgetCoordinatorFreePosition(db: Database, deviceId: string): void {
	// A pair without a coordinator has no positions of the exchange.
	asExchangeWrite(db, () =>
		db
			.prepare(`UPDATE replication_cursors_v2 SET last_applied_cursor = NULL
				WHERE peer_device_id = ? AND scope_id = ?`)
			.run(deviceId, COORDINATOR_FREE_CURSOR_SCOPE),
	);
	if (tableExists(db, "coordinator_free_snapshot_progress"))
		saveCoordinatorFreeSnapshot(db, deviceId, "pull", null);
}
