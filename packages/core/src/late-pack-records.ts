/**
 * Records of uses that the database didn't take in the short time a prompt can wait. They are written
 * again after the pack was given out, until they are stored. Without its record, a conversation isn't
 * withheld from extraction when access to one of its memories ends.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { withShortPackWriteWait } from "./pack.js";
import {
	getRetrievalAttempt,
	type RecordRetrievalAttemptInput,
	tryRecordRetrievalAttempt,
} from "./retrieval-ledger.js";
import { announceWaitingUses } from "./waiting-uses.js";

export const MAX_LATE_PACK_RECORDS = 200;
const FIRST_RETRY_MS = 100;
const LAST_RETRY_MS = 1_000;
/** How long one retry in the background keeps the process from other work, apart from one wait. */
const RETRY_WORK_MS = 25;
/** How long closing the store waits in total for a database that another process is writing to. */
const CLOSE_WAIT_MS = 2_000;

/** The memories that the record says were given out. */
function givenOut({ exposures = [] }: Pick<RecordRetrievalAttemptInput, "exposures">): string[] {
	return exposures
		.filter(({ disposition }) => disposition === "selected")
		.map(({ memoryImportKey, memoryId }) => memoryImportKey ?? String(memoryId));
}

export class LatePackRecords {
	/** By attempt, in the order in which the packs were given out. */
	private readonly waiting = new Map<string, RecordRetrievalAttemptInput>();
	/** Tried last in the next round, so that it can't keep the others from being stored. */
	private lastRefused: string | null = null;
	private timer: NodeJS.Timeout | null = null;
	private delay = FIRST_RETRY_MS;
	private closed = false;

	constructor(
		private readonly db: Database,
		private readonly log: (message: string) => void,
	) {
		announceWaitingUses(db, () =>
			[...this.waiting.values()].map(({ source, streamId, sessionId }) => ({
				source: source ?? null,
				streamId: streamId ?? null,
				sessionId: sessionId ?? null,
			})),
		);
	}

	get size(): number {
		return this.waiting.size;
	}

	/**
	 * Keeps a record until it is stored, or null when a pack was given out and its record couldn't
	 * even be made. When too many wait, the oldest one is lost.
	 */
	add(record: RecordRetrievalAttemptInput | null): void {
		if (!record) {
			this.log("a pack was given out without a record");
			return;
		}
		const id = record.attemptId.toLowerCase();
		const earlier = this.waiting.get(id);
		if (!earlier) this.keep({ ...record, attemptId: id });
		else if (!includesAll(givenOut(earlier), givenOut(record))) this.keep(underNewId(record));
		this.schedule();
	}

	private keep(record: RecordRetrievalAttemptInput): void {
		const oldest = this.waiting.keys().next();
		if (this.waiting.size >= MAX_LATE_PACK_RECORDS && !oldest.done) {
			this.waiting.delete(oldest.value);
			this.log("dropped the oldest record of a pack because too many are waiting");
		}
		this.waiting.set(record.attemptId, record);
	}

	/** Call it before writing anything else about this attempt, so that its first record comes first. */
	storeNow(attemptId: string): void {
		const record = this.waiting.get(attemptId.toLowerCase());
		if (record) withShortPackWriteWait(this.db, () => this.store(record));
	}

	/** Stores what still waits, before the database closes. Later records aren't kept. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		const end = Date.now() + CLOSE_WAIT_MS;
		for (const record of [...this.waiting.values()]) {
			try {
				this.db.pragma(`busy_timeout = ${Math.max(0, end - Date.now())}`);
				this.store(record);
			} catch {
				// It still waits, so the message below counts it.
			}
		}
		if (this.waiting.size > 0)
			this.log(`lost ${this.waiting.size} records of packs that the database didn't take`);
		this.waiting.clear();
	}

	private schedule(): void {
		if (this.timer || this.closed || this.waiting.size === 0) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			if (!this.db.open) return;
			try {
				withShortPackWriteWait(this.db, () => this.storeSome());
			} catch {
				this.log("couldn't write the waiting records of packs, trying again");
			}
			this.delay = Math.min(this.delay * 2, LAST_RETRY_MS);
			this.schedule();
		}, this.delay);
		this.timer.unref();
	}

	/** Stops at the first record that isn't taken, or when it has worked long enough. */
	private storeSome(): void {
		const end = performance.now() + RETRY_WORK_MS;
		const records = [...this.waiting.values()].sort(
			(a, b) => Number(a.attemptId === this.lastRefused) - Number(b.attemptId === this.lastRefused),
		);
		for (const record of records) {
			if (!this.store(record)) return;
			this.delay = FIRST_RETRY_MS;
			if (performance.now() >= end) return;
		}
	}

	/**
	 * False when the database didn't take the record, which then keeps waiting. One that is already
	 * stored stays as it is, and a memory that was removed since then is recorded by its key alone.
	 */
	private store(record: RecordRetrievalAttemptInput): boolean {
		const outcome = tryRecordRetrievalAttempt(this.db, record);
		if (!outcome.ok && outcome.reason === "storage_unavailable") {
			this.lastRefused = record.attemptId;
			return false;
		}
		if (outcome.ok) {
			this.waiting.delete(record.attemptId);
			return true;
		}
		if (outcome.reason !== "idempotency_conflict") {
			this.waiting.delete(record.attemptId);
			this.log(`dropped the record of a pack: ${outcome.reason}`);
			return true;
		}
		// Something else was stored about this attempt first. These memories were given out as well.
		const stored = getRetrievalAttempt(this.db, record.attemptId);
		this.waiting.delete(record.attemptId);
		if (stored && includesAll(givenOut(stored), givenOut(record))) return true;
		const again = underNewId(record);
		this.waiting.set(again.attemptId, again);
		return this.store(again);
	}
}

function includesAll(all: string[], some: string[]): boolean {
	return some.every((key) => all.includes(key));
}

/** A request is stored for one attempt only, so the second one doesn't name it. */
function underNewId(record: RecordRetrievalAttemptInput): RecordRetrievalAttemptInput {
	return { ...record, attemptId: randomUUID(), requestId: null };
}
