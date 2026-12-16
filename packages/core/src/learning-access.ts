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
	readLearningClaimRevisions,
	recordLearningApplicability,
	recordLearningClaimEvidence,
	recordLearningClaimRelationship,
	recordLearningClaimRevision,
} from "./learning-claim-store.js";
import type { LearningSpan } from "./learning-signals.js";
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

export interface LearningBatch {
	claim: LearningClaimRevisionInput;
	sourceProofs: readonly string[];
	evidence?: readonly LearningClaimEvidenceInput[];
	applicability?: readonly LearningApplicability[];
	relationships?: readonly (Omit<LearningClaimRelationship, "fromRevisionId" | "evidenceId"> & {
		evidenceIndex: number;
	})[];
	checkpoint?: { processorKey: string; expectedGeneration: number; cursorKey: string };
}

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
		return { processorKey: this.token("learning-processor", processorKey), scopeKey: this.owner };
	}

	private sourceRow(span: LearningSpan): SourceRow | undefined {
		if (span.field !== "body_text" && span.field !== "title" && span.field !== "narrative") return;
		if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start < 0)
			return;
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
				span.memoryImportKey,
				span.memoryRev,
				this.actor,
				this.store.deviceId,
				LOCAL_DEFAULT_SCOPE_ID,
				this.repositoryIdentity,
				...params,
			);
		const row = rows[0];
		if (!row || rows.length !== 1) return;
		if (!hasRecordedLocalCreation(this.db, span.memoryImportKey)) return;
		if (
			tableExists(this.db, "memory_foreign_revisions") &&
			this.db
				.prepare("SELECT 1 FROM memory_foreign_revisions WHERE entity_id = ?")
				.get(span.memoryImportKey)
		)
			return;
		const tombstone = retainedMemoryTombstoneClock(
			this.db,
			span.memoryImportKey,
			LOCAL_DEFAULT_SCOPE_ID,
			this.store.deviceId,
		);
		if (tombstone && tombstone[0] >= span.memoryRev) return;
		const text = row[span.field];
		if (typeof text !== "string" || span.end > text.length || span.end <= span.start) return;
		return row;
	}

	private eligibleSource(span: LearningSpan, lineage: LearningLineage) {
		if (
			[lineage.eventId, lineage.rootInteractionId].some(
				(id) => id !== null && typeof id !== "string",
			)
		)
			return null;
		const row = this.sourceRow(span);
		if (!row) return null;
		const sourceToken = this.token("learning-source", span.memoryImportKey);
		const replayTokens = [
			lineage.eventId ? this.token("learning-event", lineage.eventId) : "",
			...(lineage.rootInteractionId
				? [this.token("learning-root", lineage.rootInteractionId)]
				: []),
		];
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
		const refs = this.bindings(source);
		const ref = refs[0];
		if (!ref) throw new Error(UNAVAILABLE);
		const nonce = this.sourceNonce(ref.memoryId);
		if (!nonce || !proofs.includes(this.sourceProof(source.span, source, ref.sourceStamp, nonce)))
			throw new Error(UNAVAILABLE);
		this.insertRefs(revisionId, refs);
		if (!this.sourceStillBound(revisionId, source)) throw new Error(UNAVAILABLE);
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
		for (const ref of refs) insert.run({ revisionId, ...ref });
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
		const key = this.db
			.prepare<[string], string>(
				"SELECT claim_key FROM learning_claim_revisions WHERE revision_id = ?",
			)
			.pluck()
			.get(revisionId);
		if (!key) return null;
		const revision = readLearningClaimRevisions(this.db, key).find(
			(item) => item.revisionId === revisionId,
		);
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

	private readRevision(revisionId: string) {
		const revision = this.boundRevision(revisionId);
		if (!revision) return null;
		const now = new Date().toISOString();
		const applicability = revision.applicability.filter(
			(item) => item.validFrom <= now && (!item.validUntil || now < item.validUntil),
		);
		if (revision.applicability.length && !applicability.length) return null;
		return { ...revision, applicability };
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

	private read(claimKey: string) {
		return readLearningClaimRevisions(this.db, this.storageKey(claimKey)).flatMap(
			({ revisionId }) => {
				const revision = this.readRevision(revisionId);
				if (!revision) return [];
				const relationships = readLearningClaimRelationships(this.db, revisionId).filter(
					(edge) =>
						revision.evidence.some((item) => item.evidenceId === edge.evidenceId) &&
						this.readRevision(edge.toRevisionId),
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
		if (
			checkpoint &&
			advanceLearningCheckpoint(db, this.checkpointKey(checkpoint.processorKey), checkpoint) !==
				"advanced"
		) {
			throw new Error("learning_checkpoint_conflict");
		}
		return revisionId;
	}

	// A selection is useful to an internal resolver, but must not be delivered or
	// used to suppress anything before useSelection re-reads it under the lock.
	/** Supply verified lineage only. Use nulls until separate evidence links the event. */
	readSource(span: LearningSpan, lineage: LearningLineage) {
		return this.current(() => {
			const eligible = this.eligibleSource(span, lineage);
			if (!eligible) return null;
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
				text: eligible.row[span.field]?.slice(span.start, span.end) ?? "",
				proof: this.sourceProof(span, lineage, eligible.sourceStamp, nonce),
			};
		});
	}

	select(claimKey: string) {
		return this.current(() => this.read(claimKey));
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

	readCheckpoint(processorKey: string) {
		return this.current(() => readLearningCheckpoint(this.db, this.checkpointKey(processorKey)));
	}
}
