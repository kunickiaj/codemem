/**
 * Sync protocol capability negotiation helpers.
 *
 * Capability is intentionally separate from protocol_version. The wire protocol
 * remains version 2 while peers advertise how much of the future scope-aware
 * sync contract they understand.
 */

/** The sync protocol a peer's status must name before anything else is exchanged with it. */
export const SYNC_PROTOCOL_VERSION = "2";

/** How a peer's status differs from this build's sync protocol, or null when they match. */
export function syncProtocolMismatch(status: Record<string, unknown>): string | null {
	const named = String(status.protocol_version ?? "missing");
	if (named === SYNC_PROTOCOL_VERSION) return null;
	return `peer protocol mismatch (expected ${SYNC_PROTOCOL_VERSION}, got ${named})`;
}

export const SYNC_CAPABILITY_HEADER = "X-Codemem-Sync-Capability";

export const SYNC_FEATURES_HEADER = "X-Codemem-Sync-Features";
export const SYNC_AUTHORIZATION_REFRESH_HEADER = "X-Codemem-Refresh-Authorization";
export const SYNC_FEATURES = [
	"reassign_scope",
	"relay",
	"relay_aware",
	"peer_removal_check",
	"project_boundary_migration_v1",
	"author_statement_v1",
] as const;
// `relay_aware` marks a build that reports `relay` truthfully, so a peer can tell "this device
// runs no relay client" from "this device predates the `relay` feature". `relay` itself is
// advertised only by a viewer that runs a relay client; see `setLocalSyncFeature`.
// `peer_removal_check` marks a build that asks the coordinator about removed peers at each
// refresh and reports `applied_removal_seq` in presence. A build without it never drops a
// removed peer's pairing. `author_statement_v1` marks a build that signs the versions it wrote.
// The list stays sorted, as `setLocalSyncFeature` keeps it.
export const LOCAL_SYNC_FEATURES: SyncFeature[] = [
	"author_statement_v1",
	"peer_removal_check",
	"project_boundary_migration_v1",
	"reassign_scope",
	"relay_aware",
];

/**
 * The features a push body names. A push is held to a size limit, and a peer reads whether this
 * device signs from its status, so that name stays out.
 */
export const pushSyncFeatures = (): SyncFeature[] =>
	LOCAL_SYNC_FEATURES.filter((feature) => feature !== "author_statement_v1");

/**
 * Turn a locally advertised feature on or off for this process. The viewer calls
 * this for `relay` once it knows whether it runs a relay client, before any peer
 * exchange, so status replies and outbound headers describe this device truthfully.
 */
export function setLocalSyncFeature(feature: SyncFeature, enabled: boolean): void {
	const index = LOCAL_SYNC_FEATURES.indexOf(feature);
	if (enabled && index < 0) LOCAL_SYNC_FEATURES.push(feature);
	if (!enabled && index >= 0) LOCAL_SYNC_FEATURES.splice(index, 1);
	LOCAL_SYNC_FEATURES.sort();
}

/** `aware` and `enforcing` were advertised by releases that can no longer connect. */
export type SyncCapability = "unsupported" | "aware" | "enforcing" | "scoped";
export type SyncFeature = (typeof SYNC_FEATURES)[number];

export function normalizeSyncFeatures(value: unknown): SyncFeature[] {
	const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	return [
		...new Set(
			values
				.map((item) => String(item).trim().toLowerCase())
				.filter((item): item is SyncFeature => SYNC_FEATURES.includes(item as SyncFeature)),
		),
	].toSorted();
}

export function supportsSyncFeature(value: unknown, feature: SyncFeature): boolean {
	return normalizeSyncFeatures(value).includes(feature);
}

/**
 * Sent on every status reply, request header and signed push body. Released 0.52.0
 * peers require `scoped` before they use a device for per-Space sync or Project
 * sharing, so this must keep being advertised.
 */
export const LOCAL_SYNC_CAPABILITY: SyncCapability = "scoped";
