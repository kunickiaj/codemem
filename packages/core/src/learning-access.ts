import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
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
import { learningProcessorKey } from "./learning-retry-schema.js";
import type { LearningSignal, LearningSpan } from "./learning-signals.js";
import { hasRecordedLocalCreation } from "./memory-creation-provenance.js";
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
export type LearningSourceProof = { source: LearningProvenance; proof: string };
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
export function beginLearningAccess(store: PackDeliveryStore, repositoryIdentity: string) {
	return new LearningAccess(store, repositoryIdentity);
}

const PROGRESS_PREFIX = "shadow-progress:";

class LearningAccess {
	private readonly db;
	private readonly guard: PackDeliveryGuard;
	private readonly storeId: string;
	private readonly actor: string;
	private readonly owner: string;

	constructor(
		private readonly store: PackDeliveryStore,
		private readonly repositoryIdentity: string,
	) {
		this.db = store.db;
		this.guard = beginPackDelivery(store);
		const proof = captureDeliveryProof(store);
		const storeId = this.db
			.prepare("SELECT store_id FROM store_identity WHERE id = 1")
			.pluck()
			.get();
		if (typeof storeId !== "string" || !storeId || !repositoryIdentity.trim())
			throw new Error(UNAVAILABLE);
		this.storeId = storeId;
		this.actor = proof.actorId;
		this.owner = this.token("learning-owner", proof, repositoryIdentity);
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

	private sourceRow(span: SourcePointer): SourceRow | undefined {
		const { memoryImportKey, memoryRev } = span;
		const { clauses, params } = buildFilterClausesWithContext(
			{ ownership_scope: "mine" },
			ownershipFilterContext(this.store),
		);
		const rows = this.db
			.prepare<unknown[], SourceRow>(
				`SELECT memory_items.id, memory_items.session_id, memory_items.rev, memory_items.title,
			 memory_items.narrative, memory_items.body_text, memory_items.visibility,
			 sessions.import_key AS session_key
			 FROM memory_items JOIN sessions ON sessions.id = memory_items.session_id
			 WHERE memory_items.import_key = ? AND memory_items.rev = ?
			 AND memory_items.active = 1 AND memory_items.deleted_at IS NULL
			 AND memory_items.actor_id = ? AND memory_items.origin_device_id = ? AND memory_items.scope_id = ?
			 AND ${REPOSITORY} = ? AND ${clauses.join(" AND ")} LIMIT 2`,
			)
			.all(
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
		if (
			tableExists(this.db, "memory_foreign_revisions") &&
			this.db
				.prepare("SELECT 1 FROM memory_foreign_revisions WHERE entity_id = ?")
				.get(memoryImportKey)
		)
			return;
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

	private eligibleSource(span: SourcePointer, lineage: LearningLineage) {
		if (
			[lineage.eventId, lineage.rootInteractionId].some(
				(id) => id !== null && typeof id !== "string",
			)
		)
			return null;
		const row = this.sourceRow(span);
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
		const eligible = this.eligibleSource(source.span, source);
		if (!eligible || (source.sessionKey !== null && source.sessionKey !== eligible.row.session_key))
			return [];
		return eligible.refs;
	}

	private isErased(tokens: readonly string[]) {
		const erased = this.db.prepare("SELECT 1 FROM learning_erasure_markers WHERE token = ?");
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

	private current<T>(use: () => T): T {
		return this.db
			.transaction(() => {
				this.guard.assertCurrent();
				const result = use();
				this.guard.assertCurrent();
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

	/** Metadata only. The scan is not a grant to read or send a source. */
	nextRevision(after: LearningScanPosition | null) {
		this.guard.assertCurrent();
		const row = this.db.transaction(() => this.seekRevision(after)).deferred();
		this.guard.assertCurrent();
		return row;
	}

	/** A retry can move outside its scan range. This lookup grants no source access. */
	findRetryRevision(id: number, rev: number) {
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
	readObservation(revision: LearningSourceRevision) {
		return this.current(() => {
			const eligible = this.eligibleSource(revision, { eventId: null, rootInteractionId: null });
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
		return "source" in binding
			? this.matchingProof(binding.source, [binding.proof])
			: this.observationRefs(binding);
	}

	currentContributions<T extends { binding: LearningObservationProof | LearningSourceProof }>(
		rows: readonly T[],
	) {
		return this.current(() => rows.filter(({ binding }) => this.currentRefs(binding)));
	}

	private progressToken(input: LearningObservationProof | LearningSourceProof) {
		const stamp = "source" in input ? input.proof : input.stamp;
		return `${PROGRESS_PREFIX}${this.token(this.owner, stamp)}`;
	}

	// A selection is useful to an internal resolver, but must not be delivered or
	// used to suppress anything before useSelection re-reads it under the lock.
	/** Supply verified lineage only. Use nulls until separate evidence links the event. */
	readSource(span: LearningSpan, lineage: LearningLineage, excerpt?: string) {
		return this.current(() => {
			const eligible = this.eligibleSource(span, lineage);
			if (!eligible) return null;
			const text = eligible.row[span.field]?.slice(span.start, span.end) ?? "";
			if (excerpt !== undefined && text !== excerpt) return null;
			const anchor = eligible.refs[0];
			if (!anchor) return null;
			this.db
				.prepare(`INSERT INTO learning_source_refs
				(memory_id, revision_id, owner_stamp, source_stamp, source_token, event_token)
				VALUES (@memoryId, '', @owner, hex(randomblob(32)), @sourceToken, '')
				ON CONFLICT DO NOTHING`)
				.run(anchor);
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

	/** Start synchronously under authorization. Put any promise in the returned value. */
	startAttestedSource<T>(
		signal: LearningSignal,
		excerpt: string,
		start: StartHandoff<T>,
	): T | null {
		if (!signal.eventId || !signal.rootInteractionId || signal.origin === "unknown") return null;
		return this.current(() => {
			const read = this.readSource(signal.span, signal, excerpt);
			if (!read) return null;
			const binding = { source: { ...signal, sessionKey: read.sessionKey }, proof: read.proof };
			const receipt = this.db.prepare(
				"SELECT 1 FROM learning_source_refs WHERE revision_id = ? LIMIT 1",
			);
			if (receipt.get(this.progressToken(binding))) return null;
			this.guard.assertCurrent();
			return start(read.text, binding);
		});
	}

	select(claimKey: string) {
		return this.current(() => this.read(claimKey));
	}

	/** Shadow comparisons use one clock reading for all members and linked targets. */
	selectAt(claimKey: string, at: string) {
		return this.current(() => this.read(claimKey, at));
	}

	/** Worker dedup only. Expiry of conditions does not make the original source a new act. */
	priorProcessing(claimKey: string) {
		return this.current(() =>
			readLearningClaimRevisions(this.db, this.storageKey(claimKey)).flatMap(({ revisionId }) => {
				const revision = this.boundRevision(revisionId);
				return revision
					? [{ source: revision.source, scoped: revision.applicability.length > 0 }]
					: [];
			}),
		);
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
		options: { remember?: boolean } = {},
	) {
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
			UNION ALL SELECT 1 FROM learning_claim_revisions WHERE memory_import_key = ?
			UNION ALL SELECT 1 FROM learning_claim_evidence WHERE memory_import_key = ? LIMIT 1`)
				.get(id, `${PROGRESS_PREFIX}*`, key, key) != null;
		return { ...source, ...extras, import_key: key, tracked };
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
		const source = this.sourceRow(revision.source.span);
		return source ? { ...revision, memoryId: source.id } : null;
	}

	private reviewExcerpt({ span, origin }: LearningProvenance) {
		const row = this.sourceRow(span);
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

	private reviewClaim(revisionId: string) {
		const revision = this.shadowRevision(revisionId, 64);
		if (!revision) return null;
		const primary = this.reviewExcerpt(revision.source);
		if (!primary) return null;
		const evidence = [];
		for (const { source, stance } of revision.evidence) {
			const excerpt = this.reviewExcerpt(source);
			if (!excerpt) return null;
			evidence.push({ ...excerpt, stance });
		}
		return { primary, evidence, applicability: revision.applicability };
	}

	/** Use only synchronous reads within the guarded transaction. No source proofs are minted. */
	useShadowReads<T>(
		use: (read: {
			ownerStamp: string;
			/** Stable only for deduplication. Authorization still requires ownerStamp. */
			reviewIdentity: string;
			reviewClaim: (id: string) => ReturnType<LearningAccess["reviewClaim"]>;
			memory: (id: number) => ReturnType<LearningAccess["shadowMemory"]>;
			revision: (id: string, rowLimit: number) => ReturnType<LearningAccess["shadowRevision"]>;
		}) => T extends PromiseLike<unknown> ? never : T,
	): T {
		return this.current(() => {
			let reading = true;
			try {
				return use({
					ownerStamp: this.owner,
					reviewIdentity: this.token(
						"learning-review-identity",
						this.actor,
						this.repositoryIdentity,
					),
					reviewClaim: (id) => (reading ? this.reviewClaim(id) : null),
					memory: (id) => (reading ? this.shadowMemory(id) : null),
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
