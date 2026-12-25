import { networkInterfaces } from "node:os";
import {
	formatHostPort,
	mergeAddresses,
	mergeCoordinatorPeerAddresses,
	normalizeAddress,
	peerAddressPath,
} from "./address-utils.js";
import {
	markCoordinatorManaged,
	recordCoordinatorListing,
} from "./coordinator-free-attestation.js";
import { recordStoreCoordinatorHistory } from "./coordinator-history.js";
import {
	fetchPeerRemovalLookup,
	type PeerRemovalLookup,
	type PeerRevocationCheckStatus,
} from "./coordinator-peer-revocation.js";
import { PROJECT_MOVE_SYNC_FEATURE } from "./coordinator-project-moves.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import {
	clearCoordinatorDeviceRemoved,
	recordCoordinatorDeviceRemoved,
} from "./coordinator-removal-notice.js";
import {
	type CoordinatorReciprocalApproval,
	CoordinatorReciprocalApprovalRequestChangedError,
} from "./coordinator-store-contract.js";
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	type DeliveryDecision,
	type DeliveryDenial,
	refusals,
	spaceDecision,
} from "./delivery-decision.js";
import { removeRevokedPeers } from "./device-retirement.js";
import { retainRetirementPeerTrust } from "./memory-retirement-trust.js";
import { removePairingState } from "./pairing-removal.js";
import {
	readAppliedRemovalSeq,
	readPeerRemovalCheckState,
	storeAppliedRemovalSeq,
} from "./peer-removal-check-state.js";
import { DEFAULT_SCOPE_MEMBERSHIP_CACHE_MAX_AGE_MS } from "./scope-membership-cache-read.js";
import type { MemoryStore } from "./store.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { LOCAL_SYNC_CAPABILITY, LOCAL_SYNC_FEATURES, type SyncFeature } from "./sync-capability.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { buildBaseUrl, requestJson } from "./sync-http-client.js";
import { ensureDeviceIdentity, loadPrivateKey, loadPublicKey } from "./sync-identity.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import {
	appendTransportStatementCandidate,
	ingestCoordinatorTransportStatements,
	localTransportStatementCapability,
	withTransportStatementCandidates,
} from "./sync-transport-evidence.js";

export {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";

import {
	isTransitionedScope,
	transitionedTransferAllowed,
} from "./transitioned-transfer-window.js";

type PresenceStoreLike = Pick<MemoryStore, "db" | "dbPath">;

function clean(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function mergeStringLists(existing: string[], candidates: string[]): string[] {
	const merged: string[] = [];
	const seen = new Set<string>();
	for (const value of [...existing, ...candidates]) {
		const cleanValue = value.trim();
		if (!cleanValue || seen.has(cleanValue)) continue;
		seen.add(cleanValue);
		merged.push(cleanValue);
	}
	return merged;
}

function earliestValidExpiry(existing: unknown, candidate: unknown): unknown {
	const existingMs = Date.parse(clean(existing));
	const candidateMs = Date.parse(clean(candidate));
	if (!Number.isFinite(existingMs)) return Number.isFinite(candidateMs) ? candidate : existing;
	if (!Number.isFinite(candidateMs)) return existing;
	return candidateMs < existingMs ? candidate : existing;
}

type PresenceStatus = "posted" | "not_enrolled" | "error";

interface PresenceSnapshot {
	status: PresenceStatus;
	error: string | null;
	advertisedAddresses: unknown;
	nextRefreshAtMs: number;
}

interface CoordinatorStatusCacheEntry {
	snapshot: Record<string, unknown>;
	discoveredPeers: Record<string, unknown>[];
	nextRefreshAtMs: number;
}

const coordinatorPresenceCache = new Map<string, PresenceSnapshot>();
const coordinatorStatusCache = new Map<string, CoordinatorStatusCacheEntry>();
const coordinatorStatusCacheGenerations = new Map<string, number>();
const COORDINATOR_STATUS_SNAPSHOT_CACHE_MS = 30_000;

function coordinatorStatusRefreshDeadline(now: number, peers: Record<string, unknown>[]): number {
	let deadline = now + COORDINATOR_STATUS_SNAPSHOT_CACHE_MS;
	for (const peer of peers) {
		if (peer.stale) continue;
		const expiresAtMs = Date.parse(clean(peer.expires_at));
		if (!Number.isFinite(expiresAtMs)) continue;
		// Never re-serve an expired peer, even if local clock skew disables this cache.
		if (expiresAtMs <= now) return now;
		deadline = Math.min(deadline, expiresAtMs);
	}
	return deadline;
}

function invalidateCoordinatorStatusCache(cacheKey: string): void {
	coordinatorStatusCache.delete(cacheKey);
	coordinatorStatusCacheGenerations.set(
		cacheKey,
		(coordinatorStatusCacheGenerations.get(cacheKey) ?? 0) + 1,
	);
}

function presenceCacheKey(store: PresenceStoreLike, config: CoordinatorSyncConfig): string {
	const groups = [...config.syncCoordinatorGroups].sort().join(",");
	return [
		store.dbPath,
		config.syncCoordinatorUrl,
		groups,
		coordinatorStatusIdentityCacheSegment(store),
		config.syncHost,
		config.syncPort,
		config.syncAdvertise,
		config.syncCoordinatorPresenceTtlS,
	].join("|");
}

function coordinatorStatusIdentityCacheSegment(store: PresenceStoreLike): string {
	const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || "";
	try {
		const row = store.db.prepare("SELECT device_id, fingerprint FROM sync_device LIMIT 1").get() as
			| { device_id?: string | null; fingerprint?: string | null }
			| undefined;
		return `${keysDir}|${row?.device_id ?? ""}|${row?.fingerprint ?? ""}`;
	} catch {
		return keysDir;
	}
}

function coordinatorStatusCacheKey(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
): string {
	return [
		presenceCacheKey(store, config),
		config.syncEnabled ? "sync-enabled" : "sync-disabled",
		config.syncHost,
		config.syncPort,
		config.syncAdvertise,
		config.syncCoordinatorPresenceTtlS,
	].join("|");
}

function pairedPeerCount(store: PresenceStoreLike): number {
	return Number(
		(
			store.db.prepare("SELECT COUNT(1) AS total FROM sync_peers").get() as
				| { total?: number }
				| undefined
		)?.total ?? 0,
	);
}

function presenceRefreshIntervalMs(config: CoordinatorSyncConfig): number {
	const ttl = Math.max(1, config.syncCoordinatorPresenceTtlS);
	const halfTtl = Math.floor(ttl / 2);
	const refreshS = Math.max(5, Math.min(60, halfTtl > 0 ? halfTtl : 1));
	return refreshS * 1000;
}

function presenceRetryIntervalMs(): number {
	return 30_000;
}

async function refreshCoordinatorPresenceStatus(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
	snapshot: Record<string, unknown>,
	now: number,
): Promise<void> {
	const presenceKey = presenceCacheKey(store, config);
	const cachedPresence = coordinatorPresenceCache.get(presenceKey);
	if (cachedPresence && now < cachedPresence.nextRefreshAtMs) {
		snapshot.presence_status = cachedPresence.status;
		snapshot.presence_error = cachedPresence.error;
		snapshot.advertised_addresses = cachedPresence.advertisedAddresses;
		return;
	}
	try {
		const registration = await registerCoordinatorPresence(store, config);
		const first = registration?.responses?.[0];
		const advertisedAddresses =
			first && typeof first === "object"
				? ((first as Record<string, unknown>).addresses ?? [])
				: [];
		snapshot.presence_status = "posted";
		snapshot.presence_error = null;
		snapshot.advertised_addresses = advertisedAddresses;
		coordinatorPresenceCache.set(presenceKey, {
			status: "posted",
			error: null,
			advertisedAddresses,
			nextRefreshAtMs: now + presenceRefreshIntervalMs(config),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const status: PresenceStatus = message.includes("unknown_device") ? "not_enrolled" : "error";
		const nextRefreshAtMs = status === "not_enrolled" ? now : now + presenceRetryIntervalMs();
		snapshot.presence_status = status;
		snapshot.presence_error = message;
		snapshot.advertised_addresses = [];
		coordinatorPresenceCache.set(presenceKey, {
			status,
			error: message,
			advertisedAddresses: [],
			nextRefreshAtMs,
		});
	}
}

export function advertisedSyncAddresses(config: CoordinatorSyncConfig): string[] {
	const advertise = config.syncAdvertise.toLowerCase();
	if (advertise && advertise !== "auto" && advertise !== "default") {
		return mergeAddresses(
			[],
			advertise
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
			{ defaultHttpPort: config.syncPort },
		);
	}
	if (config.syncHost && config.syncHost !== "0.0.0.0") {
		return [normalizeAddress(formatHostPort(config.syncHost, config.syncPort))].filter(Boolean);
	}
	const addresses = Object.values(networkInterfaces())
		.flatMap((entries) => entries ?? [])
		.filter((entry) => !entry.internal)
		.map((entry) => entry.address)
		.filter((address) => address && address !== "127.0.0.1" && address !== "::1")
		.map((address) => normalizeAddress(formatHostPort(address, config.syncPort)))
		.filter(Boolean);
	return [...new Set(addresses)];
}

/**
 * The sync features presence lists. Devices no longer take part in requested Project moves, so
 * they never claim that feature, whatever the migration setting.
 */
export function coordinatorPresenceSyncFeatures(
	features: readonly SyncFeature[] = LOCAL_SYNC_FEATURES,
): readonly SyncFeature[] {
	return features.filter((feature) => feature !== PROJECT_MOVE_SYNC_FEATURE);
}

export async function registerCoordinatorPresence(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
	options?: { keysDir?: string },
): Promise<{ groups: string[]; responses: Record<string, unknown>[] } | null> {
	if (!coordinatorEnabled(config)) return null;
	// Presence announces this device to the coordinator, so it is recorded before the request.
	recordStoreCoordinatorHistory(store.db, "presence");
	const keysDir = options?.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir });
	const publicKey = loadPublicKey(keysDir);
	if (!publicKey) throw new Error("public key missing");
	// The signing key is known now, so its managed mark must be durable before the request.
	markCoordinatorManaged(store.db, { keysDir });
	const baseUrl = buildBaseUrl(config.syncCoordinatorUrl);
	const payload = {
		fingerprint,
		public_key: publicKey,
		addresses: advertisedSyncAddresses(config),
		ttl_s: Math.max(1, config.syncCoordinatorPresenceTtlS),
		capabilities: {
			sync_capability: LOCAL_SYNC_CAPABILITY,
			sync_features: [
				...coordinatorPresenceSyncFeatures(),
				// The coordinator holds a record change while a member of an affected Space lacks it.
				// A device no longer claims project_source_attachment_v2: it does not acknowledge
				// Space moves, so the coordinator refuses a move that names it.
				PROJECT_SPACE_RECORDS_FEATURE,
			],
			// 0 until a complete lookup has covered every pairing and binding this device has now.
			applied_removal_seq: readAppliedRemovalSeq(store.db),
			...localTransportStatementCapability({
				deviceId,
				fingerprint,
				privateKey: () => loadPrivateKey(keysDir, store.dbPath, deviceId),
			}),
		},
	};
	const responses: Record<string, unknown>[] = [];
	for (const groupId of config.syncCoordinatorGroups) {
		const groupPayload = { ...payload, group_id: groupId };
		const bodyBytes = Buffer.from(JSON.stringify(groupPayload), "utf8");
		const url = `${baseUrl}/v1/presence`;
		const headers = buildAuthHeaders({
			deviceId,
			dbPath: store.dbPath,
			method: "POST",
			url,
			bodyBytes,
			keysDir,
		});
		const [status, response] = await requestJson("POST", url, {
			headers,
			body: groupPayload,
			bodyBytes,
			timeoutS: Math.max(1, config.syncCoordinatorTimeoutS),
			redirect: "error",
		});
		if (status !== 200 || !response) {
			const detail = typeof response?.error === "string" ? response.error : "unknown";
			throw new Error(`coordinator presence failed (${status}: ${detail})`);
		}
		responses.push(response);
	}
	return { groups: config.syncCoordinatorGroups, responses };
}

export async function lookupCoordinatorPeers(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
	options?: { keysDir?: string },
): Promise<Record<string, unknown>[]> {
	if (!coordinatorEnabled(config)) return [];
	const keysDir = options?.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	const [deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const baseUrl = buildBaseUrl(config.syncCoordinatorUrl);
	const merged = new Map<string, Record<string, unknown>>();
	for (const groupId of config.syncCoordinatorGroups) {
		const url = `${baseUrl}/v1/peers?group_id=${encodeURIComponent(groupId)}`;
		const headers = buildAuthHeaders({
			deviceId,
			dbPath: store.dbPath,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir,
		});
		const [status, response] = await requestJson("GET", url, {
			headers,
			timeoutS: Math.max(1, config.syncCoordinatorTimeoutS),
			redirect: "error",
		});
		if (status !== 200 || !response) {
			const detail = typeof response?.error === "string" ? response.error : "unknown";
			throw new Error(`coordinator lookup failed (${status}: ${detail})`);
		}
		const items = Array.isArray(response.items) ? response.items : [];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const record = item as Record<string, unknown>;
			const device = clean(record.device_id);
			const fingerprint = clean(record.fingerprint);
			if (!device) continue;
			const freshAddresses = record.stale
				? []
				: Array.isArray(record.addresses)
					? record.addresses.filter((x): x is string => typeof x === "string")
					: [];
			const key = `${device}:${fingerprint}`;
			const existing = merged.get(key);
			if (!existing) {
				merged.set(key, {
					...withTransportStatementCandidates(record),
					addresses: mergeAddresses([], freshAddresses),
					coordinator_id: baseUrl,
					groups: [groupId],
					fresh_groups: record.stale ? [] : [groupId],
				});
				continue;
			}
			mergeCoordinatorPeerGroup(existing, record, groupId, freshAddresses);
		}
	}
	const peers = [...merged.values()];
	// Before any caller trusts a listed device or refreshes a pin from this listing.
	recordCoordinatorListing(store.db, peers, { keysDir });
	return peers;
}

function mergeCoordinatorPeerGroup(
	existing: Record<string, unknown>,
	record: Record<string, unknown>,
	groupId: string,
	freshAddresses: string[],
): void {
	existing.addresses = mergeAddresses(stringList(existing.addresses), freshAddresses);
	existing.groups = mergeStringLists(stringList(existing.groups), [groupId]);
	appendTransportStatementCandidate(existing, record);
	const wasStale = Boolean(existing.stale);
	const isStale = Boolean(record.stale);
	existing.fresh_groups = mergeStringLists(
		stringList(existing.fresh_groups),
		isStale ? [] : [groupId],
	);
	existing.stale = wasStale && isStale;
	const newer = clean(record.last_seen_at) > clean(existing.last_seen_at);
	const updateLastSeen = newer || (wasStale && !isStale);
	if (updateLastSeen && (!isStale || wasStale)) existing.last_seen_at = record.last_seen_at;
	// Unioned fresh addresses are valid only until the earliest group expiry.
	if (!isStale)
		existing.expires_at = wasStale
			? record.expires_at
			: earliestValidExpiry(existing.expires_at, record.expires_at);
	else if (wasStale && updateLastSeen) existing.expires_at = record.expires_at;
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function coordinatorPeerGroups(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	const groups: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !item.trim()) return null;
		groups.push(item.trim());
	}
	return groups;
}

function parseAddressCache(value: unknown): string[] {
	if (typeof value !== "string" || value.trim().length === 0) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return stringList(parsed);
	} catch {
		return [];
	}
}

/**
 * Refresh cached transport addresses for existing, already-trusted peers from
 * coordinator discovery results.
 *
 * This intentionally does not create peers or change trust/scope metadata. A
 * discovered device can refresh a local peer only when both the device id and
 * the pinned fingerprint match the existing row.
 */
type StoredCoordinatorPeerAddressRow = {
	peer_device_id: string | null;
	pinned_fingerprint: string | null;
	addresses_json: string | null;
	manual_addresses_json: string | null;
	last_success_address: string | null;
};

function refreshCoordinatorPeerRow(
	row: StoredCoordinatorPeerAddressRow,
	discoveredAddressesByPinnedPeer: Map<string, string[]>,
	update: (addresses: string, manual: string, deviceId: string, fingerprint: string) => void,
): boolean {
	const deviceId = clean(row.peer_device_id);
	const fingerprint = clean(row.pinned_fingerprint);
	if (!deviceId || !fingerprint) return false;
	// No transport reaches a sync listener through a path, so such a candidate is never merged.
	const discovered = (
		discoveredAddressesByPinnedPeer.get(`${deviceId}:${fingerprint}`) ?? []
	).filter((address) => peerAddressPath(address) === "");
	if (!discovered.length) return false;
	const existing = mergeAddresses(parseAddressCache(row.addresses_json), []);
	const manual =
		row.manual_addresses_json == null ? existing : parseAddressCache(row.manual_addresses_json);
	const merged = mergeCoordinatorPeerAddresses(existing, discovered, manual, {
		successfulAddress: row.last_success_address ?? undefined,
	});
	if (JSON.stringify(merged) === JSON.stringify(existing) && row.manual_addresses_json != null) {
		return false;
	}
	update(JSON.stringify(merged), JSON.stringify(manual), deviceId, fingerprint);
	return true;
}

export function refreshStoredCoordinatorPeerAddresses(
	db: Database,
	peers: Record<string, unknown>[],
): number {
	const discoveredAddressesByPinnedPeer = new Map<string, string[]>();
	for (const peer of peers) {
		if (peer.stale) continue;
		const deviceId = clean(peer.device_id);
		const fingerprint = clean(peer.fingerprint);
		if (!deviceId || !fingerprint) continue;
		const addresses = stringList(peer.addresses);
		if (addresses.length === 0) continue;
		const key = `${deviceId}:${fingerprint}`;
		discoveredAddressesByPinnedPeer.set(
			key,
			mergeAddresses(discoveredAddressesByPinnedPeer.get(key) ?? [], addresses),
		);
	}
	if (discoveredAddressesByPinnedPeer.size === 0) return 0;

	const rows = db
		.prepare(
			"SELECT peer_device_id, pinned_fingerprint, addresses_json, manual_addresses_json, last_success_address FROM sync_peers",
		)
		.all() as StoredCoordinatorPeerAddressRow[];
	const update = db.prepare(
		"UPDATE sync_peers SET addresses_json = ?, manual_addresses_json = ? WHERE peer_device_id = ? AND pinned_fingerprint = ?",
	);
	const write = (addresses: string, manual: string, deviceId: string, fingerprint: string) => {
		update.run(addresses, manual, deviceId, fingerprint);
	};
	let updated = 0;
	const refresh = db.transaction(() => {
		for (const row of rows) {
			if (refreshCoordinatorPeerRow(row, discoveredAddressesByPinnedPeer, write)) updated += 1;
		}
	});
	refresh.immediate();
	return updated;
}

type SharedManagedScopeState =
	| { state: "authorized"; groupId: string }
	| { state: "not_authorized" | "indeterminate" };

export interface SharedManagedScope {
	readonly scopeId: string;
	readonly groupId: string;
}

export interface SharedManagedScopesQuery {
	readonly localDeviceId: string;
	readonly peerDeviceId: string;
	readonly coordinatorId: string;
	/** Null accepts every group under the coordinator. */
	readonly peerGroupIds: string[] | null;
	readonly peerPublicKey: string;
	/**
	 * Space kinds to consider. Defaults to managed Projects, which coordinator
	 * peer trust requires. Relay also routes through coordinator team Spaces.
	 */
	readonly kinds?: readonly string[];
}

/** Relay picks a path between two devices. The gates behind it refuse a Space this device left. */
const RELAYED_TODAY: readonly DeliveryDenial[] = ["left_here"];

/**
 * Every active managed Space that both devices share under one coordinator,
 * with fresh cached authorization for both keys, ordered by scope ID.
 * `indeterminate` reports a shared Space whose authorization is only stale.
 */
export function sharedManagedScopes(
	db: Database,
	query: SharedManagedScopesQuery,
): { scopes: SharedManagedScope[]; indeterminate: boolean } {
	const { localDeviceId, peerDeviceId, coordinatorId, peerGroupIds, peerPublicKey } = query;
	const kinds = query.kinds?.length ? query.kinds : ["managed_project"];
	const localPublicKey = db
		.prepare("SELECT public_key FROM sync_device WHERE device_id = ?")
		.pluck()
		.get(localDeviceId) as string | undefined;
	const candidateScopes = db
		.prepare(
			`SELECT scope.scope_id, scope.coordinator_id, scope.group_id
			 FROM scope_memberships local_member
			 JOIN scope_memberships peer_member
			   ON peer_member.scope_id = local_member.scope_id
			 JOIN replication_scopes scope
			   ON scope.scope_id = local_member.scope_id
			 WHERE local_member.device_id = ?
			   AND peer_member.device_id = ?
			   AND scope.status = 'active'
			   AND scope.kind IN (${kinds.map(() => "?").join(", ")})
			   AND scope.authority_type = 'coordinator'
			 ORDER BY scope.scope_id`,
		)
		.all(localDeviceId, peerDeviceId, ...kinds) as Array<{
		scope_id: string;
		coordinator_id: string | null;
		group_id: string | null;
	}>;
	const scopes: SharedManagedScope[] = [];
	let indeterminate = false;
	for (const scope of candidateScopes) {
		const scopeId = clean(scope.scope_id);
		const groupId = clean(scope.group_id);
		if (
			!scopeId ||
			clean(scope.coordinator_id) !== coordinatorId ||
			!groupId ||
			(peerGroupIds !== null && !peerGroupIds.includes(groupId))
		) {
			continue;
		}
		const space = { scopeId, authority: { coordinatorId, groupId } };
		const localKey = { expectedPublicKey: localPublicKey ?? "" };
		const local = spaceDecision(db, { ...space, deviceId: localDeviceId, key: localKey });
		if (refusals(local, RELAYED_TODAY).length > 0) continue;
		const peerKey = { expectedPublicKey: peerPublicKey };
		const peer = spaceDecision(db, { ...space, deviceId: peerDeviceId, key: peerKey });
		if (refusals(peer, RELAYED_TODAY).length > 0) continue;
		const current = relayScopeCurrent(db, scopeId, { local, peer, peerDeviceId, peerPublicKey });
		if (current) scopes.push({ scopeId, groupId });
		else indeterminate = true;
	}
	return { scopes, indeterminate };
}

/**
 * Whether relay may carry a scope both devices are authorized in. A transitioned
 * group is decided by its transfer window, not by how recent the cache is, and
 * a closed window pauses relay without ending the pairing. Other groups need a
 * fresh cache for both devices.
 */
function relayScopeCurrent(
	db: Database,
	scopeId: string,
	input: {
		local: DeliveryDecision;
		peer: DeliveryDecision;
		peerDeviceId: string;
		peerPublicKey: string;
	},
): boolean {
	if (isTransitionedScope(db, input.local.space))
		return transitionedTransferAllowed(db, scopeId, {
			deviceId: input.peerDeviceId,
			expectedPublicKey: input.peerPublicKey,
		});
	return recentlyConfirmed(input.local) && recentlyConfirmed(input.peer);
}

/** A failed refresh leaves no confirmation time, so it is never recent. */
function recentlyConfirmed({ confirmedAt }: DeliveryDecision): boolean {
	if (!confirmedAt) return false;
	return Date.now() - Date.parse(confirmedAt) <= DEFAULT_SCOPE_MEMBERSHIP_CACHE_MAX_AGE_MS;
}

function sharedManagedScopeState(
	db: Database,
	localDeviceId: string,
	peerDeviceId: string,
	coordinatorId: string,
	peerGroupIds: string[] | null,
	peerPublicKey: string,
): SharedManagedScopeState {
	const { scopes, indeterminate } = sharedManagedScopes(db, {
		localDeviceId,
		peerDeviceId,
		coordinatorId,
		peerGroupIds,
		peerPublicKey,
	});
	// Scopes are ordered by scope_id, so the group comes from the lowest authorized
	// scope ID. Earlier code took the first row in unspecified SQLite order.
	const [first] = scopes;
	if (first) return { state: "authorized", groupId: first.groupId };
	return { state: indeterminate ? "indeterminate" : "not_authorized" };
}

/**
 * Trust coordinator-discovered devices only after local policy proves that
 * both devices are active members of a Project managed by the exact
 * coordinator and group that supplied the discovered key.
 */
function updateTrustedCoordinatorPeerAddresses(
	db: Database,
	peerDeviceId: string,
	peer: Record<string, unknown>,
	fingerprint: string,
	publicKey: string,
): void {
	const addresses = peer.stale ? [] : stringList(peer.addresses);
	updatePeerAddresses(db, peerDeviceId, addresses, {
		name: clean(peer.display_name) || undefined,
		pinnedFingerprint: fingerprint,
		publicKey,
		coordinatorCandidates: true,
	});
}

/** Call ensureDeviceIdentity with this runtime's keys before trusting the stored local key. */
export function trustCoordinatorPeersWithSharedManagedScopes(
	db: Database,
	localDeviceId: string,
	peers: Record<string, unknown>[],
): number {
	let trusted = 0;
	for (const peer of peers) {
		const peerDeviceId = clean(peer.device_id);
		const publicKey = clean(peer.public_key);
		const fingerprint = clean(peer.fingerprint);
		const coordinatorId = clean(peer.coordinator_id);
		const peerGroupIds = coordinatorPeerGroups(peer.groups);
		if (
			!peerDeviceId ||
			peerDeviceId === localDeviceId ||
			!publicKey ||
			!fingerprint ||
			!coordinatorId ||
			!peerGroupIds
		) {
			continue;
		}
		if (!coordinatorPeerKeyMatchesFingerprint(publicKey, fingerprint)) continue;
		const sharedScope = sharedManagedScopeState(
			db,
			localDeviceId,
			peerDeviceId,
			coordinatorId,
			peerGroupIds,
			publicKey,
		);
		if (sharedScope.state !== "authorized") continue;
		const existing = db
			.prepare(
				`SELECT pinned_fingerprint, public_key, claimed_local_actor, actor_id,
				 pending_bootstrap_grant_id, trust_provenance
				 FROM sync_peers WHERE peer_device_id = ? LIMIT 1`,
			)
			.get(peerDeviceId) as
			| {
					pinned_fingerprint: string | null;
					public_key: string | null;
					claimed_local_actor: number;
					actor_id: string | null;
					pending_bootstrap_grant_id: string | null;
					trust_provenance: string | null;
			  }
			| undefined;
		if (
			existing &&
			(existing.claimed_local_actor === 1 ||
				(clean(existing.pinned_fingerprint) &&
					clean(existing.pinned_fingerprint) !== fingerprint) ||
				(clean(existing.public_key) && clean(existing.public_key) !== publicKey))
		) {
			continue;
		}
		const existingHasTrust = Boolean(
			clean(existing?.pinned_fingerprint) || clean(existing?.public_key),
		);
		const policyDerivedTrust =
			!existing ||
			(existing.claimed_local_actor === 0 &&
				existing.actor_id == null &&
				existing.pending_bootstrap_grant_id == null &&
				(!existingHasTrust || existing.trust_provenance === "coordinator_policy"));
		updateTrustedCoordinatorPeerAddresses(db, peerDeviceId, peer, fingerprint, publicKey);
		if (policyDerivedTrust) {
			db.prepare(
				`UPDATE sync_peers SET discovered_via_coordinator_id = ?,
				 discovered_via_group_id = ?, trust_provenance = 'coordinator_policy'
				 WHERE peer_device_id = ?
				 AND claimed_local_actor = 0 AND actor_id IS NULL
				 AND pending_bootstrap_grant_id IS NULL`,
			).run(coordinatorId, sharedScope.groupId, peerDeviceId);
		}
		trusted += 1;
	}
	return trusted;
}

function coordinatorPeerKeyMatchesFingerprint(publicKey: string, fingerprint: string): boolean {
	try {
		return fingerprintPublicKey(publicKey) === fingerprint;
	} catch {
		return false;
	}
}

/** Delete only policy-derived peer rows, and their sync progress, after their last fresh shared scope ends. */
export function revokeUnauthorizedCoordinatorPeerTrust(
	db: Database,
	localDeviceId: string,
): number {
	return db.transaction(() => revokeCoordinatorPeerTrust(db, localDeviceId)).immediate();
}

function revokeCoordinatorPeerTrust(db: Database, localDeviceId: string): number {
	const peers = db
		.prepare(
			`SELECT peer_device_id, public_key, discovered_via_coordinator_id, discovered_via_group_id
			 FROM sync_peers
			 WHERE claimed_local_actor = 0
			   AND actor_id IS NULL
			   AND pending_bootstrap_grant_id IS NULL
			   AND trust_provenance = 'coordinator_policy'
			   AND discovered_via_coordinator_id IS NOT NULL
			   AND discovered_via_group_id IS NOT NULL
			   AND (pinned_fingerprint IS NOT NULL OR public_key IS NOT NULL)`,
		)
		.all() as Array<{
		peer_device_id: string;
		public_key: string | null;
		discovered_via_coordinator_id: string;
		discovered_via_group_id: string;
	}>;
	let revoked = 0;
	for (const peer of peers) {
		const peerDeviceId = clean(peer.peer_device_id);
		const coordinatorId = clean(peer.discovered_via_coordinator_id);
		const groupId = clean(peer.discovered_via_group_id);
		if (!peerDeviceId || !coordinatorId || !groupId) continue;
		// Keep the stored key while any shared group under its coordinator still authorizes it.
		const sharedScope = sharedManagedScopeState(
			db,
			localDeviceId,
			peerDeviceId,
			coordinatorId,
			null,
			clean(peer.public_key),
		);
		if (sharedScope.state !== "not_authorized") continue;
		// The device keeps its Identity binding: only this policy-derived pairing ended.
		revoked += removePairingState(db, {
			localDeviceId,
			reason: "policy",
			pairings: [{ deviceId: peerDeviceId, coordinatorId, groupId }],
		}).syncPeers;
	}
	return revoked;
}

interface CoordinatorPeerRotation {
	peerDeviceId: string;
	coordinatorId: string;
	groupId: string;
	publicKey: string;
	fingerprint: string;
	previousPublicKey: string;
	previousFingerprint: string;
}

function loadRotatablePolicyPeer(db: Database, peerDeviceId: string, coordinatorId: string) {
	return db
		.prepare(
			`SELECT public_key, pinned_fingerprint FROM sync_peers
			 WHERE peer_device_id = ? AND discovered_via_coordinator_id = ?
			 AND trust_provenance = 'coordinator_policy'
			 AND claimed_local_actor = 0 AND actor_id IS NULL
			 AND pending_bootstrap_grant_id IS NULL`,
		)
		.get(peerDeviceId, coordinatorId) as
		| { public_key: string | null; pinned_fingerprint: string | null }
		| undefined;
}

function authorizedCoordinatorPeerRotation(
	db: Database,
	localDeviceId: string,
	peer: Record<string, unknown>,
): CoordinatorPeerRotation | null {
	const peerDeviceId = clean(peer.device_id);
	const coordinatorId = clean(peer.coordinator_id);
	const publicKey = clean(peer.public_key);
	const fingerprint = clean(peer.fingerprint);
	const groups = coordinatorPeerGroups(peer.groups);
	if (!peerDeviceId || peerDeviceId === localDeviceId || !coordinatorId || !groups) return null;
	if (!coordinatorPeerKeyMatchesFingerprint(publicKey, fingerprint)) return null;
	const previous = loadRotatablePolicyPeer(db, peerDeviceId, coordinatorId);
	if (!previous?.public_key || !previous.pinned_fingerprint) return null;
	if (!coordinatorPeerKeyMatchesFingerprint(previous.public_key, previous.pinned_fingerprint))
		return null;
	const authorized = sharedManagedScopeState(
		db,
		localDeviceId,
		peerDeviceId,
		coordinatorId,
		groups,
		publicKey,
	);
	if (authorized.state !== "authorized") return null;
	// Canonical aliases of the same key remain authorized and must not transfer retirement trust.
	const previousAuthorization = sharedManagedScopeState(
		db,
		localDeviceId,
		peerDeviceId,
		coordinatorId,
		null,
		previous.public_key,
	);
	if (previousAuthorization.state !== "not_authorized") return null;
	return {
		peerDeviceId,
		coordinatorId,
		groupId: authorized.groupId,
		publicKey,
		fingerprint,
		previousPublicKey: previous.public_key,
		previousFingerprint: previous.pinned_fingerprint,
	};
}

function replaceCoordinatorPeerTrust(
	db: Database,
	localDeviceId: string,
	rotation: CoordinatorPeerRotation,
): void {
	retainRetirementPeerTrust(db, { localDeviceId, peerDeviceId: rotation.peerDeviceId });
	// Only trust fields change: discovery cannot overwrite the peer's settings or runtime state.
	db.prepare(
		`UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?, discovered_via_group_id = ?
		 WHERE peer_device_id = ? AND discovered_via_coordinator_id = ?
		 AND public_key = ? AND pinned_fingerprint = ?
		 AND trust_provenance = 'coordinator_policy'
		 AND claimed_local_actor = 0 AND actor_id IS NULL
		 AND pending_bootstrap_grant_id IS NULL`,
	).run(
		rotation.publicKey,
		rotation.fingerprint,
		rotation.groupId,
		rotation.peerDeviceId,
		rotation.coordinatorId,
		rotation.previousPublicKey,
		rotation.previousFingerprint,
	);
}

function reconcileCoordinatorPeerTrust(
	db: Database,
	localDeviceId: string,
	peers: Record<string, unknown>[],
): number {
	return db
		.transaction(() => {
			const rotatedDevices = new Set<string>();
			for (const peer of peers) {
				const rotation = authorizedCoordinatorPeerRotation(db, localDeviceId, peer);
				if (!rotation) continue;
				replaceCoordinatorPeerTrust(db, localDeviceId, rotation);
				refreshRotatedCoordinatorPeerAddresses(db, rotation, peer);
				rotatedDevices.add(rotation.peerDeviceId);
			}
			revokeCoordinatorPeerTrust(db, localDeviceId);
			const remainingPeers = peers.filter((peer) => !rotatedDevices.has(clean(peer.device_id)));
			const trusted =
				rotatedDevices.size +
				trustCoordinatorPeersWithSharedManagedScopes(db, localDeviceId, remainingPeers);
			// After rotation and trust, so each statement is checked against the current pin.
			ingestCoordinatorTransportStatements(db, peers);
			return trusted;
		})
		.immediate();
}

function refreshRotatedCoordinatorPeerAddresses(
	db: Database,
	rotation: CoordinatorPeerRotation,
	peer: Record<string, unknown>,
): void {
	if (peer.stale) return;
	const row = db
		.prepare(
			`SELECT peer_device_id, pinned_fingerprint, addresses_json, manual_addresses_json,
			 last_success_address FROM sync_peers WHERE peer_device_id = ?`,
		)
		.get(rotation.peerDeviceId) as StoredCoordinatorPeerAddressRow;
	const addresses = new Map([
		[`${rotation.peerDeviceId}:${rotation.fingerprint}`, stringList(peer.addresses)],
	]);
	refreshCoordinatorPeerRow(row, addresses, (merged, manual, deviceId, fingerprint) => {
		db.prepare(
			`UPDATE sync_peers SET addresses_json = ?,
			 manual_addresses_json = COALESCE(manual_addresses_json, ?)
			 WHERE peer_device_id = ? AND pinned_fingerprint = ?`,
		).run(merged, manual, deviceId, fingerprint);
	});
}

export async function refreshAuthorizedCoordinatorPeerTrust(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
	options?: { keysDir?: string },
): Promise<{ peers: Record<string, unknown>[]; trusted: number }> {
	if (!coordinatorEnabled(config)) return { peers: [], trusted: 0 };
	const keysDir = options?.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const peers = await lookupCoordinatorPeers(store, config, { keysDir });
	refreshStoredCoordinatorPeerAddresses(store.db, peers);
	const trusted = reconcileCoordinatorPeerTrust(store.db, localDeviceId, peers);
	return { peers, trusted };
}

/** The removed device's own side: which groups answered `device_removed`, or that one accepted it. */
function recordRemovalNotice(db: Database, coordinatorId: string, lookup: PeerRemovalLookup): void {
	if (lookup.status === "checked") {
		clearCoordinatorDeviceRemoved(db, coordinatorId);
		return;
	}
	recordCoordinatorDeviceRemoved(db, { coordinatorId, groupIds: lookup.removedFromGroups });
}

/**
 * Applies the coordinator's answer about this device's pairings and bound
 * devices: a blocked or removed device loses its pairing, its sync progress, and
 * its binding. It runs on its own, so a group that rejects presence or peer
 * lookups can't block it. An unknown answer keeps every pairing until a later
 * check succeeds. A changed pairing generation invalidates the whole peer
 * answer. After a complete lookup the coordinator's removal number is stored
 * for the next presence update.
 */
/**
 * The removed IDs whose local access ends. An ID that is also still enrolled
 * stays only when the coordinator says the very key this device pinned is still
 * enabled under it: the removal was of another key. Without that evidence, as
 * from an older coordinator, the ID is removed as before, which fails closed.
 */
function provenRemovedDeviceIds(lookup: PeerRemovalLookup, localDeviceId: string): string[] {
	const keyEnrolled = new Set(lookup.keyEnrolled ?? []);
	return lookup.removed.filter(
		(deviceId) =>
			deviceId !== localDeviceId &&
			!(lookup.enrolled.includes(deviceId) && keyEnrolled.has(deviceId)),
	);
}

export async function removeCoordinatorRevokedPeers(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
	options?: { keysDir?: string },
): Promise<{
	revoked: number;
	removed: number;
	/** Devices the coordinator still holds an enrollment for. Nothing here acts on them. */
	enrolled: string[];
	status: PeerRevocationCheckStatus;
}> {
	if (!coordinatorEnabled(config))
		return { revoked: 0, removed: 0, enrolled: [], status: "unsupported" };
	const keysDir = options?.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const lookup = await fetchPeerRemovalLookup(store, config, { localDeviceId, keysDir });
	const db = store.db;
	const coordinatorId = buildBaseUrl(config.syncCoordinatorUrl);
	if (lookup.status !== "checked") {
		recordRemovalNotice(db, coordinatorId, lookup);
		return { revoked: 0, removed: 0, enrolled: [], status: lookup.status };
	}

	return db
		.transaction(() => {
			// Hold the write lock from the generation check through cleanup and acknowledgement.
			const generation = lookup.generation;
			if (generation === null || readPeerRemovalCheckState(db)?.generation !== generation) {
				return { revoked: 0, removed: 0, enrolled: [], status: "failed" as const };
			}
			recordRemovalNotice(db, coordinatorId, lookup);
			const revoked = removeRevokedPeers(db, localDeviceId, lookup.revoked);
			const removed = removePairingState(db, {
				localDeviceId,
				reason: "removed",
				deviceIds: provenRemovedDeviceIds(lookup, localDeviceId),
			}).syncPeers;
			if (lookup.removalSeq !== null) {
				storeAppliedRemovalSeq(db, { generation, removalSeq: lookup.removalSeq });
			}
			return { revoked, removed, enrolled: lookup.enrolled, status: lookup.status };
		})
		.immediate();
}

/**
 * Fetch the set of coordinator peer device IDs whose presence has expired.
 *
 * Returns an empty set when the coordinator is disabled or the lookup fails.
 * Intended as a best-effort preflight for the sync daemon — failures degrade
 * gracefully to the existing reactive shouldSkipOfflinePeer backoff.
 */
export async function fetchCoordinatorStalePeers(
	db: Database,
	dbPath: string,
	keysDir?: string,
	options?: { peers?: Record<string, unknown>[] },
): Promise<Set<string>> {
	// A caller that already looked peers up this tick passes that snapshot in.
	// Its addresses have been stored by refreshAuthorizedCoordinatorPeerTrust
	// already, so reusing it skips a second identical /v1/peers round trip and
	// a duplicate refreshStoredCoordinatorPeerAddresses write. The snapshot is
	// seconds old, which is well inside the tolerance of a best-effort offline
	// preflight.
	if (options?.peers) return coordinatorStalePeerKeys(options.peers);
	const config = readCoordinatorSyncConfig();
	if (!coordinatorEnabled(config)) return new Set();
	try {
		const peers = await lookupCoordinatorPeers({ db, dbPath }, config, { keysDir });
		refreshStoredCoordinatorPeerAddresses(db, peers);
		return coordinatorStalePeerKeys(peers);
	} catch {
		// Best-effort: if coordinator lookup fails, skip the optimization.
		return new Set();
	}
}

/**
 * Reduce a coordinator peer listing to the device IDs and pinned peer keys
 * whose presence has expired.
 *
 * Split out of fetchCoordinatorStalePeers so a caller holding a peer snapshot
 * can derive the same set without repeating the lookup.
 */
export function coordinatorStalePeerKeys(peers: Record<string, unknown>[]): Set<string> {
	// A device may appear under multiple fingerprints (key rotation, multi-group).
	// Skip device-wide only when all entries are stale, but also return pinned
	// peer keys so an old trusted fingerprint stays fail-closed even when the
	// same device id has a fresh replacement fingerprint.
	const freshDevices = new Set<string>();
	const staleDevices = new Set<string>();
	const freshPinnedPeers = new Set<string>();
	const stalePinnedPeers = new Set<string>();
	for (const peer of peers) {
		const deviceId = clean(peer.device_id);
		if (!deviceId) continue;
		const fingerprint = clean(peer.fingerprint);
		const pinnedPeerKey = fingerprint ? `${deviceId}:${fingerprint}` : "";
		if (peer.stale) {
			staleDevices.add(deviceId);
			if (pinnedPeerKey) stalePinnedPeers.add(pinnedPeerKey);
		} else {
			freshDevices.add(deviceId);
			if (pinnedPeerKey) freshPinnedPeers.add(pinnedPeerKey);
		}
	}
	// Remove any device that has at least one fresh entry
	for (const deviceId of freshDevices) {
		staleDevices.delete(deviceId);
	}
	for (const pinnedPeerKey of freshPinnedPeers) {
		stalePinnedPeers.delete(pinnedPeerKey);
	}
	return new Set([...staleDevices, ...stalePinnedPeers]);
}

export async function listCoordinatorReciprocalApprovals(
	store: MemoryStore,
	config: CoordinatorSyncConfig,
	options: { direction: "incoming" | "outgoing"; status?: string },
): Promise<CoordinatorReciprocalApproval[]> {
	if (!coordinatorEnabled(config)) return [];
	const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
	const [deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const baseUrl = buildBaseUrl(config.syncCoordinatorUrl);
	const merged = new Map<string, CoordinatorReciprocalApproval>();
	for (const groupId of config.syncCoordinatorGroups) {
		const params = new URLSearchParams({
			group_id: groupId,
			direction: options.direction,
			status: options.status?.trim() || "pending",
		});
		const url = `${baseUrl}/v1/reciprocal-approvals?${params.toString()}`;
		const headers = buildAuthHeaders({
			deviceId,
			dbPath: store.dbPath,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir,
		});
		const [status, response] = await requestJson("GET", url, {
			headers,
			timeoutS: Math.max(1, config.syncCoordinatorTimeoutS),
			redirect: "error",
		});
		if (status !== 200 || !response) {
			const detail = typeof response?.error === "string" ? response.error : "unknown";
			throw new Error(`coordinator reciprocal approval lookup failed (${status}: ${detail})`);
		}
		const items = Array.isArray(response.items) ? response.items : [];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const record = item as CoordinatorReciprocalApproval;
			const requestId = clean(record.request_id);
			if (!requestId) continue;
			merged.set(requestId, record);
		}
	}
	return [...merged.values()];
}

export async function createCoordinatorReciprocalApproval(
	store: MemoryStore,
	config: CoordinatorSyncConfig,
	options: {
		groupId: string;
		requestedDeviceId: string;
		expectedIncomingRequestId?: string;
	},
): Promise<CoordinatorReciprocalApproval> {
	if (!coordinatorEnabled(config)) throw new Error("Coordinator not configured.");
	const groupId = options.groupId.trim();
	const requestedDeviceId = options.requestedDeviceId.trim();
	const expectedIncomingRequestId = options.expectedIncomingRequestId?.trim();
	if (!groupId || !requestedDeviceId) {
		throw new Error("groupId and requestedDeviceId are required.");
	}
	if (options.expectedIncomingRequestId !== undefined && !expectedIncomingRequestId) {
		throw new Error("expectedIncomingRequestId must not be empty when provided.");
	}
	const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
	const [deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const baseUrl = buildBaseUrl(config.syncCoordinatorUrl);
	const url = `${baseUrl}/v1/reciprocal-approvals`;
	const payload = {
		group_id: groupId,
		requested_device_id: requestedDeviceId,
		...(expectedIncomingRequestId !== undefined
			? { expected_incoming_request_id: expectedIncomingRequestId }
			: {}),
	};
	const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");
	const headers = buildAuthHeaders({
		deviceId,
		dbPath: store.dbPath,
		method: "POST",
		url,
		bodyBytes,
		keysDir,
	});
	const [status, response] = await requestJson("POST", url, {
		headers,
		body: payload,
		bodyBytes,
		timeoutS: Math.max(1, config.syncCoordinatorTimeoutS),
		redirect: "error",
	});
	if (status !== 200 || !response || !response.request || typeof response.request !== "object") {
		const detail = typeof response?.error === "string" ? response.error : "unknown";
		if (status === 409 && detail === "reciprocal_approval_request_changed") {
			invalidateCoordinatorStatusCache(coordinatorStatusCacheKey(store, config));
			throw new CoordinatorReciprocalApprovalRequestChangedError();
		}
		throw new Error(`coordinator reciprocal approval create failed (${status}: ${detail})`);
	}
	invalidateCoordinatorStatusCache(coordinatorStatusCacheKey(store, config));
	return response.request as CoordinatorReciprocalApproval;
}

function indexReciprocalApprovalsByPeer(
	items: CoordinatorReciprocalApproval[],
	key: "requesting_device_id" | "requested_device_id",
): Map<string, CoordinatorReciprocalApproval> {
	const indexed = new Map<string, CoordinatorReciprocalApproval>();
	for (const item of items) {
		const deviceId = clean(item[key]);
		if (!deviceId) continue;
		indexed.set(deviceId, item);
	}
	return indexed;
}

/**
 * What a caller that keeps its own copy of the coordinator status needs to keep it
 * correct. `key` names the source: the database, coordinator URL, groups, device
 * identity and sync address, so a different source never shares a copy.
 * `generation` changes when an action, such as a reciprocal approval, invalidates the
 * status. `presenceRenewalMs` is how often a status read renews this device's
 * presence, so a copy must not be reused for longer than that.
 */
export function coordinatorStatusCacheIdentity(
	store: PresenceStoreLike,
	config: CoordinatorSyncConfig,
): { key: string; generation: number; presenceRenewalMs: number } {
	const key = coordinatorStatusCacheKey(store, config);
	return {
		key,
		generation: coordinatorStatusCacheGenerations.get(key) ?? 0,
		presenceRenewalMs: presenceRefreshIntervalMs(config),
	};
}

export async function coordinatorStatusSnapshot(
	store: MemoryStore,
	config: CoordinatorSyncConfig,
): Promise<Record<string, unknown>> {
	const currentPairedPeerCount = pairedPeerCount(store);
	if (!coordinatorEnabled(config)) {
		return {
			enabled: false,
			configured: false,
			sync_enabled: config.syncEnabled,
			coordinator_url: config.syncCoordinatorUrl || null,
			groups: config.syncCoordinatorGroups,
			paired_peer_count: currentPairedPeerCount,
		};
	}
	const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const cacheKey = coordinatorStatusCacheKey(store, config);
	const cacheGeneration = coordinatorStatusCacheGenerations.get(cacheKey) ?? 0;
	let now = Date.now();
	const cachedSnapshot = coordinatorStatusCache.get(cacheKey);
	if (cachedSnapshot && now < cachedSnapshot.nextRefreshAtMs) {
		const snapshot = structuredClone(cachedSnapshot.snapshot);
		await refreshCoordinatorPresenceStatus(store, config, snapshot, now);
		now = Date.now();
		if (snapshot.presence_status === "not_enrolled") {
			invalidateCoordinatorStatusCache(cacheKey);
			snapshot.fresh_peer_count = 0;
			snapshot.stale_peer_count = 0;
			snapshot.discovered_peer_count = 0;
			snapshot.discovered_devices = [];
			snapshot.reciprocal_approvals = { incoming: [], outgoing: [] };
			return {
				...snapshot,
				paired_peer_count: pairedPeerCount(store),
			};
		}
		if (now < cachedSnapshot.nextRefreshAtMs) {
			reconcileCoordinatorPeerTrust(store.db, localDeviceId, cachedSnapshot.discoveredPeers);
			return {
				...snapshot,
				paired_peer_count: pairedPeerCount(store),
			};
		}
	}
	const snapshot: Record<string, unknown> = {
		enabled: true,
		configured: true,
		sync_enabled: config.syncEnabled,
		coordinator_url: config.syncCoordinatorUrl,
		groups: config.syncCoordinatorGroups,
		paired_peer_count: currentPairedPeerCount,
		presence_status: "unknown",
		presence_error: null,
		advertised_addresses: [],
		fresh_peer_count: 0,
		stale_peer_count: 0,
		discovered_peer_count: 0,
		discovered_devices: [],
	};
	await refreshCoordinatorPresenceStatus(store, config, snapshot, now);
	let discoveredPeers: Record<string, unknown>[] = [];
	try {
		const { peers } = await refreshAuthorizedCoordinatorPeerTrust(store, config, { keysDir });
		discoveredPeers = structuredClone(peers);
		let incomingApprovals: CoordinatorReciprocalApproval[] = [];
		let outgoingApprovals: CoordinatorReciprocalApproval[] = [];
		try {
			incomingApprovals = await listCoordinatorReciprocalApprovals(store, config, {
				direction: "incoming",
			});
			outgoingApprovals = await listCoordinatorReciprocalApprovals(store, config, {
				direction: "outgoing",
			});
		} catch (error) {
			snapshot.reciprocal_approval_error = error instanceof Error ? error.message : String(error);
		}
		const incomingByPeer = indexReciprocalApprovalsByPeer(
			incomingApprovals,
			"requesting_device_id",
		);
		const outgoingByPeer = indexReciprocalApprovalsByPeer(outgoingApprovals, "requested_device_id");
		snapshot.discovered_peer_count = peers.length;
		snapshot.fresh_peer_count = peers.filter((peer) => !peer.stale).length;
		snapshot.stale_peer_count = peers.filter((peer) => Boolean(peer.stale)).length;
		snapshot.reciprocal_approvals = {
			incoming: incomingApprovals,
			outgoing: outgoingApprovals,
		};
		snapshot.discovered_devices = peers.map((peer) =>
			discoveredPeerStatus(peer, incomingByPeer, outgoingByPeer),
		);
	} catch (error) {
		snapshot.lookup_error = error instanceof Error ? error.message : String(error);
	}
	if (
		snapshot.presence_status !== "not_enrolled" &&
		!snapshot.lookup_error &&
		!snapshot.reciprocal_approval_error &&
		(coordinatorStatusCacheGenerations.get(cacheKey) ?? 0) === cacheGeneration
	) {
		coordinatorStatusCache.set(cacheKey, {
			snapshot: structuredClone(snapshot),
			discoveredPeers,
			nextRefreshAtMs: coordinatorStatusRefreshDeadline(Date.now(), discoveredPeers),
		});
	}
	return snapshot;
}

function discoveredPeerStatus(
	peer: Record<string, unknown>,
	incomingByPeer: ReadonlyMap<string, CoordinatorReciprocalApproval>,
	outgoingByPeer: ReadonlyMap<string, CoordinatorReciprocalApproval>,
) {
	const incoming = incomingByPeer.get(clean(peer.device_id));
	const outgoing = outgoingByPeer.get(clean(peer.device_id));
	return {
		device_id: peer.device_id,
		display_name: peer.display_name ?? null,
		fingerprint: peer.fingerprint ?? null,
		addresses: Array.isArray(peer.addresses) ? peer.addresses : [],
		groups: Array.isArray(peer.groups) ? peer.groups : [],
		last_seen_at: peer.last_seen_at ?? null,
		expires_at: peer.expires_at ?? null,
		stale: Boolean(peer.stale),
		needs_local_approval: Boolean(incoming),
		waiting_for_peer_approval: Boolean(outgoing),
		incoming_reciprocal_request_id: incoming?.request_id ?? null,
		outgoing_reciprocal_request_id: outgoing?.request_id ?? null,
	};
}

export async function listCoordinatorJoinRequests(
	config: CoordinatorSyncConfig,
): Promise<Record<string, unknown>[]> {
	const groupId = config.syncCoordinatorGroup || config.syncCoordinatorGroups[0] || "";
	if (!groupId || !config.syncCoordinatorUrl || !config.syncCoordinatorAdminSecret) return [];
	const url = `${buildBaseUrl(config.syncCoordinatorUrl)}/v1/admin/join-requests?group_id=${encodeURIComponent(groupId)}`;
	const [status, response] = await requestJson("GET", url, {
		headers: { "X-Codemem-Coordinator-Admin": config.syncCoordinatorAdminSecret },
		timeoutS: Math.max(1, config.syncCoordinatorTimeoutS),
	});
	if (status !== 200 || !response) return [];
	return Array.isArray(response.items)
		? response.items.filter(
				(item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
			)
		: [];
}
