/**
 * Conversations that were given memories while the database was busy, so that the uses aren't stored
 * yet. Extraction asks here too, because it can't find them in the database.
 */
import type { Database } from "./db.js";

export interface WaitingUse {
	source: string | null;
	streamId: string | null;
	sessionId: number | null;
}

const lists = new WeakMap<Database, () => WaitingUse[]>();

/** The connection that will store them says which ones still wait. */
export function announceWaitingUses(db: Database, list: () => WaitingUse[]): void {
	lists.set(db, list);
}

export function waitingUses(db: Database): WaitingUse[] {
	return lists.get(db)?.() ?? [];
}
