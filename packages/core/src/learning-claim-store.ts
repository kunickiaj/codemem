/**
 * Local storage for already vetted references. Use the device database with
 * foreign keys enabled. Callers can group writes in a single SQLite transaction.
 */
/** Storage primitives only. Learning callers must use `beginLearningAccess` for authorization and erasure bindings. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "better-sqlite3";
import { LEARNING_RESTART_CURSOR } from "./learning-checkpoint-restart.js";
import type { LearningSignal, LearningSpan } from "./learning-signals.js";

/** References only. This seam does not verify eligibility, resolve spans, or count roots. */
export interface LearningProvenance extends LearningSignal {
	sessionKey: string | null;
}

export interface LearningClaimRevisionInput {
	claimKey: string;
	claimRev: number;
	source: LearningProvenance;
}

export interface LearningClaimRevision extends LearningClaimRevisionInput {
	revisionId: string;
}

/** A versioned conjunction of conditions. Null means no condition on that dimension. */
export interface LearningApplicability {
	version: number;
	taskKey: string | null;
	projectKey: string | null;
	branch: string | null;
	tool: string | null;
	/** Version constraint interpreted by the caller, never evaluated here. */
	toolVersion: string | null;
	environment: string | null;
	/** UTC, inclusive. */
	validFrom: string;
	/** UTC, exclusive. Null leaves the end unspecified. */
	validUntil: string | null;
}

export interface LearningClaimEvidenceInput {
	stance: "supports" | "opposes";
	source: LearningProvenance;
}

export interface LearningClaimEvidence extends LearningClaimEvidenceInput {
	evidenceId: string;
}

export interface LearningClaimRelationship {
	fromRevisionId: string;
	toRevisionId: string;
	kind: "reinforces" | "qualifies" | "contradicts" | "supersedes" | "resolves";
	/** Evidence attached to fromRevisionId. */
	evidenceId: string;
	/** A machine-readable reason, never a quote or excerpt. */
	reasonCode: string;
}

export interface LearningCheckpointKey {
	processorKey: string;
	scopeKey: string;
}

export interface LearningCheckpoint {
	generation: number;
	cursorKey: string | null;
}

function checkLabel(value: string): void {
	if (
		typeof value !== "string" ||
		!value.length ||
		value !== value.trim() ||
		value.includes("\0") ||
		Buffer.from(value, "utf8").toString("utf8") !== value
	) {
		throw new Error("learning_store_invalid_label");
	}
}

function checkLabels(values: readonly (string | null)[]): void {
	for (const value of values) {
		if (value !== null) checkLabel(value);
	}
}

function checkIsoTimestamp(value: string): void {
	const date = new Date(value);
	if (!/^\d{4}-/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString() !== value) {
		throw new Error("learning_store_invalid_timestamp");
	}
}

function storedIndex(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error("learning_store_invalid_index");
	}
	// SQLite stores negative zero as zero. Compare retries in the stored form.
	return value + 0;
}

type IdPart = string | number | null;

function localId(parts: readonly IdPart[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function spanKey(span: LearningSpan): readonly IdPart[] {
	return [span.memoryImportKey, span.memoryRev, span.field, span.start, span.end];
}

type ProvenanceRow = LearningSpan & Omit<LearningProvenance, "span">;

const PROVENANCE_COLUMNS = `
	memory_import_key AS memoryImportKey, memory_rev AS memoryRev, field,
	span_start AS start, span_end AS end, session_key AS sessionKey, event_id AS eventId,
	root_interaction_id AS rootInteractionId, origin`;

function toProvenanceRow(source: LearningProvenance): ProvenanceRow {
	const { span, sessionKey, eventId, rootInteractionId, origin } = source;
	const { memoryImportKey, memoryRev, field, start, end } = span;
	checkLabel(memoryImportKey);
	checkLabels([sessionKey, eventId, rootInteractionId]);
	return {
		memoryImportKey,
		memoryRev: storedIndex(memoryRev),
		field,
		start: storedIndex(start),
		end: storedIndex(end),
		sessionKey,
		eventId,
		rootInteractionId,
		origin,
	};
}

function fromProvenanceRow(row: ProvenanceRow): LearningProvenance {
	const {
		memoryImportKey,
		memoryRev,
		field,
		start,
		end,
		sessionKey,
		eventId,
		rootInteractionId,
		origin,
	} = row;
	return {
		span: { memoryImportKey, memoryRev, field, start, end },
		sessionKey,
		eventId,
		rootInteractionId,
		origin,
	};
}

/** Exact retries leave the first row intact. A reused key with different facts is an error. */
function insertImmutable<Row extends object>(
	db: Database,
	row: Row,
	insertSql: string,
	readSql: string,
): void {
	db.transaction(() => {
		if (db.prepare(insertSql).run(row).changes) return;
		if (!isDeepStrictEqual(db.prepare(readSql).get(row), row)) {
			throw new Error("learning_store_conflicting_retry");
		}
	}).immediate();
}

const REVISION_COLUMNS = `
	revision_id AS revisionId, claim_key AS claimKey, claim_rev AS claimRev, ${PROVENANCE_COLUMNS}`;

export function recordLearningClaimRevision(
	db: Database,
	input: LearningClaimRevisionInput,
): string {
	const { claimKey, source } = input;
	checkLabel(claimKey);
	const claimRev = storedIndex(input.claimRev);
	const provenance = toProvenanceRow(source);
	const revisionId = localId(["claim-revision", claimKey, claimRev, ...spanKey(provenance)]);
	insertImmutable(
		db,
		{ revisionId, claimKey, claimRev, ...provenance },
		`INSERT INTO learning_claim_revisions (
			revision_id, claim_key, claim_rev, memory_import_key, memory_rev, field,
			span_start, span_end, session_key, event_id, root_interaction_id, origin
		) VALUES (
			@revisionId, @claimKey, @claimRev, @memoryImportKey, @memoryRev, @field,
			@start, @end, @sessionKey, @eventId, @rootInteractionId, @origin
		) ON CONFLICT (revision_id) DO NOTHING`,
		`SELECT ${REVISION_COLUMNS} FROM learning_claim_revisions WHERE revision_id = @revisionId`,
	);
	return revisionId;
}

export function readLearningClaimRevisions(
	db: Database,
	claimKey: string,
): LearningClaimRevision[] {
	type Row = Omit<LearningClaimRevision, "source"> & ProvenanceRow;
	const rows = db
		.prepare<[string], Row>(
			`SELECT ${REVISION_COLUMNS} FROM learning_claim_revisions
		 WHERE claim_key = ? ORDER BY claim_rev, revision_id`,
		)
		.all(claimKey);
	return rows.map((row) => ({
		revisionId: row.revisionId,
		claimKey: row.claimKey,
		claimRev: row.claimRev,
		source: fromProvenanceRow(row),
	}));
}

/** Exact lookup. Unlike reading a claim history, this reads at most one row. */
export function readLearningClaimRevision(
	db: Database,
	revisionId: string,
): LearningClaimRevision | null {
	type Row = Omit<LearningClaimRevision, "source"> & ProvenanceRow;
	const row = db
		.prepare<[string], Row>(
			`SELECT ${REVISION_COLUMNS} FROM learning_claim_revisions WHERE revision_id = ?`,
		)
		.get(revisionId);
	if (!row) return null;
	return {
		revisionId: row.revisionId,
		claimKey: row.claimKey,
		claimRev: row.claimRev,
		source: fromProvenanceRow(row),
	};
}

const APPLICABILITY_COLUMNS = `
	version, task_key AS taskKey, project_key AS projectKey, branch, tool,
	tool_version AS toolVersion, environment, valid_from AS validFrom, valid_until AS validUntil`;

export function recordLearningApplicability(
	db: Database,
	revisionId: string,
	condition: LearningApplicability,
): void {
	const {
		version,
		taskKey,
		projectKey,
		branch,
		tool,
		toolVersion,
		environment,
		validFrom,
		validUntil,
	} = condition;
	checkLabels([taskKey, projectKey, branch, tool, toolVersion, environment]);
	checkIsoTimestamp(validFrom);
	if (validUntil !== null) checkIsoTimestamp(validUntil);
	insertImmutable(
		db,
		{
			revisionId,
			version,
			taskKey,
			projectKey,
			branch,
			tool,
			toolVersion,
			environment,
			validFrom,
			validUntil,
		},
		`INSERT INTO learning_claim_applicability (
			revision_id, version, task_key, project_key, branch, tool, tool_version,
			environment, valid_from, valid_until
		) VALUES (
			@revisionId, @version, @taskKey, @projectKey, @branch, @tool, @toolVersion,
			@environment, @validFrom, @validUntil
		) ON CONFLICT (revision_id, version) DO NOTHING`,
		`SELECT revision_id AS revisionId, ${APPLICABILITY_COLUMNS} FROM learning_claim_applicability
		 WHERE revision_id = @revisionId AND version = @version`,
	);
}

export function readLearningApplicability(
	db: Database,
	revisionId: string,
): LearningApplicability[] {
	return db
		.prepare<[string], LearningApplicability>(
			`SELECT ${APPLICABILITY_COLUMNS} FROM learning_claim_applicability
		 WHERE revision_id = ? ORDER BY version`,
		)
		.all(revisionId);
}

const EVIDENCE_COLUMNS = `evidence_id AS evidenceId, stance, ${PROVENANCE_COLUMNS}`;

export function recordLearningClaimEvidence(
	db: Database,
	revisionId: string,
	input: LearningClaimEvidenceInput,
): string {
	const { stance, source } = input;
	const provenance = toProvenanceRow(source);
	const evidenceId = localId(["evidence", stance, ...spanKey(provenance), provenance.eventId]);
	insertImmutable(
		db,
		{ revisionId, evidenceId, stance, ...provenance },
		`INSERT INTO learning_claim_evidence (
			revision_id, evidence_id, stance, memory_import_key, memory_rev, field,
			span_start, span_end, session_key, event_id, root_interaction_id, origin
		) VALUES (
			@revisionId, @evidenceId, @stance, @memoryImportKey, @memoryRev, @field,
			@start, @end, @sessionKey, @eventId, @rootInteractionId, @origin
		) ON CONFLICT (revision_id, evidence_id) DO NOTHING`,
		`SELECT revision_id AS revisionId, ${EVIDENCE_COLUMNS} FROM learning_claim_evidence
		 WHERE revision_id = @revisionId AND evidence_id = @evidenceId`,
	);
	return evidenceId;
}

export function readLearningClaimEvidence(
	db: Database,
	revisionId: string,
): LearningClaimEvidence[] {
	type Row = Omit<LearningClaimEvidence, "source"> & ProvenanceRow;
	const rows = db
		.prepare<[string], Row>(
			`SELECT ${EVIDENCE_COLUMNS} FROM learning_claim_evidence
		 WHERE revision_id = ? ORDER BY evidence_id`,
		)
		.all(revisionId);
	return rows.map((row) => ({
		evidenceId: row.evidenceId,
		stance: row.stance,
		source: fromProvenanceRow(row),
	}));
}

const RELATIONSHIP_COLUMNS = `
	from_revision_id AS fromRevisionId, to_revision_id AS toRevisionId, kind,
	evidence_id AS evidenceId, reason_code AS reasonCode`;

export function recordLearningClaimRelationship(
	db: Database,
	relationship: LearningClaimRelationship,
): void {
	const { fromRevisionId, toRevisionId, kind, evidenceId, reasonCode } = relationship;
	checkLabel(reasonCode);
	if (!/^[a-z][a-z0-9_]{0,63}$/.test(reasonCode)) {
		throw new Error("learning_store_invalid_reason_code");
	}
	insertImmutable(
		db,
		{ fromRevisionId, toRevisionId, kind, evidenceId, reasonCode },
		`INSERT INTO learning_claim_relationships (
			from_revision_id, to_revision_id, kind, evidence_id, reason_code
		) VALUES (@fromRevisionId, @toRevisionId, @kind, @evidenceId, @reasonCode)
		 ON CONFLICT (from_revision_id, to_revision_id, kind, evidence_id) DO NOTHING`,
		`SELECT ${RELATIONSHIP_COLUMNS} FROM learning_claim_relationships
		 WHERE from_revision_id = @fromRevisionId AND to_revision_id = @toRevisionId
		 AND kind = @kind AND evidence_id = @evidenceId`,
	);
}

// Expiry prevents withdrawal, so readers must not rely on active alone.
// Leave ambiguous scopes in conflict checks. Only a single expired scope
// proves that an endpoint no longer participates in an active replacement.
export const UNEXPIRED_REPLACEMENT_SQL = `NOT EXISTS (
	SELECT 1 FROM learning_claim_applicability a
	WHERE a.revision_id IN (from_revision_id,to_revision_id)
	GROUP BY a.revision_id HAVING count(*)=1 AND max(a.valid_until)<=?
)`;

export function readLearningClaimRelationships(
	db: Database,
	fromRevisionId: string,
): LearningClaimRelationship[] {
	return db
		.prepare<[string], LearningClaimRelationship>(
			`SELECT ${RELATIONSHIP_COLUMNS} FROM learning_claim_relationships
		 WHERE from_revision_id = ? ORDER BY to_revision_id, kind, evidence_id`,
		)
		.all(fromRevisionId);
}

export function readLearningCheckpoint(
	db: Database,
	key: LearningCheckpointKey,
): LearningCheckpoint | null {
	const checkpoint =
		db
			.prepare<LearningCheckpointKey, LearningCheckpoint>(
				`SELECT generation, cursor_key AS cursorKey FROM learning_checkpoints
		 WHERE processor_key = @processorKey AND scope_key = @scopeKey`,
			)
			.get(key) ?? null;
	return checkpoint?.cursorKey === LEARNING_RESTART_CURSOR
		? { generation: checkpoint.generation, cursorKey: null }
		: checkpoint;
}

/** Use generation 0 for a new checkpoint. An exact retry of the last write is a no-op. */
export function advanceLearningCheckpoint(
	db: Database,
	key: LearningCheckpointKey,
	advance: { expectedGeneration: number; cursorKey: string },
): "advanced" | "unchanged" | "conflict" {
	const { processorKey, scopeKey } = key;
	const { expectedGeneration, cursorKey } = advance;
	checkLabel(processorKey);
	checkLabel(scopeKey);
	checkLabel(cursorKey);
	if (cursorKey === LEARNING_RESTART_CURSOR) throw new Error("learning_store_reserved_cursor");
	if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
		throw new Error("learning_store_invalid_checkpoint_generation");
	}
	return db
		.transaction(() => {
			const current = readLearningCheckpoint(db, key);
			const generation = expectedGeneration + 1;
			if (current?.generation === generation && current.cursorKey === cursorKey) return "unchanged";
			if ((current?.generation ?? 0) !== expectedGeneration) return "conflict";
			db.prepare(
				`INSERT INTO learning_checkpoints (processor_key, scope_key, generation, cursor_key)
			 VALUES (@processorKey, @scopeKey, @generation, @cursorKey)
			 ON CONFLICT (processor_key, scope_key) DO UPDATE
			 SET generation = excluded.generation, cursor_key = excluded.cursor_key`,
			).run({ processorKey, scopeKey, generation, cursorKey });
			return "advanced";
		})
		.immediate();
}
