import type { Database } from "./db.js";
import { buildFilterClausesWithContext, type CheckedReadContext } from "./filters.js";
import { resolveOwnershipFilterContext } from "./memory-reads.js";
import { loadRuntimeSigningPublicKey } from "./sync-identity.js";

/** The device that this store belongs to, as far as the store or the environment says. */
export function resolveLocalDeviceId(db: Database): string {
	const fromEnvironment = process.env.CODEMEM_DEVICE_ID?.trim();
	if (fromEnvironment) return fromEnvironment;
	try {
		const stored = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
		return (typeof stored === "string" && stored.trim()) || "local";
	} catch {
		return "local";
	}
}

/** The device that reads, for a thread that has no keys: its ID and its actual public key. */
export interface LocalReader {
	deviceId: string;
	/** Null when the device has no key here. Then no coordinator's Space is readable. */
	publicKey: string | null;
}

/** The check on Spaces for a reader that another thread determined. */
export function readContextOf(db: Database, reader: LocalReader): CheckedReadContext {
	return contextFor(db, reader.deviceId, () => reader.publicKey ?? undefined);
}

/** The check on Spaces for a command that opened the database itself, without a store. */
export function localReadContext(db: Database, keysDir?: string): CheckedReadContext {
	const deviceId = resolveLocalDeviceId(db);
	const runtimeKeysDir = keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	return contextFor(
		db,
		deviceId,
		() => loadRuntimeSigningPublicKey(db, { deviceId, keysDir: runtimeKeysDir }) ?? undefined,
	);
}

function contextFor(
	db: Database,
	deviceId: string,
	loadExpectedPublicKey: () => string | undefined,
): CheckedReadContext {
	return resolveOwnershipFilterContext(
		// Which Spaces are readable depends on the device alone, so no Identity is named.
		{ db, deviceId, actorId: "local-command", sameActorPeerIds: () => [] },
		{ loadExpectedPublicKey },
	);
}

/** Which of these memories the reader may read now. */
export function readableMemoryIds(
	db: Database,
	context: CheckedReadContext,
	ids: readonly number[],
): Set<number> {
	const readable = readableMemorySql(context);
	const rows = db
		.prepare(`SELECT id FROM memory_items
			WHERE id IN (SELECT value FROM json_each(?)) AND ${readable.sql}`)
		.pluck()
		.all(JSON.stringify(ids), ...readable.params) as number[];
	return new Set(rows);
}

/** SQL that is 1 when the reader may read the `memory_items` row under this alias, otherwise 0. */
export function readableMemorySql(
	context: CheckedReadContext,
	alias = "memory_items",
): { sql: string; params: unknown[] } {
	const { clauses, params } = buildFilterClausesWithContext(null, context);
	const check = clauses.join(" AND ").replaceAll("memory_items.", `${alias}.`);
	return { sql: `COALESCE((${check}), 0)`, params };
}
