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

/** A record and the attempt that it is about, which can be stored under another ID. */
interface WaitingRecord {
	attempt: string;
	record: RecordRetrievalAttemptInput;
	/** When it was last refused, as a running number. */
	refused: number;
}

/** What extraction needs to know: which conversation was given which memory, and from which Space. */
function usesIn(
	record: Pick<
		RecordRetrievalAttemptInput,
		"exposures" | "selectedCount" | "source" | "streamId" | "sessionId"
	>,
): string[] {
	const conversation = [record.source ?? null, record.streamId ?? null, record.sessionId ?? null];
	const uses = record.exposures
		.filter(({ disposition }) => disposition === "selected")
		.map(({ memoryId, memoryImportKey, memoryScopeId }) =>
			JSON.stringify([...conversation, memoryImportKey ?? memoryId ?? null, memoryScopeId ?? null]),
		);
	const missing = record.selectedCount > uses.length;
	return missing ? [...uses, JSON.stringify([...conversation, "missing"])] : uses;
}

function includesAll(all: string[], some: string[]): boolean {
	return some.every((use) => all.includes(use));
}

/** A request is stored for one attempt only, so the second one doesn't name it. */
function underNewId(record: RecordRetrievalAttemptInput): RecordRetrievalAttemptInput {
	return { ...record, attemptId: randomUUID(), requestId: null };
}

export class LatePackRecords {
	/** In the order in which the packs were given out. */
	private waiting: WaitingRecord[] = [];
	private refusals = 0;
	private timer: NodeJS.Timeout | null = null;
	private delay = FIRST_RETRY_MS;
	private closed = false;

	constructor(
		private readonly db: Database,
		private readonly log: (message: string) => void,
	) {}

	get size(): number {
		return this.waiting.length;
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
		const attempt = record.attemptId.toLowerCase();
		const earlier = this.waiting.filter((entry) => entry.attempt === attempt);
		const uses = usesIn(record);
		if (earlier.some((entry) => includesAll(usesIn(entry.record), uses))) return;
		if (this.waiting.length >= MAX_LATE_PACK_RECORDS) {
			this.waiting.shift();
			this.log("dropped the oldest record of a pack because too many are waiting");
		}
		this.waiting.push({
			attempt,
			record: earlier.length > 0 ? underNewId(record) : { ...record, attemptId: attempt },
			refused: 0,
		});
		if (!this.announce())
			this.log("couldn't tell other processes that the record of a pack is waiting");
		this.schedule();
	}

	/** Call it before writing anything else about this attempt, so that its first record comes first. */
	storeNow(attemptId: string): void {
		const attempt = attemptId.toLowerCase();
		const entry = this.waiting.find((waiting) => waiting.attempt === attempt);
		if (!entry) return;
		withShortPackWriteWait(this.db, () => this.store(entry));
		this.announce();
	}

	/** Stores what still waits, before the database closes. Later records aren't kept. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		if (this.waiting.length === 0) return;
		const end = Date.now() + CLOSE_WAIT_MS;
		for (const entry of [...this.waiting]) {
			try {
				this.db.pragma(`busy_timeout = ${Math.max(0, end - Date.now())}`);
				this.store(entry);
			} catch {
				// It still waits, so the message below counts it.
			}
		}
		this.announce();
		if (this.waiting.length > 0)
			this.log(`lost ${this.waiting.length} records of packs that the database didn't take`);
		this.waiting = [];
	}

	private schedule(): void {
		if (this.timer || this.closed || this.waiting.length === 0) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			if (!this.db.open) return;
			try {
				withShortPackWriteWait(this.db, () => this.storeSome());
			} catch {
				this.log("couldn't write the waiting records of packs, trying again");
			}
			this.announce();
			this.delay = Math.min(this.delay * 2, LAST_RETRY_MS);
			this.schedule();
		}, this.delay);
		this.timer.unref();
	}

	/**
	 * Stops at the first record that isn't taken, or when it has worked long enough. The one that was
	 * refused longest ago comes first, so that no record can keep the others from being stored.
	 */
	private storeSome(): void {
		const end = performance.now() + RETRY_WORK_MS;
		for (const entry of this.waiting.toSorted((a, b) => a.refused - b.refused)) {
			if (!this.store(entry)) return;
			this.delay = FIRST_RETRY_MS;
			if (performance.now() >= end) return;
		}
	}

	/**
	 * False when the database didn't take the record, which then keeps waiting. One that is already
	 * stored stays as it is, and a memory that was removed since then is recorded by its key alone.
	 */
	private store(entry: WaitingRecord): boolean {
		let outcome = tryRecordRetrievalAttempt(this.db, entry.record);
		if (!outcome.ok && outcome.reason === "idempotency_conflict") {
			// Something else was stored about this attempt first. These uses must be stored as well.
			const stored = getRetrievalAttempt(this.db, entry.record.attemptId);
			if (stored && includesAll(usesIn(stored), usesIn(entry.record))) return this.done(entry);
			entry.record = underNewId(entry.record);
			outcome = tryRecordRetrievalAttempt(this.db, entry.record);
		}
		if (outcome.ok) return this.done(entry);
		if (outcome.reason === "invalid_input") {
			this.log("dropped the record of a pack: invalid_input");
			return this.done(entry);
		}
		entry.refused = ++this.refusals;
		return false;
	}

	private done(entry: WaitingRecord): true {
		this.waiting = this.waiting.filter((waiting) => waiting !== entry);
		return true;
	}

	private announce(): boolean {
		return announceWaitingUses(
			this.db,
			this.waiting.map(({ record }) => ({
				source: record.source ?? null,
				streamId: record.streamId ?? null,
				sessionId: record.sessionId ?? null,
			})),
		);
	}
}
