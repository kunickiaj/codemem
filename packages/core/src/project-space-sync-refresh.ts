/**
 * The Project record refresh a sync pass runs first (ADR 0009): apply the removal notices already
 * read, refresh the records, and apply what the refresh brought.
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	type ProjectSpaceRefreshResult,
	projectSpaceCacheConfirmedAt,
	refreshConfiguredProjectSpaceCache,
} from "./project-space-cache.js";
import { applyProjectSpaceRefiles, hasRefileNotices } from "./project-space-refile.js";
import {
	applyProjectSpaceRemovals,
	projectSpaceReadIsDue,
	takeProjectSpaceRefreshRequest,
} from "./project-space-send.js";
import { authorityId, refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";

interface ReadOptions {
	keysDir?: string | null;
	dbPath?: string;
	/** Stops the reads. */
	signal?: AbortSignal;
}

/** For each store, when the reads of its records that this process has started are all over. */
const reads = new Map<unknown, Promise<unknown>>();
/** Each connection to a store in memory has a store of its own. */
const storeOf = (db: Database) => (db.memory ? db : db.name);

/** Waits for the reads that run now, and no longer than until `signal` aborts. */
async function readsEnded(db: Database, signal?: AbortSignal): Promise<void> {
	const running = reads.get(storeOf(db));
	if (!running || signal?.aborted) return;
	const over = new AbortController();
	const stopped = new Promise<void>((resolve) => {
		signal?.addEventListener("abort", () => resolve(), { signal: over.signal });
	});
	await Promise.race([running, stopped]);
	// The daemon's signal lives as long as the process, so it must not keep the listener.
	over.abort();
}

/**
 * Reads every group's records after the reads before it, so that no two run at once. Null when it
 * was stopped before it began.
 */
async function readRecords(db: Database, config: CoordinatorSyncConfig, options: ReadOptions) {
	const store = storeOf(db);
	const read = readsEnded(db, options.signal).then(() => {
		// Stopped while it waited, so the read before it can still run.
		if (options.signal?.aborted) return null;
		return refreshConfiguredProjectSpaceCache(db, config, options);
	});
	// A read that was stopped while it waited leaves the one before it running.
	const ended = Promise.allSettled([reads.get(store), read]).then(() => {
		if (reads.get(store) === ended) reads.delete(store);
	});
	reads.set(store, ended);
	return read;
}

/**
 * Refreshes the records and applies any removal and refile notices. A sync pass calls this first,
 * so what it sends in a coordinator Space was confirmed during the pass. Removal notices also apply
 * before the refresh, while the last one's records are confirmed, so an unreachable coordinator
 * delays none. Refile notices need the coordinator's answer about this device's Spaces.
 */
export async function refreshProjectSpacesForSync(
	db: Database,
	options: ReadOptions & { config?: CoordinatorSyncConfig } = {},
): Promise<void> {
	const config = options.config ?? readCoordinatorSyncConfig();
	if (!coordinatorEnabled(config)) return;
	const read = { keysDir: options.keysDir, dbPath: options.dbPath, signal: options.signal };
	applyProjectSpaceRemovals(db, config);
	const groups = await readRecords(db, config, read);
	applyProjectSpaceRemovals(db, config);
	await refileOwnMemories(db, config, {
		read,
		recordsUnchanged: recordsUnchanged(db, config, groups),
	});
}

/**
 * Refiles this device's own memories by memberships read after the records. Nothing moves when a
 * group's memberships couldn't be read, or when another process stored other records meanwhile. The
 * notices then wait for the next pass.
 */
async function refileOwnMemories(
	db: Database,
	config: CoordinatorSyncConfig,
	{ read, recordsUnchanged }: { read: ReadOptions; recordsUnchanged: (() => boolean) | null },
): Promise<void> {
	if (!recordsUnchanged || !hasRefileNotices(db, config)) return;
	const memberships = await refreshConfiguredScopeMembershipCache(db, config, read).catch(
		() => null,
	);
	if (memberships?.status !== "refreshed") return;
	db.transaction(() => {
		if (recordsUnchanged()) applyProjectSpaceRefiles(db, config);
	}).immediate();
}

/**
 * Null when a group's records couldn't be read. Otherwise a check, to be called where the records
 * are used, of whether they are still the ones read here. A slower read that another process
 * started earlier can store older records over them.
 */
function recordsUnchanged(
	db: Database,
	config: CoordinatorSyncConfig,
	groups: ReadonlyMap<string, ProjectSpaceRefreshResult> | null,
): (() => boolean) | null {
	if (!groups) return null;
	const coordinatorId = authorityId(config.syncCoordinatorUrl);
	const reads: Array<{ groupId: string; readAt: string }> = [];
	for (const [groupId, result] of groups) {
		if (result.status !== "refreshed") return null;
		reads.push({ groupId, readAt: result.readAt });
	}
	return () =>
		reads.every(
			({ groupId, readAt }) =>
				projectSpaceCacheConfirmedAt(db, { coordinatorId, groupId }) === readAt,
		);
}

/**
 * Refreshes the records when an arrival was held since the last such refresh, so the sender's
 * retry is decided by records confirmed after the refusal. A failed refresh is recorded in the
 * cache state and leaves the arrival held. The sender waits for this, so this device's own memories
 * wait for its next pass, which also reads the memberships.
 */
export async function refreshRequestedProjectSpaces(
	db: Database,
	options: ReadOptions = {},
): Promise<void> {
	if (!takeProjectSpaceRefreshRequest(db)) return;
	applyProjectSpaceRemovals(db);
	await rereadProjectSpaces(db, options);
}

/**
 * Reads the records again in the middle of a pass and drops other authors' copies that a change
 * moved away. This device's own memories wait for the next pass, because a snapshot being applied
 * could replace the rows of a Space one had just moved into. Returns what `recordsUnchanged` does.
 */
export async function rereadProjectSpaces(
	db: Database,
	options: ReadOptions = {},
): Promise<(() => boolean) | null> {
	const config = readCoordinatorSyncConfig();
	const groups = await readRecords(db, config, options);
	applyProjectSpaceRemovals(db, config);
	return recordsUnchanged(db, config, groups);
}

/**
 * Reads the records again once an interval went by since the last read. A pass and a daemon tick
 * can both outlast the time that one read counts for. A failed read is in the cache state, so what
 * waits goes on waiting. It throws only when the store can't take that down.
 */
export async function rereadDueProjectSpaces(
	db: Database,
	options: ReadOptions = {},
): Promise<void> {
	await readsEnded(db, options.signal);
	if (options.signal?.aborted) return;
	if (projectSpaceReadIsDue(db, readCoordinatorSyncConfig()))
		await rereadProjectSpaces(db, options);
}
