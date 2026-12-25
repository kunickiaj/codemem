import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { Database } from "./db.js";
import { type DeliveryDenial, refusals, spaceDecision } from "./delivery-decision.js";
import * as schema from "./schema.js";
import { type CachedScopeAuthorization, loadCachedScope } from "./scope-membership-cache-read.js";
import type { SyncCapability } from "./sync-capability.js";
import {
	DEFAULT_SYNC_SCOPE_ID,
	getReplicationCursor,
	getSyncResetState,
	SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
} from "./sync-replication.js";

export const SYNC_SCOPE_QUERY_PARAM = "scope_id";

// An absent signing key must not turn into an unbound managed-cache lookup.
function scopeSigningKey(publicKey: string | null | undefined): string {
	return publicKey ?? "";
}

export type SyncScopeRequestMode = "legacy" | "scoped";
export type SyncScopeResetReason =
	| "missing_scope"
	| "unsupported_scope"
	| "stale_epoch"
	| "scope_inactive";

export interface SyncScopeRequestOk {
	ok: true;
	mode: SyncScopeRequestMode;
	scope_id: string | null;
}

/**
 * `transfer_paused`: a transitioned group's transfer window is closed on this
 * device. It is not a reset. The peer keeps its cursors and asks again later.
 */
export type SyncScopeRefusalReason = SyncScopeResetReason | "transfer_paused";

/** The error and status a peer answers with while the transfer window is closed. */
export const TRANSFER_PAUSED_ERROR = "transfer_paused";
export const TRANSFER_PAUSED_STATUS = 503;

/** Whether a peer answered that its transfer window is closed. */
export function isTransferPausedReply(
	status: number,
	payload: Record<string, unknown> | null | undefined,
): boolean {
	return status === TRANSFER_PAUSED_STATUS && payload?.error === TRANSFER_PAUSED_ERROR;
}

export interface SyncScopeRequestError {
	ok: false;
	reason: SyncScopeRefusalReason;
}

export type SyncScopeRequest = SyncScopeRequestOk | SyncScopeRequestError;

export interface SyncResetBoundaryShape {
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
	retained_floor_cursor: string | null;
}

/**
 * Parse a sync scope request and validate it against caller authorization.
 *
 * The server verifies both the local device and the calling peer are active,
 * current-epoch members of the requested scope before accepting. Failed
 * authorization maps to wire reasons that the client can act on:
 * - `missing_scope`: scope unknown, inactive, or caller is not a member.
 * - `stale_epoch`: caller membership exists but epoch is behind authority.
 * - `scope_inactive`: scope membership was revoked or scope is closed.
 *
 * Callers that pass no scope_id continue to be served via the legacy default
 * scope path.
 */
export function parseSyncScopeRequest(
	value: unknown,
	provided: boolean,
	context?: {
		db?: Database;
		localDeviceId?: string | null;
		localSigningPublicKey?: string | null;
		peerDeviceId?: string | null;
		authenticatedPeerSigningKey?: string | null;
	},
): SyncScopeRequest {
	if (!provided) {
		return { ok: true, mode: "legacy", scope_id: null };
	}

	const scopeId = typeof value === "string" ? value.trim() : "";
	if (!scopeId) {
		return { ok: false, reason: "missing_scope" };
	}

	const db = context?.db;
	const localDeviceId = context?.localDeviceId?.trim();
	const peerDeviceId = context?.peerDeviceId?.trim();
	if (!db || !localDeviceId || !peerDeviceId) {
		// The route did not thread the authentication context through. Fail closed.
		return { ok: false, reason: "missing_scope" };
	}

	const local = spaceDecision(db, {
		deviceId: localDeviceId,
		scopeId,
		key: { expectedPublicKey: scopeSigningKey(context.localSigningPublicKey) },
	});
	const localReason = scopeResetReason(refusals(local, SERVED_TODAY));
	if (localReason) return { ok: false, reason: localReason };

	const peer = spaceDecision(db, {
		deviceId: peerDeviceId,
		scopeId,
		key: { expectedPublicKey: scopeSigningKey(context.authenticatedPeerSigningKey) },
	});
	const peerReason = scopeResetReason(refusals(peer, SERVED_TODAY));
	if (peerReason) return { ok: false, reason: peerReason };
	if (peer.answer === "unavailable") return { ok: false, reason: "transfer_paused" };

	return { ok: true, mode: "scoped", scope_id: scopeId };
}

/** Peers may read a Space whose kind of manager this version does not know. */
const SERVED_TODAY: readonly DeliveryDenial[] = ["unknown_authority"];

/** The reset reason for a gate's refusals, or null when it has none. The first one decides. */
export function scopeResetReason(denials: readonly DeliveryDenial[]): SyncScopeResetReason | null {
	const [denial] = denials;
	if (!denial) return null;
	if (denial === "older_epoch") return "stale_epoch";
	return denial === "revoked" || denial === "space_inactive" ? "scope_inactive" : "missing_scope";
}

/**
 * Map a cached scope authorization result to a wire reset reason, or null
 * when the caller is fully authorized for the scope.
 */
export function scopeAuthorizationFailureReason(
	authorization: CachedScopeAuthorization,
): SyncScopeResetReason | null {
	if (authorization.scope?.authority_type === "local") return "missing_scope";
	if (authorization.authorized) return null;

	switch (authorization.state) {
		case "stale_epoch":
			return "stale_epoch";
		case "revoked":
		case "scope_inactive":
			return "scope_inactive";
		default:
			return "missing_scope";
	}
}

/**
 * The reason a peer is told when a scope is denied. Whether this device knows the scope,
 * holds it inactive, at an older epoch or under another authority is not the peer's to
 * learn, so all of those get the same answer. The precise reason stays in local diagnostics.
 */
export const PEER_FACING_SCOPE_REFUSAL: SyncScopeResetReason = "missing_scope";

export function addSyncScopeToBoundary<T extends SyncResetBoundaryShape>(
	boundary: T,
	scopeId: string | null,
): T & { scope_id: string | null } {
	return { ...boundary, scope_id: scopeId };
}

export function syncScopeResetRequiredPayload(
	boundary: SyncResetBoundaryShape,
	reason: SyncScopeResetReason,
	syncCapability: SyncCapability,
	scopeId?: string | null,
): SyncResetBoundaryShape & {
	error: "reset_required";
	reset_required: true;
	sync_capability: SyncCapability;
	reason: SyncScopeResetReason;
	scope_id: string | null;
} {
	return {
		error: "reset_required",
		reset_required: true,
		sync_capability: syncCapability,
		reason,
		...addSyncScopeToBoundary(boundary, scopeId ?? null),
	};
}

/**
 * Authorized-scope entry advertised on /v1/status when both peers negotiate
 * the `scoped` capability. Each entry carries the per-scope reset boundary
 * (`sync_reset_state_v2` row) so the client can immediately request that
 * scope's snapshot or incremental ops without an extra round trip.
 */
export interface AuthorizedScopeEntry {
	scope_id: string;
	label: string;
	authority_type: string;
	membership_epoch: number;
	sync_reset: SyncResetBoundaryShape & { scope_id: string | null };
	/**
	 * The `created_at|op_id` cursor of the last op this device applied from the
	 * calling peer in this Space, or null. Only the authenticated peer's own
	 * cursor is reported. A peer that pushes can start after it.
	 */
	applied_cursor?: string | null;
}

/**
 * Enumerate scopes the calling peer is authorized to sync with the local
 * device, suitable for advertising on /v1/status under scoped capability.
 *
 * Inclusion rule: a scope is returned when
 * - it exists in `replication_scopes` with status `active`, and
 * - both the local device and the peer device have active membership rows
 *   in `scope_memberships`, and
 * - the scope's `authority_type` is not `local`.
 *
 * The legacy `local-default` scope is intentionally excluded. Scoped peers
 * still run the legacy default-scope path alongside per-scope sync to handle
 * pre-Spaces data, so listing it here would duplicate work and require new
 * code paths in the loaders to emit "explicit" default-scope rows.
 *
 * The returned `sync_reset` value is the per-scope boundary; calling
 * `getSyncResetState(db, scope_id)` lazily creates a row if one does not
 * exist yet so first-time scopes get a stable generation/snapshot_id.
 */
export function listAuthorizedScopesForPeer(
	db: Database,
	options: {
		localDeviceId: string;
		peerDeviceId: string;
		localSigningPublicKey?: string | null;
		authenticatedPeerSigningKey?: string | null;
		scopeId?: string;
	},
): AuthorizedScopeEntry[] {
	const memberships = listAuthorizedScopeMembershipsForPeer(db, options).filter(
		(scope) => options.scopeId === undefined || scope.scope_id === options.scopeId,
	);
	return memberships.map((scope) => {
		const reset = getSyncResetState(db, scope.scope_id);
		const [appliedCursor] = getReplicationCursor(db, options.peerDeviceId, scope.scope_id);
		return {
			...scope,
			applied_cursor: appliedCursor,
			sync_reset: {
				scope_id: scope.scope_id,
				generation: reset.generation,
				snapshot_id: reset.snapshot_id,
				baseline_cursor: reset.baseline_cursor,
				retained_floor_cursor: reset.retained_floor_cursor,
			},
		};
	});
}

// Diagnostics need membership and cursor reads, not creation of reset boundaries.
function listAuthorizedScopeMembershipsForPeer(
	db: Database,
	options: Parameters<typeof listAuthorizedScopesForPeer>[1],
): Omit<AuthorizedScopeEntry, "sync_reset">[] {
	const localDeviceId = options.localDeviceId.trim();
	const peerDeviceId = options.peerDeviceId.trim();
	if (!localDeviceId || !peerDeviceId || localDeviceId === peerDeviceId) {
		return [];
	}

	const d = drizzle(db, { schema });
	const localMemberships = d
		.select({
			scope_id: schema.scopeMemberships.scope_id,
			membership_epoch: schema.scopeMemberships.membership_epoch,
		})
		.from(schema.scopeMemberships)
		.where(
			and(
				eq(schema.scopeMemberships.device_id, localDeviceId),
				eq(schema.scopeMemberships.status, "active"),
			),
		)
		.all();

	if (localMemberships.length === 0) return [];

	const entries: Omit<AuthorizedScopeEntry, "sync_reset">[] = [];
	for (const local of localMemberships) {
		const scopeId = local.scope_id;
		if (!scopeId || scopeId === DEFAULT_SYNC_SCOPE_ID) continue;
		// This decision also refuses a Space this device left, so it is not advertised.
		const localKey = { expectedPublicKey: scopeSigningKey(options.localSigningPublicKey) };
		const localAnswer = spaceDecision(db, { deviceId: localDeviceId, scopeId, key: localKey });
		if (refusals(localAnswer, SERVED_TODAY).length > 0) continue;

		const peerKey = { expectedPublicKey: scopeSigningKey(options.authenticatedPeerSigningKey) };
		const peerAnswer = spaceDecision(db, { deviceId: peerDeviceId, scopeId, key: peerKey });
		if (peerAnswer.answer === "unavailable" || refusals(peerAnswer, SERVED_TODAY).length > 0)
			continue;
		const scope = loadCachedScope(db, scopeId);
		if (!scope) continue;

		entries.push({
			scope_id: scopeId,
			label: scope.label,
			authority_type: scope.authority_type,
			membership_epoch: Number(scope.membership_epoch ?? local.membership_epoch ?? 0),
		});
	}

	entries.sort((a, b) => a.scope_id.localeCompare(b.scope_id));
	return entries;
}

/**
 * Per-Space sync state for a given peer, suitable for both the CLI status
 * display and the `/api/sync/status` / `/api/sync/peers` viewer payload.
 *
 * Renders the intersection of local + peer scope memberships against the
 * per-scope cursor state stored in `replication_cursors_v2`. Consumers use
 * this surface to show "synced / pending" per Space instead of the legacy
 * peer-level `last_sync=ok`, which is the diagnostic gap that hid the
 * codemem-ruu6 regression while ~18k scoped rows silently failed to
 * replicate.
 *
 * Returns an empty array when local device identity has not yet been
 * initialized or when there is no membership overlap.
 */
export interface PerPeerScopeSyncEntry {
	scope_id: string;
	label: string;
	authority_type: string;
	membership_epoch: number;
	last_applied_cursor: string | null;
	last_acked_cursor: string | null;
	bootstrapped: boolean;
}

export function listPerPeerScopeSyncState(
	db: Database,
	options: {
		localDeviceId: string | null;
		peerDeviceId: string;
		localSigningPublicKey?: string | null;
		authenticatedPeerSigningKey?: string | null;
	},
): PerPeerScopeSyncEntry[] {
	const localDeviceId = options.localDeviceId?.trim() ?? "";
	const peerDeviceId = options.peerDeviceId.trim();
	if (!localDeviceId || !peerDeviceId) return [];
	const scopes = listAuthorizedScopeMembershipsForPeer(db, {
		...options,
		localDeviceId,
		peerDeviceId,
	});
	const readCursor = db.prepare(
		`SELECT last_applied_cursor, last_acked_cursor FROM replication_cursors_v2
		 WHERE peer_device_id = ? AND scope_id = ?`,
	);
	return scopes.map((scope) => {
		const cursor = readCursor.get(peerDeviceId, scope.scope_id) as
			| { last_applied_cursor: string | null; last_acked_cursor: string | null }
			| undefined;
		const lastApplied = cursor?.last_applied_cursor ?? null;
		const lastAcked = cursor?.last_acked_cursor ?? null;
		const hasNullBaselineBootstrapMarker =
			lastAcked === SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER;
		return {
			scope_id: scope.scope_id,
			label: scope.label,
			authority_type: scope.authority_type,
			membership_epoch: scope.membership_epoch,
			last_applied_cursor: lastApplied,
			last_acked_cursor: hasNullBaselineBootstrapMarker ? null : lastAcked,
			bootstrapped: lastApplied != null || hasNullBaselineBootstrapMarker,
		};
	});
}
