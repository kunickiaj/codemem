import { randomBytes, randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { addExchangeTriggers, EXCHANGE_TRIGGERS_PRESENT_SQL } from "./exchange-schema.js";
import { tableExists } from "./schema-lookups.js";

/** What this device's readers know its log by, and the key that seals the positions it gives them. */
export interface ExchangeLog {
	logId: string;
	sealingKey: Buffer;
}

/** Null until this device has given out a position or named its log. It only reads. */
export function storedExchangeLog(db: Database): ExchangeLog | null {
	const stored = db
		.prepare<[], ExchangeLog>(
			`SELECT log_id AS logId, sealing_key AS sealingKey FROM exchange_log
				WHERE log_id IS NOT NULL`,
		)
		.get();
	return stored ?? null;
}

/** Makes the ID and the key on first use, so a store copied from a template has its own. */
export function readExchangeLog(db: Database): ExchangeLog {
	const stored = storedExchangeLog(db);
	if (stored) return stored;
	db.prepare("UPDATE exchange_log SET log_id = ?, sealing_key = ? WHERE log_id IS NULL").run(
		randomUUID(),
		randomBytes(32),
	);
	const made = storedExchangeLog(db);
	if (!made) throw new Error("exchange_log_missing");
	return made;
}

/**
 * Records that the exchange runs on this store, before it reads or saves any position. From then on
 * a write by an earlier codemem makes the exchange start over. It commits on its own, because a
 * caller that rolled it back would leave such writes unseen.
 */
export function startExchange(db: Database): void {
	if (db.inTransaction) throw new Error("exchange_start_needs_own_transaction");
	db.transaction(() => {
		const { changes } = db
			.prepare("UPDATE exchange_log SET started_at = ? WHERE started_at IS NULL")
			.run(new Date().toISOString());
		if (changes === 1) addExchangeTriggers(db);
	}).immediate();
}

/**
 * Runs a write of this codemem to a table that earlier releases also use. Every such write goes
 * through here, and one that clears a position forgets the exchange's position too. A write that
 * doesn't makes the exchange start over once without need. It never misses a write by another
 * codemem: only the process with the write lock sees the flag, and a failed write takes it back.
 */
export function asExchangeWrite<T>(db: Database, write: () => T): T {
	// A store from before the exchange's tables has no triggers either.
	if (!tableExists(db, "exchange_log")) return write();
	const flag = db.prepare("UPDATE exchange_log SET own_write = ?");
	return db
		.transaction(() => {
			const outer = db.prepare("SELECT own_write FROM exchange_log").pluck().get();
			flag.run(1);
			const result = write();
			flag.run(outer);
			return result;
		})
		.immediate();
}

/** SQL that is true while the exchange may use its positions. */
export const EXCHANGE_POSITIONS_COUNT_SQL = `EXISTS (SELECT 1 FROM exchange_log
	WHERE started_at IS NOT NULL AND older_wrote_at IS NULL) AND ${EXCHANGE_TRIGGERS_PRESENT_SQL}`;

/**
 * Whether an earlier codemem has synced this store since the exchange first ran here, or that can't
 * be told. Then only `startOverWithEveryPeer` lets the exchange save positions again.
 */
export function mustStartOverWithEveryPeer(db: Database): boolean {
	return (
		db
			.prepare(
				`SELECT started_at IS NOT NULL AND (older_wrote_at IS NOT NULL
					OR NOT ${EXCHANGE_TRIGGERS_PRESENT_SQL}) FROM exchange_log`,
			)
			.pluck()
			.get() !== 0
	);
}
