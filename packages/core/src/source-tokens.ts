import { createHmac } from "node:crypto";
import { type DatabaseFileIdentity, isDatabaseFileUnchanged } from "./database-file-identity.js";
import type { Database } from "./db.js";
import type { OwnershipFilterContext } from "./filters.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { deliverableMemories, inOneSnapshot } from "./memory-reads.js";
import { tableExists } from "./schema-lookups.js";
import type { MemoryItem } from "./types.js";

/** Changes when the token's content does, so a token from another version never matches. */
const VERSION = 2;
const TOKEN = /^([1-9]\d{0,15})(\.pack)?\.[0-9a-f]{64}$/;

/**
 * What a token covers. `row` is every column. `pack` leaves out {@link NOT_IN_PACKS}, for text that a
 * host keeps for a whole conversation.
 */
export type TokenCoverage = "row" | "pack";

/**
 * The columns that no pack shows and that don't decide who may read a memory. The dedup job writes
 * both on every received memory at the next start of the Viewer. A new column belongs to the token
 * unless it is named here.
 */
export const NOT_IN_PACKS: ReadonlySet<string> = new Set(["dedup_key", "updated_at"]);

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
 * and the columns of the row, the import key included. A memory's row number is never used twice
 * in one store (schema step 36). The digest doesn't cover rendered text, so a memory has the same
 * token in a short and a long pack.
 */
export function sourceTokens(
	reader: TokenReader,
	memoryIds: readonly number[],
	covers: TokenCoverage = "row",
): Map<number, string> {
	if (memoryIds.length === 0) return new Map();
	// One snapshot, so a row that changed since is never signed with the access it had before.
	return reader.db.transaction(() => {
		const sign = tokenSigner(reader, covers);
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
	const ids = { row: new Set<number>(), pack: new Set<number>() };
	for (const token of tokens) {
		const [, id, pack] = TOKEN.exec(token) ?? [];
		if (Number.isSafeInteger(Number(id))) ids[pack ? "pack" : "row"].add(Number(id));
	}
	const current = (covers: TokenCoverage) => [
		...sourceTokens(reader, [...ids[covers]], covers).values(),
	];
	try {
		// One snapshot for both kinds, so a change between them can't leave one of them out of date.
		const holding = inOneSnapshot(
			reader.db,
			() => new Set([...current("row"), ...current("pack")]),
		);
		return new Set(tokens.filter((token) => holding.has(token)));
	} catch {
		return new Set();
	}
}

function tokenSigner(reader: TokenReader, covers: TokenCoverage) {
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
		const covered = Object.entries(row).filter(([name]) => isCovered(name, covers));
		const content = JSON.stringify([VERSION, origin, covered]);
		const digest = createHmac("sha256", storeId).update(content).digest("hex");
		return `${row.id}${covers === "pack" ? ".pack" : ""}.${digest}`;
	};
}

function isCovered(column: string, covers: TokenCoverage): boolean {
	return covers === "row" || !NOT_IN_PACKS.has(column);
}
