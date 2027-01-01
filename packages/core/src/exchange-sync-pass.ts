import type { Database } from "./db.js";
import {
	type ExchangeMemory,
	type ExchangePassResult,
	newExchangeMemory,
} from "./exchange-pass.js";
import { exchangePassError } from "./exchange-pass-record.js";
import { type ExchangeAttempt, syncPeerOverExchange } from "./exchange-peer-sync.js";
import { countExchangeWaiting } from "./exchange-waiting.js";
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

/**
 * What the pass left waiting. This device's own rows count also for a Space that the pass didn't
 * reach. What the peer keeps is known only from the pass. A change too large to carry hides a wait
 * in what comes in, and going out it is a memory too large to send, which status says by itself.
 */
function waitingOf(pass: ExchangePassResult | null, rowsHere: number): SyncResult["waiting"] {
	const spaces = pass?.spaces ?? [];
	const here = rowsHere > 0;
	const incoming = here || spaces.some((space) => ["waiting", "too_large"].includes(space.in));
	const outgoing = pass?.notices === "waiting" || spaces.some((space) => space.out === "waiting");
	return incoming || outgoing ? { incoming, here } : undefined;
}

function resultOf(
	{ ok, transport, pass, error, busy }: ExchangeAttempt,
	rowsHere: number,
): SyncResult {
	const failure = ok ? undefined : (error ?? (pass && exchangePassError(pass)));
	const waiting = waitingOf(pass, rowsHere);
	return {
		ok,
		transport,
		opsIn: pass?.opsIn ?? 0,
		opsOut: pass?.opsOut ?? 0,
		addressErrors: [],
		...(pass && {
			exchangeSpaces: pass.spaces.map(({ space, in: read }) => ({ scopeId: space, in: read })),
		}),
		...(failure && { error: failure }),
		// A peer that asks for a later pass says nothing about itself.
		...((busy || pass?.ended === "later") && { busy: true as const }),
		...(pass && hasMore(pass) && { more: true as const }),
		...(waiting && { waiting }),
	};
}

export async function runExchangeSyncPass(
	db: Database,
	peerDeviceId: string,
	{ reachability, keysDir, dbPath, scanner, refreshAuthorization }: SyncPassOptions = {},
): Promise<SyncResult> {
	const memory = memoryOf(db);
	const options = { db, peerDeviceId, memory, reachability, keysDir, dbPath, scanner };
	const attempt = await syncPeerOverExchange({ ...options, refreshAuthorization });
	return resultOf(attempt, countExchangeWaiting(db, { peerDeviceId }));
}
