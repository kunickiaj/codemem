import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { vi } from "vitest";
import { captureScannerFromConfig } from "./capture-secrets.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { buildRawEventEnvelopeFromPiEvent } from "./pi-hooks.js";
import { ingestRawEvents } from "./raw-event-ingest.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { type MixedScopeFixture, seedMixedScopeFixture } from "./test-utils.js";

/** One session with a memory in Local only and one in each of two Spaces, all readable at first. */
export interface DeniableStore {
	store: MemoryStore;
	spaces: MixedScopeFixture;
	dbPath: string;
	keysDir: string;
	/** Stores the coordinator's refusal for one Space, on any connection. */
	deny(spaceId?: string, db?: Pick<MemoryStore["db"], "prepare">): void;
}

/** No code stores a refusal yet, so tests plant one with `deny`. */
export async function openDeniableStore(dir: string): Promise<DeniableStore> {
	const [dbPath, keysDir] = [join(dir, "mem.sqlite"), join(dir, "keys")];
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	const seed = new MemoryStore(dbPath, { keysDir });
	const [deviceId] = ensureDeviceIdentity(seed.db, { keysDir });
	seed.close();
	const store = new MemoryStore(dbPath, { keysDir });
	const publicKey = loadPublicKey(keysDir) ?? "";
	const spaces = seedMixedScopeFixture(store.db, deviceId);
	// Without a label of their own, the memories show the Project only where the session tells it.
	store.db.exec("UPDATE memory_items SET project = NULL");
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				coordinator_id, group_id, updated_at)
			VALUES (?, ?, 'member', 'active', 0, 'fixture-coordinator', 'fixture-group', '2026-04-01')`)
		.run(spaces.unauthorizedScopeId, deviceId);
	await refreshTestScopeRows(store.db, { [deviceId]: publicKey });
	const keyId = await ed25519KeyId(publicKey);
	return {
		store,
		spaces,
		dbPath,
		keysDir,
		deny: (spaceId = spaces.unauthorizedScopeId, db = store.db) => {
			db.prepare(`INSERT INTO space_read_denials(coordinator_id, group_id, device_id, key_id,
					scope_id, reason, denied_at)
				VALUES ('fixture-coordinator', 'fixture-group', ?, ?, ?, 'device_removed', '2026-04-02')`).run(
				deviceId,
				keyId,
				spaceId,
			);
		},
	};
}

/** Stores a group's refusal of this device, for all Spaces of the group. */
export function refuseDevice(
	store: MemoryStore,
	{ coordinatorId, groupId, reason = "device_removed" }: Record<string, string>,
): void {
	const { deviceId, publicKey } = store.localReader();
	store.db
		.prepare(`INSERT INTO space_read_denials(coordinator_id, group_id, device_id, key_id, scope_id,
			reason, denied_at) VALUES (?, ?, ?, ?, '', ?, '2026-04-02')`)
		.run(coordinatorId, groupId, deviceId, canonicalKeyId(publicKey), reason);
}

/**
 * Lets another process write right before the first query whose text contains `query` is prepared,
 * whichever connection prepares it. Returns whether that happened.
 */
export function writeBefore(
	query: string,
	dbPath: string,
	write: (db: BetterSqlite3.Database) => void,
): () => boolean {
	return onPrepare(query, () => {
		const other = new BetterSqlite3(dbPath);
		write(other);
		other.close();
	});
}

/**
 * Lets another process write right before `db` next begins a transaction that locks the store.
 * Returns whether that happened.
 */
export function writeBeforeLock(
	db: Pick<MemoryStore["db"], "transaction">,
	dbPath: string,
	write: (db: BetterSqlite3.Database) => void,
): () => boolean {
	const transaction = db.transaction.bind(db);
	let written = false;
	vi.spyOn(db, "transaction").mockImplementation(((work: () => unknown) => {
		const run = transaction(work);
		const immediate = () => {
			if (!written) {
				written = true;
				const other = new BetterSqlite3(dbPath);
				write(other);
				other.close();
			}
			return run.immediate();
		};
		return Object.assign(() => run(), { immediate });
	}) as never);
	return () => written;
}

/**
 * Lets another process write right after `db` committed a transaction that locked the store, before
 * the caller runs on. It's the first commit after which `isDue` holds. Returns whether that happened.
 */
export function writeAfterCommit(
	db: Pick<MemoryStore["db"], "transaction" | "inTransaction">,
	dbPath: string,
	write: (db: BetterSqlite3.Database) => void,
	isDue: () => boolean = () => true,
): () => boolean {
	const transaction = db.transaction.bind(db);
	let written = false;
	vi.spyOn(db, "transaction").mockImplementation(((work: () => unknown) => {
		const run = transaction(work);
		const immediate = () => {
			const result = run.immediate();
			if (!written && !db.inTransaction && isDue()) {
				written = true;
				const other = new BetterSqlite3(dbPath);
				write(other);
				other.close();
			}
			return result;
		};
		return Object.assign(() => run(), { immediate });
	}) as never);
	return () => written;
}

/**
 * Like {@link writeBefore}, but writes on the connection that prepares the query. For a query in a
 * write transaction, in which another connection couldn't write.
 */
export function onPrepare(
	query: string,
	write: (db: BetterSqlite3.Database) => void,
): () => boolean {
	const prepare = BetterSqlite3.prototype.prepare;
	let written = false;
	vi.spyOn(BetterSqlite3.prototype, "prepare").mockImplementation(function (
		this: BetterSqlite3.Database,
		sql: string,
	) {
		if (!written && sql.includes(query)) {
			written = true;
			write(this);
		}
		return prepare.call(this, sql);
	});
	return () => written;
}

/** Stores a message of a Pi conversation that belongs to the mixed session. */
export function addPiConversation(
	{ store, spaces }: DeniableStore,
	text: string,
	projectName = "atlas",
): void {
	const event = buildRawEventEnvelopeFromPiEvent({
		piEvent: "message_end",
		sessionId: "conversation",
		entryId: "entry",
		role: "user",
		text,
		ts: "2026-04-01T00:00:00.000Z",
		project: projectName,
	});
	if (!event) throw new Error("The event was not mapped");
	const { session_stream_id, project } = event;
	ingestRawEvents(
		{ db: store.db, captureScanner: captureScannerFromConfig() },
		{ source: "pi", session_stream_id, project, events: [event] },
	);
	store.db
		.prepare(`INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id,
			created_at) VALUES ('pi', 'conversation', 'conversation', ?, '2026-04-01')`)
		.run(spaces.sessionId);
}
