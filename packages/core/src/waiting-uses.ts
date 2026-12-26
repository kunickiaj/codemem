/**
 * Conversations that were given memories while the database was busy, so that the uses aren't stored
 * yet. Extraction asks here too, because it can't find them in the database. Other processes extract
 * as well, so the one that holds the records also names the conversations in a file beside it.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Database } from "./db.js";

export interface WaitingUse {
	source: string | null;
	streamId: string | null;
	sessionId: number | null;
}

/** The file is written again at least once per second. An older one is of a process that died. */
const VALID_MS = 60_000;

const own = new WeakMap<Database, WaitingUse[]>();

function noteFile(db: Database): string | null {
	if (!db.name || db.name === ":memory:") return null;
	return `${realpathSync(db.name)}-waiting-uses.json`;
}

/** Replaces what this connection said before. False when other processes couldn't be told. */
export function announceWaitingUses(db: Database, uses: WaitingUse[]): boolean {
	const before = own.get(db) ?? [];
	own.set(db, uses);
	if (before.length === 0 && uses.length === 0) return true;
	try {
		const file = noteFile(db);
		if (!file) return true;
		if (uses.length === 0) {
			rmSync(file, { force: true });
			return true;
		}
		const next = `${file}.${randomUUID()}`;
		writeFileSync(next, JSON.stringify(uses), { mode: 0o600 });
		renameSync(next, file);
		return true;
	} catch {
		return false;
	}
}

/**
 * Ask before the first read of the snapshot in which the stored uses are looked up. A record leaves
 * this list only after it was stored, so it is always found in one of the two places.
 */
export function waitingUses(db: Database): WaitingUse[] {
	return [...(own.get(db) ?? []), ...notedUses(db)];
}

function notedUses(db: Database): WaitingUse[] {
	try {
		const file = noteFile(db);
		if (!file || Date.now() - statSync(file).mtimeMs > VALID_MS) return [];
		const noted: unknown = JSON.parse(readFileSync(file, "utf8"));
		return Array.isArray(noted) ? noted : [];
	} catch {
		// Usually there is no such file.
		return [];
	}
}
