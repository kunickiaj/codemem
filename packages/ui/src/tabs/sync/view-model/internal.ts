/* Internal helpers shared across the view-model modules. cleanText
 * and normalizeDisplayName are the text normalizers used for diffing
 * peer/actor names; friendlyDeviceFallback produces a short stable
 * fallback when neither local nor coordinator names are available. The
 * peer-error classifiers centralise the "is this message 401 /
 * connectivity failure" checks used by the trust + UI status
 * derivations. */

import type { PeerLike } from "./types";

export function cleanText(value: unknown): string {
	return String(value ?? "").trim();
}

export function normalizeDisplayName(value: unknown): string {
	return cleanText(value).replace(/\s+/g, " ").toLowerCase();
}

export function friendlyDeviceFallback(deviceId: string): string {
	const cleanId = cleanText(deviceId);
	return cleanId ? cleanId.slice(0, 8) : "Unnamed device";
}

export function peerErrorText(peer: PeerLike): string {
	return cleanText(peer?.last_error).toLowerCase();
}

export function isUnauthorizedPeerError(errorText: string): boolean {
	return errorText.includes("401") && errorText.includes("unauthorized");
}

export function isConnectivityPeerError(errorText: string): boolean {
	return ["timeout", "connection refused", "unreachable", "aborted", "all addresses failed"].some(
		(fragment) => errorText.includes(fragment),
	);
}

/**
 * Codes this device's sync names when it refuses to sync with a peer directly.
 * Each is this device's own decision at the last attempt, so it is current even
 * when nothing has synced for a while. Longer codes come first, so a code is
 * never read as one it starts with.
 */
export const DIRECT_SYNC_REFUSALS = [
	"noise_required_https",
	"https_not_allowed",
	"address_has_path",
	"peer_key_missing",
	"legacy_not_allowed",
	"noise_required",
] as const;

export type DirectSyncRefusal = (typeof DIRECT_SYNC_REFUSALS)[number];

/** The refusal an error names for any address, or null. A refusal wins over an unreachable address. */
export function directSyncRefusal(errorText: string): DirectSyncRefusal | null {
	return (
		DIRECT_SYNC_REFUSALS.find((code) => new RegExp(`(?:^|[\\s|])${code}:`).test(errorText)) ?? null
	);
}
