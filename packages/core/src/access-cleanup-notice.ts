import { namedPlacementId } from "./memory-placement.js";
import type { ReplicationOp } from "./types.js";

/* What a cleanup notice says: an author's device tells others that a memory left a Space. */

export const ACCESS_CLEANUP_OP_TYPE = "access_cleanup";

export interface AccessCleanupPayload {
	cleanup_scope_id: string | null;
	reason: string | null;
	target_peer_device_id: string | null;
	/** The placement the notice ends, when that had an ID (memory-placement.ts). */
	placement_id: string | null;
}

export function cleanText(value: unknown): string | null {
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed.length > 0 ? trimmed : null;
}

export function parsePayload(payloadJson: string | null): Record<string, unknown> | null {
	if (!payloadJson?.trim()) return null;
	try {
		const parsed = JSON.parse(payloadJson) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function parseAccessCleanupPayload(op: ReplicationOp): AccessCleanupPayload {
	const payload = parsePayload(op.payload_json);
	return {
		cleanup_scope_id: cleanText(payload?.cleanup_scope_id ?? payload?.scope_id),
		reason: cleanText(payload?.reason),
		target_peer_device_id: cleanText(payload?.target_peer_device_id),
		placement_id: namedPlacementId(payload),
	};
}

export function accessCleanupTargetsPeer(op: ReplicationOp, peerDeviceId: string | null): boolean {
	const cleanup = parseAccessCleanupPayload(op);
	if (!cleanup.cleanup_scope_id) return false;
	return (
		cleanup.target_peer_device_id === null ||
		cleanup.target_peer_device_id === cleanText(peerDeviceId)
	);
}
