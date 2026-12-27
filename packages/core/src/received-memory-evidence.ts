import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import type { AuthorEvidence } from "./memory-author-decision.js";
import { recordFirstAuthorKey } from "./memory-author-keys.js";
import { certifiedContentSql, evidenceTriggersPresentSql } from "./memory-author-schema.js";
import { memoryCopyId } from "./memory-copy-provenance.js";
import { storedPlacementId } from "./memory-placement.js";
import { type ReceivedTagSource, receivedTagsText } from "./tags.js";

/*
 * What this device checked itself about who wrote a stored copy. It covers the copy as it was
 * stored then. A later write to its place, text, attribution or visibility ends it, also when an
 * earlier codemem makes that write (memory-author-schema.ts). It never allows a later arrival.
 */

const digest = (content: string) => createHash("sha256").update(content).digest("hex");

/** What evidence covers of the fields that an update leaves as they are when it has no value for them. */
const KEPT_FIELDS = [
	"title",
	"body_text",
	"tags_text",
	"visibility",
	"workspace_id",
	"workspace_kind",
	"origin_source",
	"trust_state",
] as const;

type KeptField = (typeof KEPT_FIELDS)[number];
type SentFields = { [Field in KeptField]?: string | null } & Omit<ReceivedTagSource, KeptField>;

/** Null when a list has an entry that can't be turned into text. That must not stop the update. */
function derivedTags(sent: SentFields): string | null {
	try {
		return receivedTagsText(sent);
	} catch {
		return null;
	}
}

/**
 * Whether the evidence for an update holds for the whole copy that results from it. It doesn't when
 * the update keeps a field that came without that same evidence. Tags are an exception when they are
 * exactly what this device derives from the update itself, as it does for a new copy that comes
 * without any. Ask before the update is written, with the payload as it will be stored.
 */
export function updateCoversCopy(
	db: Database,
	memoryId: number,
	sent: SentFields,
	evidence: AuthorEvidence,
): boolean {
	if (receivedEvidence(db, memoryId) && isEvidenceForCopy(db, memoryId, evidence)) return true;
	const held = db
		.prepare(`SELECT ${KEPT_FIELDS} FROM memory_items WHERE id = ?`)
		.get(memoryId) as Record<KeptField, string | null>;
	const keeps = (field: KeptField) =>
		field === "tags_text" ? !sent.tags_text?.trim() : sent[field] == null;
	const derives = (field: KeptField) =>
		field === "tags_text" && held.tags_text === derivedTags(sent);
	return KEPT_FIELDS.every((field) => !held[field] || !keeps(field) || derives(field));
}

/** Whether the recorded evidence, current or not, is the given one in every part. */
function isEvidenceForCopy(db: Database, memoryId: number, evidence: AuthorEvidence): boolean {
	const same = db.prepare(`SELECT 1 FROM received_memory_evidence JOIN memory_copy_identities
			USING (copy_id)
		WHERE memory_id = ? AND kind = ? AND creator_device_id IS ? AND creator_fingerprint IS ?
			AND voucher_device_id = ? AND voucher_fingerprint = ? AND pairing_instance_id = ?`);
	return (
		same.get(
			memoryId,
			evidence.kind,
			evidence.creatorDeviceId,
			evidence.creatorFingerprint,
			evidence.voucherDeviceId,
			evidence.voucherFingerprint,
			evidence.pairingInstanceId,
		) !== undefined
	);
}

/**
 * Records the evidence for a copy, in the transaction that stored it and after its text and its
 * placement ID are in place. The first text a device sends as the author also records the key it
 * uses, even if the text doesn't cover the whole copy.
 */
export function recordReceivedEvidence(
	db: Database,
	memoryId: number,
	evidence: AuthorEvidence,
	{ coversCopy = true } = {},
): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	if (coversCopy) recordCopyEvidence(db, memoryId, evidence);
	if (evidence.kind !== "own_device") recordFirstAuthorKey(db, evidence.voucherDeviceId);
}

function recordCopyEvidence(db: Database, memoryId: number, evidence: AuthorEvidence): void {
	const row = db
		.prepare(`SELECT ${certifiedContentSql("memory")} AS content, COALESCE(rev, 0) AS rev, updated_at
			FROM memory_items AS memory WHERE id = ?`)
		.get(memoryId) as { content: string; rev: number; updated_at: string } | undefined;
	if (!row) throw new Error("memory_author_copy_missing");
	// One statement with the check, so nothing is written that no trigger would end.
	db.prepare(`INSERT OR REPLACE INTO received_memory_evidence(copy_id, kind, creator_device_id,
		creator_fingerprint, voucher_device_id, voucher_fingerprint, pairing_instance_id,
		placement_id, rev, updated_at, content_digest, recorded_at)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${evidenceTriggersPresentSql()}`).run(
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
}

interface EvidenceRow {
	memoryId: number;
	copy_id: string;
	content_digest: string;
	content: string;
}

/**
 * Has `change` store a person with the memories that have none and that this device and key vouched
 * for, and records the same evidence for the ones it returns, because the change ends it. It gets
 * only memories that the evidence still covers.
 *
 * Reads and writes with a few statements for all of them, because there can be tens of thousands.
 */
export function changeUnnamedWithEvidence(
	db: Database,
	voucher: { deviceId: string; fingerprint: string },
	change: (memoryIds: number[]) => number[],
): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const vouched = db.prepare(`SELECT evidence.*, memory.id AS memoryId,
			${certifiedContentSql("memory")} AS content
		FROM received_memory_evidence AS evidence
		JOIN memory_copy_identities AS copy USING (copy_id)
		JOIN memory_items AS memory ON memory.id = copy.memory_id
		LEFT JOIN memory_copy_placements AS placement USING (copy_id)
		WHERE voucher_device_id = ? AND voucher_fingerprint = ?
			AND COALESCE(TRIM(memory.actor_id), '') = ''
			AND evidence.placement_id IS placement.placement_id AND ${evidenceTriggersPresentSql()}`);
	const covered = new Map<number, Omit<EvidenceRow, "content" | "memoryId">>();
	for (const row of vouched.iterate(voucher.deviceId, voucher.fingerprint)) {
		const { memoryId, content, ...evidence } = row as EvidenceRow;
		if (evidence.content_digest === digest(content)) covered.set(memoryId, evidence);
	}
	const read = db
		.prepare(`SELECT ${certifiedContentSql("memory")} FROM memory_items AS memory WHERE id = ?`)
		.pluck();
	let insert: ReturnType<Database["prepare"]> | undefined;
	for (const memoryId of change([...covered.keys()])) {
		const evidence = covered.get(memoryId);
		if (!evidence) throw new Error("memory_author_copy_missing");
		const row = { ...evidence, content_digest: digest(read.get(memoryId) as string) };
		const names = Object.keys(row);
		insert ??= db.prepare(`INSERT OR REPLACE INTO received_memory_evidence(${names})
			VALUES (${names.map((name) => `@${name}`)})`);
		insert.run(row);
	}
}

export interface ReceivedEvidence {
	kind: AuthorEvidence["kind"];
	creatorDeviceId: string | null;
	/** Null when the creator is this device or isn't proven. */
	creatorFingerprint: string | null;
	voucherDeviceId: string;
	voucherFingerprint: string;
}

/** The evidence for a stored copy while it still covers what is stored, or null. Reads only. */
export function receivedEvidence(db: Database, memoryId: number): ReceivedEvidence | null {
	// One statement, so another process can't replace the copy between its evidence and its text.
	const stored = db
		.prepare(`SELECT evidence.kind, evidence.creator_device_id AS creatorDeviceId,
			evidence.creator_fingerprint AS creatorFingerprint,
			evidence.voucher_device_id AS voucherDeviceId,
			evidence.voucher_fingerprint AS voucherFingerprint, evidence.content_digest,
			${certifiedContentSql("memory")} AS content
			FROM memory_items AS memory
			JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			JOIN received_memory_evidence AS evidence USING (copy_id)
			LEFT JOIN memory_copy_placements AS placement USING (copy_id)
			WHERE memory.id = ? AND evidence.placement_id IS placement.placement_id
				AND ${evidenceTriggersPresentSql()}`)
		.get(memoryId) as (ReceivedEvidence & { content_digest: string; content: string }) | undefined;
	if (!stored || stored.content_digest !== digest(stored.content)) return null;
	const { content_digest: _digest, content: _content, ...evidence } = stored;
	return evidence;
}
