/**
 * Conversations that were given memories while the database was busy, so that the uses aren't stored
 * yet. Extraction asks here too, because it can't find them in the database. Only the Viewer keeps
 * such records, so extraction in another process asks `isViewerRunningElsewhere`.
 */
import type { Database } from "./db.js";

export interface WaitingUse {
	source: string | null;
	streamId: string | null;
	sessionId: number | null;
}

const lists = new WeakMap<Database, WaitingUse[]>();

/** Replaces what this connection said before. */
export function announceWaitingUses(db: Database, uses: WaitingUse[]): void {
	lists.set(db, uses);
}

export function waitingUses(db: Database): WaitingUse[] {
	return lists.get(db) ?? [];
}
