/**
 * Records of uses that the database didn't take in the short time a prompt can wait. They are written
 * again after the pack was given out, until they are stored. Without its record, a conversation isn't
 * withheld from extraction when access to one of its memories ends.
 */
import type { Database } from "./db.js";
import { withShortPackWriteWait } from "./pack.js";
import { type RecordRetrievalAttemptInput, tryRecordRetrievalAttempt } from "./retrieval-ledger.js";

export const MAX_LATE_PACK_RECORDS = 200;
const FIRST_RETRY_MS = 100;
const LAST_RETRY_MS = 1_000;
/** How long closing the store waits in total for a database that another process is writing to. */
const CLOSE_WAIT_MS = 2_000;

export class LatePackRecords {
	private readonly waiting = new Set<RecordRetrievalAttemptInput>();
	private timer: NodeJS.Timeout | null = null;
	private delay = FIRST_RETRY_MS;
	private closed = false;

	constructor(
		private readonly db: Database,
		private readonly log: (message: string) => void,
	) {}

	get size(): number {
		return this.waiting.size;
	}

	/** Keeps a record until it is stored. When too many wait, the oldest one is lost. */
	add(record: RecordRetrievalAttemptInput): void {
		const oldest = this.waiting.values().next();
		if (this.waiting.size >= MAX_LATE_PACK_RECORDS && !oldest.done) {
			this.waiting.delete(oldest.value);
			this.log("dropped the oldest record of a pack because too many are waiting");
		}
		this.waiting.add(record);
		this.schedule();
	}

	/** Call it before writing anything else about this attempt, so that its first record comes first. */
	storeNow(attemptId: string): void {
		if ([...this.waiting].some((record) => record.attemptId === attemptId)) this.retry();
	}

	/** Stores what still waits, before the database closes. Later records aren't kept. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		const end = Date.now() + CLOSE_WAIT_MS;
		// Each round stops at one record that isn't taken, so every record gets a round.
		for (let rounds = this.waiting.size; rounds > 0 && this.waiting.size > 0; rounds--) {
			this.db.pragma(`busy_timeout = ${Math.max(0, end - Date.now())}`);
			this.storeWaiting();
		}
		if (this.waiting.size > 0)
			this.log(
				`lost ${this.waiting.size} records of packs because the database was busy at the end`,
			);
	}

	private schedule(): void {
		if (this.timer || this.closed || this.waiting.size === 0) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			if (!this.db.open) return;
			this.retry();
			this.delay = Math.min(this.delay * 2, LAST_RETRY_MS);
			this.schedule();
		}, this.delay);
		this.timer.unref();
	}

	private retry(): void {
		withShortPackWriteWait(this.db, () => this.storeWaiting());
	}

	/**
	 * Stops at the first record that isn't taken, and moves it behind the others. One that is already
	 * stored stays as it is, and a memory that was removed since then is recorded by its key alone.
	 */
	private storeWaiting(): void {
		for (const record of [...this.waiting]) {
			const outcome = tryRecordRetrievalAttempt(this.db, record);
			this.waiting.delete(record);
			if (outcome.ok) {
				this.delay = FIRST_RETRY_MS;
				continue;
			}
			if (outcome.reason === "storage_unavailable") {
				this.waiting.add(record);
				return;
			}
			this.log(`dropped the record of a pack: ${outcome.reason}`);
		}
	}
}
