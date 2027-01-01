import type { Database } from "./db.js";
import {
	type ExchangeMemory,
	type ExchangePassResult,
	newExchangeMemory,
} from "./exchange-pass.js";
import { exchangePassError } from "./exchange-pass-record.js";
import { type ExchangeAttempt, syncPeerOverExchange } from "./exchange-peer-sync.js";
import type { SyncPassOptions, SyncResult } from "./sync-pass.js";

/*
 * One pass of the exchange, as the daemon and a manual sync read a pass. The exchange records its
 * own attempt.
 */

/** By store file, because the daemon opens the store anew for each tick. */
const memories = new Map<string, ExchangeMemory>();

function memoryOf({ name }: Database): ExchangeMemory {
	const known = memories.get(name) ?? newExchangeMemory();
	memories.set(name, known);
	return known;
}

/** Whether a later pass right away would go on. */
const hasMore = ({ ended, notices, spaces }: ExchangePassResult) =>
	ended === "deadline" ||
	notices === "more" ||
	spaces.some((space) => space.in === "more" || space.out === "more");

function resultOf({ ok, transport, pass, error, busy }: ExchangeAttempt): SyncResult {
	const failure = ok ? undefined : (error ?? (pass && exchangePassError(pass)));
	return {
		ok,
		transport,
		opsIn: pass?.opsIn ?? 0,
		opsOut: pass?.opsOut ?? 0,
		addressErrors: [],
		...(failure && { error: failure }),
		// A peer that asks for a later pass says nothing about itself.
		...((busy || pass?.ended === "later") && { busy: true as const }),
		...(pass && hasMore(pass) && { more: true as const }),
	};
}

export async function runExchangeSyncPass(
	db: Database,
	peerDeviceId: string,
	{ reachability, keysDir, dbPath, scanner, refreshAuthorization }: SyncPassOptions = {},
): Promise<SyncResult> {
	const memory = memoryOf(db);
	const options = { db, peerDeviceId, memory, reachability, keysDir, dbPath, scanner };
	return resultOf(await syncPeerOverExchange({ ...options, refreshAuthorization }));
}
