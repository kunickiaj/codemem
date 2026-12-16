import type { SignedManagedTransferPage } from "./managed-transfer-boundary.js";
import { SYNC_PAGE_MAX_BYTES } from "./sync-replication.js";

/** Base64 expansion plus room for the signature, timestamp, and JSON keys. */
export const MANAGED_TRANSFER_MAX_WIRE_BYTES = Math.ceil(SYNC_PAGE_MAX_BYTES / 3) * 4 + 512;

export function decodeManagedTransferEnvelope(
	value: Record<string, unknown> | null,
): SignedManagedTransferPage | null {
	if (
		!value ||
		typeof value.page !== "string" ||
		typeof value.timestamp !== "string" ||
		typeof value.signature !== "string" ||
		value.page.length > MANAGED_TRANSFER_MAX_WIRE_BYTES
	)
		return null;
	const bytes = Buffer.from(value.page, "base64");
	if (bytes.length > SYNC_PAGE_MAX_BYTES || bytes.toString("base64") !== value.page) return null;
	return { bytes, timestamp: value.timestamp, signature: value.signature };
}
