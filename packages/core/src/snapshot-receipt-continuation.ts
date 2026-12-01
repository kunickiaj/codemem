import type { Database } from "./db.js";
import {
	LEGACY_SOURCE_RECEIPT_FIELD,
	pinOutboundLegacySourceReceipt,
} from "./legacy-source-receipt.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import { tableExists } from "./schema-lookups.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";
import type { SyncMemorySnapshotItem } from "./types.js";

const TOKEN_PREFIX = "receipt-window-v1.";
const MAX_TOKEN_BYTES = 4096;
type Pin = NonNullable<ReturnType<typeof pinOutboundLegacySourceReceipt>>;

function decodeToken(token: string | null | undefined, scopeId: string) {
	if (!token?.startsWith(TOKEN_PREFIX)) return { cursor: token, proofs: [] };
	try {
		if (Buffer.byteLength(token) > MAX_TOKEN_BYTES) throw new TransferPausedError(scopeId);
		const decoded: unknown = JSON.parse(
			Buffer.from(token.slice(TOKEN_PREFIX.length), "base64url").toString("utf8"),
		);
		if (
			Array.isArray(decoded) &&
			decoded.length === 2 &&
			typeof decoded[0] === "string" &&
			Array.isArray(decoded[1]) &&
			decoded[1].length > 0
		) {
			return { cursor: decoded[0], proofs: decoded[1] as unknown[] };
		}
	} catch {
		throw new TransferPausedError(scopeId);
	}
	throw new TransferPausedError(scopeId);
}

function pinForDestination(
	db: Database,
	scopeId: string,
	author: string,
	proof: unknown,
	item?: { reassignment: unknown },
) {
	try {
		return pinOutboundLegacySourceReceipt(db, scopeId, author, proof, item);
	} catch (error) {
		// Only the requested destination may be named in a refusal.
		if (error instanceof TransferPausedError) throw new TransferPausedError(scopeId);
		throw error;
	}
}

function proofMetadata(payload: Record<string, unknown>): Record<string, unknown> {
	const metadata = payload.metadata_json;
	return metadata && typeof metadata === "object" && !Array.isArray(metadata)
		? (metadata as Record<string, unknown>)
		: {};
}

/**
 * Carry only proofs already sent. This lets later pages recheck exactly the sources those
 * receipts relied on without inspecting unrelated source history or revealing source IDs.
 */
export function openSnapshotReceiptWindow(
	db: Database,
	{ scopeId, author, token }: { scopeId: string; author: string; token?: string | null },
) {
	const { cursor, proofs } = decodeToken(token, scopeId);
	const pins = new Map<string, Pin["proof"]>();
	for (const proof of proofs) {
		const current = pinForDestination(db, scopeId, author, proof);
		const prior = proof as Pin["proof"];
		if (!current || current.proof.source_generation !== prior.source_generation)
			throw new TransferPausedError(scopeId);
		pins.set(current.sourceScopeId, current.proof);
	}
	return {
		cursor,
		prepare(item: SyncMemorySnapshotItem) {
			return prepareSnapshotReceipt(db, scopeId, author, item);
		},
		record(pin?: Pin) {
			if (pin) pins.set(pin.sourceScopeId, pin.proof);
		},
		continuation(next: string | null) {
			if (!next || !pins.size) return next;
			const token =
				TOKEN_PREFIX +
				Buffer.from(JSON.stringify([next, [...pins.values()]])).toString("base64url");
			if (Buffer.byteLength(token) > MAX_TOKEN_BYTES) throw new TransferPausedError(scopeId);
			return token;
		},
	};
}

function prepareSnapshotReceipt(
	db: Database,
	scopeId: string,
	author: string,
	item: SyncMemorySnapshotItem,
): { item: SyncMemorySnapshotItem; pin?: Pin } | null {
	if (item.op_type !== "upsert" || !item.payload_json) return { item };
	const payload = JSON.parse(item.payload_json) as Record<string, unknown>;
	const metadata = proofMetadata(payload);
	const proof = metadata[LEGACY_SOURCE_RECEIPT_FIELD];
	if (proof === undefined) return { item };
	if (memorySourceNamespace(item.entity_id) !== author || payload.origin_device_id !== author)
		return null;
	if (
		!tableExists(db, "memory_source_bindings") ||
		getVerifiedMemorySource(db, item.entity_id)?.sourceDeviceId !== author
	)
		throw new TransferPausedError(scopeId);
	// A later edit or a receipt for a different crossing cannot prove this move.
	const pin =
		item.clock_device_id === author
			? pinForDestination(db, scopeId, author, proof, {
					reassignment: metadata.last_scope_reassignment,
				})
			: null;
	if (!pin) {
		delete metadata[LEGACY_SOURCE_RECEIPT_FIELD];
		return { item: { ...item, payload_json: JSON.stringify(payload) } };
	}
	payload.metadata_json = { ...metadata, [LEGACY_SOURCE_RECEIPT_FIELD]: pin.proof };
	return { item: { ...item, payload_json: JSON.stringify(payload) }, pin };
}
