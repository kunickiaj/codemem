import { randomBytes } from "node:crypto";
import { markCoordinatorManaged } from "./coordinator-free-attestation.js";
import { ensureCoordinatorHistorySchema } from "./coordinator-history.js";
import { PROJECT_MOVES_PATH } from "./coordinator-project-moves.js";
import { BetterSqliteCoordinatorStore, DEFAULT_COORDINATOR_DB_PATH } from "./coordinator-store.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	type LegacySourceHistoryRequest,
	parseRequestBoundLegacySourceHistory,
	type RequestBoundLegacySourceHistory,
} from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	pinnedLegacySourceTransports,
	stagedLegacySourceIds,
	stageLegacySourceHistoryRefresh,
} from "./legacy-source-history-store.js";
import { sendProjectInventory } from "./project-inventory-client.js";
import { adoptProjectMoves, parseProjectMoves } from "./project-move-device.js";
import { columnExists, schemaObjectExists } from "./schema-lookups.js";
import {
	listCachedScopesForDevice,
	loadCachedScope,
	type ScopeMembershipCacheAuthority,
} from "./scope-membership-cache-read.js";
import {
	readScopeAuthorizationRemovalGeneration,
	reconcileScopeAuthorizationEvidence,
} from "./scope-membership-evidence.js";
import {
	normalizeScopeCatalog,
	normalizeScopeSnapshot,
	type ScopeMembershipCatalog,
	type ScopeMembershipSnapshot,
} from "./scope-membership-snapshot.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { buildBaseUrl, normalizedCoordinatorId, requestJson } from "./sync-http-client.js";
import { ensureDeviceIdentity } from "./sync-identity.js";

export {
	type CachedDeviceScopeMemberships,
	type CachedScopeAuthorization,
	type CachedScopeMembership,
	DEFAULT_SCOPE_MEMBERSHIP_CACHE_MAX_AGE_MS,
	type EffectiveCachedScopeAuthorization,
	getCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
	getPeerCachedScopeAuthorization,
	listCachedScopesForDevice,
	type PinnedKeyBinding,
	pinnedKeyBinding,
	type ScopeMembershipAuthorizationState,
	type ScopeMembershipCacheAuthority,
	type ScopeMembershipCacheFreshness,
	type ScopeMembershipCacheState,
	scopeAuthorityAllowsPeers,
} from "./scope-membership-cache-read.js";

import {
	isHttpsCoordinator,
	isTransitionedGroup,
	recordRequestBoundRefresh,
	TRANSITIONED_COORDINATOR_NEEDS_HTTPS,
	transitionedWindowOpen,
} from "./transitioned-transfer-window.js";

/**
 * The nonce a fetcher signs into its coordinator request. A current coordinator
 * echoes it as `request_nonce`, so a response can be matched to this request.
 */
export interface ScopeMembershipRequest {
	nonce: string;
}

export interface ScopeMembershipCacheFetchers {
	listScopes(groupId: string, request: ScopeMembershipRequest): Promise<ScopeMembershipCatalog>;
	listProjectMoves?(groupId: string): Promise<unknown>;
	readSourceHistory?(request: Readonly<LegacySourceHistoryRequest>): Promise<unknown>;
	getScopeSnapshot(
		groupId: string,
		scopeId: string,
		request: ScopeMembershipRequest,
	): Promise<ScopeMembershipSnapshot>;
}

export interface RefreshScopeMembershipCacheOptions {
	groupIds: string[];
	syncBoundaryMigrationEnabled?: boolean;
	/** Only these declared legacy sources are held and read for this refresh. */
	legacySourcesByGroup?: ReadonlyMap<string, ReadonlySet<string>>;
	coordinatorId?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	/** @deprecated The refresh database is taken from refreshScopeMembershipCache(db, opts). */
	db?: Database;
	keysDir?: string | null;
	dbPath?: string;
	/** Separate local coordinator storage; dbPath remains the memory/signing database. */
	coordinatorDbPath?: string;
	now?: Date;
	signal?: AbortSignal;
	fetchers?: ScopeMembershipCacheFetchers;
}

export interface RefreshScopeMembershipCacheGroupResult {
	groupId: string;
	status: "refreshed" | "stale";
	scopeCount: number;
	membershipCount: number;
	error: string | null;
}

export interface RefreshScopeMembershipCacheResult {
	status: "refreshed" | "partial" | "stale" | "skipped";
	coordinatorId: string | null;
	groups: RefreshScopeMembershipCacheGroupResult[];
}

function clean(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

function nowIso(now?: Date): string {
	return (now ?? new Date()).toISOString();
}

function groupIds(input: string[]): string[] {
	return [...new Set(input.map((item) => item.trim()).filter(Boolean))].toSorted();
}

function authorityId(remoteUrl: string | null | undefined): string {
	const remote = clean(remoteUrl);
	if (!remote) return "local";
	try {
		return buildBaseUrl(remote);
	} catch {
		return remote;
	}
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error ?? "unknown");
}

export function ensureScopeMembershipCacheStateTable(db: Database): void {
	if (
		columnExists(db, "scope_membership_cache_state", "refresh_revision") &&
		schemaObjectExists(db, "trigger", "coordinator_history_membership_cache_insert") &&
		!schemaObjectExists(db, "trigger", "invalidate_scope_refresh_generation")
	)
		return;
	// Another process may be upgrading the same table.
	db.transaction(() => {
		db.exec(`
		CREATE TABLE IF NOT EXISTS scope_membership_cache_state (
			coordinator_id TEXT NOT NULL,
			group_id TEXT NOT NULL,
			last_refresh_at TEXT NOT NULL,
			last_success_at TEXT,
			last_error TEXT,
			updated_at TEXT NOT NULL,
			refresh_revision INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (coordinator_id, group_id)
		)
	`);
		if (!columnExists(db, "scope_membership_cache_state", "refresh_revision"))
			db.exec(
				"ALTER TABLE scope_membership_cache_state ADD COLUMN refresh_revision INTEGER NOT NULL DEFAULT 0",
			);
		// A table created here also needs its coordinator history trigger.
		ensureCoordinatorHistorySchema(db);
		db.exec("DROP TRIGGER IF EXISTS invalidate_scope_refresh_generation");
	}).immediate();
}

/** Local write ordering only; neither a membership epoch nor a permission lease. */
function readRefreshRevision(db: Database, authority: ScopeMembershipCacheAuthority): number {
	const row = db
		.prepare(`SELECT refresh_revision FROM scope_membership_cache_state
		WHERE coordinator_id = ? AND group_id = ?`)
		.get(authority.coordinatorId, authority.groupId) as { refresh_revision: number } | undefined;
	const revision = row ? row.refresh_revision : 0;
	if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER)
		throw new Error("Scope membership cache revision unavailable.");
	return revision;
}

function reserveRefreshRevision(
	db: Database,
	{ coordinatorId, groupId }: ScopeMembershipCacheAuthority,
	timestamp: string,
): void {
	const result = db
		.prepare(`INSERT INTO scope_membership_cache_state(
		coordinator_id, group_id, last_refresh_at, updated_at, refresh_revision
	) VALUES (?, ?, ?, ?, 1)
	ON CONFLICT(coordinator_id, group_id) DO UPDATE SET
		refresh_revision = scope_membership_cache_state.refresh_revision + 1
	WHERE typeof(scope_membership_cache_state.refresh_revision) = 'integer'
		AND scope_membership_cache_state.refresh_revision BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER - 2}`)
		.run(coordinatorId, groupId, timestamp, timestamp);
	if (result.changes !== 1) throw new Error("Scope membership cache revision unavailable.");
}

function coordinatorUrl(opts: RefreshScopeMembershipCacheOptions): string {
	const remote = clean(opts.remoteUrl);
	if (!remote) throw new Error("Coordinator URL required.");
	return buildBaseUrl(remote);
}

function signedCoordinatorGet(
	db: Database,
	url: string,
	request: ScopeMembershipRequest,
	keysDir?: string | null,
	dbPath?: string,
	options?: { allowUnavailable?: boolean; signal?: AbortSignal },
): Promise<Record<string, unknown> | null> {
	const [deviceId] = ensureDeviceIdentity(db, { keysDir: keysDir ?? undefined });
	const bodyBytes = Buffer.alloc(0);
	const headers = buildAuthHeaders({
		deviceId,
		method: "GET",
		url,
		bodyBytes,
		keysDir: keysDir ?? undefined,
		dbPath,
		nonce: request.nonce,
	});
	return requestJson("GET", url, {
		headers: { ...headers, "Cache-Control": "no-cache" },
		redirect: "error",
		signal: options?.signal,
	}).then(([status, payload]) => {
		if (options?.allowUnavailable && [404, 405, 501, 503].includes(status)) return null;
		if (status < 200 || status >= 300) {
			throw new Error(`Coordinator membership snapshot failed (${status})`);
		}
		return payload;
	});
}

export function fetchCoordinatorProjectMoveLog(
	db: Database,
	baseUrl: string,
	groupId: string,
	options: {
		keysDir?: string | null;
		dbPath?: string;
		allowUnavailable?: boolean;
		signal?: AbortSignal;
	},
) {
	return signedCoordinatorGet(
		db,
		`${baseUrl}${PROJECT_MOVES_PATH}?group_id=${encodeURIComponent(groupId)}`,
		newRequest(),
		options.keysDir,
		options.dbPath,
		{ allowUnavailable: options.allowUnavailable === true, signal: options.signal },
	);
}

export interface FetchedLegacySourceHistory {
	request: LegacySourceHistoryRequest;
	history: RequestBoundLegacySourceHistory;
}

type LegacySourceHistoryTarget = Pick<LegacySourceHistoryRequest, "groupId" | "sourceScopeId">;

function sourceHistoryUrl(baseUrl: string, { groupId, sourceScopeId }: LegacySourceHistoryTarget) {
	const base = buildBaseUrl(baseUrl);
	if (!isHttpsCoordinator(base)) throw new Error("source_history_requires_https");
	const url = new URL(base);
	if (url.username || url.password || url.search || url.hash)
		throw new Error("source_history_invalid_coordinator_url");
	url.pathname = `${url.pathname.replace(/\/$/u, "")}${PROJECT_MOVES_PATH}`;
	url.search = new URLSearchParams({
		group_id: groupId,
		source_scope_id: sourceScopeId,
	}).toString();
	return url.href;
}

/** Explicit read for one source. Callers decide when to install it in the scoped refresh. */
export async function fetchCoordinatorSourceHistory(
	db: Database,
	baseUrl: string,
	{ groupId, sourceScopeId }: LegacySourceHistoryTarget,
	options: Pick<RefreshScopeMembershipCacheOptions, "keysDir" | "dbPath" | "signal"> = {},
): Promise<FetchedLegacySourceHistory | null> {
	const request = { groupId, sourceScopeId, ...newRequest() };
	const payload = await signedCoordinatorSourceHistoryGet(db, baseUrl, request, options);
	if (payload === null) return null;
	return { request, history: parseRequestBoundLegacySourceHistory(payload, request) };
}

function signedCoordinatorSourceHistoryGet(
	db: Database,
	baseUrl: string,
	request: LegacySourceHistoryRequest,
	options: Pick<RefreshScopeMembershipCacheOptions, "keysDir" | "dbPath" | "signal">,
) {
	options.signal?.throwIfAborted();
	return signedCoordinatorGet(
		db,
		sourceHistoryUrl(baseUrl, request),
		request,
		options.keysDir,
		options.dbPath,
		{ allowUnavailable: true, signal: options.signal },
	);
}

function authenticatedFetchers(
	db: Database,
	opts: RefreshScopeMembershipCacheOptions,
): ScopeMembershipCacheFetchers {
	const baseUrl = coordinatorUrl(opts);
	const get = (url: string, request: ScopeMembershipRequest) =>
		signedCoordinatorGet(db, url, request, opts.keysDir, opts.dbPath, { signal: opts.signal });
	return {
		listProjectMoves: (groupId) =>
			fetchCoordinatorProjectMoveLog(db, baseUrl, groupId, { ...opts, allowUnavailable: true }),
		readSourceHistory: (request) => signedCoordinatorSourceHistoryGet(db, baseUrl, request, opts),
		listScopes: async (groupId, request) =>
			(await get(
				`${baseUrl}/v1/scopes?group_id=${encodeURIComponent(groupId)}`,
				request,
			)) as unknown as ScopeMembershipCatalog,
		getScopeSnapshot: async (groupId, scopeId, request) =>
			(await get(
				`${baseUrl}/v1/scopes/${encodeURIComponent(scopeId)}/members?group_id=${encodeURIComponent(groupId)}`,
				request,
			)) as unknown as ScopeMembershipSnapshot,
	};
}

function defaultFetchers(
	db: Database,
	opts: RefreshScopeMembershipCacheOptions,
): ScopeMembershipCacheFetchers {
	if (clean(opts.remoteUrl)) return authenticatedFetchers(db, opts);
	// A coordinator file read in this process has no transport, so its answers are this request's.
	return {
		listProjectMoves: (groupId) =>
			withLocalCoordinator(opts, async (store) => {
				const moves = await store.listProjectMoves(groupId);
				return moves ? { moves } : null;
			}),
		listScopes: (groupId, request) =>
			withLocalCoordinator(opts, async (store) => ({
				version: 1,
				items: await store.listScopes({ groupId }),
				request_nonce: request.nonce,
			})),
		getScopeSnapshot: (groupId, scopeId, request) =>
			withLocalCoordinator(opts, async (store) => {
				const decision = await store.getScopeAuthorization({ groupId, scopeId });
				if (decision.kind !== "authorized") throw new Error(decision.error);
				return {
					authorization_version: decision.authorizationVersion,
					request_nonce: request.nonce,
					scope: decision.scope,
					items: decision.members.map(({ membership, enrollment, keyId }) => ({
						membership,
						enrollment,
						key_id: keyId,
					})),
				};
			}),
	};
}

async function withLocalCoordinator<T>(
	opts: RefreshScopeMembershipCacheOptions,
	read: (store: BetterSqliteCoordinatorStore) => Promise<T>,
): Promise<T> {
	const store = new BetterSqliteCoordinatorStore(
		opts.coordinatorDbPath ?? DEFAULT_COORDINATOR_DB_PATH,
	);
	try {
		return await read(store);
	} finally {
		await store.close();
	}
}

function upsertScope(db: Database, scope: CoordinatorScope): void {
	db.prepare(
		`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, coordinator_id, group_id,
			manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(scope_id) DO UPDATE SET
			label = excluded.label,
			kind = excluded.kind,
			authority_type = excluded.authority_type,
			coordinator_id = excluded.coordinator_id,
			group_id = excluded.group_id,
			manifest_issuer_device_id = excluded.manifest_issuer_device_id,
			membership_epoch = excluded.membership_epoch,
			manifest_hash = excluded.manifest_hash,
			status = excluded.status,
			updated_at = excluded.updated_at
		WHERE excluded.membership_epoch >= replication_scopes.membership_epoch`,
	).run(
		scope.scope_id,
		scope.label,
		scope.kind,
		scope.authority_type,
		scope.coordinator_id,
		scope.group_id,
		scope.manifest_issuer_device_id,
		scope.membership_epoch,
		scope.manifest_hash,
		scope.status,
		scope.created_at,
		scope.updated_at,
	);
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => "?").join(", ");
}

function reconcileScopeMembershipSnapshot(
	db: Database,
	batch: CurrentScopeBatch,
	authority: ScopeMembershipCacheAuthority,
	timestamp: string,
): void {
	const { scope, memberships } = batch;
	const sourceCoordinatorId = legacySourceAlias(db, batch);
	// The authorized scope-members endpoint returns the complete membership list
	// that is active at the current epoch, so absence is fail-closed here.
	const deviceIds = memberships.map((membership) => membership.device_id);
	const deviceFilter =
		deviceIds.length > 0 ? `AND device_id NOT IN (${placeholders(deviceIds.length)})` : "";
	db.prepare(
		`UPDATE scope_memberships
		 SET status = 'revoked',
			 membership_epoch = CASE WHEN membership_epoch > ? THEN membership_epoch ELSE ? END,
			 coordinator_id = ?,
			 group_id = ?,
			 updated_at = ?
		 WHERE scope_id = ?
			 AND COALESCE(coordinator_id, ?) IN (?, ?)
			 AND COALESCE(group_id, ?) = ?
			 AND status != 'revoked'
			 ${deviceFilter}`,
	).run(
		scope.membership_epoch,
		scope.membership_epoch,
		authority.coordinatorId,
		authority.groupId,
		timestamp,
		scope.scope_id,
		authority.coordinatorId,
		authority.coordinatorId,
		sourceCoordinatorId,
		authority.groupId,
		authority.groupId,
		...deviceIds,
	);
}

function reconcileGroupScopeSnapshot(
	db: Database,
	authority: ScopeMembershipCacheAuthority,
	scopes: CoordinatorScope[],
	timestamp: string,
): void {
	const scopeIds = scopes.map((scope) => scope.scope_id);
	const scopeFilter =
		scopeIds.length > 0 ? `AND scope_id NOT IN (${placeholders(scopeIds.length)})` : "";
	const missing = db
		.prepare(
			`SELECT scope_id
			 FROM replication_scopes
			 WHERE coordinator_id = ?
				 AND group_id = ?
				 AND status <> 'archived'
				 ${scopeFilter}`,
		)
		.all(authority.coordinatorId, authority.groupId, ...scopeIds) as Array<{ scope_id: string }>;
	if (missing.length === 0) return;
	const missingScopeIds = missing.map((row) => row.scope_id);
	db.prepare(
		`UPDATE replication_scopes
		 SET status = 'archived', updated_at = ?
		 WHERE coordinator_id = ?
			 AND group_id = ?
			 AND scope_id IN (${placeholders(missingScopeIds.length)})`,
	).run(timestamp, authority.coordinatorId, authority.groupId, ...missingScopeIds);
	// Enrolled-device scope listings are filtered by the requester's current access.
	// Archiving the omitted scope fails closed without poisoning unchanged peer rows
	// as revoked; a later visible snapshot can reconcile its full membership list.
}

export function upsertCachedScopeMemberships(
	db: Database,
	memberships: CoordinatorScopeMembership[],
): number {
	const insert = db.prepare(
		`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
			manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(scope_id, device_id) DO UPDATE SET
			role = excluded.role,
			status = excluded.status,
			membership_epoch = excluded.membership_epoch,
			coordinator_id = excluded.coordinator_id,
			group_id = excluded.group_id,
			manifest_issuer_device_id = excluded.manifest_issuer_device_id,
			manifest_hash = excluded.manifest_hash,
			signed_manifest_json = excluded.signed_manifest_json,
			updated_at = excluded.updated_at
		WHERE excluded.membership_epoch > scope_memberships.membership_epoch
			OR (
				excluded.membership_epoch = scope_memberships.membership_epoch
				AND scope_memberships.status != 'revoked'
			)`,
	);
	let count = 0;
	db.transaction(() => {
		for (const membership of memberships) {
			insert.run(
				membership.scope_id,
				membership.device_id,
				membership.role,
				membership.status,
				membership.membership_epoch,
				membership.coordinator_id,
				membership.group_id,
				membership.manifest_issuer_device_id,
				membership.manifest_hash,
				membership.signed_manifest_json,
				membership.updated_at,
			);
			count += 1;
		}
	})();
	return count;
}

function recordRefreshState(
	db: Database,
	input: ScopeMembershipCacheAuthority & { ok: boolean; error?: string | null; now: string },
): void {
	ensureScopeMembershipCacheStateTable(db);
	readRefreshRevision(db, input);
	const result = db
		.prepare(
			`INSERT INTO scope_membership_cache_state(
			coordinator_id, group_id, last_refresh_at, last_success_at, last_error, updated_at, refresh_revision
		) VALUES (?, ?, ?, ?, ?, ?, 1)
		ON CONFLICT(coordinator_id, group_id) DO UPDATE SET
			last_refresh_at = excluded.last_refresh_at,
			last_success_at = COALESCE(excluded.last_success_at, scope_membership_cache_state.last_success_at),
			last_error = excluded.last_error,
			updated_at = excluded.updated_at,
			refresh_revision = scope_membership_cache_state.refresh_revision + 1
		WHERE scope_membership_cache_state.refresh_revision < 9007199254740991`,
		)
		.run(
			input.coordinatorId,
			input.groupId,
			input.now,
			input.ok ? input.now : null,
			input.ok ? null : (input.error ?? "unknown"),
			input.now,
		);
	if (result.changes !== 1) throw new Error("Scope membership cache revision unavailable.");
}

function recordRefreshFailure(
	db: Database,
	input: ScopeMembershipCacheAuthority & { error: string; now: string },
	expectedRevision: number | undefined,
): string {
	if (expectedRevision === undefined) return "Scope membership cache revision unavailable.";
	try {
		db.transaction(() => {
			// A delayed failure must not overwrite a newer refresh or advance its revision.
			if (readRefreshRevision(db, input) !== expectedRevision) return;
			recordRefreshState(db, { ...input, ok: false });
		}).immediate();
		return input.error;
	} catch {
		return "Scope membership cache refresh state unavailable.";
	}
}

export async function refreshScopeMembershipCache(
	db: Database,
	opts: RefreshScopeMembershipCacheOptions,
): Promise<RefreshScopeMembershipCacheResult> {
	const groups = groupIds(opts.groupIds);
	if (groups.length === 0) return { status: "skipped", coordinatorId: null, groups: [] };
	const coordinatorId = clean(opts.coordinatorId) ?? authorityId(opts.remoteUrl);
	// Scopes and memberships are coordinator trust, so the managed mark must be durable first.
	markCoordinatorManaged(db, { keysDir: opts.keysDir ?? undefined });
	const fetchers = opts.fetchers ?? defaultFetchers(db, opts);
	const timestamp = nowIso(opts.now);
	const results: RefreshScopeMembershipCacheGroupResult[] = [];

	for (const groupId of groups) {
		results.push(
			await refreshScopeGroup(db, { coordinatorId, groupId }, { opts, fetchers, timestamp }),
		);
	}

	const refreshed = results.filter((result) => result.status === "refreshed").length;
	let status: RefreshScopeMembershipCacheResult["status"] = "partial";
	if (refreshed === results.length) status = "refreshed";
	else if (refreshed === 0) status = "stale";
	return { status, coordinatorId, groups: results };
}

async function refreshScopeGroup(
	db: Database,
	authority: ScopeMembershipCacheAuthority,
	{
		opts,
		fetchers,
		timestamp,
	}: {
		opts: RefreshScopeMembershipCacheOptions;
		fetchers: ScopeMembershipCacheFetchers;
		timestamp: string;
	},
): Promise<RefreshScopeMembershipCacheGroupResult> {
	const { groupId } = authority;
	let expectedRevision: number | undefined;
	try {
		const legacySources = new Set(opts.legacySourcesByGroup?.get(groupId));
		const begin = () => {
			ensureScopeMembershipCacheStateTable(db);
			if (legacySources.size) {
				stageLegacySourceHistoryRefresh(db, groupId, legacySources);
				// Older responses cannot release the holds this refresh just placed.
				reserveRefreshRevision(db, authority, timestamp);
			}
			expectedRevision = readRefreshRevision(db, authority);
			return {
				revision: expectedRevision,
				removalGeneration: readScopeAuthorizationRemovalGeneration(db),
				remapProjects: opts.syncBoundaryMigrationEnabled === true,
			};
		};
		if (!legacySources.size) opts.signal?.throwIfAborted();
		// Keep the hold and its refresh revision in the same transaction.
		const expected = legacySources.size ? db.transaction(begin).immediate() : begin();
		opts.signal?.throwIfAborted();
		requireTransitionedTransport(db, authority, opts);
		const snapshot = await gatherCurrentSnapshots(fetchers, authority, expected.remapProjects, {
			signal: opts.signal,
			legacySources,
		});
		opts.signal?.throwIfAborted();
		const error = persistBoundSnapshots(db, snapshot, authority, timestamp, expected);
		await publishRefreshedInventory(db, authority, opts, error, snapshot.moves);
		const membershipCount = snapshot.batches.reduce(
			(count, batch) => count + batch.memberships.length,
			0,
		);
		return {
			groupId,
			status: error ? "stale" : "refreshed",
			scopeCount: error ? 0 : snapshot.batches.length,
			membershipCount: error ? 0 : membershipCount,
			error,
		};
	} catch (error) {
		const message = recordRefreshFailure(
			db,
			{ ...authority, error: errorMessage(error), now: timestamp },
			expectedRevision,
		);
		return { groupId, status: "stale", scopeCount: 0, membershipCount: 0, error: message };
	}
}

async function publishRefreshedInventory(
	db: Database,
	authority: ScopeMembershipCacheAuthority,
	opts: RefreshScopeMembershipCacheOptions,
	refreshError: string | null,
	moves: Awaited<ReturnType<typeof readMovesForSnapshot>>,
) {
	if (
		refreshError ||
		moves === null ||
		!opts.syncBoundaryMigrationEnabled ||
		opts.fetchers ||
		!clean(opts.remoteUrl)
	)
		return;
	const remote = coordinatorUrl(opts);
	if (normalizedCoordinatorId(remote) !== normalizedCoordinatorId(authority.coordinatorId)) return;
	// Discovery failure does not invalidate the authorization snapshot.
	const logged = new Set(moves.map(({ boundary_scope_id }) => boundary_scope_id));
	await sendProjectInventory(db, { ...authority, coordinatorId: remote }, opts, logged).catch(
		() => {},
	);
}

/**
 * Stores a group's answers and, when that succeeds, opens its transfer window.
 * A transitioned group's answers are stored only when every one echoed its
 * request, so a replayed or cached answer cannot restore what a later answer
 * removed, or renew the window.
 */
/**
 * A transitioned group renews its window only from a coordinator reached over
 * HTTPS. The coordinator's host, including a TLS terminator in front of it, is
 * trusted to echo the nonce. Over plain HTTP the echo is not asked for at all.
 */
function requireTransitionedTransport(
	db: Database,
	authority: ScopeMembershipCacheAuthority,
	opts: RefreshScopeMembershipCacheOptions,
): void {
	const remote = clean(opts.remoteUrl);
	if (opts.fetchers || !remote || !isTransitionedGroup(db, authority)) return;
	if (!isHttpsCoordinator(coordinatorUrl(opts)))
		throw new Error(TRANSITIONED_COORDINATOR_NEEDS_HTTPS);
}

function persistBoundSnapshots(
	db: Database,
	snapshot: Awaited<ReturnType<typeof gatherCurrentSnapshots>>,
	authority: ScopeMembershipCacheAuthority,
	timestamp: string,
	expected: Parameters<typeof persistCurrentSnapshots>[4],
): string | null {
	if (!snapshot.bound && isTransitionedGroup(db, authority))
		throw new Error("Coordinator responses are not bound to this refresh.");
	const error = persistCurrentSnapshots(db, snapshot, authority, timestamp, expected);
	if (error === null) recordRequestBoundRefresh(db, authority);
	return error;
}

type CurrentScopeBatch = ReturnType<typeof normalizeScopeSnapshot>;

/**
 * Whether a response answers this request. A response that echoes another
 * nonce is a replay and fails the refresh. One that echoes none came from a
 * coordinator without the echo: it can refresh a group that has not
 * transitioned, and cannot renew a transitioned group's window.
 */
function requestBound(response: unknown, request: ScopeMembershipRequest): boolean {
	const echoed = (response as { request_nonce?: unknown } | null)?.request_nonce;
	if (echoed === undefined) return false;
	if (echoed !== request.nonce) throw new Error("Coordinator response answers another request.");
	return true;
}

const newRequest = (): ScopeMembershipRequest => ({ nonce: randomBytes(16).toString("hex") });

async function gatherCurrentSnapshots(
	fetchers: ScopeMembershipCacheFetchers,
	authority: ScopeMembershipCacheAuthority,
	remapProjects: boolean,
	{ signal, legacySources }: { signal?: AbortSignal; legacySources: ReadonlySet<string> },
) {
	const catalogRequest = newRequest();
	const response = await fetchers.listScopes(authority.groupId, catalogRequest);
	let bound = requestBound(response, catalogRequest);
	const catalog = normalizeScopeCatalog(response, authority.groupId);
	const batches: CurrentScopeBatch[] = [];
	for (const scope of catalog) {
		signal?.throwIfAborted();
		const request = newRequest();
		const snapshot = await fetchers.getScopeSnapshot(authority.groupId, scope.scope_id, request);
		if (!requestBound(snapshot, request)) bound = false;
		batches.push(
			normalizeScopeSnapshot(snapshot, scope, authority.groupId, authority.coordinatorId),
		);
	}
	signal?.throwIfAborted();
	const moves = await readMovesForSnapshot(fetchers, authority.groupId, batches, remapProjects);
	const histories = bound
		? await readSelectedSourceHistories(fetchers, authority.groupId, batches, legacySources, signal)
		: [];
	return { batches, bound, moves, histories };
}

async function readSelectedSourceHistories(
	fetchers: ScopeMembershipCacheFetchers,
	groupId: string,
	batches: CurrentScopeBatch[],
	selected: ReadonlySet<string>,
	signal?: AbortSignal,
) {
	const histories: FetchedLegacySourceHistory[] = [];
	if (!fetchers.readSourceHistory || !selected.size) return histories;
	for (const { scope } of batches) {
		signal?.throwIfAborted();
		if (scope.kind === "managed_project" || !selected.has(scope.scope_id)) continue;
		const request = { groupId, sourceScopeId: scope.scope_id, ...newRequest() };
		try {
			const payload = await fetchers.readSourceHistory(request);
			const history = parseRequestBoundLegacySourceHistory(payload, request);
			histories.push({ request, history });
		} catch {
			// Leave the source held while allowing the ordinary membership refresh to finish.
		}
	}
	return histories;
}

async function readMovesForSnapshot(
	fetchers: ScopeMembershipCacheFetchers,
	groupId: string,
	batches: CurrentScopeBatch[],
	remapProjects: boolean,
) {
	if (
		!fetchers.listProjectMoves ||
		(!remapProjects && !batches.some(({ scope }) => scope.kind === "managed_project"))
	)
		return null;
	const response = await fetchers.listProjectMoves(groupId);
	if (response === null) return null;
	const moves = parseProjectMoves(response, groupId);
	const entries = (response as { moves: unknown[] }).moves;
	if (remapProjects && moves.length !== entries.length) return null;
	return moves;
}

/**
 * The other coordinator ID a refresh may move cached rows from. Stores from
 * before refreshes recorded the configured URL kept the server's coordinator
 * ID, which the answer names, so a group that never transitioned still moves
 * those rows to the configured authority. A transitioned group's recorded
 * authority is never rewritten: transition state is keyed by group ID, and a
 * coordinator URL override must not move its scopes under another authority.
 */
function legacySourceAlias(db: Database, batch: CurrentScopeBatch): string | null {
	const groupId = batch.scope.group_id;
	if (!groupId || isTransitionedGroup(db, { groupId })) return batch.scope.coordinator_id;
	return batch.sourceCoordinatorId;
}

/** Whether a cached row may take this refresh's answer. A mismatch refuses the refresh. */
function matchesSnapshotSource(
	row: { coordinator_id: string | null; group_id: string | null },
	batch: CurrentScopeBatch,
	alias: string | null,
): boolean {
	return (
		(row.group_id === null || row.group_id === batch.scope.group_id) &&
		(row.coordinator_id === null ||
			row.coordinator_id === batch.scope.coordinator_id ||
			row.coordinator_id === alias)
	);
}

function requireUnsupersededSnapshot(db: Database, batch: CurrentScopeBatch): boolean {
	const { scope, memberships } = batch;
	const alias = legacySourceAlias(db, batch);
	const stored = loadCachedScope(db, scope.scope_id);
	if (
		stored &&
		(stored.membership_epoch > scope.membership_epoch ||
			!matchesSnapshotSource(stored, batch, alias))
	)
		throw new Error("Current scope snapshot conflicts with cached authority or epoch.");
	const rows = db
		.prepare(
			"SELECT device_id, status, membership_epoch, coordinator_id, group_id FROM scope_memberships WHERE scope_id = ?",
		)
		.all(scope.scope_id) as CoordinatorScopeMembership[];
	const incoming = new Map(memberships.map((member) => [member.device_id, member]));
	let revivalConflict = false;
	for (const row of rows) {
		const member = incoming.get(row.device_id);
		// Current omissions remove access even when the member advanced beyond the scope epoch.
		if (
			(member && row.membership_epoch > member.membership_epoch) ||
			!matchesSnapshotSource(row, batch, alias)
		)
			throw new Error("Current scope snapshot superseded by cached membership.");
		if (member && row.status === "revoked" && row.membership_epoch === member.membership_epoch)
			revivalConflict = true;
	}
	return revivalConflict;
}

function migrateSnapshotMembershipAuthority(db: Database, batch: CurrentScopeBatch): void {
	db.prepare(
		`UPDATE scope_memberships SET coordinator_id = ?, group_id = ?
		 WHERE scope_id = ? AND COALESCE(group_id, ?) = ?
		 AND COALESCE(coordinator_id, ?) IN (?, ?)`,
	).run(
		batch.scope.coordinator_id,
		batch.scope.group_id,
		batch.scope.scope_id,
		batch.scope.group_id,
		batch.scope.group_id,
		batch.scope.coordinator_id,
		batch.scope.coordinator_id,
		legacySourceAlias(db, batch),
	);
}

function persistCurrentSnapshots(
	db: Database,
	{ batches, moves, histories }: Awaited<ReturnType<typeof gatherCurrentSnapshots>>,
	authority: ScopeMembershipCacheAuthority,
	timestamp: string,
	expected: { revision: number; removalGeneration: number; remapProjects: boolean },
): string | null {
	const storedMoves = moves ?? [];
	return db
		.transaction(() => {
			if (readRefreshRevision(db, authority) !== expected.revision)
				return "Current scope snapshot superseded by a newer cache refresh.";
			// A device removal after this refresh began may postdate the coordinator's answer.
			if (readScopeAuthorizationRemovalGeneration(db) !== expected.removalGeneration)
				return "Current scope snapshot superseded by a device removal.";
			// Validate every batch before writes, even when an earlier batch cannot revive a row.
			const conflicts = batches.map((batch) => requireUnsupersededSnapshot(db, batch));
			const error = conflicts.some(Boolean)
				? "Current scope snapshot cannot revive cached revoked membership at the same epoch."
				: null;
			for (const batch of batches) {
				if (!error) {
					upsertScope(db, batch.scope);
					migrateSnapshotMembershipAuthority(db, batch);
					upsertCachedScopeMemberships(db, batch.memberships);
				}
				reconcileScopeMembershipSnapshot(db, batch, authority, timestamp);
			}
			reconcileGroupScopeSnapshot(
				db,
				authority,
				batches.map((batch) => batch.scope),
				timestamp,
			);
			try {
				reconcileScopeAuthorizationEvidence(db, batches, authority, {
					removalOnly: error !== null,
				});
			} catch {
				throw new Error("Scope authorization evidence unavailable.");
			}
			if (!error) {
				adoptProjectMoves(db, authority, storedMoves, { remapProjects: expected.remapProjects });
				installRefreshedHistories(db, histories);
			}
			recordRefreshState(db, { ...authority, ok: error === null, error, now: timestamp });
			return error;
		})
		.immediate();
}

function installRefreshedHistories(db: Database, histories: FetchedLegacySourceHistory[]) {
	for (const { request, history } of histories) {
		try {
			installAuthoritativeLegacySourceHistory(db, history, request);
		} catch (error) {
			// Contradictory history rolls back to its savepoint without clearing the hold.
			if (!db.inTransaction) throw error;
		}
	}
}

function configuredScopeCacheNeedsRefresh(db: Database, config: CoordinatorSyncConfig): boolean {
	const local = db.prepare("SELECT device_id FROM sync_device LIMIT 1").get() as
		| { device_id: string }
		| undefined;
	// An on-demand read must not initialize a new signing identity.
	if (!local?.device_id) return false;
	const coordinatorId = authorityId(config.syncCoordinatorUrl);
	return groupIds(config.syncCoordinatorGroups).some((groupId) => {
		const authority = { coordinatorId, groupId };
		// A transitioned group needs this process's own verified refresh, however recent the cache.
		if (isTransitionedGroup(db, authority) && !transitionedWindowOpen(db, authority)) return true;
		return listCachedScopesForDevice(db, local.device_id, { authority }).freshness !== "fresh";
	});
}

export async function refreshConfiguredScopeMembershipCache(
	db: Database,
	config?: CoordinatorSyncConfig,
	options?: {
		keysDir?: string | null;
		dbPath?: string;
		onlyIfStale?: boolean;
		signal?: AbortSignal;
		legacySourcesByGroup?: ReadonlyMap<string, ReadonlySet<string>>;
	},
): Promise<RefreshScopeMembershipCacheResult> {
	const syncConfig = config ?? readCoordinatorSyncConfig();
	if (!coordinatorEnabled(syncConfig)) {
		return { status: "skipped", coordinatorId: null, groups: [] };
	}
	const coordinatorId = authorityId(syncConfig.syncCoordinatorUrl);
	const sources = configuredLegacySources(
		db,
		coordinatorId,
		syncConfig.syncCoordinatorGroups,
		options?.legacySourcesByGroup,
	);
	if (options?.onlyIfStale && !sources.size && !configuredScopeCacheNeedsRefresh(db, syncConfig)) {
		return {
			status: "skipped",
			coordinatorId: authorityId(syncConfig.syncCoordinatorUrl),
			groups: [],
		};
	}
	return refreshScopeMembershipCache(db, {
		groupIds: syncConfig.syncCoordinatorGroups,
		legacySourcesByGroup: sources,
		syncBoundaryMigrationEnabled: syncConfig.syncBoundaryMigrationEnabled,
		coordinatorId,
		remoteUrl: syncConfig.syncCoordinatorUrl,
		adminSecret: syncConfig.syncCoordinatorAdminSecret,
		keysDir: options?.keysDir ?? null,
		dbPath: options?.dbPath,
		signal: options?.signal,
	});
}

/**
 * The older Spaces whose history each refresh fetches: an explicit selection, pinned test
 * fixtures, and every Space a Space migration staged in a configured group. A staged Space keeps
 * refreshing with migration off, so a device that confirmed a move still learns when it commits.
 */
function configuredLegacySources(
	db: Database,
	coordinatorId: string,
	groupIds: readonly string[],
	selected?: ReadonlyMap<string, ReadonlySet<string>>,
) {
	const result = new Map(Array.from(selected ?? [], ([group, ids]) => [group, new Set(ids)]));
	for (const groupId of groupIds) {
		const staged = stagedLegacySourceIds(db, groupId);
		if (!staged.size) continue;
		const ids = result.get(groupId) ?? new Set<string>();
		for (const id of staged) ids.add(id);
		result.set(groupId, ids);
	}
	for (const pin of pinnedLegacySourceTransports(db)) {
		if (authorityId(pin.coordinator_id) !== coordinatorId) continue;
		const ids = result.get(pin.group_id) ?? new Set<string>();
		ids.add(pin.source_scope_id);
		result.set(pin.group_id, ids);
	}
	return result;
}

export const PROJECT_MOVE_STARTUP_REFRESH_TIMEOUT_MS = 15_000;

/** Try once before sync begins. Expired requests cannot publish a late adoption. */
export async function refreshProjectMovesBeforeSync(
	db: Database,
	config = readCoordinatorSyncConfig(),
	options: { keysDir?: string | null; dbPath?: string; timeoutMs?: number } = {},
): Promise<void> {
	if (!config.syncBoundaryMigrationEnabled || !coordinatorEnabled(config)) return;
	const signal = AbortSignal.timeout(options.timeoutMs ?? PROJECT_MOVE_STARTUP_REFRESH_TIMEOUT_MS);
	await refreshConfiguredScopeMembershipCache(db, config, { ...options, signal }).catch(() => {});
}
