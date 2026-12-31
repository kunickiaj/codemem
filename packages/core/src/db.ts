/**
 * Database connection and schema primitives for the codemem store.
 *
 * Owns the `connect()` helper (pragmas, WAL mode, sqlite-vec loading, finding
 * the store) and the schema-version introspection helpers
 * (`getSchemaVersion`, `assertSchemaReady`, `ensureAdditiveSchemaCompatibility`,
 * `ensurePlannerStats`). Schema bootstrap DDL lives in `schema-bootstrap.ts`;
 * `connect()` now enforces the fresh-database bootstrap invariant.
 */

import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	realpathSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Database as DatabaseType } from "better-sqlite3";
import { ensureCoordinatorHistorySchema } from "./coordinator-history.js";
import {
	getSchemaVersion,
	IDENTITY_DEVICE_ASSIGNMENT_TRIGGERS_DDL,
	identityDeviceAssignmentTriggersCurrent,
	REQUIRED_BOOTSTRAPPED_TABLES,
	REQUIRED_TABLES,
	SCHEMA_VERSION,
} from "./database-runtime-primitives.js";
import {
	DeviceStoreInUseError,
	openDeviceDatabase,
	withOfflineDeviceDatabase,
} from "./device-database-open.js";
import { asExchangeWrite } from "./exchange-log.js";
import { assertMemoryAuthorTriggers } from "./memory-author-schema.js";
import { ensureMemoryOwnershipSchemas } from "./memory-ownership-recovery-schema.js";
import { ensureMemoryReferenceSchema } from "./memory-reference-schema.js";
import { expandUserPath } from "./observer-config.js";
import { ensurePairingInstanceSchema } from "./pairing-instance.js";
import { ensurePeerProjectFilterManagementSchema } from "./peer-project-filter-management.js";
import { ensurePeerProjectFilterRetentionSchema } from "./peer-project-filter-retention.js";
import { ensurePeerRemovalCheckState } from "./peer-removal-check-state.js";
import { ensureProjectInventoryIndex } from "./project-inventory-index.js";
import { ensureRawEventFlushClaimSchema } from "./raw-event-flush-claim-schema.js";
import { ensureRelayServicePinSchema } from "./relay-service-pin-store.js";
import { deleteOrphanReplicationCursorsOnce } from "./replication-cursor-orphan-cleanup.js";
import { ensureRepositoryDiscoveryIndex } from "./repository-discovery-index.js";
import {
	canAutoBootstrapSchema,
	ensureLegacyTeamSetupDraftSchema,
	ensureMemoryAggregateIndex,
	ensurePolicyTeamMemberRemovalsTable,
	ensurePolicyTeamRecoveryExclusionsTable,
	ensurePolicyTeamRecoveryHoldsTable,
	ensurePolicyTeamRecoverySkippedProjectsTable,
	ensureRawEventCaptureContextSchema,
	ensureRetrievalLedgerSchema,
	ensureSchemaBootstrapped,
	ensureSyncPeerExplicitPairingColumns,
	ensureSyncPeerSignatureStateSchema,
} from "./schema-bootstrap.js";
import { columnExists, tableExists } from "./schema-lookups.js";
import {
	applySchemaMigrations,
	assertOnlyStoreConnection,
	hasPendingExclusiveMigration,
	hasPendingSchemaMigrations,
	StoreUpgradeBlockedError,
} from "./schema-migrations.js";
import { ensureSyncStatusIndexes } from "./sync-status-indexes.js";
import { ensureSyncTransferActivitySchema } from "./sync-transfer-activity.js";
import { ensureSyncPeerTransportPolicySchema } from "./sync-transport-policy.js";
import { ensureUnpairedPeerPinSchema } from "./unpaired-peer-pin.js";
import { ensureUsageEventsAggregateIndex } from "./usage-aggregate-index.js";
import { ensureVectorCorpusEpoch } from "./vector-corpus-epoch.js";

export {
	getSchemaVersion,
	IDENTITY_DEVICE_ASSIGNMENT_TRIGGERS_DDL,
	isEmbeddingDisabled,
	loadSqliteVec,
	REQUIRED_BOOTSTRAPPED_TABLES,
	SCHEMA_VERSION,
} from "./database-runtime-primitives.js";

import { assertNotRealCodememPath } from "./test-real-path-guard.js";

// Re-export the Database type for consumers
export type { DatabaseType as Database };
export { columnExists, tableExists };

/**
 * Minimum schema version the TS runtime can operate with.
 * Per the coexistence contract (docs/plans/2026-03-15-db-coexistence-contract.md),
 * TS must tolerate additive newer schemas. It only hard-fails if the schema is
 * too old to have the tables/columns it needs.
 */
export const MIN_COMPATIBLE_SCHEMA = 6;

/** Marker file written after the first successful TS access to a DB. */
const TS_MARKER = ".codemem-ts-accessed";

/** Lock file to avoid concurrent first-access backups. */
const TS_BACKUP_LOCK = ".codemem-ts-backup.lock";

/** Consider a backup lock stale after 15 minutes. */
const TS_BACKUP_LOCK_STALE_MS = 15 * 60 * 1000;

interface BackupLockAcquireResult {
	fd: number | null;
	contention: boolean;
}

function acquireBackupLock(lockPath: string): BackupLockAcquireResult {
	mkdirSync(dirname(lockPath), { recursive: true });
	try {
		return { fd: openSync(lockPath, "wx"), contention: false };
	} catch (err) {
		const code = err && typeof err === "object" ? (err as NodeJS.ErrnoException).code : undefined;
		if (code === "EEXIST") {
			let stale = false;
			try {
				const ageMs = Date.now() - statSync(lockPath).mtimeMs;
				stale = Number.isFinite(ageMs) && ageMs > TS_BACKUP_LOCK_STALE_MS;
			} catch {
				// If we can't read lock metadata, treat as live contention.
			}

			if (!stale) {
				return { fd: null, contention: true };
			}

			try {
				unlinkSync(lockPath);
			} catch (unlinkErr) {
				console.error(
					`[codemem] Warning: failed to clear stale backup lock at ${lockPath}:`,
					unlinkErr,
				);
				return { fd: null, contention: false };
			}

			try {
				return { fd: openSync(lockPath, "wx"), contention: false };
			} catch (retryErr) {
				const retryCode =
					retryErr && typeof retryErr === "object"
						? (retryErr as NodeJS.ErrnoException).code
						: undefined;
				if (retryCode === "EEXIST") {
					return { fd: null, contention: true };
				}
				console.error(`[codemem] Warning: failed to acquire backup lock at ${lockPath}:`, retryErr);
				return { fd: null, contention: false };
			}
		}

		console.error(`[codemem] Warning: failed to acquire backup lock at ${lockPath}:`, err);
		return { fd: null, contention: false };
	}
}

/** Default database path — matches Python's DEFAULT_DB_PATH. */
export const DEFAULT_DB_PATH = join(homedir(), ".codemem", "mem.sqlite");

/**
 * Resolve the database path from explicit arg → CODEMEM_DB env → default.
 * All TS entry points should use this instead of hardcoding fallback logic.
 * It returns where the store is, which for the default can be an older install's location.
 */
export function resolveDbPath(explicit?: string): string {
	const path = requestedDbPath(explicit);
	assertNotRealCodememPath(path, "store");
	return locateStore(path);
}

/** Like {@link resolveDbPath}, but the path as it was asked for, even when an older store is used. */
export function requestedDbPath(explicit?: string): string {
	if (explicit) return expandUserPath(explicit);
	const envPath = process.env.CODEMEM_DB;
	if (envPath) return expandUserPath(envPath);
	return DEFAULT_DB_PATH;
}

/** Legacy database paths that may exist from older installs. */
const LEGACY_DB_PATHS = [
	join(homedir(), ".codemem.sqlite"),
	join(homedir(), ".opencode-mem.sqlite"),
];

/** A relative path can name the default store too, such as `CODEMEM_DB=.codemem/mem.sqlite`. */
const isDefaultPath = (path: string) => resolve(path) === DEFAULT_DB_PATH;

/** The older stores that this process has found, which it must not create again. */
const foundOlderStores = new Set<string>();

function olderStorePath(): string | undefined {
	const path = LEGACY_DB_PATHS.find((candidate) => existsSync(candidate));
	if (path) foundOlderStores.add(path);
	return path;
}

/** What is at the path, without following a link. Null when that can't be told. */
function entryAt(path: string): Stats | undefined | null {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch {
		return null;
	}
}

/**
 * Where the store for dbPath is. An older install's store stands in for the default one when
 * nothing is there, and is used where it is: moving it could split it from a process of an
 * earlier release that has it open. A current store that can't be read must fail to open, because
 * showing an older store instead would hide the problem.
 */
function locateStore(dbPath: string): string {
	if (!isDefaultPath(dbPath) || entryAt(dbPath) !== undefined) return dbPath;
	return olderStorePath() ?? dbPath;
}

/** Like {@link locateStore}, for a connection that creates a store when there is none. */
function locateWritableStore(dbPath: string): string {
	const path = locateStore(dbPath);
	if (!isDefaultPath(path) || existsSync(path) || !entryAt(path)?.isSymbolicLink()) return path;
	const older = olderStorePath();
	if (!older) return path;
	// SQLite would create a store behind the link, and that one would hide the older one.
	throw new Error(
		`${path} links to a missing file, and an older store is at ${older}. Restore the missing file, or remove the link to use the older store.`,
	);
}

/**
 * The path that this process's clients know its store by. A plugin that isn't given a path
 * expects the default one, and doesn't look for an older store.
 */
export function reportedDbPath(storePath: string): string {
	const configured = requestedDbPath();
	return locateStore(configured) === storePath ? configured : storePath;
}

/** Whether a path that another process gave names the store at storePath. */
export function namesStore(given: unknown, storePath: string): boolean {
	if (typeof given !== "string") return false;
	return given === storePath || locateStore(given) === storePath;
}

/**
 * Opens a store for writing. An earlier release can move an older store to the default path while
 * this process uses it, and creating another one in its place would split what is saved later.
 */
function openStore(path: string): DatabaseType {
	if (LEGACY_DB_PATHS.includes(path) && existsSync(path)) foundOlderStores.add(path);
	return openDeviceDatabase(path, { fileMustExist: foundOlderStores.has(path) });
}

/**
 * Open a better-sqlite3 connection with the standard codemem pragmas.
 *
 * Finds an older install's store if needed, creates parent directories,
 * sets WAL mode, busy timeout, foreign keys, and bootstraps the schema when
 * opening a brand-new or otherwise uninitialized writable database.
 */
export function connect(dbPath: string = DEFAULT_DB_PATH): DatabaseType {
	return connectWithValidation(dbPath);
}

/** Like {@link connect}, but first runs the upgrade that an existing store must go through alone. */
export function connectUpgraded(dbPath: string = DEFAULT_DB_PATH): DatabaseType {
	return connectAfterUpgrade(dbPath, { open: openUpgradedStore });
}

/**
 * Open for direct writes. Validate the existing schema before repair, then put
 * the baseline in place before any pending numbered step can run.
 */
export function connectForWrite(
	dbPath: string = DEFAULT_DB_PATH,
	options: { beforeSchemaRepair?: (db: DatabaseType) => void } = {},
): DatabaseType {
	const db = connectAfterUpgrade(dbPath, {
		open: (path) => openUpgradedStore(path, options.beforeSchemaRepair),
		validate: assertSchemaReady,
	});
	try {
		if (hasPendingSchemaMigrations(db)) {
			// A caller can require evidence from the existing store before repair changes it.
			options.beforeSchemaRepair?.(db);
			ensureAdditiveSchemaCompatibility(db);
		}
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * How long an upgrade waits for connections that close on their own, such as a second
 * codemem starting up. A Viewer or MCP server of an earlier release outlasts it.
 */
const UPGRADE_LOCK_WAIT_MS = 2000;

/** Waits 10 to 50 ms, so that processes competing for the store stop colliding. */
function pauseBeforeUpgradeRetry(): void {
	const ms = 10 + Math.random() * 40;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Partial stores are left to the caller's own checks, as numbered steps skip them too. */
function needsExclusiveUpgrade(db: DatabaseType): boolean {
	return (
		hasPendingExclusiveMigration(db) && REQUIRED_TABLES.every((table) => tableExists(db, table))
	);
}

/** Opens the store, or returns null when it still has to be upgraded. */
function openUnlessUpgradePending(dbPath: string): DatabaseType | null {
	const db = openStore(dbPath);
	try {
		if (!needsExclusiveUpgrade(db)) return db;
	} catch (error) {
		db.close();
		throw error;
	}
	db.close();
	return null;
}

/**
 * Repairs the baseline and runs every pending step in one transaction on a connection that
 * locked the store before its first read. A failure or a crash leaves the store as it was.
 */
function upgradeStoreExclusively(
	dbPath: string,
	beforeSchemaRepair?: (db: DatabaseType) => void,
): void {
	withOfflineDeviceDatabase(dbPath, (db) => {
		// Another process can have upgraded the store before this one locked it.
		if (!needsExclusiveUpgrade(db)) return;
		assertSchemaReady(db);
		beforeSchemaRepair?.(db);
		ensureAdditiveSchemaCompatibility(db);
	});
}

/**
 * Opens a store after the upgrade that must run alone. The lock decides whether another
 * process has the store open, so nothing can open it between a check and the upgrade.
 */
function openUpgradedStore(
	dbPath: string,
	beforeSchemaRepair?: (db: DatabaseType) => void,
): DatabaseType {
	const deadline = Date.now() + UPGRADE_LOCK_WAIT_MS;
	for (;;) {
		const db = openUnlessUpgradePending(dbPath);
		if (db) return db;
		try {
			upgradeStoreExclusively(dbPath, beforeSchemaRepair);
			return openStore(dbPath);
		} catch (error) {
			if (!(error instanceof DeviceStoreInUseError)) throw error;
			if (Date.now() >= deadline) throw new StoreUpgradeBlockedError({ cause: error });
			pauseBeforeUpgradeRetry();
		}
	}
}

function enableWal(db: DatabaseType): void {
	// In-memory databases cannot use WAL (SQLite reports "memory") and have
	// no cross-process readers, so skip the pragma and its warning.
	if (db.memory) return;
	const journalMode = db.pragma("journal_mode = WAL", { simple: true }) as string;
	if (journalMode.toLowerCase() !== "wal") {
		console.warn(
			`Failed to enable WAL mode (got ${journalMode}). Concurrent access may not work correctly.`,
		);
	}
}

const usesWal = (db: DatabaseType) => db.pragma("journal_mode", { simple: true }) === "wal";

/**
 * Turns on WAL in a store that is still empty, and leaves any other store as it is. The store stays
 * locked from the check until the switch is done. Without that, an earlier release could commit its
 * tables in between. It holds no lock until it turns on WAL itself, so the switch would hide it.
 */
function enableWalIfEmpty(db: DatabaseType): void {
	const lockIfEmpty = db.transaction(() => {
		const isEmpty = canAutoBootstrapSchema(db);
		// SQLite can't turn on WAL in a transaction. This keeps the lock after the transaction ends.
		if (isEmpty) db.pragma("locking_mode = EXCLUSIVE");
		return isEmpty;
	});
	if (!lockIfEmpty.exclusive()) return;
	// SQLite releases the lock after the next statement that uses the file, which must be the switch.
	db.pragma("locking_mode = NORMAL");
	enableWal(db);
}

/**
 * Turns on WAL before an empty store gets its first table. Otherwise a store whose creation is
 * unfinished or was cut short would look like an older one that can't be upgraded safely.
 */
function enableWalBeforeCreation(db: DatabaseType): void {
	const deadline = Date.now() + UPGRADE_LOCK_WAIT_MS;
	while (canAutoBootstrapSchema(db) && !usesWal(db)) {
		try {
			withBusyTimeout(db, 0, () => enableWalIfEmpty(db));
			return;
		} catch (error) {
			// Another process is creating the same store.
			if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
			pauseBeforeUpgradeRetry();
		}
	}
}

/**
 * The exclusive upgrade relies on WAL mode to reveal idle clients. Switching a store that still
 * needs it would hide a client that has the store open in its present mode.
 */
function mustKeepJournalMode(db: DatabaseType): boolean {
	return !usesWal(db) && hasPendingExclusiveMigration(db);
}

interface ConnectSteps {
	open?: (path: string) => DatabaseType;
	validate?: (db: DatabaseType) => void;
}

/** Whether a codemem with a newer schema version marked the store, in either place. */
export function hasNewerSchemaVersion(db: DatabaseType): boolean {
	if (getSchemaVersion(db) > SCHEMA_VERSION) return true;
	if (!tableExists(db, "schema_compat_state")) return false;
	const marked = db
		.prepare("SELECT 1 FROM schema_compat_state WHERE applied_schema_version > ?")
		.get(SCHEMA_VERSION);
	return marked !== undefined;
}

/** The one file a repair works on, so that a link or a default changed meanwhile can't move it. */
export function locateStoreForRepair(dbPath: string): string {
	assertNotRealCodememPath(dbPath, "store");
	const path = locateWritableStore(dbPath);
	return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** Opens exactly this file: nothing is looked up, created, repaired or upgraded on the way. */
export function openStoreForRepair(
	path: string,
	{ readonly }: { readonly: boolean },
): DatabaseType {
	assertNotRealCodememPath(path, "store");
	const db = openDeviceDatabase(path, { fileMustExist: true, readonly });
	db.pragma("foreign_keys = ON");
	db.pragma("busy_timeout = 5000");
	return db;
}

/**
 * Runs the pending schema steps on a connection that is already open, so that they change the
 * file it holds and nothing is found again by path. Only for a store that is past every step that
 * must run alone, as those are refused here. Closes db when it fails.
 */
export function upgradeOpenStore(db: DatabaseType): void {
	connectWithValidation(db.name, { open: () => db });
	assertSchemaReady(db);
	ensureAdditiveSchemaCompatibility(db);
}

/** A repair run apart from the others. Like them, it fails on a lost trigger if it changed the schema. */
export function repairAndCheck(db: DatabaseType, repair: (db: DatabaseType) => void): void {
	const before = db.pragma("schema_version", { simple: true });
	repair(db);
	if (db.pragma("schema_version", { simple: true }) !== before) assertMemoryAuthorTriggers(db);
}

function connectAfterUpgrade(dbPath: string, steps: ConnectSteps): DatabaseType {
	const db = connectWithValidation(dbPath, steps);
	if (!needsExclusiveUpgrade(db)) return db;
	// This process found the store empty, and then another one created its tables but hasn't
	// recorded their steps. Opening again waits for that process, or finishes its work.
	db.close();
	return connectWithValidation(dbPath, steps);
}

function connectWithValidation(
	dbPath: string,
	{ open = openStore, validate }: ConnectSteps = {},
): DatabaseType {
	assertNotRealCodememPath(dbPath, "store");
	const path = locateWritableStore(dbPath);
	mkdirSync(dirname(path), { recursive: true });
	const db = open(path);
	try {
		// Match Python's connect() pragmas exactly
		db.pragma("foreign_keys = ON");
		db.pragma("busy_timeout = 5000");
		const isNew = canAutoBootstrapSchema(db);
		const configureWal = isNew || hasBootstrappedCodememSchema(db);

		if (isNew) enableWalBeforeCreation(db);
		ensureSchemaBootstrapped(db);
		validate?.(db);
		if (!configureWal) return db;
		// The upgrade makes this repair on a store that still needs it. A client can have the store
		// open here, so nothing may change its tables yet.
		if (!needsExclusiveUpgrade(db)) repairAndCheck(db, ensureRawEventFlushClaimSchema);

		if (!isNew && !mustKeepJournalMode(db)) enableWal(db);
		db.pragma("synchronous = NORMAL");

		// Read tuning for large (multi-GB) databases. The SQLite defaults — a
		// ~2 MiB page cache and no mmap — force repeated disk/page-cache reads of
		// B-tree interior pages on every non-trivial query. A 64 MiB cache, 1 GiB
		// memory-mapped I/O, and in-memory temp B-trees cut that cost. These are
		// per-connection and must be set here (they do not persist in the file).
		db.pragma("cache_size = -65536");
		db.pragma("mmap_size = 1073741824");
		db.pragma("temp_store = MEMORY");

		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * Open an EXISTING database read-only.
 *
 * Unlike {@link connect}, this never creates the parent directory, never opens
 * for writing, and never enables WAL or runs schema bootstrap — so it works on
 * read-only snapshots and read-only directories (e.g. a copied audit snapshot).
 * Read-tuning pragmas are still applied because they are per-connection and do
 * not write to the file. Schema readiness is validated read-only.
 */
export interface ReadOnlyConnectionOptions {
	warn?: (message: string) => void;
}

export function connectReadOnly(
	dbPath: string = DEFAULT_DB_PATH,
	options: ReadOnlyConnectionOptions = {},
): DatabaseType {
	assertNotRealCodememPath(dbPath, "store");
	const db = openDeviceDatabase(dbPath, { readonly: true, fileMustExist: true });
	try {
		db.pragma("foreign_keys = ON");
		db.pragma("busy_timeout = 5000");
		// Read tuning only — safe on a read-only connection (per-connection state).
		db.pragma("cache_size = -65536");
		db.pragma("mmap_size = 1073741824");
		db.pragma("temp_store = MEMORY");
		assertSchemaReadyReadOnly(db, options.warn);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * Validate schema readiness without any writes (no bootstrap, no migration).
 * Mirrors {@link assertSchemaReady} but is safe on read-only connections.
 */
export function assertSchemaReadyReadOnly(
	db: DatabaseType,
	warn: (message: string) => void = console.warn,
): void {
	const version = getSchemaVersion(db);
	if (version === 0) {
		throw new Error(
			"Database schema is not initialized (read-only open). " +
				"Point at an initialized codemem database.",
		);
	}
	if (version < MIN_COMPATIBLE_SCHEMA) {
		throw new Error(
			`Database schema version ${version} is older than minimum compatible (${MIN_COMPATIBLE_SCHEMA}).`,
		);
	}
	if (version > SCHEMA_VERSION) {
		warn(
			`Database schema version ${version} is newer than this TS runtime (${SCHEMA_VERSION}). ` +
				"Running in read-only compatibility mode.",
		);
	}
	const missing = REQUIRED_TABLES.filter((t) => !tableExists(db, t));
	if (missing.length > 0) {
		throw new Error(
			`Required tables missing: ${missing.join(", ")}. ` +
				"The database may be corrupt or from an incompatible version.",
		);
	}
}

function hasBootstrappedCodememSchema(db: DatabaseType): boolean {
	return REQUIRED_BOOTSTRAPPED_TABLES.every((table) => tableExists(db, table));
}

function hasPlannerStats(db: DatabaseType): boolean {
	try {
		return !!db.prepare("SELECT 1 FROM sqlite_stat1 LIMIT 1").pluck().get();
	} catch {
		return false;
	}
}

/**
 * Keep SQLite planner statistics healthy for FTS-heavy queries.
 *
 * We always run PRAGMA optimize as a cheap maintenance hint. If planner
 * statistics have never been collected and the core search tables exist,
 * bootstrap them with ANALYZE so Node SQLite picks stable FTS query plans.
 */
export function ensurePlannerStats(db: DatabaseType): void {
	// Statistics are only a planner hint. Never wait on another writer for
	// them: skip this open and let a later open refresh them.
	withoutBusyWait(db, () => {
		db.pragma("optimize");

		if (hasPlannerStats(db)) return;
		if (!tableExists(db, "memory_items") || !tableExists(db, "memory_fts")) return;

		db.exec("ANALYZE");
		db.pragma("optimize");
	});
}

function isSqliteBusy(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

/** Refresh planner hints if the database is free; never waits on another writer. */
export function optimizeWithoutWaiting(db: DatabaseType): void {
	withoutBusyWait(db, () => db.pragma("optimize"));
}

/** Runs work whose statements each wait up to `ms` for a lock, then restores the previous limit. */
export function withBusyTimeout(db: DatabaseType, ms: number, work: () => void): void {
	const previous = db.pragma("busy_timeout", { simple: true }) as number;
	db.pragma(`busy_timeout = ${ms}`);
	try {
		work();
	} finally {
		db.pragma(`busy_timeout = ${Number(previous) || 0}`);
	}
}

/** Run optional write work without waiting on locks; skip it if the database is busy. */
export function withoutBusyWait(db: DatabaseType, work: () => void): void {
	try {
		withBusyTimeout(db, 0, work);
	} catch (error) {
		if (!isSqliteBusy(error)) throw error;
	}
}

/**
 * Create a timestamped backup of the database on first TS access.
 *
 * The backup file is named `mem.sqlite.pre-ts-YYYYMMDDTHHMMSS.bak` and placed
 * next to the original. A marker file prevents repeated backups. This ensures
 * users can recover if the TS runtime introduces bugs that corrupt the DB
 * during the migration period.
 */
export function backupOnFirstAccess(dbPath: string): void {
	const markerPath = join(dirname(dbPath), TS_MARKER);
	if (existsSync(markerPath)) return;

	// Find the actual DB file to back up. It may be at the target path already,
	// or at an older install's location.
	let sourceDbPath = dbPath;
	if (!existsSync(dbPath)) {
		// Check legacy locations in the order that locateStore() uses.
		const legacyPaths = [
			join(dirname(dbPath), "..", ".codemem.sqlite"),
			join(dirname(dbPath), "..", ".opencode-mem.sqlite"),
		];
		const legacyPath = legacyPaths.find((p) => existsSync(p));
		if (legacyPath) {
			sourceDbPath = legacyPath;
		} else {
			return; // Fresh DB, nothing to back up
		}
	}

	const lockPath = join(dirname(dbPath), TS_BACKUP_LOCK);
	const { fd: lockFd, contention } = acquireBackupLock(lockPath);
	if (contention) {
		// Another process is handling first-access backup.
		return;
	}

	const writeMarker = (): void => {
		try {
			mkdirSync(dirname(markerPath), { recursive: true });
			writeFileSync(markerPath, new Date().toISOString(), "utf-8");
		} catch {
			// Non-fatal — worst case we attempt backup again later.
		}
	};

	const hasViableExistingBackup = (): boolean => {
		let sourceSize = 0;
		try {
			sourceSize = statSync(sourceDbPath).size;
		} catch {
			sourceSize = 0;
		}
		const minViableSize = sourceSize > 0 ? Math.floor(sourceSize * 0.9) : 1;
		const prefix = `${basename(sourceDbPath)}.pre-ts-`;
		try {
			const entries = readdirSync(dirname(sourceDbPath));
			for (const entry of entries) {
				if (!entry.startsWith(prefix) || !entry.endsWith(".bak")) continue;
				const fullPath = join(dirname(sourceDbPath), entry);
				try {
					if (statSync(fullPath).size >= minViableSize) {
						return true;
					}
				} catch {
					// Ignore races while inspecting backup candidates.
				}
			}
		} catch {
			// Ignore directory read errors — proceed with normal backup path.
		}
		return false;
	};

	const ts = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
	const backupPath = `${sourceDbPath}.pre-ts-${ts}.bak`;
	let backupSucceeded = false;
	try {
		if (existsSync(markerPath)) return;
		if (hasViableExistingBackup()) {
			writeMarker();
			return;
		}

		copyFileSync(sourceDbPath, backupPath);
		// Also back up WAL/SHM if present (they contain uncommitted data)
		const walPath = `${sourceDbPath}-wal`;
		const shmPath = `${sourceDbPath}-shm`;
		if (existsSync(walPath)) copyFileSync(walPath, `${backupPath}-wal`);
		if (existsSync(shmPath)) copyFileSync(shmPath, `${backupPath}-shm`);
		console.error(`[codemem] First TS access — backed up database to ${backupPath}`);
		backupSucceeded = true;
	} catch (err) {
		console.error(`[codemem] Warning: failed to create backup at ${backupPath}:`, err);
		// Continue — backup failure shouldn't prevent operation, but don't write marker
	} finally {
		if (lockFd != null) {
			try {
				closeSync(lockFd);
			} catch {
				// Ignore close errors.
			}
			try {
				unlinkSync(lockPath);
			} catch {
				// Ignore lock cleanup errors.
			}
		}
	}

	// Only write marker after backup succeeds — a transient failure should
	// retry on next access, not permanently suppress the safety net.
	if (backupSucceeded) {
		writeMarker();
	}
}

/**
 * Verify the database schema is initialized and compatible.
 *
 * Empty writable first-run handles are bootstrapped here as a final safety net,
 * even though `connect()` already does the same. A few lower-level maintenance
 * and integration paths call this assertion after receiving an existing database
 * handle, so keeping the bootstrap invariant here prevents one entry point from
 * requiring a manual `codemem db init` while another works automatically.
 *
 * Per the coexistence contract: TS tolerates additive newer schemas (Python may
 * have run migrations that add tables/columns the TS runtime doesn't know about).
 * TS only hard-fails if:
 *   - Schema is still uninitialized after a bootstrap attempt (version 0)
 *   - Schema is too old (below MIN_COMPATIBLE_SCHEMA)
 *   - Required tables are missing
 *   - FTS5 index is missing (needed for search)
 *
 * Warns (but continues) if schema is newer than SCHEMA_VERSION — the additive
 * changes are assumed safe per the coexistence contract.
 */
export function assertSchemaReady(db: DatabaseType): void {
	ensureSchemaBootstrapped(db);
	const version = getSchemaVersion(db);
	if (version === 0) {
		throw new Error(
			"Database schema is not initialized. " +
				"Initialize the SQLite database with the current TypeScript runtime before retrying.",
		);
	}
	if (version < MIN_COMPATIBLE_SCHEMA) {
		throw new Error(
			`Database schema version ${version} is older than minimum compatible (${MIN_COMPATIBLE_SCHEMA}). ` +
				"Upgrade the database schema with the current TypeScript runtime before retrying.",
		);
	}
	if (version > SCHEMA_VERSION) {
		console.warn(
			`Database schema version ${version} is newer than this TS runtime (${SCHEMA_VERSION}). ` +
				"Running in compatibility mode — additive schema changes are tolerated.",
		);
	}

	// Validate required tables exist (catches corrupt or partially migrated DBs)
	const missing = REQUIRED_TABLES.filter((t) => !tableExists(db, t));
	if (missing.length > 0) {
		throw new Error(
			`Required tables missing: ${missing.join(", ")}. ` +
				"The database may be corrupt or from an incompatible version.",
		);
	}

	// FTS5 index is required for search
	if (!tableExists(db, "memory_fts")) {
		throw new Error(
			"FTS5 index (memory_fts) is missing. " +
				"Rebuild the database schema with the current TypeScript runtime before retrying.",
		);
	}
}

function addColumnIfMissing(
	db: DatabaseType,
	table: string,
	name: string,
	definition: string,
): void {
	if (columnExists(db, table, name)) return;
	try {
		db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
	} catch (err) {
		const message = err instanceof Error ? err.message.toLowerCase() : "";
		if (message.includes("duplicate column name") && columnExists(db, table, name)) {
			return;
		}
		throw err;
	}
}

const RECIPIENT_POLICY_DEVICE_ELIGIBILITY_COMPATIBILITY_ERROR =
	"recipient_policy_device_eligibility_schema_incompatible";

function ensureIdentityDeviceAssignmentVersionTriggers(db: DatabaseType): void {
	if (
		!tableExists(db, "identity_devices") ||
		!columnExists(db, "identity_devices", "identity_id") ||
		!columnExists(db, "identity_devices", "assignment_version") ||
		!tableExists(db, "policy_team_device_decisions") ||
		!columnExists(db, "policy_team_device_decisions", "device_id")
	) {
		return;
	}
	// Rewriting needs the write lock; skip it when both triggers are already
	// current so read-only opens do not block behind long write transactions.
	if (identityDeviceAssignmentTriggersCurrent(db)) return;
	db.transaction(() => db.exec(IDENTITY_DEVICE_ASSIGNMENT_TRIGGERS_DDL)).immediate();
}

function ensureDeviceIdentityBindingAuditSchema(db: DatabaseType): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS device_identity_binding_commits (
			commit_digest TEXT PRIMARY KEY NOT NULL,
			reviewed_inventory_digest TEXT NOT NULL,
			request_json TEXT NOT NULL,
			outcomes_json TEXT NOT NULL,
			write_count INTEGER NOT NULL,
			decided_by_identity_id TEXT NOT NULL,
			decided_by_device_id TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS device_identity_binding_audit (
			event_id TEXT PRIMARY KEY NOT NULL,
			commit_digest TEXT NOT NULL REFERENCES device_identity_binding_commits(commit_digest),
			device_id TEXT NOT NULL,
			previous_identity_id TEXT,
			target_identity_id TEXT NOT NULL,
			action TEXT NOT NULL,
			previous_assignment_version INTEGER,
			resulting_assignment_version INTEGER NOT NULL,
			decided_by_identity_id TEXT NOT NULL,
			decided_by_device_id TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_device_identity_binding_audit_commit_device
			ON device_identity_binding_audit(commit_digest, device_id);
		CREATE INDEX IF NOT EXISTS idx_device_identity_binding_audit_device_created
			ON device_identity_binding_audit(device_id, created_at, event_id);
	`);
}

/**
 * Create the (created_at, id) keyset index that vector backfill paging relies on.
 * Runs unconditionally rather than inside the SCHEMA_VERSION-gated compat block:
 * databases already marked at the current SCHEMA_VERSION would otherwise skip it
 * forever and keep paying the temporary-sort cost during inactive backfills.
 */
function ensureMemoryItemsPagingIndex(db: DatabaseType): void {
	if (!tableExists(db, "memory_items")) return;
	try {
		db.exec(
			"CREATE INDEX IF NOT EXISTS idx_memory_items_created_id ON memory_items(created_at, id)",
		);
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

/**
 * Snapshot pages read one scope in (import_key, id) order. Without this index each page sorts
 * the whole scope, so a large store can't finish serving one bootstrap.
 */
function ensureSnapshotPageIndex(db: DatabaseType): void {
	if (!columnExists(db, "memory_items", "scope_id")) return;
	if (!columnExists(db, "memory_items", "import_key")) return;
	try {
		db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_items_scope_import_key
			ON memory_items(scope_id, import_key, id) WHERE import_key IS NOT NULL`);
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

const REPLICATION_OPS_SCOPE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_replication_ops_scope_created
	ON replication_ops(scope_id, created_at, op_id, device_id, clock_device_id)`;

/**
 * A peer pulls this device's own ops in one scope, in (created_at, op_id) order. The author
 * columns let the scan skip other devices' ops from the index instead of reading each op's row,
 * so a first pull in a large Space doesn't read every op in it. A store with the older,
 * narrower index rebuilds it once.
 */
function ensureReplicationOpsScopeIndex(db: DatabaseType): void {
	if (!tableExists(db, "replication_ops")) return;
	if (!columnExists(db, "replication_ops", "scope_id")) return;
	try {
		const columns = db
			.prepare("SELECT name FROM pragma_index_info('idx_replication_ops_scope_created')")
			.pluck()
			.all();
		if (columns.includes("clock_device_id")) return;
		db.transaction(() => {
			db.exec("DROP INDEX IF EXISTS idx_replication_ops_scope_created");
			db.exec(REPLICATION_OPS_SCOPE_INDEX_SQL);
		})();
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

/**
 * Create the indexes the sync pass reads instead of scanning every memory: a peer's rows by
 * scope, a scope's rows by import key for snapshot pages, and rows by `updated_at`. Runs outside the SCHEMA_VERSION-gated block so databases
 * already at the current version get them, and after it so `scope_id` exists.
 */
function ensureMemoryItemsSyncIndexes(db: DatabaseType): void {
	if (!tableExists(db, "memory_items")) return;
	ensureSnapshotPageIndex(db);
	try {
		if (columnExists(db, "memory_items", "scope_id")) {
			db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_items_origin_active_scope
				ON memory_items(origin_device_id, active, scope_id)`);
		}
		db.exec("CREATE INDEX IF NOT EXISTS idx_memory_items_updated_at ON memory_items(updated_at)");
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

/**
 * Create the (started_at, id) keyset index that newest-first candidate scans
 * rely on (listProjectScopeCandidates). Same rationale as the memory_items
 * paging index: run unconditionally so databases already at the current
 * SCHEMA_VERSION pick it up instead of re-sorting sessions on every page.
 */
function ensureSessionsPagingIndex(db: DatabaseType): void {
	if (!tableExists(db, "sessions")) return;
	try {
		db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_started_id ON sessions(started_at, id)");
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

/**
 * Finds the session that holds memories received from one session on another device,
 * so replication reuses it instead of creating a session for every received memory.
 */
function ensureSyncOriginSessionIndex(db: DatabaseType): void {
	if (!tableExists(db, "sessions")) return;
	try {
		db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_sync_origin
			ON sessions(json_extract(metadata_json, '$.origin_session'))
			WHERE tool_version = 'sync_replication' AND json_valid(metadata_json)`);
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

function ensureSyncAttemptsDiagnosticIndexes(db: DatabaseType): void {
	if (!tableExists(db, "sync_attempts")) return;
	try {
		db.exec(`
			CREATE INDEX IF NOT EXISTS idx_sync_attempts_occurred
				ON sync_attempts(
					CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END,
					id
				);
			CREATE INDEX IF NOT EXISTS idx_sync_attempts_error_occurred
				ON sync_attempts(
					CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END,
					id
				)
				WHERE ok = 0;
			CREATE INDEX IF NOT EXISTS idx_sync_attempts_success_occurred
				ON sync_attempts(
					CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END,
					id
				)
				WHERE ok <> 0;
		`);
		// Old stores gain failure_category in an earlier step of the same pass; never index a
		// column a store does not have.
		if (columnExists(db, "sync_attempts", "failure_category")) {
			db.exec(`
				CREATE INDEX IF NOT EXISTS idx_sync_attempts_peer_kind_started
					ON sync_attempts(peer_device_id, ok, failure_category, started_at);
			`);
		}
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

function ensureRawEventSessionsPendingIndex(db: DatabaseType): void {
	if (!tableExists(db, "raw_event_sessions")) return;
	try {
		db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_event_sessions_pending_updated
			ON raw_event_sessions(updated_at)
			WHERE last_received_event_seq > last_flushed_event_seq`);
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

function ensureFlushBatchDiagnosticIndexes(db: DatabaseType): void {
	if (!tableExists(db, "raw_event_flush_batches")) return;
	try {
		db.exec(`
			CREATE INDEX IF NOT EXISTS idx_flush_batches_observer_status_updated
				ON raw_event_flush_batches(status, updated_at)
				WHERE observer_provider IS NOT NULL;
			CREATE INDEX IF NOT EXISTS idx_flush_batches_capture_status_updated
				ON raw_event_flush_batches(status, updated_at)
				WHERE observer_provider IS NULL;
			CREATE INDEX IF NOT EXISTS idx_flush_batches_auth_missing
				ON raw_event_flush_batches(source, stream_id, created_at)
				WHERE observer_error_code = 'auth_missing' AND status IN ('failed', 'gave_up');
			CREATE INDEX IF NOT EXISTS idx_flush_batches_recovery_attempts
				ON raw_event_flush_batches(updated_at, attempt_count)
				WHERE extractor_version = 'raw_events_auth_recovery_v1' AND attempt_count > 0;
		`);
	} catch {
		// Keep additive compatibility best-effort for index creation.
	}
}

function assertRecipientPolicyDeviceEligibilityCompatibility(db: DatabaseType): void {
	const recipientPolicySchemaPresent = [
		"policy_teams",
		"policy_team_memberships",
		"identity_devices",
		"project_recipients",
		"policy_team_device_decisions",
	].some((table) => tableExists(db, table));
	if (!recipientPolicySchemaPresent) return;

	const missing: string[] = [];
	for (const [table, column] of [
		["policy_teams", "device_eligibility_mode"],
		["identity_devices", "assignment_version"],
	] as const) {
		try {
			if (!columnExists(db, table, column)) missing.push(`${table}.${column}`);
		} catch {
			missing.push(`${table}.${column}`);
		}
	}
	for (const column of ["team_id", "device_id", "decision", "assignment_version"]) {
		try {
			if (!columnExists(db, "policy_team_device_decisions", column)) {
				missing.push(`policy_team_device_decisions.${column}`);
			}
		} catch {
			missing.push(`policy_team_device_decisions.${column}`);
		}
	}
	if (missing.length > 0) {
		throw new Error(
			`${RECIPIENT_POLICY_DEVICE_ELIGIBILITY_COMPATIBILITY_ERROR}:${missing.join(",")}`,
		);
	}
}

/**
 * Repair display-only peer version metadata independently of the compatibility
 * marker because these additive columns intentionally do not bump the schema.
 */
function ensureSyncPeerRuntimeVersionColumns(db: DatabaseType): void {
	if (!tableExists(db, "sync_peers")) return;
	addColumnIfMissing(db, "sync_peers", "runtime_version", "TEXT");
	addColumnIfMissing(db, "sync_peers", "runtime_version_observed_at", "TEXT");
	addColumnIfMissing(db, "sync_peers", "sync_features_json", "TEXT");
	addColumnIfMissing(db, "sync_peers", "sync_features_observed_at", "TEXT");
	addColumnIfMissing(db, "sync_peers", "relay_retry_after", "TEXT");
	addColumnIfMissing(db, "sync_peers", "relay_rejections", "INTEGER NOT NULL DEFAULT 0");
}

/** Add the structured sync-attempt failure category without a schema-version bump. */
export function ensureSyncAttemptFailureCategoryColumn(db: DatabaseType): void {
	if (!tableExists(db, "sync_attempts")) return;
	addColumnIfMissing(db, "sync_attempts", "failure_category", "TEXT");
}

/** Preserve unknown historical transport without changing the schema version. */
export function ensureSyncAttemptTransportColumn(db: DatabaseType): void {
	if (!tableExists(db, "sync_attempts")) return;
	addColumnIfMissing(db, "sync_attempts", "transport", "TEXT");
}

/** Persist a direct-peer signature version only when it advances the peer's observed maximum. */
export function recordHighestObservedDirectSignatureVersion(
	db: DatabaseType,
	peerDeviceId: string,
	version: number,
): boolean {
	if (!Number.isSafeInteger(version) || version < 1) {
		throw new RangeError("Direct signature version must be a positive safe integer");
	}
	return db.transaction(() => {
		const result = db
			.prepare(
				`INSERT INTO sync_peer_signature_state(
					peer_device_id, highest_observed_direct_signature_version
				 )
				 SELECT ?, ?
				 WHERE EXISTS (
					SELECT 1 FROM sync_peers WHERE peer_device_id = ?
				 )
				 ON CONFLICT(peer_device_id) DO UPDATE SET
					highest_observed_direct_signature_version = excluded.highest_observed_direct_signature_version
				 WHERE sync_peer_signature_state.highest_observed_direct_signature_version
					< excluded.highest_observed_direct_signature_version`,
			)
			.run(peerDeviceId, version, peerDeviceId);
		// Retain the additive column as a compatibility mirror for older runtimes.
		db.prepare(
			`UPDATE sync_peers
			 SET highest_observed_direct_signature_version = ?
			 WHERE peer_device_id = ?
			   AND (
				 highest_observed_direct_signature_version IS NULL
				 OR highest_observed_direct_signature_version < ?
			   )`,
		).run(version, peerDeviceId, version);
		return result.changes > 0;
	})();
}

/**
 * Has the additive compatibility shim already run for the current SCHEMA_VERSION?
 *
 * Fail-safe: returns false on any error (including a missing
 * `schema_compat_state` table) so the shim re-runs rather than skipping needed
 * additive DDL on uncertainty. Keyed on SCHEMA_VERSION so a future runtime with
 * a higher SCHEMA_VERSION (and new additive DDL) sees the older marker and
 * re-applies.
 */
function schemaCompatAlreadyApplied(db: DatabaseType): boolean {
	try {
		const row = db
			.prepare("SELECT applied_schema_version AS v FROM schema_compat_state WHERE id = 1 LIMIT 1")
			.get() as { v: number } | undefined;
		return typeof row?.v === "number" && row.v >= SCHEMA_VERSION;
	} catch {
		return false;
	}
}

/**
 * Record that the additive compatibility shim has been applied for the current
 * SCHEMA_VERSION. Fail-open: a failed mark just means the shim re-runs on the
 * next open, which is harmless because the DDL is idempotent.
 */
function markSchemaCompatApplied(db: DatabaseType): void {
	try {
		db.prepare(
			`INSERT INTO schema_compat_state(id, applied_schema_version, applied_at)
			 VALUES (1, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				 applied_schema_version = excluded.applied_schema_version,
				 applied_at = excluded.applied_at`,
		).run(SCHEMA_VERSION, new Date().toISOString());
	} catch {
		// Fail-open: a missed mark only costs one extra idempotent re-run.
	}
}

/**
 * Backfill the denormalized memory_items.project column from sessions.project.
 *
 * Runs on EVERY store open (not gated behind the schema-compat marker) because
 * a Feed move in an earlier version edited only sessions.project. This backfill
 * and a reader-fallback propagate that project to legacy rows whose project is
 * still NULL. Idempotent — only touches rows where project IS NULL.
 */
function backfillMemoryItemProject(db: DatabaseType): void {
	try {
		// Only take the write lock when some row can actually gain a project.
		const pending = db
			.prepare(
				`SELECT 1 FROM memory_items AS m
				 JOIN sessions AS s ON s.id = m.session_id
				 WHERE m.project IS NULL AND s.project IS NOT NULL
				 LIMIT 1`,
			)
			.get();
		if (!pending) return;
		db.exec(`UPDATE memory_items
			 SET project = (
				 SELECT s.project FROM sessions s
				 WHERE s.id = memory_items.session_id
			 )
			 WHERE project IS NULL`);
	} catch {
		// Best-effort backfill — readers fall back to sessions.project
		// when memory_items.project is null.
	}
}

/**
 * Apply additive compatibility fixes for legacy TS-era schemas.
 *
 * These are safe, one-way `ALTER TABLE ... ADD COLUMN` updates used to
 * prevent runtime failures when older local databases are missing columns
 * introduced in later releases.
 *
 * The ~39 idempotent DDL statements are gated behind a `schema_compat_state`
 * marker so steady-state opens skip them: each database runs the shim once
 * (idempotent — a fresh DB's statements are all no-ops), records the marker,
 * and skips thereafter. We deliberately do NOT short-circuit on
 * `user_version >= SCHEMA_VERSION`: additive columns (e.g. memory_items.project)
 * have been added over time WITHOUT bumping SCHEMA_VERSION, so a database can
 * report user_version=SCHEMA_VERSION yet still lack a column the shim adds —
 * the version is not proof the shim ran. Only the marker is. The project
 * backfill still runs on every open regardless of the gate.
 */
function indexColumns(db: DatabaseType, indexName: string): string[] {
	const quoted = indexName.replaceAll('"', '""');
	return (db.prepare(`PRAGMA index_info("${quoted}")`).all() as Array<{ name?: string }>)
		.map((row) => String(row.name ?? ""))
		.filter(Boolean);
}

const SHARE_OPERATION_EFFECT_ID_INDEX_SQL =
	"CREATE INDEX idx_share_operation_steps_effect_id_nonempty ON share_operation_steps(effect_id) WHERE effect_id <> ''";

function normalizedIndexSql(sql: string): string {
	return sql
		.replace(/\s+/g, " ")
		.replace(/\s*\(\s*/g, "(")
		.replace(/\s*\)\s*/g, ") ")
		.trim();
}

/** True when the partial index exists with exactly the expected definition. */
function shareOperationEffectIdIndexCurrent(db: DatabaseType): boolean {
	const row = db
		.prepare(
			"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_share_operation_steps_effect_id_nonempty'",
		)
		.get() as { sql?: string | null } | undefined;
	return (
		typeof row?.sql === "string" &&
		normalizedIndexSql(row.sql) === normalizedIndexSql(SHARE_OPERATION_EFFECT_ID_INDEX_SQL)
	);
}

function repairShareOperationEffectIdIndex(db: DatabaseType): void {
	if (
		!tableExists(db, "share_operation_steps") ||
		!columnExists(db, "share_operation_steps", "effect_id")
	) {
		return;
	}
	const indexes = db.prepare("PRAGMA index_list('share_operation_steps')").all() as Array<{
		name: string;
		unique: number;
	}>;
	const hasInlineUniqueEffectId = indexes.some(
		(index) =>
			index.unique === 1 &&
			index.name !== "idx_share_operation_steps_effect_id_nonempty" &&
			indexColumns(db, index.name).join(",") === "effect_id",
	);
	if (hasInlineUniqueEffectId) {
		db.transaction(() => {
			db.exec(`
				DROP INDEX IF EXISTS idx_share_operation_steps_effect_id_nonempty;
				ALTER TABLE share_operation_steps RENAME TO share_operation_steps_unique_legacy;
				CREATE TABLE share_operation_steps (
					operation_id TEXT NOT NULL,
					step_key TEXT NOT NULL,
					effect_id TEXT NOT NULL,
					status TEXT NOT NULL,
					attempt_count INTEGER NOT NULL DEFAULT 0,
					started_at TEXT,
					completed_at TEXT,
					last_attempt_at TEXT,
					safe_error_code TEXT,
					updated_at TEXT NOT NULL,
					PRIMARY KEY (operation_id, step_key)
				);
				INSERT INTO share_operation_steps(
					operation_id, step_key, effect_id, status, attempt_count, started_at,
					completed_at, last_attempt_at, safe_error_code, updated_at
				) SELECT operation_id, step_key, effect_id, status, attempt_count, started_at,
					completed_at, last_attempt_at, safe_error_code, updated_at
				FROM share_operation_steps_unique_legacy;
				DROP TABLE share_operation_steps_unique_legacy;
			`);
		})();
	}
	// Rebuilding the index takes the write lock; skip it only when the stored
	// definition, including its WHERE clause, matches exactly.
	if (!hasInlineUniqueEffectId && shareOperationEffectIdIndexCurrent(db)) return;
	db.exec(`
		DROP INDEX IF EXISTS idx_share_operation_steps_effect_id_nonempty;
		CREATE INDEX IF NOT EXISTS idx_share_operation_steps_effect_id_nonempty
			ON share_operation_steps(effect_id)
			WHERE effect_id <> '';
	`);
}

let retrievalLedgerSchemaWarningEmitted = false;

function ensureOptionalRetrievalLedgerSchema(db: DatabaseType): void {
	// This remains outside the compatibility marker gate so a partial legacy
	// database can gain its base tables before a later open creates the ledger.
	try {
		ensureRetrievalLedgerSchema(db);
	} catch {
		// The ledger is optional local derived state. A malformed/locked optional
		// ledger must not prevent the existing store from opening.
		if (!retrievalLedgerSchemaWarningEmitted) {
			retrievalLedgerSchemaWarningEmitted = true;
			console.warn(
				"[codemem] Retrieval evidence storage is unavailable; continuing without attribution data.",
			);
		}
	}
}

function ensureRecipientPolicyAdditiveColumns(db: DatabaseType): void {
	for (const [table, name, definition] of [
		["policy_teams", "device_eligibility_mode", "TEXT NOT NULL DEFAULT 'person_all_devices'"],
		["identity_devices", "assignment_version", "INTEGER NOT NULL DEFAULT 0"],
		["policy_team_device_decisions", "assignment_version", "INTEGER NOT NULL DEFAULT 0"],
	] as const) {
		try {
			addColumnIfMissing(db, table, name, definition);
		} catch {
			// Continue repairing independent recipient-policy columns.
		}
	}
}

function ensureRecipientPolicyWakeColumn(db: DatabaseType): void {
	// Earlier compatibility markers could be written after this column failed to
	// upgrade. Repair on every open and fail before advancing schema markers.
	if (!tableExists(db, "recipient_policy_authority_states")) return;
	addColumnIfMissing(
		db,
		"recipient_policy_authority_states",
		"wake_epoch",
		"INTEGER NOT NULL DEFAULT 0",
	);
}

function ensureAlwaysOnSchemaCompatibility(db: DatabaseType): void {
	ensureRawEventFlushClaimSchema(db);
	ensureVectorCorpusEpoch(db);
	ensureSyncPeerExplicitPairingColumns(db);
	ensurePolicyTeamMemberRemovalsTable(db);
	ensurePolicyTeamRecoveryExclusionsTable(db);
	ensurePolicyTeamRecoveryHoldsTable(db);
	ensurePolicyTeamRecoverySkippedProjectsTable(db);
	if (tableExists(db, "sync_peers") && !columnExists(db, "sync_peers", "manual_addresses_json")) {
		try {
			db.exec("ALTER TABLE sync_peers ADD COLUMN manual_addresses_json TEXT");
		} catch (error) {
			if (!columnExists(db, "sync_peers", "manual_addresses_json")) throw error;
		}
	}
	if (tableExists(db, "sync_peers") && !columnExists(db, "sync_peers", "last_success_address")) {
		try {
			db.exec("ALTER TABLE sync_peers ADD COLUMN last_success_address TEXT");
		} catch (error) {
			if (!columnExists(db, "sync_peers", "last_success_address")) throw error;
		}
	}
	ensureMemoryOwnershipSchemas(db);
	ensureOptionalRetrievalLedgerSchema(db);
	try {
		ensureRepositoryDiscoveryIndex(db);
	} catch {
		// Derived discovery evidence is optional; stamping retains its full-scan path.
	}
	ensureRecipientPolicyWakeColumn(db);
	// Always run: current-marker databases may predate these no-version-bump
	// columns, so the schema_compat_state gate cannot prove they exist.
	ensureSyncPeerRuntimeVersionColumns(db);
	ensureSyncAttemptFailureCategoryColumn(db);
	ensureSyncAttemptTransportColumn(db);
	ensureRawEventCaptureContextSchema(db);
	ensureSyncPeerSignatureStateSchema(db);
	ensureDeviceIdentityBindingAuditSchema(db);
	ensureLegacyTeamSetupDraftSchema(db);
	ensureMemoryItemsPagingIndex(db);
	ensureSessionsPagingIndex(db);
	ensureSyncOriginSessionIndex(db);
	ensureSyncAttemptsDiagnosticIndexes(db);
	ensureRawEventSessionsPendingIndex(db);
}

export function ensureAdditiveSchemaCompatibility(db: DatabaseType): void {
	// Before any repair, so a store that another process has open is not changed.
	if (needsExclusiveUpgrade(db)) assertOnlyStoreConnection(db);
	const schemaBefore = db.pragma("schema_version", { simple: true });
	// Older runtimes could mark compatibility after reference-table creation failed.
	ensureMemoryReferenceSchema(db);
	ensureAlwaysOnSchemaCompatibility(db);
	const compatAlreadyApplied = schemaCompatAlreadyApplied(db);
	applyAdditiveSchemaCompatibility(db, { compatAlreadyApplied });
	ensureSyncTransferActivitySchema(db);
	ensureRelayServicePinSchema(db);
	ensureProjectBoundaryMigrationSchema(db);
	ensureProjectScopeWithdrawalSchema(db);
	// After the gated block, which creates the binding table on a database from before it existed.
	ensurePeerRemovalCheckState(db);
	ensurePeerProjectFilterRetentionSchema(db);
	ensurePeerProjectFilterManagementSchema(db);
	ensureSyncPeerTransportPolicySchema(db);
	ensurePairingInstanceSchema(db);
	ensureUnpairedPeerPinSchema(db);
	// Current-marker databases also need this index, but legacy columns must
	// exist before its first creation. Later opens only check sqlite_master.
	ensureMemoryAggregateIndex(db);
	ensureMemoryItemsSyncIndexes(db);
	ensureReplicationOpsScopeIndex(db);
	ensureUsageEventsAggregateIndex(db);
	ensureSyncStatusIndexes(db);
	ensureProjectInventoryIndex(db);
	// After every table its triggers watch.
	ensureCoordinatorHistorySchema(db);
	if (!compatAlreadyApplied) {
		promoteLegacySchemaVersion(db);
		markSchemaCompatApplied(db);
	}
	// The repair helpers also run on partial schemas. Numbered steps may bind
	// triggers to baseline tables and must stay pending until the store is ready.
	const complete = REQUIRED_TABLES.every((table) => tableExists(db, table));
	if (complete) applySchemaMigrations(db);
	deleteLeftoverReplicationCursors(db);
	// An open that changed the schema fails on a lost trigger. Any other open goes through, so no
	// memory is out of reach, and the reads that depend on a missing trigger refuse.
	if (complete && db.pragma("schema_version", { simple: true }) !== schemaBefore)
		assertMemoryAuthorTriggers(db);
}

function deleteLeftoverReplicationCursors(db: DatabaseType): void {
	try {
		deleteOrphanReplicationCursorsOnce(db);
	} catch (error) {
		// The transaction rolled back and recorded nothing, so the next open retries.
		// Only the SQLite result code is printed: no path, statement, or row data.
		const code = (error as { code?: unknown } | null)?.code;
		console.warn(
			`[codemem] could not delete sync progress left by removed pairings (${
				typeof code === "string" ? code : "unknown error"
			}); the next start retries`,
		);
	}
}

/** The marker table must exist before the shim can mark itself applied. */
function ensureSchemaCompatMarkerTable(db: DatabaseType): void {
	try {
		db.exec(`
			CREATE TABLE IF NOT EXISTS schema_compat_state (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				applied_schema_version INTEGER NOT NULL,
				applied_at TEXT NOT NULL
			)
		`);
	} catch {
		// Keep compatibility shim fail-open for the marker table.
	}
}

/** Added at schema version 23: the reconciler hold for a migrated Project. All nullable. */
const PROJECT_BOUNDARY_MIGRATION_HOLD_COLUMNS = [
	["hold_cleared_generation", "INTEGER"],
	["hold_cleared_reason", "TEXT"],
	["hold_cleared_at", "TEXT"],
	["admin_intent_json", "TEXT"],
] as const;

/**
 * The table was added at schema version 22 and its hold columns at 23. This runs
 * on every open and only writes when the table or a column is missing, so a
 * database whose first attempt failed, and which was marked as upgraded anyway,
 * still gets them. Later opens only read the schema and take no write lock.
 */
function ensureProjectBoundaryMigrationSchema(db: DatabaseType): void {
	try {
		if (tableExists(db, "project_boundary_migrations")) {
			for (const [name, definition] of PROJECT_BOUNDARY_MIGRATION_HOLD_COLUMNS) {
				addColumnIfMissing(db, "project_boundary_migrations", name, definition);
			}
			return;
		}
		db.exec(`
			CREATE TABLE IF NOT EXISTS project_boundary_migrations (
				boundary_scope_id TEXT PRIMARY KEY NOT NULL,
				source_scope_id TEXT NOT NULL,
				additional_source_scope_ids_json TEXT NOT NULL DEFAULT '[]',
				state TEXT NOT NULL,
				generation INTEGER NOT NULL,
				${PROJECT_BOUNDARY_MIGRATION_HOLD_COLUMNS.map((column) => column.join(" ")).join(",\n\t\t\t\t")},
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)
		`);
	} catch {
		// Keep the compatibility shim fail-open. Readers treat a missing table as no
		// records, and a record whose hold columns are missing as held.
	}
}

/**
 * Added at schema version 24: Projects this device withdrew from locally. Runs on
 * every open and only writes when the table is missing, like the migration table.
 */
function ensureProjectScopeWithdrawalSchema(db: DatabaseType): void {
	try {
		if (tableExists(db, "project_scope_withdrawals")) return;
		db.exec(`
			CREATE TABLE IF NOT EXISTS project_scope_withdrawals (
				scope_id TEXT PRIMARY KEY NOT NULL,
				canonical_project_identity TEXT NOT NULL,
				group_id TEXT NOT NULL,
				withdrawn_at TEXT NOT NULL
			)
		`);
	} catch {
		// Keep the compatibility shim fail-open. Readers treat a missing table as
		// nothing withdrawn.
	}
}

function promoteLegacySchemaVersion(db: DatabaseType): void {
	const recipientPolicyTablesReady = [
		"coordinator_enrollment_reconciliation_issues",
		"policy_teams",
		"policy_team_memberships",
		"policy_team_device_decisions",
		"identity_devices",
		"project_recipients",
		"recipient_managed_project_projections",
		"recipient_policy_authority_states",
		"recipient_policy_reconciliation_steps",
		"recipient_policy_deny_overlays",
	].every((table) => tableExists(db, table));
	const currentVersion = getSchemaVersion(db);
	if (recipientPolicyTablesReady && currentVersion > 0 && currentVersion < SCHEMA_VERSION) {
		db.pragma(`user_version = ${SCHEMA_VERSION}`);
	}
}

/*
 * These two copy rows into tables that the single exchange watches. Declaring such a write writes,
 * and they run often, so they declare one only when a row is missing.
 */
function bridgeEarlierResetState(db: DatabaseType): void {
	if (!tableExists(db, "sync_reset_state") || !tableExists(db, "sync_reset_state_v2")) return;
	try {
		const missing = db
			.prepare(`SELECT EXISTS (SELECT 1 FROM sync_reset_state WHERE id = 1)
				AND NOT EXISTS (SELECT 1 FROM sync_reset_state_v2 WHERE scope_id = 'local-default')`)
			.pluck()
			.get();
		if (!missing) return;
		asExchangeWrite(db, () =>
			db.exec(`
				INSERT OR IGNORE INTO sync_reset_state_v2
					(scope_id, generation, snapshot_id, baseline_cursor, retained_floor_cursor, updated_at)
				SELECT 'local-default', generation, snapshot_id, baseline_cursor, retained_floor_cursor, updated_at
				FROM sync_reset_state
				WHERE id = 1
			`),
		);
	} catch {
		// Best-effort bridge from legacy singleton state.
	}
}

function bridgeEarlierPositions(db: DatabaseType): void {
	if (!tableExists(db, "replication_cursors") || !tableExists(db, "replication_cursors_v2")) return;
	try {
		const missing = db
			.prepare(`SELECT EXISTS (SELECT 1 FROM replication_cursors AS legacy WHERE NOT EXISTS
				(SELECT 1 FROM replication_cursors_v2 AS v2
					WHERE v2.peer_device_id = legacy.peer_device_id AND v2.scope_id = 'local-default'))`)
			.pluck()
			.get();
		if (!missing) return;
		asExchangeWrite(db, () =>
			db.exec(`
				INSERT OR IGNORE INTO replication_cursors_v2
					(peer_device_id, scope_id, last_applied_cursor, last_acked_cursor, updated_at)
				SELECT peer_device_id, 'local-default', last_applied_cursor, last_acked_cursor, updated_at
				FROM replication_cursors
			`),
		);
	} catch {
		// Best-effort bridge from legacy peer-level cursors.
	}
}

function applyAdditiveSchemaCompatibility(
	db: DatabaseType,
	{ compatAlreadyApplied }: { compatAlreadyApplied: boolean },
): void {
	if (!compatAlreadyApplied) {
		// IMPORTANT: any NEW DDL added to this gated block REQUIRES bumping
		// SCHEMA_VERSION. The "already applied" marker keys on SCHEMA_VERSION, so
		// without a bump, legacy DBs already marked at the current version would
		// skip the new DDL forever.
		ensureSchemaCompatMarkerTable(db);
		try {
			db.exec(`
			CREATE TABLE IF NOT EXISTS coordinator_enrollment_reconciliation_issues (
				coordinator_id TEXT NOT NULL,
				group_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				reference_id TEXT NOT NULL,
				code TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'open',
				first_seen_at TEXT NOT NULL,
				last_seen_at TEXT NOT NULL,
				resolved_at TEXT,
				occurrence_count INTEGER NOT NULL DEFAULT 1,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (coordinator_id, group_id, kind, reference_id, code)
			);
			CREATE INDEX IF NOT EXISTS idx_coordinator_enrollment_issues_boundary_status
				ON coordinator_enrollment_reconciliation_issues(coordinator_id, group_id, status);
			CREATE INDEX IF NOT EXISTS idx_coordinator_enrollment_issues_status_recent
				ON coordinator_enrollment_reconciliation_issues(status, last_seen_at, resolved_at);
			CREATE TABLE IF NOT EXISTS recipient_policy_review_resolutions (
				review_item_id TEXT NOT NULL,
				source_fingerprint TEXT NOT NULL,
				decision TEXT NOT NULL,
				decision_input_json TEXT NOT NULL,
				preview_json TEXT NOT NULL,
				decided_by_identity_id TEXT NOT NULL,
				decided_by_device_id TEXT NOT NULL,
				resolved_at TEXT NOT NULL,
				PRIMARY KEY (review_item_id, source_fingerprint)
			);
			CREATE TABLE IF NOT EXISTS policy_teams (
				team_id TEXT PRIMARY KEY NOT NULL,
				display_name TEXT NOT NULL,
				status TEXT NOT NULL,
				device_eligibility_mode TEXT NOT NULL DEFAULT 'person_all_devices',
				provenance TEXT NOT NULL,
				revision TEXT NOT NULL,
				migration_state TEXT NOT NULL,
				source_fingerprint TEXT,
				idempotency_key TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS policy_team_memberships (
				team_id TEXT NOT NULL,
				identity_id TEXT NOT NULL,
				role TEXT NOT NULL,
				status TEXT NOT NULL,
				provenance TEXT NOT NULL,
				revision TEXT NOT NULL,
				migration_state TEXT NOT NULL,
				source_fingerprint TEXT,
				idempotency_key TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (team_id, identity_id)
			);
			CREATE TABLE IF NOT EXISTS identity_devices (
				device_id TEXT PRIMARY KEY NOT NULL,
				identity_id TEXT NOT NULL,
				display_name TEXT NOT NULL,
				status TEXT NOT NULL,
				provenance TEXT NOT NULL,
				revision TEXT NOT NULL,
				migration_state TEXT NOT NULL,
				assignment_version INTEGER NOT NULL DEFAULT 0,
				source_fingerprint TEXT,
				idempotency_key TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS policy_team_device_decisions (
				team_id TEXT NOT NULL REFERENCES policy_teams(team_id) ON DELETE CASCADE,
				device_id TEXT NOT NULL,
				decision TEXT NOT NULL,
				assignment_version INTEGER NOT NULL DEFAULT 0,
				provenance TEXT NOT NULL,
				revision TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (team_id, device_id)
			);
			CREATE INDEX IF NOT EXISTS idx_policy_team_device_decisions_device
				ON policy_team_device_decisions(device_id);
			CREATE TABLE IF NOT EXISTS project_recipients (
				canonical_project_identity TEXT NOT NULL,
				recipient_kind TEXT NOT NULL,
				recipient_id TEXT NOT NULL,
				status TEXT NOT NULL,
				provenance TEXT NOT NULL,
				policy_revision TEXT NOT NULL,
				migration_state TEXT NOT NULL,
				source_fingerprint TEXT,
				idempotency_key TEXT NOT NULL UNIQUE,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (canonical_project_identity, recipient_kind, recipient_id)
			);
			CREATE TABLE IF NOT EXISTS recipient_policy_authority_states (
				canonical_project_identity TEXT PRIMARY KEY NOT NULL,
				authority_state TEXT NOT NULL DEFAULT 'legacy',
				generation INTEGER NOT NULL DEFAULT 0,
				desired_devices_digest TEXT,
				current_devices_digest TEXT,
				stable_parity_evidence_digest TEXT,
				stable_parity_passed_at TEXT,
				fresh_snapshot_fingerprint TEXT,
				fresh_snapshot_observed_at TEXT,
				safe_error_code TEXT,
				state_changed_at TEXT NOT NULL,
				last_error_at TEXT,
				attempt_count INTEGER NOT NULL DEFAULT 0,
				last_attempt_at TEXT,
				wake_epoch INTEGER NOT NULL DEFAULT 0,
				last_completed_at TEXT,
				lease_owner TEXT,
				lease_acquired_at TEXT,
				lease_expires_at TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS recipient_policy_reconciliation_steps (
				canonical_project_identity TEXT NOT NULL,
				generation INTEGER NOT NULL,
				step_key TEXT NOT NULL,
				effect_id TEXT NOT NULL,
				payload_digest TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending',
				attempt_count INTEGER NOT NULL DEFAULT 0,
				started_at TEXT,
				completed_at TEXT,
				last_attempt_at TEXT,
				safe_error_code TEXT,
				error_at TEXT,
				lease_owner TEXT,
				lease_acquired_at TEXT,
				lease_expires_at TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (canonical_project_identity, generation, step_key)
			);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_recipient_policy_reconciliation_steps_effect
				ON recipient_policy_reconciliation_steps(effect_id);
			CREATE INDEX IF NOT EXISTS idx_recipient_policy_reconciliation_steps_status
				ON recipient_policy_reconciliation_steps(canonical_project_identity, status);
			CREATE INDEX IF NOT EXISTS idx_recipient_policy_reconciliation_steps_pending_refresh
				ON recipient_policy_reconciliation_steps(canonical_project_identity, generation, step_key)
				WHERE status IN ('pending', 'running', 'failed')
				AND step_key GLOB 'refresh-after-revocations-v2:*';
			CREATE TABLE IF NOT EXISTS recipient_policy_deny_overlays (
				canonical_project_identity TEXT NOT NULL,
				scope_id TEXT NOT NULL,
				device_id TEXT NOT NULL,
				generation INTEGER NOT NULL,
				reason_code TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (canonical_project_identity, scope_id, device_id)
			);
			CREATE INDEX IF NOT EXISTS idx_recipient_policy_deny_overlays_scope_device
				ON recipient_policy_deny_overlays(scope_id, device_id);
			CREATE INDEX IF NOT EXISTS idx_policy_team_memberships_identity_status
				ON policy_team_memberships(identity_id, status);
			CREATE INDEX IF NOT EXISTS idx_identity_devices_identity_status
				ON identity_devices(identity_id, status);
			CREATE INDEX IF NOT EXISTS idx_project_recipients_project_status
				ON project_recipients(canonical_project_identity, status);
			CREATE INDEX IF NOT EXISTS idx_project_recipients_recipient_status
				ON project_recipients(recipient_kind, recipient_id, status);
			CREATE TABLE IF NOT EXISTS recipient_managed_project_projections (
				canonical_project_identity TEXT NOT NULL,
				display_name TEXT NOT NULL,
				managed_scope_id TEXT NOT NULL,
				coordinator_id TEXT NOT NULL,
				group_id TEXT NOT NULL,
				recipient_identity_id TEXT NOT NULL,
				accepting_device_id TEXT NOT NULL,
				source_operation_id TEXT NOT NULL,
				reviewed_project_set_digest TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				accepted_at TEXT NOT NULL,
				revoked_at TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (source_operation_id, canonical_project_identity)
			);
			CREATE INDEX IF NOT EXISTS idx_recipient_managed_projects_identity_status
				ON recipient_managed_project_projections(recipient_identity_id, status);
			CREATE INDEX IF NOT EXISTS idx_recipient_managed_projects_scope_authority
				ON recipient_managed_project_projections(
					managed_scope_id, coordinator_id, group_id, status
				);
			CREATE TABLE IF NOT EXISTS share_operations (
				operation_id TEXT PRIMARY KEY NOT NULL,
				state TEXT NOT NULL,
				inviter_actor_id TEXT NOT NULL,
				inviter_device_ids_json TEXT NOT NULL,
				person_id TEXT NOT NULL,
				person_kind TEXT NOT NULL,
				pending_person_operation_id TEXT,
				teammate_name TEXT NOT NULL,
				history_policy TEXT NOT NULL,
				reviewed_project_set_digest TEXT NOT NULL,
				coordinator_group_id TEXT NOT NULL,
				coordinator_invite_id TEXT,
				invite_token_digest TEXT NOT NULL,
				invite_expires_at TEXT NOT NULL,
				recipient_actor_id TEXT,
				recipient_display_name TEXT,
				recipient_device_id TEXT,
				recipient_device_display_name TEXT,
				recipient_public_key TEXT,
				recipient_fingerprint TEXT,
				acceptance_consumed_at TEXT,
				trust_state TEXT,
				bootstrap_grant_id TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS share_operation_projects (
				operation_id TEXT NOT NULL,
				canonical_project_identity TEXT NOT NULL,
				display_name TEXT NOT NULL,
				identity_source TEXT NOT NULL,
				existing_memory_count INTEGER NOT NULL,
				ordinal INTEGER NOT NULL,
				PRIMARY KEY (operation_id, canonical_project_identity)
			);
			CREATE TABLE IF NOT EXISTS share_operation_steps (
				operation_id TEXT NOT NULL,
				step_key TEXT NOT NULL,
				effect_id TEXT NOT NULL,
				status TEXT NOT NULL,
				attempt_count INTEGER NOT NULL DEFAULT 0,
				started_at TEXT,
				completed_at TEXT,
				last_attempt_at TEXT,
				safe_error_code TEXT,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (operation_id, step_key)
			);
		`);
		} catch {
			// Keep compatibility shim fail-open for additive share-operation state.
		}
		ensureRecipientPolicyAdditiveColumns(db);
		const shareOperationColumns = [
			["state", "TEXT NOT NULL DEFAULT 'waiting_for_acceptance'"],
			["inviter_actor_id", "TEXT NOT NULL DEFAULT ''"],
			["inviter_device_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
			["person_id", "TEXT NOT NULL DEFAULT ''"],
			["person_kind", "TEXT NOT NULL DEFAULT 'pending'"],
			["pending_person_operation_id", "TEXT"],
			["teammate_name", "TEXT NOT NULL DEFAULT ''"],
			["history_policy", "TEXT NOT NULL DEFAULT 'existing_and_future'"],
			["reviewed_project_set_digest", "TEXT NOT NULL DEFAULT ''"],
			["coordinator_group_id", "TEXT NOT NULL DEFAULT ''"],
			["coordinator_invite_id", "TEXT"],
			["invite_token_digest", "TEXT NOT NULL DEFAULT ''"],
			["invite_expires_at", "TEXT NOT NULL DEFAULT ''"],
			["recipient_actor_id", "TEXT"],
			["recipient_display_name", "TEXT"],
			["recipient_device_id", "TEXT"],
			["recipient_device_display_name", "TEXT"],
			["recipient_public_key", "TEXT"],
			["recipient_fingerprint", "TEXT"],
			["acceptance_consumed_at", "TEXT"],
			["trust_state", "TEXT"],
			["bootstrap_grant_id", "TEXT"],
			["created_at", "TEXT NOT NULL DEFAULT ''"],
			["updated_at", "TEXT NOT NULL DEFAULT ''"],
		] as const;
		for (const [name, definition] of shareOperationColumns) {
			try {
				addColumnIfMissing(db, "share_operations", name, definition);
			} catch {
				// Continue repairing independent additive columns.
			}
		}
		for (const [table, columns] of [
			[
				"share_operation_projects",
				[
					["display_name", "TEXT NOT NULL DEFAULT ''"],
					["identity_source", "TEXT NOT NULL DEFAULT ''"],
					["existing_memory_count", "INTEGER NOT NULL DEFAULT 0"],
					["ordinal", "INTEGER NOT NULL DEFAULT 0"],
				],
			],
			[
				"share_operation_steps",
				[
					["effect_id", "TEXT NOT NULL DEFAULT ''"],
					["status", "TEXT NOT NULL DEFAULT 'pending'"],
					["attempt_count", "INTEGER NOT NULL DEFAULT 0"],
					["started_at", "TEXT"],
					["completed_at", "TEXT"],
					["last_attempt_at", "TEXT"],
					["safe_error_code", "TEXT"],
					["updated_at", "TEXT NOT NULL DEFAULT ''"],
				],
			],
		] as const) {
			for (const [name, definition] of columns) {
				try {
					addColumnIfMissing(db, table, name, definition);
				} catch {
					// Continue repairing independent additive columns.
				}
			}
		}
		try {
			db.exec(`
				CREATE INDEX IF NOT EXISTS idx_share_operations_state_updated
					ON share_operations(state, updated_at);
				CREATE UNIQUE INDEX IF NOT EXISTS idx_share_operations_invite_digest
					ON share_operations(invite_token_digest);
				CREATE UNIQUE INDEX IF NOT EXISTS idx_share_operations_pending_person_operation
					ON share_operations(pending_person_operation_id)
					WHERE pending_person_operation_id IS NOT NULL;
			`);
		} catch {
			// Keep compatibility shim fail-open for additive share-operation indexes.
		}
		try {
			db.exec(`
			CREATE TABLE IF NOT EXISTS sync_reset_state (
				id INTEGER PRIMARY KEY,
				generation INTEGER NOT NULL,
				snapshot_id TEXT NOT NULL,
				baseline_cursor TEXT,
				retained_floor_cursor TEXT,
				updated_at TEXT NOT NULL
			)
		`);
		} catch {
			// Keep compatibility shim fail-open for optional additive tables.
		}

		try {
			db.exec(`
			CREATE TABLE IF NOT EXISTS sync_scope_rejections (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				peer_device_id TEXT,
				op_id TEXT NOT NULL,
				entity_type TEXT NOT NULL,
				entity_id TEXT NOT NULL,
				scope_id TEXT,
				reason TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_sync_scope_rejections_peer_created
				ON sync_scope_rejections(peer_device_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_sync_scope_rejections_scope_created
				ON sync_scope_rejections(scope_id, created_at);
		`);
		} catch {
			// Keep compatibility shim fail-open for optional additive diagnostics.
		}

		try {
			db.exec(`
			CREATE TABLE IF NOT EXISTS sync_reset_state_v2 (
				scope_id TEXT PRIMARY KEY NOT NULL,
				generation INTEGER NOT NULL,
				snapshot_id TEXT NOT NULL,
				baseline_cursor TEXT,
				retained_floor_cursor TEXT,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS sync_retention_state_v2 (
				scope_id TEXT PRIMARY KEY NOT NULL,
				last_run_at TEXT,
				last_duration_ms INTEGER,
				last_deleted_ops INTEGER NOT NULL DEFAULT 0,
				last_estimated_bytes_before INTEGER,
				last_estimated_bytes_after INTEGER,
				retained_floor_cursor TEXT,
				last_error TEXT,
				last_error_at TEXT
			);

			CREATE TABLE IF NOT EXISTS replication_cursors_v2 (
				peer_device_id TEXT NOT NULL,
				scope_id TEXT NOT NULL,
				last_applied_cursor TEXT,
				last_acked_cursor TEXT,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (peer_device_id, scope_id)
			);
			CREATE INDEX IF NOT EXISTS idx_replication_cursors_v2_scope
				ON replication_cursors_v2(scope_id);
		`);
		} catch {
			// Keep compatibility shim fail-open for optional additive tables.
		}

		bridgeEarlierResetState(db);

		if (tableExists(db, "sync_retention_state") && tableExists(db, "sync_retention_state_v2")) {
			try {
				db.exec(`
				INSERT OR IGNORE INTO sync_retention_state_v2
					(
						scope_id,
						last_run_at,
						last_duration_ms,
						last_deleted_ops,
						last_estimated_bytes_before,
						last_estimated_bytes_after,
						retained_floor_cursor,
						last_error,
						last_error_at
					)
				SELECT
					'local-default',
					last_run_at,
					last_duration_ms,
					last_deleted_ops,
					last_estimated_bytes_before,
					last_estimated_bytes_after,
					retained_floor_cursor,
					last_error,
					last_error_at
				FROM sync_retention_state
				WHERE id = 1
			`);
			} catch {
				// Best-effort bridge from legacy singleton state.
			}
		}

		bridgeEarlierPositions(db);

		// Add phase column to sync_daemon_state for rebootstrap safety gate.
		if (tableExists(db, "sync_daemon_state") && !columnExists(db, "sync_daemon_state", "phase")) {
			try {
				db.exec("ALTER TABLE sync_daemon_state ADD COLUMN phase TEXT");
			} catch {
				// Race-safe: another process may have added it first.
			}
		}

		if (tableExists(db, "memory_items")) {
			// idx_memory_items_created_id is created unconditionally by
			// ensureMemoryItemsPagingIndex so already-current databases also get it.
			try {
				db.exec(
					"CREATE INDEX IF NOT EXISTS idx_memory_items_origin_device_active ON memory_items(origin_device_id, active)",
				);
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}

			if (!columnExists(db, "memory_items", "dedup_key")) {
				try {
					db.exec("ALTER TABLE memory_items ADD COLUMN dedup_key TEXT");
				} catch (err) {
					const message = err instanceof Error ? err.message.toLowerCase() : "";
					const duplicateColumn = message.includes("duplicate column name");
					if (!(duplicateColumn && columnExists(db, "memory_items", "dedup_key"))) {
						throw err;
					}
				}
			}

			try {
				db.exec(
					"CREATE INDEX IF NOT EXISTS idx_memory_items_dedup_key_active_created ON memory_items(dedup_key, active, created_at)",
				);
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}

			try {
				db.exec(
					"CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_items_same_session_dedup_unique ON memory_items(session_id, kind, visibility, workspace_id, dedup_key) WHERE active = 1 AND dedup_key IS NOT NULL",
				);
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}

			addColumnIfMissing(db, "memory_items", "scope_id", "TEXT");
			try {
				db.exec(
					"CREATE INDEX IF NOT EXISTS idx_memory_items_scope_visibility_created ON memory_items(scope_id, visibility, created_at)",
				);
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}
			try {
				db.exec(
					"CREATE INDEX IF NOT EXISTS idx_memory_items_scope_backfill_pending ON memory_items(id) WHERE scope_id IS NULL OR scope_id = ''",
				);
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}

			// Denormalized project column: created here so the Projects read model can
			// read directly from memory_items without joining through sessions (which
			// carry device-local cwd and don't replicate). The actual NULL backfill
			// runs unconditionally via backfillMemoryItemProject() on every open below.
			addColumnIfMissing(db, "memory_items", "project", "TEXT");
			try {
				db.exec("CREATE INDEX IF NOT EXISTS idx_memory_items_project ON memory_items(project)");
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}

			// Drop legacy memory_items indexes that no longer back any query, only
			// adding write amplification on databases created by older schemas. The
			// current schema never creates these. `visibility`/`workspace_kind` are
			// low-cardinality and only ever appear as secondary predicates already
			// covered by composite indexes (e.g. idx_memory_items_scope_visibility_created,
			// idx_memory_items_same_session_dedup_unique); `user_prompt_id` is unused
			// as a filter (and is all-NULL in practice).
			try {
				db.exec(
					`DROP INDEX IF EXISTS idx_memory_items_visibility;
				 DROP INDEX IF EXISTS idx_memory_items_workspace_kind;
				 DROP INDEX IF EXISTS idx_memory_items_user_prompt_id;`,
				);
			} catch {
				// Best-effort cleanup of legacy indexes.
			}
		}

		if (tableExists(db, "replication_ops")) {
			addColumnIfMissing(db, "replication_ops", "scope_id", "TEXT");
			try {
				db.exec(REPLICATION_OPS_SCOPE_INDEX_SQL);
			} catch {
				// Keep additive compatibility best-effort for index creation.
			}
		}

		try {
			db.exec(`
			CREATE TABLE IF NOT EXISTS replication_scopes (
				scope_id TEXT PRIMARY KEY NOT NULL,
				label TEXT NOT NULL,
				kind TEXT NOT NULL DEFAULT 'user',
				authority_type TEXT NOT NULL DEFAULT 'local',
				coordinator_id TEXT,
				group_id TEXT,
				manifest_issuer_device_id TEXT,
				membership_epoch INTEGER NOT NULL DEFAULT 0,
				manifest_hash TEXT,
				status TEXT NOT NULL DEFAULT 'active',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_replication_scopes_status
				ON replication_scopes(status);
			CREATE INDEX IF NOT EXISTS idx_replication_scopes_authority_group
				ON replication_scopes(coordinator_id, group_id);

			CREATE TABLE IF NOT EXISTS project_scope_mappings (
				id INTEGER PRIMARY KEY,
				workspace_identity TEXT,
				project_pattern TEXT NOT NULL,
				scope_id TEXT NOT NULL,
				priority INTEGER NOT NULL DEFAULT 0,
				source TEXT NOT NULL DEFAULT 'user',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_project_scope_mappings_workspace_priority
				ON project_scope_mappings(workspace_identity, priority);
			CREATE INDEX IF NOT EXISTS idx_project_scope_mappings_pattern_priority
				ON project_scope_mappings(project_pattern, priority);
			CREATE INDEX IF NOT EXISTS idx_project_scope_mappings_scope
				ON project_scope_mappings(scope_id);

			CREATE TABLE IF NOT EXISTS scope_memberships (
				scope_id TEXT NOT NULL,
				device_id TEXT NOT NULL,
				role TEXT NOT NULL DEFAULT 'member',
				status TEXT NOT NULL DEFAULT 'active',
				membership_epoch INTEGER NOT NULL DEFAULT 0,
				coordinator_id TEXT,
				group_id TEXT,
				manifest_issuer_device_id TEXT,
				manifest_hash TEXT,
				signed_manifest_json TEXT,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (scope_id, device_id)
			);
			CREATE INDEX IF NOT EXISTS idx_scope_memberships_device_status
				ON scope_memberships(device_id, status);
			CREATE INDEX IF NOT EXISTS idx_scope_memberships_scope_status
				ON scope_memberships(scope_id, status);
			CREATE INDEX IF NOT EXISTS idx_scope_memberships_authority_group
				ON scope_memberships(coordinator_id, group_id);

			CREATE TABLE IF NOT EXISTS scope_membership_cache_state (
				coordinator_id TEXT NOT NULL,
				group_id TEXT NOT NULL,
				last_refresh_at TEXT NOT NULL,
				last_success_at TEXT,
				last_error TEXT,
				updated_at TEXT NOT NULL,
				refresh_revision INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (coordinator_id, group_id)
			);
		`);
		} catch {
			// Keep compatibility shim fail-open for optional additive scope metadata.
		}

		// Multi-team coordinator groups (v1) — additive columns + preferences table.
		// Existing databases acquire these so peer enrollment can record the group
		// it came from, and so per-group scope templates can be stored locally.
		if (tableExists(db, "sync_peers")) {
			for (const name of [
				"discovered_via_coordinator_id",
				"discovered_via_group_id",
				"trust_provenance",
				"pending_bootstrap_grant_id",
			]) {
				if (columnExists(db, "sync_peers", name)) continue;
				try {
					db.exec(`ALTER TABLE sync_peers ADD COLUMN ${name} TEXT`);
				} catch (err) {
					const message = err instanceof Error ? err.message.toLowerCase() : "";
					if (message.includes("duplicate column name") && columnExists(db, "sync_peers", name)) {
						continue;
					}
					throw err;
				}
			}
		}
		if (tableExists(db, "sync_attempts")) {
			for (const name of [
				"local_sync_capability",
				"peer_sync_capability",
				"negotiated_sync_capability",
			]) {
				if (columnExists(db, "sync_attempts", name)) continue;
				try {
					db.exec(`ALTER TABLE sync_attempts ADD COLUMN ${name} TEXT`);
				} catch (err) {
					const message = err instanceof Error ? err.message.toLowerCase() : "";
					if (
						message.includes("duplicate column name") &&
						columnExists(db, "sync_attempts", name)
					) {
						continue;
					}
					throw err;
				}
			}
		}
		try {
			db.exec(`
			CREATE TABLE IF NOT EXISTS coordinator_group_preferences (
				coordinator_id TEXT NOT NULL,
				group_id TEXT NOT NULL,
				projects_include_json TEXT,
				projects_exclude_json TEXT,
				auto_seed_scope INTEGER NOT NULL DEFAULT 1,
				default_space_scope_id TEXT,
				auto_grant_default_space_on_join INTEGER NOT NULL DEFAULT 0,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (coordinator_id, group_id)
			)
		`);
		} catch {
			// Keep compatibility shim fail-open for optional additive tables.
		}
		for (const { name, ddl } of [
			{ name: "default_space_scope_id", ddl: "TEXT" },
			{ name: "auto_grant_default_space_on_join", ddl: "INTEGER NOT NULL DEFAULT 0" },
		]) {
			if (columnExists(db, "coordinator_group_preferences", name)) continue;
			try {
				db.exec(`ALTER TABLE coordinator_group_preferences ADD COLUMN ${name} ${ddl}`);
			} catch (err) {
				const message = err instanceof Error ? err.message.toLowerCase() : "";
				if (message.includes("duplicate column name")) continue;
				throw err;
			}
		}

		if (tableExists(db, "raw_event_flush_batches")) {
			const additiveColumns: Array<{ name: string; ddl: string }> = [
				{ name: "error_message", ddl: "TEXT" },
				{ name: "error_type", ddl: "TEXT" },
				{ name: "observer_provider", ddl: "TEXT" },
				{ name: "observer_model", ddl: "TEXT" },
				{ name: "observer_runtime", ddl: "TEXT" },
				{ name: "observer_auth_source", ddl: "TEXT" },
				{ name: "observer_auth_type", ddl: "TEXT" },
				{ name: "observer_error_code", ddl: "TEXT" },
				{ name: "observer_error_message", ddl: "TEXT" },
				{ name: "attempt_count", ddl: "INTEGER NOT NULL DEFAULT 0" },
			];

			for (const { name, ddl } of additiveColumns) {
				if (columnExists(db, "raw_event_flush_batches", name)) continue;
				try {
					db.exec(`ALTER TABLE raw_event_flush_batches ADD COLUMN ${name} ${ddl}`);
				} catch (err) {
					const message = err instanceof Error ? err.message.toLowerCase() : "";
					const duplicateColumn = message.includes("duplicate column name");
					if (duplicateColumn && columnExists(db, "raw_event_flush_batches", name)) {
						// Another process may have raced and added the column first.
						continue;
					}
					throw err;
				}
			}
		}
	}
	// Run after the gated legacy-column repair so one open can both add
	// observer_provider and install its partial diagnostic indexes. This remains
	// outside the marker gate for current-marker databases missing only indexes.
	ensureFlushBatchDiagnosticIndexes(db);
	// Intentionally fail the whole connect path: no runtime surface may open a
	// partially upgraded authorization schema and discover the drift via raw SELECTs.
	assertRecipientPolicyDeviceEligibilityCompatibility(db);
	// Reinstall outside the compatibility marker so a missing or stale security
	// trigger self-heals before any authorization reader can use the connection.
	ensureIdentityDeviceAssignmentVersionTriggers(db);
	try {
		repairShareOperationEffectIdIndex(db);
	} catch {
		// Keep compatibility shim fail-open for interrupted or partial legacy schemas.
	}

	// Always runs (not gated): an earlier version's Feed moves rely on this backfill +
	// reader-fallback to propagate sessions.project edits to legacy NULL rows.
	backfillMemoryItemProject(db);
}

/** Safely parse a JSON string, returning {} on failure. */
export function fromJson(text: string | null | undefined): Record<string, unknown> {
	if (!text) return {};
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return {};
		}
		return parsed as Record<string, unknown>;
	} catch {
		console.warn(`[codemem] fromJson: invalid JSON (${text.slice(0, 80)}...)`);
		return {};
	}
}

/**
 * Parse a JSON string strictly — throws on invalid input.
 *
 * Use in mutation paths (replication apply, import) where silently
 * returning {} would mask data corruption. Read paths should use
 * fromJson() which is forgiving.
 */
export function fromJsonStrict(text: string | null | undefined): Record<string, unknown> {
	if (!text) return {};
	const parsed = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(
			`fromJsonStrict: expected object, got ${Array.isArray(parsed) ? "array" : typeof parsed}`,
		);
	}
	return parsed as Record<string, unknown>;
}

/** Serialize a value to JSON, defaulting null/undefined to "{}". */
export function toJson(data: unknown): string {
	if (data == null) return "{}";
	return JSON.stringify(data);
}

/**
 * Serialize a value to JSON, preserving null as SQL NULL.
 *
 * Use this for columns that store JSON arrays (facts, concepts, files_read,
 * files_modified) where NULL means "no data" and "{}" would be corruption.
 * Also normalizes empty objects ({}) to null — Python's from_json returns {}
 * for empty DB values, so imported exports carry {} instead of null.
 * Use `toJson` for metadata_json where "{}" is the correct empty default.
 */
export function toJsonNullable(data: unknown): string | null {
	if (data == null) return null;
	// Normalize empty objects to null — these are never valid array column values
	if (
		typeof data === "object" &&
		!Array.isArray(data) &&
		Object.keys(data as object).length === 0
	) {
		return null;
	}
	return JSON.stringify(data);
}
