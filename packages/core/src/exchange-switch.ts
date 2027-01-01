/**
 * Whether this build syncs with group peers over the single exchange. Not a setting: it's turned on
 * in one release, and tests replace this module. Each device can still turn it off with
 * `sync_exchange`.
 */
export const SYNC_EXCHANGE_AVAILABLE = false as boolean;
