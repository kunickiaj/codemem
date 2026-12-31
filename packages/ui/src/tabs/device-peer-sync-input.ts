import type { SyncPeer } from "../lib/state";
import type { DevicePeerSyncInput } from "./devices";

function safeRecentOps(value: number | undefined): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** What Devices shows about one peer's sync, from the peer the sync status reports. */
export function devicePeerSyncInput(
	peer: SyncPeer,
	statusAvailable: boolean,
): DevicePeerSyncInput[] {
	const deviceId = String(peer.peer_device_id ?? "").trim();
	if (!deviceId) return [];
	const rawStatus = peer.has_error ? "error" : peer.status?.sync_status;
	const status = ["ok", "error", "stale"].includes(rawStatus ?? "")
		? (rawStatus as DevicePeerSyncInput["status"])
		: "unknown";
	return [
		{
			deviceId,
			paired: peer.pinned === true,
			status,
			lastSyncAt: peer.last_sync_at ?? peer.status?.last_sync_at ?? null,
			recentIn: safeRecentOps(peer.recent_ops?.in),
			recentOut: safeRecentOps(peer.recent_ops?.out),
			syncHealth: peer.sync_health,
			statusAvailable,
			directSyncRefusal: peer.direct_sync_refusal ?? null,
			updateHint: peer.update_hint ?? null,
			waiting: peer.waiting ?? null,
			unapplied: peer.unapplied ?? null,
			unappliedEarlier: peer.unapplied_earlier ?? null,
		},
	];
}
