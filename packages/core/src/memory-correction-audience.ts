import { createHash } from "node:crypto";
import { readCoordinatorFreeStatus } from "./coordinator-free-attestation.js";
import { coordinatorConfigured, explicitlyPaired } from "./coordinator-free-lane.js";
import { deviceHasCoordinatorHistory } from "./coordinator-history.js";
import {
	type CoordinatorSyncConfig,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import {
	type CopyProjects,
	confirmedRecently,
	copyProjectsConflict,
	copySendRefusal,
	loadProjectSpaceRules,
	recordsMatchCopy,
} from "./project-space-send.js";
import {
	type EffectiveCachedScopeAuthorization,
	getCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
	getVerifiedScopeEnrollmentIdentity,
	loadCachedScope,
} from "./scope-membership-cache-read.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { resolveMemoryScopeId } from "./scope-stamping.js";
import type { MemoryStore } from "./store.js";
import { syncCopyContentAllowed } from "./sync-replication.js";

// Preview pairings only. Opening a sync channel could attest a store and is
// never part of reviewing a correction.
function directAudience(store: MemoryStore, projects: CopyProjects, keysDir?: string) {
	const { db, deviceId } = store;
	const scope = loadCachedScope(db, LOCAL_DEFAULT_SCOPE_ID);
	if (scope && (scope.authority_type !== "local" || scope.status !== "active"))
		throw new Error("memory not found");
	const configured = coordinatorConfigured(readCoordinatorSyncConfig());
	const peers = db
		.prepare(`SELECT peer_device_id, pinned_fingerprint FROM sync_peers
		WHERE peer_device_id != ? ORDER BY peer_device_id`)
		.all(deviceId) as {
		peer_device_id: string;
		pinned_fingerprint: string | null;
	}[];
	const pairs = peers.filter(
		({ peer_device_id: peer }) =>
			explicitlyPaired(db, peer) &&
			!deviceHasCoordinatorHistory(db, peer) &&
			syncCopyContentAllowed(db, projects, peer),
	);
	// The first connection can attest a new store and send the correction immediately.
	const held =
		configured ||
		!pairs.length ||
		!["standalone", "unattested"].includes(readCoordinatorFreeStatus(db, { keysDir }));
	return {
		space: null,
		devices: configured ? 0 : pairs.length,
		held,
		needsProjectConfirmation: false,
		evidence: { scope, configured, pairs },
	};
}

// Use the same review window as project filing. This never changes the
// authorization decision or treats a failed refresh as confirmation.
function recentlyConfirmed(
	current: EffectiveCachedScopeAuthorization,
	config: CoordinatorSyncConfig,
) {
	return (
		current.cacheStates.length === 1 &&
		current.cacheStates.every(
			(state) => !state.last_error && confirmedRecently(state.last_success_at, config),
		)
	);
}

function spaceAudience(
	store: MemoryStore,
	scopeId: string,
	projects: CopyProjects,
	memoryId: number,
) {
	const { db, deviceId } = store;
	const scope = loadCachedScope(db, scopeId);
	if (isProjectScopeWithdrawn(db, scopeId)) throw new Error("memory not found");
	if (!scope && scopeId === LEGACY_SHARED_REVIEW_SCOPE_ID)
		return { space: "Legacy shared review", devices: 0, held: true, evidence: null };
	if (
		scope?.status !== "active" ||
		(scopeId === LEGACY_SHARED_REVIEW_SCOPE_ID && scope.authority_type !== "local") ||
		!scope.label.trim() ||
		store.scanner.scan(scope.label).redacted !== scope.label
	)
		throw new Error("memory not found");
	if (scope.authority_type === "local")
		return { space: scope.label, devices: 0, held: true, evidence: scope };
	if (["manual", "invite"].includes(scope.authority_type)) {
		const current = getCachedScopeAuthorization(db, { scopeId, deviceId });
		if (!current.authorized) throw new Error("memory not found");
		return {
			space: scope.label,
			devices: 0,
			held: true,
			evidence: { scope, owner: current.membership },
		};
	}
	if (scope.authority_type !== "coordinator") throw new Error("memory not found");
	const config = readCoordinatorSyncConfig();
	const owner = getEffectiveCachedScopeAuthorization(db, { scopeId, deviceId });
	if (!owner.authorized || !recentlyConfirmed(owner, config)) throw new Error("memory not found");
	const members = spaceMembers(store, scopeId, projects, config);
	const rules = loadProjectSpaceRules(db, config);
	const copy = { scopeId, memoryId };
	return {
		space: scope.label,
		held: copySendRefusal(db, rules, copy) !== null,
		needsProjectConfirmation: !recordsMatchCopy(db, rules, copy),
		devices: members.filter((member) => member.included).length,
		evidence: {
			scope,
			owner: owner.membership,
			key: owner.keyId,
			identity: getVerifiedScopeEnrollmentIdentity(db, { scopeId, deviceId }),
			members,
		},
	};
}

function spaceMembers(
	store: MemoryStore,
	scopeId: string,
	projects: CopyProjects,
	config: CoordinatorSyncConfig,
) {
	const { db, deviceId } = store;
	const ids = db
		.prepare(`SELECT device_id FROM scope_memberships
		WHERE scope_id = ? AND device_id != ? AND status = 'active' ORDER BY device_id`)
		.pluck()
		.all(scopeId, deviceId) as string[];
	return ids.map((peer) => {
		const input = { scopeId, deviceId: peer };
		const current = getEffectiveCachedScopeAuthorization(db, input);
		// A missing proof must not look like a smaller verified audience.
		if (!current.authorized && getCachedScopeAuthorization(db, input).authorized)
			throw new Error("memory not found");
		if (current.authorized && !recentlyConfirmed(current, config))
			throw new Error("memory not found");
		return {
			membership: current.membership,
			key: current.keyId,
			identity: getVerifiedScopeEnrollmentIdentity(db, input),
			included: current.authorized && syncCopyContentAllowed(db, projects, peer),
		};
	});
}

export function correctionAudience(
	store: MemoryStore,
	id: number,
	projects: CopyProjects,
	keysDir?: string,
) {
	const { session_project: project } = projects;
	const scopeId = resolveMemoryScopeId(store.db, id);
	if (!scopeId) throw new Error("memory not found");
	const projectsConflict = copyProjectsConflict(projects);
	// Only a memory in a coordinator Space is checked against the Project records.
	const {
		space,
		devices,
		held: otherwiseHeld,
		needsProjectConfirmation = false,
		evidence,
	} = scopeId === LOCAL_DEFAULT_SCOPE_ID
		? directAudience(store, projects, keysDir)
		: spaceAudience(store, scopeId, projects, id);
	const held = otherwiseHeld || projectsConflict;
	// Only the comparison value leaves the store. It cannot authorize a write.
	const token = createHash("sha256")
		.update(JSON.stringify([id, store.deviceId, project, scopeId, held, evidence]))
		.digest("hex");
	return { space, devices, held, needsProjectConfirmation, projectsConflict, token };
}
