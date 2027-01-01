import { deviceHasCoordinatorHistory } from "./coordinator-history.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { SYNC_EXCHANGE_AVAILABLE } from "./exchange-switch.js";

/*
 * Which way a peer is synced, by this device's own records and config. Nothing that a peer or a
 * coordinator sends changes the setting. Coordinator history is kept for good, so a group peer
 * never turns into a pair without a coordinator, also while the coordinator can't be reached.
 */

/** Read before each pass and request, so a change needs no restart. */
export const exchangeTurnedOff = (): boolean => !readCoordinatorSyncConfig().syncExchange;

const turnedOn = () => SYNC_EXCHANGE_AVAILABLE && !exchangeTurnedOff();

/** Why this device doesn't answer the exchange for the peer. */
export type ExchangeClosed = "off" | "other_pair_kind";

export function exchangeClosedTo(db: Database, peerDeviceId: string): ExchangeClosed | null {
	if (!turnedOn()) return "off";
	return deviceHasCoordinatorHistory(db, peerDeviceId) ? null : "other_pair_kind";
}

/** Whether this device calls the peer over the exchange. Otherwise today's sync does. */
export const syncsOverExchange = (db: Database, peerDeviceId: string): boolean =>
	exchangeClosedTo(db, peerDeviceId) === null;

/** Why this device doesn't serve the peer today's changes and snapshots. Status and pairing go on. */
export type TodaysSyncRefusal = "exchange_required" | "other_pair_kind";

/**
 * A peer that is synced over the exchange gets nothing the old way, also from a build of its own
 * that has the exchange off. Over the relay, only a group peer does, and only while the exchange is
 * off here: a pair without a coordinator syncs directly.
 */
export function todaysSyncRefusal(
	db: Database,
	peerDeviceId: string,
	{ relay }: { relay: boolean },
): TodaysSyncRefusal | null {
	if (syncsOverExchange(db, peerDeviceId)) return "exchange_required";
	if (relay && !deviceHasCoordinatorHistory(db, peerDeviceId)) return "other_pair_kind";
	return null;
}
