import type { Database } from "better-sqlite3";
import { compiledRead } from "./compiled-read.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { readSpaceReadDenials } from "./space-read-denials.js";

export interface ScopeVisibilityOptions {
	/** Public key of the runtime's actual signing key, not an enrolled DB row. */
	expectedPublicKey?: string;
	/** Read-only key loader, called once only when coordinator candidates exist. */
	loadExpectedPublicKey?: () => string | undefined;
}

function resolveVisibilityPublicKey(
	memberScopes: Array<{ scope_id: string | null; authority_type: string }>,
	options: ScopeVisibilityOptions,
): string | undefined {
	if (options.expectedPublicKey != null) return options.expectedPublicKey;
	if (!memberScopes.some((row) => row.scope_id != null && row.authority_type === "coordinator"))
		return undefined;
	return options.loadExpectedPublicKey?.();
}

/**
 * Resolve readable scopes once per request. Coordinator membership SQL lists
 * candidates only; retained proof must match the supplied actual signing key.
 * Unknown scopes deny, while local/manual/invite scopes retain existing rules.
 * A Space whose coordinator refuses this device is left out (`space-read-denials.ts`).
 * NULL scopes remain the filter's dedicated local-default branch.
 */
export function resolveVisibleScopeIds(
	db: Database,
	deviceId: string,
	options: ScopeVisibilityOptions = {},
): string[] {
	const visible = new Set<string>(["", LOCAL_DEFAULT_SCOPE_ID, LEGACY_SHARED_REVIEW_SCOPE_ID]);
	const localScopes = compiledRead(
		db,
		`SELECT scope_id
			 FROM replication_scopes
			 WHERE status = 'active' AND authority_type = 'local'`,
	).all() as Array<{ scope_id: string | null }>;
	for (const row of localScopes) {
		if (row.scope_id != null) visible.add(row.scope_id);
	}
	const memberScopes = compiledRead(
		db,
		`SELECT sm.scope_id AS scope_id, rs.authority_type
			 FROM scope_memberships sm
			 JOIN replication_scopes rs ON rs.scope_id = sm.scope_id
			 WHERE sm.device_id = ?
			   AND sm.status = 'active'
			   AND rs.status = 'active'
			   AND sm.membership_epoch >= rs.membership_epoch`,
	).all(deviceId) as Array<{ scope_id: string | null; authority_type: string }>;
	const expectedPublicKey = resolveVisibilityPublicKey(memberScopes, options);
	const mayRead = coordinatorSpaceCheck(db, deviceId, expectedPublicKey);
	for (const row of memberScopes) {
		if (row.scope_id == null) continue;
		if (["local", "manual", "invite"].includes(row.authority_type)) {
			visible.add(row.scope_id);
			continue;
		}
		if (row.authority_type === "coordinator" && mayRead(row.scope_id)) visible.add(row.scope_id);
	}
	return [...visible];
}

/**
 * Asks whether this device's access to a Space is known to have ended, or to never have been given.
 * False while it isn't known: the Space has no record here, its coordinator hasn't answered, the last
 * refresh failed, or the proof or a rule on this device is being renewed.
 */
export function endedAccessCheck(
	db: Database,
	deviceId: string,
): (scopeId: string | null) => boolean {
	const denials = readSpaceReadDenials(db, deviceId);
	return (scopeId) => {
		if (!deviceId.trim() || !scopeId?.trim()) return false;
		const access = getEffectiveCachedScopeAuthorization(db, { deviceId, scopeId });
		const { scope, membership, cacheStates } = access;
		if (!scope) return false;
		if (scope.status !== "active" || membership?.status === "revoked") return true;
		if (scope.authority_type === "local") return false;
		if (membership) return access.authorized && denials.reasonFor(access) !== null;
		return cacheStates.some((state) => state.last_success_at && !state.last_error);
	};
}

/** Whether this device has proven access to a coordinator's Space that the coordinator didn't end. */
function coordinatorSpaceCheck(
	db: Database,
	deviceId: string,
	expectedPublicKey: string | null | undefined,
): (scopeId: string) => boolean {
	if (!expectedPublicKey?.trim()) return () => false;
	const denials = readSpaceReadDenials(db, deviceId);
	return (scopeId) => {
		const authorization = getEffectiveCachedScopeAuthorization(db, {
			deviceId,
			scopeId,
			expectedPublicKey,
		});
		return authorization.authorized && denials.reasonFor(authorization) === null;
	};
}
