import { createHmac } from "node:crypto";
import { type DatabaseFileIdentity, isDatabaseFileUnchanged } from "./database-file-identity.js";
import type { Database } from "./db.js";
import type { OwnershipFilterContext } from "./filters.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { deliverableMemories } from "./memory-reads.js";
import { tableExists } from "./schema-lookups.js";
import type { MemoryItem } from "./types.js";

/** Changes when the token's content does, so a token from another version never matches. */
const VERSION = 1;
const TOKEN = /^([1-9]\d{0,15})\.[0-9a-f]{64}$/;

/** Whose reads these are, and where. */
interface TokenReader {
	readonly db: Database;
	readonly actorId: string;
	readonly deviceId: string;
	ownershipFilterContext(): OwnershipFilterContext;
	/** The file this connection opened, or null when that isn't known. */
	databaseFile(): DatabaseFileIdentity | null;
}

/**
 * A source token stands for one stored memory as this device could read it at one moment. Text that
 * leaves codemem later is checked with it: a token still holds only while the memory is stored
 * here, active, readable and unchanged.
 *
 * It names the row and a digest of the store, its file, the reader, this device's Identity switches
 * and every column of the row, the import key included. A memory's row number is never used twice
 * in one store (schema step 36). The digest doesn't cover rendered text, so a memory has the same
 * token in a short and a long pack.
 */
export function sourceTokens(
	reader: TokenReader,
	memoryIds: readonly number[],
): Map<number, string> {
	// One snapshot, so a row that changed since is never signed with the access it had before.
	return reader.db.transaction(() => {
		const sign = tokenSigner(reader);
		if (!sign) return new Map<number, string>();
		return new Map(deliverableMemories(reader, memoryIds).map((row) => [row.id, sign(row)]));
	})();
}

/**
 * Which of the tokens still hold now. Anything that can't be checked is left out: malformed text, a
 * token of another store, reader or version of codemem, one whose memory changed, and every token
 * while the store can't be read.
 */
export function stillReadable(reader: TokenReader, tokens: readonly string[]): Set<string> {
	const ids = tokens.flatMap((token) => {
		const id = Number(TOKEN.exec(token)?.[1]);
		return Number.isSafeInteger(id) ? [id] : [];
	});
	try {
		const current = new Set(sourceTokens(reader, [...new Set(ids)]).values());
		return new Set(tokens.filter((token) => current.has(token)));
	} catch {
		return new Set();
	}
}

function tokenSigner(reader: TokenReader) {
	const { db, actorId, deviceId } = reader;
	if (!tableExists(db, "store_identity")) return null;
	const storeId = db.prepare("SELECT store_id FROM store_identity WHERE id = 1").pluck().get();
	if (typeof storeId !== "string" || !storeId) return null;
	// A copy or a restored backup keeps the store's ID, so the file tells them apart.
	const opened = db.memory ? null : reader.databaseFile();
	if (!db.memory && !(opened && isDatabaseFileUnchanged(opened))) return null;
	// Another process can have switched this device to another Identity since this one started.
	const identity = readLocalIdentityGenerationMarker(db);
	if (identity && identity.actorId !== actorId) return null;
	const origin = [opened?.path, opened?.fileIdentity, identity?.generation, actorId, deviceId];
	return (row: MemoryItem) => {
		const content = JSON.stringify([VERSION, origin, row]);
		return `${row.id}.${createHmac("sha256", storeId).update(content).digest("hex")}`;
	};
}
