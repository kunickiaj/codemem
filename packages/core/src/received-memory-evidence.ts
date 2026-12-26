import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import type { AuthorEvidence } from "./memory-author-decision.js";
import { recordFirstAuthorKey } from "./memory-author-keys.js";
import { certifiedContentSql, evidenceTriggersPresentSql } from "./memory-author-schema.js";
import { memoryCopyId } from "./memory-copy-provenance.js";
import { storedPlacementId } from "./memory-placement.js";

/*
 * What this device checked itself about who wrote a stored copy. It covers the copy as it was
 * stored then. A later write to its place, text, attribution or visibility ends it, also when an
 * earlier codemem makes that write (memory-author-schema.ts). It never allows a later arrival.
 */

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

/**
 * Records the evidence for a copy, in the transaction that stored it and after its text and its
 * placement ID are in place. The first text a device sends as the author also records the key it uses.
 */
export function recordReceivedEvidence(
	db: Database,
	memoryId: number,
	evidence: AuthorEvidence,
): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const row = db
		.prepare(`SELECT ${certifiedContentSql("memory")} AS content, COALESCE(rev, 0) AS rev, updated_at
			FROM memory_items AS memory WHERE id = ?`)
		.get(memoryId) as { content: string; rev: number; updated_at: string } | undefined;
	if (!row) throw new Error("memory_author_copy_missing");
	db.prepare(`INSERT OR REPLACE INTO received_memory_evidence(copy_id, kind, creator_device_id,
		creator_fingerprint, voucher_device_id, voucher_fingerprint, pairing_instance_id,
		placement_id, rev, updated_at, content_digest, recorded_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		memoryCopyId(db, memoryId),
		evidence.kind,
		evidence.creatorDeviceId,
		evidence.creatorFingerprint,
		evidence.voucherDeviceId,
		evidence.voucherFingerprint,
		evidence.pairingInstanceId,
		storedPlacementId(db, memoryId),
		row.rev,
		row.updated_at,
		digest(row.content),
		new Date().toISOString(),
	);
	if (evidence.kind !== "own_device") recordFirstAuthorKey(db, evidence.voucherDeviceId);
}

export interface ReceivedEvidence {
	kind: AuthorEvidence["kind"];
	creatorDeviceId: string | null;
	voucherDeviceId: string;
}

/** The evidence for a stored copy while it still covers what is stored, or null. Reads only. */
export function receivedEvidence(db: Database, memoryId: number): ReceivedEvidence | null {
	// One statement, so another process can't replace the copy between its evidence and its text.
	const stored = db
		.prepare(`SELECT evidence.kind, evidence.creator_device_id AS creatorDeviceId,
			evidence.voucher_device_id AS voucherDeviceId, evidence.content_digest,
			${certifiedContentSql("memory")} AS content
			FROM memory_items AS memory
			JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			JOIN received_memory_evidence AS evidence USING (copy_id)
			LEFT JOIN memory_copy_placements AS placement USING (copy_id)
			WHERE memory.id = ? AND evidence.placement_id IS placement.placement_id
				AND ${evidenceTriggersPresentSql()}`)
		.get(memoryId) as (ReceivedEvidence & { content_digest: string; content: string }) | undefined;
	if (!stored || stored.content_digest !== digest(stored.content)) return null;
	const { kind, creatorDeviceId, voucherDeviceId } = stored;
	return { kind, creatorDeviceId, voucherDeviceId };
}
