import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Statement } from "better-sqlite3";
import { buildFilterClausesWithContext } from "./filters.js";
import {
	advanceLearningCheckpoint,
	type LearningApplicability,
	type LearningClaimEvidenceInput,
	type LearningClaimRelationship,
	type LearningClaimRevisionInput,
	type LearningProvenance,
	readLearningApplicability,
	readLearningCheckpoint,
	readLearningClaimEvidence,
	readLearningClaimRelationships,
	readLearningClaimRevision,
	readLearningClaimRevisions,
	recordLearningApplicability,
	recordLearningClaimEvidence,
	recordLearningClaimRelationship,
	recordLearningClaimRevision,
} from "./learning-claim-store.js";
import {
	CONFIRMATION_EVENT_PREFIX,
	confirmationScope,
	findConfirmationCandidate,
	findConfirmationEvent,
	findConfirmationRevision,
	findConfirmationSource,
	insertConfirmation,
	isConfirmationScopeCurrent,
	type LearningConfirmationIds,
	type LearningConfirmationInput,
	normalizeConfirmation,
	standingCandidateIds,
} from "./learning-confirmation-store.js";
import {
	type CorrectionScope,
	correctionDimensions,
	nextPassageDecision,
	type PassageCorrection,
	readPassageDecision,
	writePassageDecision,
} from "./learning-correction-store.js";
import { learningProcessorKey, SHADOW_LEARNING_PROCESSOR } from "./learning-retry-schema.js";
import type { LearningEventLink, LearningSignal, LearningSpan } from "./learning-signals.js";
import { hasRecordedLocalCreation } from "./memory-creation-provenance.js";
import { deliverableMemoryIds } from "./memory-reads.js";
import { retainedMemoryTombstoneClock } from "./memory-tombstones.js";
import {
	beginPackDelivery,
	captureDeliveryProof,
	type PackDeliveryGuard,
	type PackDeliveryStore,
} from "./pack-worker/pack-delivery-proof.js";
import { repositoryIdentitySql } from "./project.js";
import { tableExists } from "./schema-lookups.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { ownershipFilterContext } from "./search.js";

type SourceSelection = { confirmedReceiptsOnly?: true };
type HandoffOptions = SourceSelection & { skipProcessor?: string };

type CheckpointAdvance = Parameters<typeof advanceLearningCheckpoint>[2] & {
	processorKey: string;
	scanned?: ScanRow;
	retry?: null;
};

type StoredRetry = {
	id: number;
	rev: number;
	failures: number;
	at?: number;
	bindingStamp: string;
};
type RetryState = Omit<StoredRetry, "bindingStamp"> & { bindingStamp?: string };
type RetryFallback = { inherited: RetryState; firstFailure: StoredRetry };

export interface LearningBatch {
	claim: LearningClaimRevisionInput;
	sourceProofs: readonly string[];
	evidence?: readonly LearningClaimEvidenceInput[];
	applicability?: readonly LearningApplicability[];
	relationships?: readonly (Omit<LearningClaimRelationship, "fromRevisionId" | "evidenceId"> & {
		evidenceIndex: number;
	})[];
	checkpoint?: CheckpointAdvance;
}

export type LearningScanPosition = readonly [updatedAt: string, id: number];
export type LearningSourceRevision = Pick<LearningSpan, "memoryImportKey" | "memoryRev">;

type ScanRow = LearningSourceRevision & { id: number; updatedAt: string };
type SourcePointer = LearningSourceRevision | LearningSpan;

type SourceRow = {
	id: number;
	session_id: number;
	rev: number;
	title: string;
	narrative: string | null;
	body_text: string;
	visibility: string | null;
	session_key: string | null;
};

type LearningLineage = Pick<LearningProvenance, "eventId" | "rootInteractionId">;

export type LearningObservationProof = LearningSourceRevision & {
	stamp: string;
	lineages: readonly LearningLineage[];
};
export type LearningSourceProof = {
	source: LearningProvenance;
	proof: string;
	confirmationScope?: LearningApplicability;
	skipProcessor?: string;
};
type StartHandoff<T> = (
	text: string,
	proof: LearningSourceProof,
) => T extends PromiseLike<unknown> ? never : T;

const REPOSITORY = repositoryIdentitySql("sessions.metadata_json");
const UNAVAILABLE = "learning_sources_unavailable";

/**
 * Internal, local-only seam for a single request. `repositoryIdentity` is the exact
 * recorded repository identity of the destination, never a basename or search
 * filter. Callers must supply it from the trusted working context.
 */
export function beginLearningAccess(
	store: PackDeliveryStore,
	repositoryIdentity: string,
	ownerGuard?: PackDeliveryGuard,
) {
	return new LearningAccess(store, repositoryIdentity, ownerGuard);
}

const PROGRESS_PREFIX = "shadow-progress:";
const PREVIEW_ANCHOR_OWNER = "0".repeat(64);

class LearningAccess {
	private readonly db;
	private readonly guard: PackDeliveryGuard;
	private readonly storeId: string;
	private readonly actor: string;
	private readonly owner: string;
	private readonly trainingOwner: string;
	private sourceQuery?: Statement<unknown[], SourceRow>;
	private foreignRevisionQuery?: Statement;
	private erasureQuery?: Statement;

	constructor(
		private readonly store: PackDeliveryStore,
		private readonly repositoryIdentity: string,
		ownerGuard?: PackDeliveryGuard,
	) {
		this.db = store.db;
		this.guard = ownerGuard ?? beginPackDelivery(store);
		ownerGuard?.assertCurrent();
		const proof = captureDeliveryProof(store);
		ownerGuard?.assertCurrent();
		const storeId = this.db
			.prepare("SELECT store_id FROM store_identity WHERE id = 1")
			.pluck()
			.get();
		if (typeof storeId !== "string" || !storeId || !repositoryIdentity.trim())
			throw new Error(UNAVAILABLE);
		this.storeId = storeId;
		this.actor = proof.actorId;
		this.owner = this.token("learning-owner", proof, repositoryIdentity);
		this.trainingOwner = this.token("training-history", proof);
	}

	private token(...parts: unknown[]) {
		return createHmac("sha256", this.storeId).update(JSON.stringify(parts)).digest("hex");
	}

	private storageKey(claimKey: string) {
		return this.token("learning-claim", this.owner, claimKey);
	}

	private checkpointKey(processorKey: string) {
		return { processorKey: learningProcessorKey(this.storeId, processorKey), scopeKey: this.owner };
	}

	private prepareSourceQuery(clauses: readonly string[]) {
		const sql = `SELECT memory_items.id, memory_items.session_id, memory_items.rev, memory_items.title,
			 memory_items.narrative, memory_items.body_text, memory_items.visibility,
			 sessions.import_key AS session_key
			 FROM memory_items JOIN sessions ON sessions.id = memory_items.session_id
			 WHERE memory_items.import_key = ? AND memory_items.rev = ?
			 AND memory_items.active = 1 AND memory_items.deleted_at IS NULL
			 AND memory_items.actor_id = ? AND memory_items.origin_device_id = ? AND memory_items.scope_id = ?
			 AND ${REPOSITORY} = ? AND ${clauses.join(" AND ")} LIMIT 2`;
		// Ownership can change the SQL shape as well as the bound values.
		if (this.sourceQuery?.source !== sql)
			this.sourceQuery = this.db.prepare<unknown[], SourceRow>(sql);
		return this.sourceQuery;
	}

	private hasForeignRevision(key: string) {
		if (!tableExists(this.db, "memory_foreign_revisions")) return false;
		this.foreignRevisionQuery ??= this.db.prepare(
			"SELECT 1 FROM memory_foreign_revisions WHERE entity_id = ?",
		);
		return this.foreignRevisionQuery.get(key) !== undefined;
	}

	private sourceRow(
		span: SourcePointer,
		receiptScope?: LearningApplicability,
	): SourceRow | undefined {
		const canRead = () => !receiptScope || isConfirmationScopeCurrent(receiptScope);
		if (!canRead()) return;
		const { memoryImportKey, memoryRev } = span;
		const { clauses, params } = buildFilterClausesWithContext(
			{ ownership_scope: "mine" },
			ownershipFilterContext(this.store),
		);
		if (!canRead()) return;
		const query = this.prepareSourceQuery(clauses);
		if (!canRead()) return;
		const rows = query.all(
			memoryImportKey,
			memoryRev,
			this.actor,
			this.store.deviceId,
			LOCAL_DEFAULT_SCOPE_ID,
			this.repositoryIdentity,
			...params,
		);
		const row = rows[0];
		if (!row || rows.length !== 1) return;
		if (!hasRecordedLocalCreation(this.db, memoryImportKey)) return;
		if (this.hasForeignRevision(memoryImportKey)) return;
		const tombstone = retainedMemoryTombstoneClock(
			this.db,
			memoryImportKey,
			LOCAL_DEFAULT_SCOPE_ID,
			this.store.deviceId,
		);
		if (tombstone && tombstone[0] >= memoryRev) return;
		if ("field" in span && !containsSpan(row, span)) return;
		return row;
	}

	private eligibleSource(
		span: SourcePointer,
		lineage: LearningLineage,
		receiptScope?: LearningApplicability,
	) {
		if (
			[lineage.eventId, lineage.rootInteractionId].some(
				(id) => id !== null && typeof id !== "string",
			)
		)
			return null;
		const row = this.sourceRow(span, receiptScope);
		if (!row) return null;
		const sourceToken = this.token("learning-source", span.memoryImportKey);
		const replayTokens = this.replayTokens(lineage);
		if (this.isErased([sourceToken, ...replayTokens])) return null;
		const sourceStamp = this.token("learning-source-state", row);
		const refs = replayTokens.map((eventToken) => ({
			memoryId: row.id,
			owner: this.owner,
			sourceStamp,
			sourceToken,
			eventToken,
		}));
		return { row, sourceStamp, refs };
	}

	private replayTokens(lineage: LearningLineage) {
		const tokens = [lineage.eventId ? this.token("learning-event", lineage.eventId) : ""];
		if (lineage.rootInteractionId)
			tokens.push(this.token("learning-root", lineage.rootInteractionId));
		return tokens;
	}

	private bindings(source: LearningProvenance) {
		const required = this.requiresConfirmation(source);
		const scope = required ? this.receiptAuthority(source)?.scope : undefined;
		if (required && !scope) return [];
		const eligible = this.eligibleSource(source.span, source, scope);
		if (!eligible || (source.sessionKey !== null && source.sessionKey !== eligible.row.session_key))
			return [];
		return eligible.refs;
	}

	private isErased(tokens: readonly string[]) {
		this.erasureQuery ??= this.db.prepare("SELECT 1 FROM learning_erasure_markers WHERE token = ?");
		const erased = this.erasureQuery;
		return tokens.some((key) => key && erased.get(key));
	}

	private sourceProof(
		span: LearningSpan,
		lineage: LearningLineage,
		sourceStamp: string,
		nonce: string,
	) {
		return this.token(
			"learning-source-proof",
			this.owner,
			sourceStamp,
			nonce,
			span.memoryImportKey,
			span.memoryRev,
			span.field,
			span.start,
			span.end,
			lineage.eventId,
			lineage.rootInteractionId,
		);
	}

	private registerSource(
		revisionId: string,
		source: LearningProvenance,
		proofs: readonly string[],
	) {
		const refs = this.matchingProof(source, proofs);
		if (!refs) throw new Error(UNAVAILABLE);
		this.insertRefs(revisionId, refs);
		if (!this.sourceStillBound(revisionId, source)) throw new Error(UNAVAILABLE);
	}

	private matchingProof(source: LearningProvenance, proofs: readonly string[]) {
		const refs = this.bindings(source);
		const ref = refs[0];
		if (!ref) return null;
		const nonce = this.sourceNonce(ref.memoryId);
		if (!nonce || !proofs.includes(this.sourceProof(source.span, source, ref.sourceStamp, nonce)))
			return null;
		return refs;
	}

	private insertRefs(revisionId: string, refs: ReturnType<LearningAccess["bindings"]>) {
		const insert = this.db.prepare(
			`INSERT INTO learning_source_refs
			 (memory_id, revision_id, owner_stamp, source_stamp, source_token, event_token)
			 VALUES (@memoryId, @revisionId, @owner, @sourceStamp, @sourceToken, @eventToken)
			 ON CONFLICT(memory_id, revision_id, event_token) DO UPDATE SET source_stamp = excluded.source_stamp
			 WHERE EXISTS (SELECT 1 FROM learning_claim_revisions WHERE revision_id = @revisionId)
			 AND owner_stamp = excluded.owner_stamp
			 AND source_token = excluded.source_token AND source_stamp <> excluded.source_stamp`,
		);
		let inserted = 0;
		for (const ref of refs) inserted += insert.run({ revisionId, ...ref }).changes;
		return inserted;
	}

	private sourceNonce(memoryId: number) {
		return this.db
			.prepare<[number], string>(`SELECT source_stamp FROM learning_source_refs
			WHERE memory_id = ? AND revision_id = '' AND event_token = ''`)
			.pluck()
			.get(memoryId);
	}

	private sourceStillBound(revisionId: string, source: LearningProvenance) {
		const refs = this.bindings(source);
		if (!refs.length) return false;
		const query =
			this.db.prepare(`SELECT 1 FROM learning_source_refs WHERE revision_id = @revisionId
			AND memory_id = @memoryId AND owner_stamp = @owner AND source_stamp = @sourceStamp
			AND source_token = @sourceToken AND event_token = @eventToken`);
		return refs.every((ref) => query.get({ revisionId, ...ref }));
	}

	private boundRevision(revisionId: string) {
		const revision = readLearningClaimRevision(this.db, revisionId);
		if (!revision || !this.sourceStillBound(revisionId, revision.source)) return null;
		const evidence = readLearningClaimEvidence(this.db, revisionId);
		if (!evidence.every(({ source }) => this.sourceStillBound(revisionId, source))) return null;
		return {
			revisionId,
			claimRev: revision.claimRev,
			source: revision.source,
			evidence,
			applicability: readLearningApplicability(this.db, revisionId),
		};
	}

	// Recomputing a claim can reuse its ID and offsets. Its source nonces rotate on invalidation.
	private selectionStamp(revisionId: string) {
		const nonces = this.db
			.prepare(`SELECT anchor.source_stamp FROM learning_source_refs AS ref
			JOIN learning_source_refs AS anchor ON anchor.memory_id = ref.memory_id
			AND anchor.revision_id = '' AND anchor.event_token = ''
			WHERE ref.revision_id = ? ORDER BY ref.memory_id, ref.event_token`)
			.pluck()
			.all(revisionId);
		return this.token("learning-selection", revisionId, nonces);
	}

	private readRevision(revisionId: string, at: string) {
		const revision = this.boundRevision(revisionId);
		if (!revision) return null;
		const applicability = revision.applicability.filter(
			(item) => item.validFrom <= at && (!item.validUntil || at < item.validUntil),
		);
		if (revision.applicability.length && !applicability.length) return null;
		return { ...revision, applicability };
	}

	private read(claimKey: string, at = new Date().toISOString()) {
		return readLearningClaimRevisions(this.db, this.storageKey(claimKey)).flatMap(
			({ revisionId }) => {
				const revision = this.readRevision(revisionId, at);
				if (!revision) return [];
				const relationships = readLearningClaimRelationships(this.db, revisionId).filter(
					(edge) =>
						revision.evidence.some((item) => item.evidenceId === edge.evidenceId) &&
						this.readRevision(edge.toRevisionId, at),
				);
				const selectionStamp = this.token(
					this.selectionStamp(revisionId),
					relationships.map((edge) => this.selectionStamp(edge.toRevisionId)),
				);
				return [{ ...revision, relationships, selectionStamp }];
			},
		);
	}

	private current<T>(use: () => T, beforeCommit?: () => void): T {
		return this.db
			.transaction(() => {
				this.guard.assertCurrent();
				const result = use();
				this.guard.assertCurrent();
				beforeCommit?.();
				return result;
			})
			.immediate();
	}

	private writeBatch(batch: LearningBatch): string {
		const { db } = this;
		const {
			claim,
			sourceProofs,
			evidence = [],
			applicability = [],
			relationships = [],
			checkpoint,
		} = batch;
		if (checkpoint) this.advance(checkpoint);
		const revisionId = recordLearningClaimRevision(db, {
			...claim,
			claimKey: this.storageKey(claim.claimKey),
		});
		this.registerSource(revisionId, claim.source, sourceProofs);
		const evidenceIds = evidence.map((item) => {
			this.registerSource(revisionId, item.source, sourceProofs);
			return recordLearningClaimEvidence(db, revisionId, item);
		});
		for (const item of applicability) {
			if (item.projectKey !== null && item.projectKey !== this.repositoryIdentity)
				throw new Error(UNAVAILABLE);
			recordLearningApplicability(db, revisionId, item);
		}
		for (const { evidenceIndex, ...edge } of relationships) {
			const evidenceId = evidenceIds[evidenceIndex];
			if (!evidenceId || !this.boundRevision(edge.toRevisionId)) throw new Error(UNAVAILABLE);
			recordLearningClaimRelationship(db, { ...edge, evidenceId, fromRevisionId: revisionId });
		}
		if (!this.boundRevision(revisionId)) throw new Error(UNAVAILABLE);
		return revisionId;
	}

	private advance(checkpoint: CheckpointAdvance) {
		this.advanceCursor(checkpoint);
		if (checkpoint.retry === null) {
			this.db
				.prepare(`DELETE FROM project_learning_retry_slots
					WHERE processor_key = @processorKey AND scope_key = @scopeKey`)
				.run(this.checkpointKey(checkpoint.processorKey));
		}
	}

	private advanceCursor(checkpoint: CheckpointAdvance) {
		const key = this.checkpointKey(checkpoint.processorKey);
		if (advanceLearningCheckpoint(this.db, key, checkpoint) !== "advanced")
			throw new Error("learning_checkpoint_conflict");
		const scanned = checkpoint.scanned;
		// A new revision at the same key would otherwise fall behind the cursor.
		if (
			scanned &&
			this.db
				.prepare(
					`SELECT 1 FROM memory_items WHERE id = @id AND updated_at = @updatedAt
			 AND (rev IS NOT @memoryRev OR import_key IS NOT @memoryImportKey)`,
				)
				.get(scanned)
		)
			throw new Error("learning_checkpoint_conflict");
	}

	retryBindingStamp(proof: LearningSourceProof): string {
		return this.token("learning-retry-binding", proof.proof);
	}

	private storeRetry(
		key: ReturnType<LearningAccess["checkpointKey"]>,
		proposed: StoredRetry,
		binding: LearningSourceProof,
		fallback?: RetryFallback,
	) {
		const [event, root] = this.matchingProof(binding.source, [binding.proof]) ?? [];
		// Receipt loss can clear even a bound slot during a provider call
		// without advancing the checkpoint generation.
		const state =
			fallback && !isDeepStrictEqual(this.readRetry(key), fallback.inherited)
				? fallback.firstFailure
				: proposed;
		if (
			!event?.eventToken ||
			!root?.eventToken ||
			event.memoryId !== state.id ||
			binding.source.span.memoryRev !== state.rev ||
			this.retryBindingStamp(binding) !== state.bindingStamp
		)
			throw new Error(UNAVAILABLE);
		this.db
			.prepare(`INSERT INTO project_learning_retry_slots
				(processor_key, scope_key, memory_id, memory_rev, binding_stamp, event_token, root_token, failures, retry_at)
				VALUES (@processorKey, @scopeKey, @id, @rev, @bindingStamp, @eventToken, @rootToken, @failures, @at)
				ON CONFLICT (processor_key, scope_key) DO UPDATE SET memory_id = excluded.memory_id,
					memory_rev = excluded.memory_rev, binding_stamp = excluded.binding_stamp,
					event_token = excluded.event_token, root_token = excluded.root_token,
					failures = excluded.failures, retry_at = excluded.retry_at`)
			.run({
				...key,
				...state,
				eventToken: event.eventToken,
				rootToken: root.eventToken,
				at: state.at ?? null,
			});
		return state;
	}

	standingCandidates(after: LearningScanPosition | null) {
		return this.current(() => standingCandidateIds(this.db, this.owner, after));
	}

	/** Metadata only. The scan is not a grant to read or send a source. */
	nextRevision(
		after: LearningScanPosition | null,
		{ confirmedReceiptsOnly }: SourceSelection = {},
	) {
		this.guard.assertCurrent();
		const row = this.db
			.transaction(() =>
				confirmedReceiptsOnly
					? findConfirmationCandidate(this.db, this.owner, { after })
					: this.seekRevision(after),
			)
			.deferred();
		this.guard.assertCurrent();
		return row;
	}

	/** A retry can move outside its scan range. This lookup grants no source access. */
	findRetryRevision(id: number, rev: number, { confirmedReceiptsOnly }: SourceSelection = {}) {
		if (confirmedReceiptsOnly)
			return this.current(() => findConfirmationCandidate(this.db, this.owner, { id, rev }));
		return this.current(() =>
			this.db
				.prepare<[number, number], ScanRow>(
					`SELECT id, updated_at AS updatedAt, import_key AS memoryImportKey, rev AS memoryRev
			 FROM memory_items WHERE id = ? AND rev = ? AND import_key IS NOT NULL`,
				)
				.get(id, rev),
		);
	}

	private seekRevision(after: LearningScanPosition | null) {
		if (!after) return this.scan("", []);
		const [updatedAt, id] = after;
		// The updated_at index also orders ties by rowid (memory_items.id).
		return (
			this.scan("AND memory_items.updated_at = ? AND memory_items.id > ?", [updatedAt, id]) ??
			this.scan("AND memory_items.updated_at > ?", [updatedAt])
		);
	}

	private scan(seek: string, params: readonly (string | number)[]) {
		const {
			actor,
			repositoryIdentity,
			store: { deviceId },
		} = this;
		return this.db
			.prepare<unknown[], ScanRow>(
				`SELECT memory_items.id, memory_items.updated_at AS updatedAt,
				 memory_items.import_key AS memoryImportKey, memory_items.rev AS memoryRev
				 FROM memory_items INDEXED BY idx_memory_items_updated_at
				 JOIN sessions ON sessions.id = memory_items.session_id
				 WHERE memory_items.import_key IS NOT NULL AND memory_items.active = 1
				 AND memory_items.deleted_at IS NULL AND memory_items.actor_id = ?
				 AND memory_items.origin_device_id = ? AND memory_items.scope_id = ?
				 AND ${REPOSITORY} = ? ${seek}
				 ORDER BY memory_items.updated_at, memory_items.id LIMIT 1`,
			)
			.get(actor, deviceId, LOCAL_DEFAULT_SCOPE_ID, repositoryIdentity, ...params);
	}

	/** Internal candidate selection only. The provider must use startAttestedSource. */
	readObservation(
		revision: LearningSourceRevision,
		{ confirmedReceiptsOnly }: SourceSelection = {},
	) {
		return this.current(() => {
			const scope = confirmedReceiptsOnly
				? this.activeConfirmationSource(revision)?.applicability
				: undefined;
			if (confirmedReceiptsOnly && !scope) return null;
			const eligible = this.eligibleSource(
				revision,
				{ eventId: null, rootInteractionId: null },
				scope,
			);
			if (!eligible) return null;
			const { title, narrative, body_text, rev } = eligible.row;
			const import_key = revision.memoryImportKey;
			const observation = {
				title,
				narrative,
				body_text,
				rev,
				import_key,
				active: 1,
				deleted_at: null,
			};
			return { observation, stamp: eligible.sourceStamp };
		});
	}

	private observationRefs(input: LearningObservationProof) {
		const fresh = this.eligibleSource(input, { eventId: null, rootInteractionId: null });
		if (fresh?.sourceStamp !== input.stamp) return null;
		return input.lineages.some((lineage) => this.isErased(this.replayTokens(lineage)))
			? null
			: fresh.refs;
	}

	private currentRefs(binding: LearningObservationProof | LearningSourceProof) {
		if (!("source" in binding)) return this.observationRefs(binding);
		if (this.requiresConfirmation(binding.source) && !this.hasCurrentConfirmation(binding))
			return null;
		return this.matchingProof(binding.source, [binding.proof]);
	}

	currentContributions<T extends { binding: LearningObservationProof | LearningSourceProof }>(
		rows: readonly T[],
	) {
		return this.current(() => rows.filter(({ binding }) => this.currentRefs(binding)));
	}

	private progressToken(input: LearningObservationProof | LearningSourceProof) {
		if ("source" in input && input.skipProcessor !== undefined) {
			const { proof, source, confirmationScope, skipProcessor } = input;
			if (!skipProcessor.trim() || !confirmationScope || !this.requiresConfirmation(source))
				throw new Error(UNAVAILABLE);
			return `${PROGRESS_PREFIX}${this.token(
				"confirmed-skip",
				this.owner,
				skipProcessor,
				proof,
				source.origin,
				confirmationScope,
			)}`;
		}
		const stamp = "source" in input ? input.proof : input.stamp;
		return `${PROGRESS_PREFIX}${this.token(this.owner, stamp)}`;
	}

	// A selection is useful to an internal resolver, but must not be delivered or
	// used to suppress anything before useSelection re-reads it under the lock.
	/** Supply verified lineage only. Use nulls until separate evidence links the event. */
	readSource(
		span: LearningSpan,
		lineage: LearningLineage,
		excerpt?: string,
		receiptScope?: LearningApplicability,
	) {
		return this.current(() => {
			const eligible = this.eligibleSource(span, lineage, receiptScope);
			if (!eligible) return null;
			const text = eligible.row[span.field]?.slice(span.start, span.end) ?? "";
			if (excerpt !== undefined && text !== excerpt) return null;
			const anchor = eligible.refs[0];
			if (!anchor) return null;
			this.registerSourceAnchor(anchor);
			const nonce = this.sourceNonce(anchor.memoryId);
			if (!nonce) return null;
			// Register the event before issuing a proof so erasure can win even
			// while the worker is outside SQLite and has not written a claim yet.
			this.insertRefs("", eligible.refs);
			return {
				text,
				proof: this.sourceProof(span, lineage, eligible.sourceStamp, nonce),
				sessionKey: eligible.row.session_key,
			};
		});
	}

	private registerSourceAnchor(anchor: { memoryId: number; owner: string; sourceToken: string }) {
		this.db
			.prepare(`INSERT INTO learning_source_refs
				(memory_id, revision_id, owner_stamp, source_stamp, source_token, event_token)
				VALUES (@memoryId, '', @owner, hex(randomblob(32)), @sourceToken, '')
				ON CONFLICT(memory_id, revision_id, event_token) DO UPDATE SET owner_stamp = excluded.owner_stamp
				WHERE owner_stamp = '${PREVIEW_ANCHOR_OWNER}' AND excluded.owner_stamp <> owner_stamp`)
			.run(anchor);
	}

	previewConfirmation(input: LearningConfirmationInput): string {
		const request = normalizeConfirmation(input);
		return this.current(() => this.confirmationPreview(request, this.confirmationSpan(request)));
	}

	confirmPassage(input: LearningConfirmationInput, previewToken: string): LearningConfirmationIds {
		const request = normalizeConfirmation(input);
		return this.current(
			() => {
				const span = this.confirmationSpan(request);
				if (this.confirmationPreview(request, span) !== previewToken) throw new Error(UNAVAILABLE);
				return this.writeConfirmation(request, span);
			},
			() => {
				if (!isConfirmationScopeCurrent(request.applicability)) throw new Error(UNAVAILABLE);
			},
		);
	}

	private confirmationSpan(request: LearningConfirmationInput): LearningSpan {
		if (request.repositoryIdentity !== this.repositoryIdentity) throw new Error(UNAVAILABLE);
		const { memoryId, memoryRev, field, start, end } = request;
		const memoryImportKey = this.db
			.prepare<[number], { import_key: string | null }>(
				"SELECT import_key FROM memory_items WHERE id = ?",
			)
			.get(memoryId)?.import_key;
		if (!memoryImportKey) throw new Error(UNAVAILABLE);
		const span = { memoryImportKey, memoryRev, field, start, end };
		if (this.sourceRow(span)?.id !== memoryId) throw new Error(UNAVAILABLE);
		return span;
	}

	private confirmationPreview(request: LearningConfirmationInput, span: LearningSpan): string {
		// A nonce anchor prevents an edit followed by restoration from reviving
		// an old preview. No event or root is registered until confirmation.
		const lineage = { eventId: null, rootInteractionId: null };
		const source = this.eligibleSource(span, lineage);
		const anchor = source?.refs[0];
		if (
			!source ||
			!anchor ||
			source.row[span.field]?.slice(span.start, span.end) !== request.expectedExcerpt
		)
			throw new Error(UNAVAILABLE);
		this.registerSourceAnchor({ ...anchor, owner: PREVIEW_ANCHOR_OWNER });
		const nonce = this.sourceNonce(anchor.memoryId);
		if (!nonce) throw new Error(UNAVAILABLE);
		const proof = this.sourceProof(span, lineage, source.sourceStamp, nonce);
		return this.token("learning-confirmation-preview", this.owner, proof, request);
	}

	private writeConfirmation(
		request: LearningConfirmationInput,
		span: LearningSpan,
	): LearningConfirmationIds {
		const { memoryId, memoryRev, requestKey } = request;
		const ids = {
			eventId:
				CONFIRMATION_EVENT_PREFIX +
				this.token("learning-confirmation-event", this.owner, requestKey),
			rootInteractionId: this.token("learning-confirmation-root", this.owner, requestKey),
		};
		const scopeJson = JSON.stringify(request.applicability);
		if (!confirmationScope(scopeJson, this.repositoryIdentity)) throw new Error(UNAVAILABLE);
		const source = this.eligibleSource(span, ids, request.applicability);
		if (source?.row.id !== memoryId) throw new Error(UNAVAILABLE);
		const requestDigest = this.token("learning-confirmation-request", request);
		const previous = findConfirmationEvent(this.db, this.owner, ids.eventId);
		if (previous) {
			if (previous.requestDigest !== requestDigest)
				throw new Error("learning_confirmation_conflict");
			if (!this.confirmationLink(previous)) throw new Error(UNAVAILABLE);
			return ids;
		}
		if (findConfirmationRevision(this.db, this.owner, memoryId, memoryRev))
			throw new Error("learning_confirmation_conflict");
		const revisionToken = this.token(
			"learning-confirmation-revision",
			this.owner,
			span.memoryImportKey,
			memoryRev,
		);
		if (this.isErased([revisionToken])) throw new Error(UNAVAILABLE);
		this.persistConfirmation(request, {
			ids,
			span,
			scopeJson,
			requestDigest,
			revisionToken,
		});
		return ids;
	}

	private persistConfirmation(
		request: LearningConfirmationInput,
		receipt: {
			ids: LearningConfirmationIds;
			span: LearningSpan;
			scopeJson: string;
			requestDigest: string;
			revisionToken: string;
		},
	) {
		const { ids, span, ...digests } = receipt;
		const observed = this.readSource(span, ids, request.expectedExcerpt, request.applicability);
		const [eventToken, rootToken] = this.replayTokens(ids);
		if (!observed || !eventToken || !rootToken) throw new Error(UNAVAILABLE);
		insertConfirmation(this.db, {
			...ids,
			...digests,
			memoryId: request.memoryId,
			memoryRev: span.memoryRev,
			field: span.field,
			start: span.start,
			end: span.end,
			kind: request.kind,
			owner: this.owner,
			bindingDigest: this.token(
				"learning-confirmation-proof",
				observed.proof,
				request.kind,
				request.applicability,
			),
			eventToken,
			rootToken,
		});
		// Confirmation does not change the memory's sort key. Rewind an existing
		// scan in this transaction without clearing its independent retry slot.
		const processorKey = SHADOW_LEARNING_PROCESSOR;
		const checkpoint = readLearningCheckpoint(this.db, this.checkpointKey(processorKey));
		if (checkpoint)
			this.advanceCursor({
				processorKey,
				expectedGeneration: checkpoint.generation,
				cursorKey: JSON.stringify({ after: null }),
			});
	}

	private confirmationLink(
		receipt: NonNullable<ReturnType<typeof findConfirmationEvent>>,
		applicability = confirmationScope(receipt.scopeJson, this.repositoryIdentity),
	): LearningEventLink | undefined {
		if (!applicability) return;
		const { eventId, rootInteractionId, memoryImportKey, memoryRev, field, start, end, kind } =
			receipt;
		const span = { memoryImportKey, memoryRev, field, start, end };
		const source = this.eligibleSource(span, receipt, applicability);
		if (source?.row.id !== receipt.memoryId || this.isErased([receipt.revisionToken])) return;
		const nonce = this.sourceNonce(receipt.memoryId);
		if (!nonce) return;
		const proof = this.sourceProof(span, receipt, source.sourceStamp, nonce);
		if (
			this.token("learning-confirmation-proof", proof, kind, applicability) !==
			receipt.bindingDigest
		)
			return;
		const registered = this.db.prepare(
			`SELECT 1 FROM learning_source_refs WHERE memory_id = ? AND revision_id = '' AND event_token = ?`,
		);
		if (source.refs.some(({ eventToken }) => !registered.get(receipt.memoryId, eventToken))) return;
		const excerpt = source.row[field]?.slice(start, end);
		if (!excerpt) return;
		return { eventId, rootInteractionId, span, excerpt, actor: "user", kind };
	}

	/** Reconstruct a verified excerpt from the live source without minting a new proof or receipt. */
	readConfirmation(revision: LearningSourceRevision) {
		return this.current(() => {
			const confirmed = this.activeConfirmationSource(revision);
			if (!confirmed) return null;
			const { receipt, applicability } = confirmed;
			const link = this.confirmationLink(receipt, applicability);
			return link ? { link, applicability } : null;
		});
	}

	private activeConfirmationSource(revision: LearningSourceRevision) {
		const receipt = findConfirmationSource(this.db, this.owner, revision);
		if (!receipt || this.isErased([receipt.eventToken, receipt.rootToken, receipt.revisionToken]))
			return;
		const applicability = confirmationScope(receipt.scopeJson, this.repositoryIdentity);
		if (applicability) return { receipt, applicability };
	}

	private receiptAuthority(signal: LearningSignal) {
		if (!signal.eventId) return;
		const receipt = findConfirmationEvent(this.db, this.owner, signal.eventId);
		if (!receipt || this.isErased([receipt.eventToken, receipt.rootToken, receipt.revisionToken]))
			return;
		const { kind, rootInteractionId, memoryImportKey, memoryRev, field, start, end } = receipt;
		if (
			kind !== signal.origin ||
			rootInteractionId !== signal.rootInteractionId ||
			!isDeepStrictEqual({ memoryImportKey, memoryRev, field, start, end }, signal.span)
		)
			return;
		const scope = confirmationScope(receipt.scopeJson, this.repositoryIdentity);
		if (scope) return { receipt, scope };
	}

	private currentConfirmation(signal: LearningSignal) {
		const authority = this.receiptAuthority(signal);
		if (authority && this.confirmationLink(authority.receipt, authority.scope))
			return authority.scope;
	}

	private requiresConfirmation(signal: LearningSignal) {
		return signal.eventId?.startsWith(CONFIRMATION_EVENT_PREFIX) === true;
	}

	private hasCurrentConfirmation(binding: LearningSourceProof) {
		const scope = this.currentConfirmation(binding.source);
		return !!scope && isDeepStrictEqual(scope, binding.confirmationScope);
	}

	withCurrentConfirmation<T>(binding: LearningSourceProof, use: () => T): T {
		if (!this.requiresConfirmation(binding.source)) return use();
		const check = () => {
			if (
				!this.hasCurrentConfirmation(binding) ||
				!binding.confirmationScope ||
				!isConfirmationScopeCurrent(binding.confirmationScope)
			)
				throw new Error(UNAVAILABLE);
		};
		return this.current(() => {
			check();
			return use();
		}, check);
	}

	/** Start synchronously under authorization. Put any promise in the returned value. */
	startAttestedSource<T>(
		signal: LearningSignal,
		excerpt: string,
		start: StartHandoff<T>,
		options: HandoffOptions = {},
	): T | null {
		if (!signal.eventId || !signal.rootInteractionId || signal.origin === "unknown") return null;
		if (options.skipProcessor !== undefined && !options.confirmedReceiptsOnly) return null;
		return this.current(() => {
			const handoff = this.prepareSourceHandoff(signal, excerpt, options);
			if (!handoff) return null;
			const { text, binding } = handoff;
			const scope = binding.confirmationScope;
			this.guard.assertCurrent();
			if (scope && !isConfirmationScopeCurrent(scope)) return null;
			return start(text, binding);
		});
	}

	private prepareSourceHandoff(
		signal: LearningSignal,
		excerpt: string,
		{ confirmedReceiptsOnly, skipProcessor }: HandoffOptions,
	) {
		const required = this.requiresConfirmation(signal);
		if (confirmedReceiptsOnly && !required) return null;
		const scope = required ? this.currentConfirmation(signal) : undefined;
		if (required && !scope) return null;
		const read = this.readSource(signal.span, signal, excerpt, scope);
		if (!read) return null;
		const confirmationScope = required ? this.currentConfirmation(signal) : undefined;
		if (required && !confirmationScope) return null;
		const binding = {
			source: { ...signal, sessionKey: read.sessionKey },
			proof: read.proof,
			...(confirmationScope ? { confirmationScope } : {}),
			...(skipProcessor !== undefined ? { skipProcessor } : {}),
		};
		// A synthetic skip is a scan receipt, not a denial of a current explicit act.
		if (confirmedReceiptsOnly && skipProcessor === undefined) return { text: read.text, binding };
		const receipt = this.db.prepare(
			"SELECT 1 FROM learning_source_refs WHERE revision_id = ? LIMIT 1",
		);
		if (receipt.get(this.progressToken(binding))) return null;
		return { text: read.text, binding };
	}

	select(claimKey: string) {
		return this.current(() => this.read(claimKey));
	}

	/** Shadow comparisons use one clock reading for all members and linked targets. */
	selectAt(claimKey: string, at: string) {
		return this.current(() => this.read(claimKey, at));
	}

	/** Worker dedup only. Expiry of conditions does not make the original source a new act. */
	priorProcessing(claimKey: string, confirmedSource?: LearningSourceRevision) {
		return this.current(() => {
			if (confirmedSource && !this.activeConfirmationSource(confirmedSource)) return [];
			return readLearningClaimRevisions(this.db, this.storageKey(claimKey)).flatMap(
				({ revisionId }) => {
					const revision = this.boundRevision(revisionId);
					return revision
						? [{ source: revision.source, scoped: revision.applicability.length > 0 }]
						: [];
				},
			);
		});
	}

	/** Deliver synchronously. Revalidate again after any async work before committing its result. */
	useSelection<T>(
		claimKey: string,
		selected: ReturnType<LearningAccess["select"]>,
		use: (fresh: typeof selected) => T extends PromiseLike<unknown> ? never : T,
	): T | null {
		return this.current(() => {
			const fresh = this.read(claimKey);
			if (!fresh.length || !isDeepStrictEqual(fresh, selected)) return null;
			this.guard.assertCurrent();
			return use(fresh);
		});
	}

	/**
	 * A checkpointed batch must advance the generation. A repeated cursor alone
	 * cannot identify the claim, evidence or links committed with it. After a lost
	 * acknowledgement, resume from readCheckpoint rather than replaying the batch.
	 */
	write(batch: LearningBatch) {
		return this.current(() => this.writeBatch(batch));
	}

	writeCheckpoint(
		checkpoint: CheckpointAdvance,
		input?: LearningSourceProof | LearningObservationProof,
		options: { remember?: boolean; skipProcessor?: string } = {},
	) {
		const processor = input && "source" in input ? input.skipProcessor : undefined;
		if (
			processor !== options.skipProcessor ||
			(processor !== undefined && processor !== checkpoint.processorKey)
		)
			throw new Error("learning_checkpoint_conflict");
		return this.current(() => {
			this.advance(checkpoint);
			if (!input) return;
			const refs = this.currentRefs(input);
			if (!refs) throw new Error(UNAVAILABLE);
			// Opaque progress only. Rewinding after an unrelated erasure must not recount a skip.
			if (options.remember) return this.insertRefs(this.progressToken(input), refs) > 0;
		});
	}

	writeRetryCheckpoint(
		checkpoint: CheckpointAdvance & { expectedSlot?: RetryState | null },
		retry: StoredRetry,
		binding: LearningSourceProof,
		fallback?: RetryFallback,
	) {
		return this.current(() => {
			const key = this.checkpointKey(checkpoint.processorKey);
			// A receipt can disappear without advancing the scan generation.
			if (
				"expectedSlot" in checkpoint &&
				!isDeepStrictEqual(this.readRetry(key) ?? null, checkpoint.expectedSlot)
			)
				throw new Error("learning_checkpoint_conflict");
			this.advanceCursor(checkpoint);
			return this.storeRetry(key, retry, binding, fallback);
		});
	}

	readCheckpoint(processorKey: string) {
		return this.current(() => readLearningCheckpoint(this.db, this.checkpointKey(processorKey)));
	}

	readShadowProgress(processorKey: string) {
		return this.current(() => {
			const key = this.checkpointKey(processorKey);
			const checkpoint = readLearningCheckpoint(this.db, key);
			const retry = this.readRetry(key);
			const lastWrite = this.db
				.prepare<typeof key, { generation: number }>(
					`SELECT last_write_generation AS generation FROM learning_checkpoints
				WHERE processor_key = @processorKey AND scope_key = @scopeKey`,
				)
				.get(key);
			return {
				checkpoint,
				retry,
				lastWriteGeneration: lastWrite?.generation ?? 0,
			};
		});
	}

	private readRetry(key: ReturnType<LearningAccess["checkpointKey"]>) {
		const row = this.db
			.prepare<
				typeof key,
				Omit<StoredRetry, "at" | "bindingStamp"> & {
					at: number | null;
					bindingStamp: string | null;
				}
			>(
				`SELECT memory_id AS id, memory_rev AS rev, failures, retry_at AS at, binding_stamp AS bindingStamp
				FROM project_learning_retry_slots WHERE processor_key = @processorKey AND scope_key = @scopeKey`,
			)
			.get(key);
		return readRetryState(row);
	}

	private correctionBinding(id: number, conditions: CorrectionScope, mode: "preview" | "read") {
		const dimensions = correctionDimensions(conditions);
		if (!dimensions) return null;
		const memory = this.shadowMemory(id);
		if (!memory || memory.tracked || memory.narrative || memory.facts) return null;
		if (mode === "preview") {
			this.registerSourceAnchor({
				memoryId: id,
				owner: PREVIEW_ANCHOR_OWNER,
				sourceToken: this.token("learning-source", memory.import_key),
			});
		}
		const nonce = this.sourceNonce(id);
		if (!nonce) return null;
		const scope = this.token("correction-scope", this.owner, dimensions);
		const source = this.token("correction-source", scope, nonce, memory);
		return {
			id,
			scope,
			memory,
			sign: (decision: unknown) => this.token("correction-decision", source, decision),
		};
	}

	private passageChange(request: PassageCorrection) {
		const { memoryId, memoryRev, remove, retain, action, conditions } = request;
		if (request.position !== undefined && request.position !== "trailing")
			throw new Error(UNAVAILABLE);
		const original =
			request.position === "trailing" ? `${retain} ${remove}` : `${remove} ${retain}`;
		const binding = this.correctionBinding(memoryId, conditions, "preview");
		if (
			!binding ||
			binding.memory.rev !== memoryRev ||
			!remove.trim() ||
			!retain.trim() ||
			(action !== "suppress" && action !== "undo") ||
			binding.memory.body_text !== original
		)
			throw new Error(UNAVAILABLE);
		const decision = nextPassageDecision(this.db, binding, request);
		const token = this.token("correction-preview", binding.sign(decision));
		return { binding, decision, token };
	}

	previewPassageCorrection(request: PassageCorrection) {
		return this.current(() => {
			const { binding, token } = this.passageChange(request);
			return {
				...structuredClone(request),
				repositoryIdentity: this.repositoryIdentity,
				title: binding.memory.title,
				token,
			};
		});
	}

	/** Only an explicit decision on this preview. Generic passage confirmations
	 * and review approvals cannot create or withdraw a suppression. */
	confirmPassageCorrection(request: PassageCorrection, previewToken: string) {
		if (this.db.inTransaction) throw new Error(UNAVAILABLE);
		this.current(() => {
			const { binding, decision, token } = this.passageChange(request);
			if (token !== previewToken) throw new Error(UNAVAILABLE);
			writePassageDecision(this.db, binding, decision);
		});
	}

	private correctedBody(
		id: number,
		conditions: CorrectionScope,
		position?: "opening" | "trailing",
	) {
		const binding = this.correctionBinding(id, conditions, "read");
		if (!binding) return null;
		const decision = readPassageDecision(this.db, binding);
		if (!decision?.active || (position && position !== (decision.position ?? "opening")))
			return null;
		if (decision.position === "trailing")
			return binding.memory.body_text.slice(0, decision.start - 1);
		return binding.memory.body_text.slice(decision.start);
	}

	private shadowMemory(id: number) {
		const identity = this.db
			.prepare<[number], { import_key: string | null; rev: number }>(
				"SELECT import_key, rev FROM memory_items WHERE id = ?",
			)
			.get(id);
		if (!identity?.import_key) return null;
		const key = identity.import_key;
		const source = this.sourceRow({ memoryImportKey: key, memoryRev: identity.rev });
		if (source?.id !== id || this.isErased([this.token("learning-source", key)])) return null;
		const details = this.renderingDetails(id, key);
		if (!details) return null;
		// Correction stamps serialize these fields in order.
		return { ...source, ...details.extras, import_key: key, tracked: details.tracked };
	}

	private renderingDetails(id: number, key: string | null) {
		const extras = this.db
			.prepare<
				[number],
				{
					kind: string;
					confidence: number | null;
					created_at: string;
					facts: string | null;
					metadata_json: string | null;
				}
			>(`SELECT kind, confidence, created_at, facts, metadata_json
			FROM memory_items WHERE id = ?`)
			.get(id);
		if (!extras) return null;
		// Only scan receipts are safe to ignore. An empty-ID proof anchor may be
		// the last link to erased evidence on a surviving copy, even without a claim.
		const tracked =
			this.db
				.prepare(`SELECT 1 FROM learning_source_refs WHERE memory_id = ? AND revision_id NOT GLOB ?
			AND NOT (owner_stamp = '${PREVIEW_ANCHOR_OWNER}' AND revision_id = '' AND event_token = '')
			UNION ALL SELECT 1 FROM learning_claim_revisions WHERE memory_import_key = ?
			UNION ALL SELECT 1 FROM learning_claim_evidence WHERE memory_import_key = ? LIMIT 1`)
				.get(id, `${PROGRESS_PREFIX}*`, key, key) != null;
		return { extras, tracked };
	}

	/** Rendering only. A retained learning reference still precludes ordinary fallback. */
	private ordinaryBaseline(id: number) {
		const source = this.feedbackMemory(id);
		// Restored access permits new feedback, but learning still rejects an erased source.
		if (!source || this.isErased([source.sourceToken])) return null;
		const { row } = source;
		const session = this.db
			.prepare(`SELECT 1 FROM memory_items
			JOIN sessions ON sessions.id = memory_items.session_id
			WHERE memory_items.id = ? AND ${REPOSITORY} = ?`)
			.get(id, this.repositoryIdentity);
		if (!session) return null;
		const details = this.renderingDetails(id, row.import_key);
		if (!details || details.tracked) return null;
		return { ...row, ...details.extras, tracked: false as const, renderOnly: true as const };
	}

	private shadowRevision(revisionId: string, rowLimit: number) {
		const excess =
			this.db
				.prepare(`SELECT 1 FROM learning_claim_evidence WHERE revision_id = ?
			LIMIT 1 OFFSET ?`)
				.get(revisionId, rowLimit) ||
			this.db
				.prepare(`SELECT 1
			FROM learning_claim_applicability WHERE revision_id = ? LIMIT 1 OFFSET ?`)
				.get(revisionId, rowLimit);
		if (excess) return null;
		const revision = this.boundRevision(revisionId);
		if (!revision) return null;
		const source = this.provenanceRow(revision.source);
		return source ? { ...revision, memoryId: source.id } : null;
	}

	private provenanceRow(source: LearningProvenance) {
		const required = this.requiresConfirmation(source);
		const scope = required ? this.receiptAuthority(source)?.scope : undefined;
		if (required && !scope) return;
		return this.sourceRow(source.span, scope);
	}

	private reviewExcerpt(source: LearningProvenance) {
		const { span, origin } = source;
		const row = this.provenanceRow(source);
		const value = row?.[span.field];
		if (!row || typeof value !== "string") return null;
		return {
			memoryId: row.id,
			memoryRev: row.rev,
			origin,
			field: span.field,
			start: span.start,
			end: span.end,
			excerpt: value.slice(span.start, span.end),
		};
	}

	private reviewClaim(revisionId: string, options?: { generatedDisplay: boolean }) {
		const revision = this.shadowRevision(revisionId, 64);
		if (!revision) return null;
		const primary = this.reviewExcerpt(revision.source);
		if (!primary) return null;
		const evidence = [];
		for (const { source, stance } of revision.evidence) {
			const excerpt = this.reviewExcerpt(source);
			if (!excerpt) return null;
			// Only the worker's own support is redundant. Separate events can project to the same excerpt.
			if (
				options?.generatedDisplay &&
				stance === "supports" &&
				isDeepStrictEqual(source, revision.source)
			)
				continue;
			evidence.push({ ...excerpt, stance });
		}
		const confirmedScope = this.requiresConfirmation(revision.source)
			? this.currentConfirmation(revision.source)
			: undefined;
		return { primary, evidence, applicability: revision.applicability, confirmedScope };
	}

	/** Return pointers only. Each candidate still needs a current shadow read. */
	private priorObservations(before: string) {
		return this.db
			.prepare<[string, string, string, string, string], { id: number; updatedAt: string }>(
				`SELECT memory_items.id, memory_items.updated_at AS updatedAt
			FROM memory_items JOIN sessions ON sessions.id = memory_items.session_id
			WHERE memory_items.active = 1 AND memory_items.deleted_at IS NULL
			AND memory_items.actor_id = ? AND memory_items.origin_device_id = ?
			AND memory_items.scope_id = ? AND ${REPOSITORY} = ?
			AND julianday(memory_items.updated_at) < julianday(?)
			ORDER BY memory_items.updated_at DESC, memory_items.id DESC LIMIT 64`,
			)
			.all(
				this.actor,
				this.store.deviceId,
				LOCAL_DEFAULT_SCOPE_ID,
				this.repositoryIdentity,
				before,
			);
	}

	/** Bind an unconfirmed comparison without making ordinary recall treat it as a claim. */
	// The verified turn supplies the project and session boundary. An item in
	// that turn may come from a different author or predate creation receipts.
	private feedbackMemory(id: number) {
		const reader = {
			db: this.db,
			ownershipFilterContext: () => ownershipFilterContext(this.store),
		};
		if (!Number.isSafeInteger(id) || !deliverableMemoryIds(reader, [id]).has(id)) return null;
		const row = this.db
			.prepare<
				[number],
				{
					id: number;
					rev: number;
					import_key: string | null;
					scope_id: string | null;
					origin_device_id: string | null;
					created_at: string;
					title: string;
					kind: string;
					narrative: string | null;
					facts: string | null;
					body_text: string;
				}
			>(`SELECT id, rev, import_key, title, kind, narrative, facts, body_text,
			session_id, created_at, actor_id, origin_device_id, scope_id, visibility
			FROM memory_items WHERE id=?`)
			.get(id);
		if (!row) return null;
		if (row.import_key && row.origin_device_id) {
			const tombstone = retainedMemoryTombstoneClock(
				this.db,
				row.import_key,
				row.scope_id || LOCAL_DEFAULT_SCOPE_ID,
				row.origin_device_id,
			);
			if (tombstone && tombstone[0] >= row.rev) return null;
		}
		const sourceToken = row.import_key
			? this.token("learning-source", row.import_key)
			: this.token("training-legacy", id, row.created_at);
		// Access can return after an erasure. Deleting the memory detached its old exposures and
		// the new source anchor has a new nonce, so only later turns can use this memory.
		return { row, sourceToken };
	}

	private feedbackStamp(id: number) {
		const source = this.feedbackMemory(id);
		if (!source) return null;
		this.registerSourceAnchor({
			memoryId: id,
			owner: PREVIEW_ANCHOR_OWNER,
			sourceToken: source.sourceToken,
		});
		const nonce = this.sourceNonce(id);
		return nonce
			? `feedback:${this.token("training-source", this.owner, source.row, nonce)}`
			: null;
	}

	private comparisonStamp(id: number) {
		const row = this.shadowMemory(id);
		if (!row || row.tracked) return null;
		const source = this.eligibleSource(
			{ memoryImportKey: row.import_key, memoryRev: row.rev },
			{ eventId: null, rootInteractionId: null },
		);
		const anchor = source?.refs[0];
		if (!source || !anchor) return null;
		this.registerSourceAnchor({ ...anchor, owner: PREVIEW_ANCHOR_OWNER });
		const nonce = this.sourceNonce(id);
		return nonce
			? this.token("learning-comparison", this.owner, source.sourceStamp, nonce, row.created_at)
			: null;
	}

	/** Keep source reads and dependent local review writes synchronous in one transaction. */
	useShadowReads<T>(
		use: (read: {
			ownerStamp: string;
			trainingOwner: string;
			selectionStamp: (revisionId: string) => string | null;
			comparisonStamp: (id: number) => string | null;
			feedbackMemory: (
				id: number,
			) => NonNullable<ReturnType<LearningAccess["feedbackMemory"]>>["row"] | null;
			feedbackStamp: (id: number) => string | null;
			priorObservations: LearningAccess["priorObservations"];
			correctedBody: (
				id: number,
				conditions: CorrectionScope,
				position?: "opening" | "trailing",
			) => string | null;
			/** Stable only for deduplication. Authorization still requires ownerStamp. */
			reviewIdentity: string;
			reviewClaim: LearningAccess["reviewClaim"];
			memory: (id: number) => ReturnType<LearningAccess["shadowMemory"]>;
			ordinaryBaseline: LearningAccess["ordinaryBaseline"];
			revision: (id: string, rowLimit: number) => ReturnType<LearningAccess["shadowRevision"]>;
		}) => T extends PromiseLike<unknown> ? never : T,
	): T {
		return this.current(() => {
			let reading = true;
			try {
				return use({
					ownerStamp: this.owner,
					trainingOwner: this.trainingOwner,
					comparisonStamp: (id) => (reading ? this.comparisonStamp(id) : null),
					feedbackMemory: (id) => (reading ? (this.feedbackMemory(id)?.row ?? null) : null),
					feedbackStamp: (id) => (reading ? this.feedbackStamp(id) : null),
					priorObservations: (before) => (reading ? this.priorObservations(before) : []),
					selectionStamp: (id) =>
						reading && this.boundRevision(id) ? this.selectionStamp(id) : null,
					correctedBody: (id, conditions, position) =>
						reading ? this.correctedBody(id, conditions, position) : null,
					reviewIdentity: this.token(
						"learning-review-identity",
						this.actor,
						this.repositoryIdentity,
					),
					reviewClaim: (id, options) => (reading ? this.reviewClaim(id, options) : null),
					memory: (id) => (reading ? this.shadowMemory(id) : null),
					ordinaryBaseline: (id) => (reading ? this.ordinaryBaseline(id) : null),
					revision: (id, rowLimit) => (reading ? this.shadowRevision(id, rowLimit) : null),
				});
			} finally {
				reading = false;
			}
		});
	}
}

function readRetryState(
	row:
		| (Omit<StoredRetry, "at" | "bindingStamp"> & {
				at: number | null;
				bindingStamp: string | null;
		  })
		| undefined,
): RetryState | undefined {
	if (!row) return;
	const { at, bindingStamp, ...state } = row;
	return {
		...state,
		...(at === null ? {} : { at }),
		...(bindingStamp === null ? {} : { bindingStamp }),
	};
}

function containsSpan(row: SourceRow, { field, start, end }: LearningSpan) {
	if (field !== "body_text" && field !== "title" && field !== "narrative") return false;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0) return false;
	const text = row[field];
	return typeof text === "string" && end > start && end <= text.length;
}
