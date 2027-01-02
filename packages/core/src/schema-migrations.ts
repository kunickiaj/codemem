/**
 * Ordered changes to the device store's schema.
 *
 * The schema that `bootstrapSchema` creates and `ensureAdditiveSchemaCompatibility`
 * repairs is the baseline. Those two build it from "create if missing" checks with no
 * order and no record of what ran. A change made after the baseline goes in
 * `SCHEMA_MIGRATIONS` instead. Each step has a number, runs once per store, and is
 * recorded in the `schema_migrations` table. A new store and an upgraded store run the
 * same steps in the same order, so they end with the same schema.
 */

import type { Database } from "better-sqlite3";
import { addAccessStateColumns } from "./access-state-schema.js";
import { addCopiesSetAsideSchema } from "./copies-set-aside-schema.js";
import { assertNoPreparedServingGroups } from "./device-storage-format.js";
import {
	addExchangeFailureSchema,
	addExchangePassedSchema,
	addExchangeSchema,
	addExchangeStartsSchema,
	addExchangeWaitingSchema,
	addReadAgainSchema,
	addWithheldDeliverySchema,
} from "./exchange-schema.js";
import { LEARNING_RESTART_CURSOR } from "./learning-checkpoint-restart.js";
import { installLearningConfirmationSchema } from "./learning-confirmation-store.js";
import { installLearningRetrySchema } from "./learning-retry-schema.js";
import {
	addMemoryAuthorSchema,
	addSentPersonSchema,
	assertMemoryAuthorTriggers,
	replaceEvidenceContentTrigger,
} from "./memory-author-schema.js";
import { ensureMemoryCopyProvenanceSchema } from "./memory-copy-provenance.js";
import { addFactIndexSchema } from "./memory-fact-index-schema.js";
import { MEMORY_FTS_UPDATE_V8 } from "./memory-fts-update.js";
import { addOlderVersionSchema } from "./older-version-schema.js";
import { addPairAcceptanceSchema } from "./pair-acceptance.js";
import { addAcceptedInvitationSchema } from "./person-invitation-store-schema.js";
import { repositoryIdentitySql } from "./project.js";
import { addRemovalNoticeSchema } from "./removal-notice-schema.js";
import { tableExists } from "./schema-lookups.js";
import { addSyncTransferScopeSchema } from "./sync-transfer-scope-schema.js";
import { addUnappliedChangesSchema } from "./unapplied-changes-schema.js";
import { addWriterStatementSchema } from "./writer-statement-schema.js";

export interface SchemaMigration {
	/** Position in the list, counting from 1. A released step keeps its number and name. */
	id: number;
	/** Recorded beside the number, so a store shows which change each number was. */
	name: string;
	/**
	 * True when a codemem that does not know this step must not open the store after it,
	 * because the step changes something earlier releases read or write. Leave it out for
	 * a change earlier releases cannot notice, such as a new table.
	 *
	 * Every open checks this, and so does each sync pass. A viewer or MCP server of an
	 * earlier release that already has the store open keeps using it until it restarts,
	 * unless the step also sets `needsExclusiveStore`.
	 */
	blocksOlderReleases?: boolean;
	/**
	 * True when an earlier release that still has the store open could undo what the step
	 * protects. An existing store then gets the step only on a connection that has locked
	 * every other one out, which `connectUpgraded` and `connectForWrite` arrange. Set
	 * `blocksOlderReleases` too, so that those releases can't open the store afterwards.
	 */
	needsExclusiveStore?: boolean;
	/**
	 * Makes the change. It runs inside the transaction that records it, with foreign keys
	 * on, which limits what it can do:
	 * - It must be quick. Other processes that open the store wait five seconds for the
	 *   transaction and then fail. Backfills belong to the maintenance worker.
	 * - It must not need sqlite-vec or the vector tables. A store with embeddings off has
	 *   neither.
	 * - It cannot turn foreign keys off, so it must not rebuild a table by copying and
	 *   dropping it: the drop deletes rows in tables that refer to it.
	 * - It cannot run VACUUM or BEGIN. `db.transaction()` works and nests.
	 */
	up: (db: Database) => void;
}

/** Names the step that an existing store on disk gets only on an exclusive WAL connection. */
export const EXCLUSIVE_UPGRADE_STEP = "exclusive_store_upgrade";

/** Every step, oldest first. Append only. */
export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
	{
		id: 1,
		name: "local_learning_claims",
		up(db) {
			// Source references deliberately have no foreign keys to memories or sessions.
			// A separate eligibility and erasure step owns their lifecycle.
			db.exec(`
				CREATE TABLE learning_claim_revisions (
					revision_id TEXT PRIMARY KEY,
					claim_key TEXT NOT NULL,
					claim_rev INTEGER NOT NULL CHECK (claim_rev BETWEEN 0 AND 9007199254740991),
					memory_import_key TEXT NOT NULL,
					memory_rev INTEGER NOT NULL CHECK (memory_rev BETWEEN 0 AND 9007199254740991),
					field TEXT NOT NULL CHECK (field IN ('title', 'narrative', 'body_text')),
					span_start INTEGER NOT NULL CHECK (span_start >= 0),
					span_end INTEGER NOT NULL CHECK (span_end BETWEEN span_start + 1 AND 9007199254740991),
					session_key TEXT,
					event_id TEXT,
					root_interaction_id TEXT,
					origin TEXT NOT NULL CHECK (origin IN (
						'correction', 'explicit_request', 'explicit_approval', 'observed_result',
						'inherited_policy', 'agent_inference', 'unknown'
					)),
					CHECK (event_id IS NOT NULL OR (origin = 'unknown' AND root_interaction_id IS NULL))
				) STRICT;
				CREATE INDEX idx_learning_claim_identity
					ON learning_claim_revisions(claim_key, claim_rev, revision_id);
				CREATE INDEX idx_learning_claim_source
					ON learning_claim_revisions(memory_import_key, memory_rev);

				CREATE TABLE learning_claim_applicability (
					revision_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
					task_key TEXT,
					project_key TEXT,
					branch TEXT,
					tool TEXT,
					tool_version TEXT,
					environment TEXT,
					valid_from TEXT NOT NULL,
					valid_until TEXT,
					CHECK (tool_version IS NULL OR tool IS NOT NULL),
					CHECK (valid_until IS NULL OR valid_from < valid_until),
					PRIMARY KEY (revision_id, version)
				) STRICT;

				CREATE TABLE learning_claim_evidence (
					revision_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					evidence_id TEXT NOT NULL,
					stance TEXT NOT NULL CHECK (stance IN ('supports', 'opposes')),
					memory_import_key TEXT NOT NULL,
					memory_rev INTEGER NOT NULL CHECK (memory_rev BETWEEN 0 AND 9007199254740991),
					field TEXT NOT NULL CHECK (field IN ('title', 'narrative', 'body_text')),
					span_start INTEGER NOT NULL CHECK (span_start >= 0),
					span_end INTEGER NOT NULL CHECK (span_end BETWEEN span_start + 1 AND 9007199254740991),
					session_key TEXT,
					event_id TEXT,
					root_interaction_id TEXT,
					origin TEXT NOT NULL CHECK (origin IN (
						'correction', 'explicit_request', 'explicit_approval', 'observed_result',
						'inherited_policy', 'agent_inference', 'unknown'
					)),
					CHECK (event_id IS NOT NULL OR (origin = 'unknown' AND root_interaction_id IS NULL)),
					PRIMARY KEY (revision_id, evidence_id)
				) STRICT;
				CREATE INDEX idx_learning_evidence_source
					ON learning_claim_evidence(memory_import_key, memory_rev);

				CREATE TABLE learning_claim_relationships (
					from_revision_id TEXT NOT NULL,
					to_revision_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					kind TEXT NOT NULL CHECK (kind IN (
						'reinforces', 'qualifies', 'contradicts', 'supersedes', 'resolves'
					)),
					evidence_id TEXT NOT NULL,
					reason_code TEXT NOT NULL,
					CHECK (from_revision_id <> to_revision_id),
					PRIMARY KEY (from_revision_id, to_revision_id, kind, evidence_id),
					FOREIGN KEY (from_revision_id, evidence_id)
						REFERENCES learning_claim_evidence(revision_id, evidence_id) ON DELETE CASCADE
				) STRICT;
				CREATE INDEX idx_learning_relationship_target
					ON learning_claim_relationships(to_revision_id);
				CREATE INDEX idx_learning_relationship_evidence
					ON learning_claim_relationships(from_revision_id, evidence_id);

				CREATE TABLE learning_checkpoints (
					processor_key TEXT NOT NULL,
					scope_key TEXT NOT NULL,
					generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
					cursor_key TEXT NOT NULL,
					PRIMARY KEY (processor_key, scope_key)
				) STRICT;
			`);
		},
	},
	{
		id: 2,
		name: "local_learning_erasure",
		blocksOlderReleases: true,
		up(db) {
			// Step 1 had no way to bind evidence to an eligible source. Discard any
			// staged records rather than promote them into the protected store.
			db.exec(`
				DELETE FROM learning_claim_revisions;
				DELETE FROM learning_checkpoints;

				CREATE TABLE learning_source_refs (
					memory_id INTEGER NOT NULL,
					revision_id TEXT NOT NULL,
					owner_stamp TEXT NOT NULL CHECK (length(owner_stamp) = 64),
					source_stamp TEXT NOT NULL CHECK (length(source_stamp) = 64),
					source_token TEXT NOT NULL CHECK (length(source_token) = 64),
					event_token TEXT NOT NULL CHECK (length(event_token) IN (0, 64)),
					PRIMARY KEY (memory_id, revision_id, event_token)
				) STRICT;
				CREATE INDEX idx_learning_source_refs_event ON learning_source_refs(event_token);
				CREATE INDEX idx_learning_source_refs_revision ON learning_source_refs(revision_id);

				CREATE TABLE learning_erasure_markers (
					token TEXT PRIMARY KEY CHECK (length(token) = 64)
				) STRICT;

				CREATE TRIGGER project_learning_purge_revision AFTER DELETE ON learning_claim_revisions
				BEGIN
					DELETE FROM learning_claim_relationships
						WHERE from_revision_id = OLD.revision_id OR to_revision_id = OLD.revision_id;
					DELETE FROM learning_claim_evidence WHERE revision_id = OLD.revision_id;
					DELETE FROM learning_claim_applicability WHERE revision_id = OLD.revision_id;
				END;

				CREATE TRIGGER project_learning_erase_deleted_memory AFTER DELETE ON memory_items
					WHEN EXISTS (SELECT 1 FROM learning_source_refs WHERE memory_id = OLD.id)
				BEGIN
					${learningErasureBody("SELECT OLD.id")}
				END;
				CREATE TRIGGER project_learning_erase_unavailable_memory
					AFTER UPDATE OF active, deleted_at, import_key ON memory_items
					WHEN (NEW.deleted_at IS NOT NULL OR NEW.active IS NOT 1 OR NEW.import_key IS NOT OLD.import_key)
						AND EXISTS (SELECT 1 FROM learning_source_refs WHERE memory_id = OLD.id)
				BEGIN
					${learningErasureBody("SELECT OLD.id")}
				END;
				CREATE TRIGGER project_learning_erase_deleted_session BEFORE DELETE ON sessions
				WHEN EXISTS (SELECT 1 FROM memory_items JOIN learning_source_refs
					ON memory_id = memory_items.id WHERE session_id = OLD.id)
				BEGIN
					${learningErasureBody(SESSION_MEMORY_IDS)}
				END;

				-- REPLACE skips delete triggers on ordinary raw connections.
				-- AFTER INSERT runs for replacement inserts, not standard UPSERT updates.
				CREATE TRIGGER project_learning_guard_memory_insert AFTER INSERT ON memory_items
				WHEN EXISTS (SELECT 1 FROM learning_source_refs LEFT JOIN memory_items ON memory_items.id = memory_id
					WHERE memory_items.id IS NULL OR memory_id = NEW.id)
				BEGIN SELECT RAISE(ABORT, 'learning_source_replacement'); END;
				-- UPDATE OF matches the spelling used by the writer, including rowid aliases.
				CREATE TRIGGER project_learning_guard_memory_update
				AFTER UPDATE OF id, rowid, oid, _rowid_, session_id, kind, visibility, workspace_id, dedup_key, active ON memory_items
				WHEN EXISTS (SELECT 1 FROM learning_source_refs LEFT JOIN memory_items ON memory_items.id = memory_id
					WHERE memory_items.id IS NULL OR (NEW.id IS NOT OLD.id AND memory_id = NEW.id))
				BEGIN SELECT RAISE(ABORT, 'learning_source_replacement'); END;
				CREATE TRIGGER project_learning_guard_session_insert AFTER INSERT ON sessions
				WHEN EXISTS (SELECT 1 FROM memory_items JOIN learning_source_refs ON memory_id = memory_items.id
					WHERE session_id = NEW.id)
				BEGIN SELECT RAISE(ABORT, 'learning_source_replacement'); END;
				CREATE TRIGGER project_learning_guard_session_update BEFORE UPDATE ON sessions
				WHEN NEW.id IS NOT OLD.id AND EXISTS (
					SELECT 1 FROM memory_items JOIN learning_source_refs ON memory_id = memory_items.id
					WHERE session_id IN (OLD.id, NEW.id))
				BEGIN SELECT RAISE(ABORT, 'learning_source_replacement'); END;
				CREATE TRIGGER project_learning_invalidate_changed_memory
					AFTER UPDATE OF rev, scope_id, actor_id, origin_device_id, title, body_text, narrative, session_id, visibility
					ON memory_items
					WHEN NEW.rev IS NOT OLD.rev OR NEW.scope_id IS NOT OLD.scope_id
						OR NEW.actor_id IS NOT OLD.actor_id OR NEW.origin_device_id IS NOT OLD.origin_device_id
						OR NEW.title IS NOT OLD.title
						OR NEW.body_text IS NOT OLD.body_text OR NEW.narrative IS NOT OLD.narrative
						OR NEW.session_id IS NOT OLD.session_id OR NEW.visibility IS NOT OLD.visibility
				BEGIN
					${invalidateLearningSources("SELECT OLD.id")}
				END;
				CREATE TRIGGER project_learning_invalidate_changed_repository AFTER UPDATE OF metadata_json, import_key ON sessions
					WHEN NEW.import_key IS NOT OLD.import_key
						OR (${repositoryIdentitySql("OLD.metadata_json")}) IS NOT (${repositoryIdentitySql("NEW.metadata_json")})
				BEGIN
					${invalidateLearningSources(SESSION_MEMORY_IDS)}
				END;
			`);
		},
	},
	{
		id: 3,
		name: "local_learning_review",
		up(db) {
			// These names are private in either store shape. The existing offline
			// converter deletes claim revisions before renaming their tables.
			db.exec(`
				CREATE TABLE project_learning_review_proposals (
					display_revision TEXT PRIMARY KEY CHECK (length(display_revision) = 64 AND display_revision NOT GLOB '*[^0-9a-f]*'),
					owner_stamp TEXT NOT NULL CHECK (length(owner_stamp) = 64 AND owner_stamp NOT GLOB '*[^0-9a-f]*'),
					lesson_id TEXT NOT NULL CHECK (length(lesson_id) = 64 AND lesson_id NOT GLOB '*[^0-9a-f]*'),
					evidence_id TEXT NOT NULL CHECK (length(evidence_id) = 64 AND evidence_id NOT GLOB '*[^0-9a-f]*'),
					display_stamp TEXT NOT NULL CHECK (length(display_stamp) = 64 AND display_stamp NOT GLOB '*[^0-9a-f]*'),
					channel TEXT NOT NULL CHECK (channel IN ('review', 'shadow')),
					is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
					UNIQUE (display_revision, owner_stamp, lesson_id, evidence_id)
				) STRICT;
				CREATE UNIQUE INDEX idx_project_learning_review_head
					ON project_learning_review_proposals(owner_stamp, lesson_id, channel)
					WHERE is_current = 1;

				CREATE TABLE project_learning_review_dependencies (
					display_revision TEXT NOT NULL REFERENCES project_learning_review_proposals ON DELETE CASCADE,
					claim_revision_id TEXT NOT NULL REFERENCES learning_claim_revisions,
					applicability_version INTEGER CHECK (applicability_version BETWEEN 1 AND 9007199254740991),
					role TEXT NOT NULL CHECK (role IN ('supports', 'opposes')),
					PRIMARY KEY (display_revision, claim_revision_id)
				) STRICT;
				CREATE INDEX idx_project_learning_review_claim ON project_learning_review_dependencies(claim_revision_id);

				CREATE TABLE project_learning_review_decisions (
					display_revision TEXT NOT NULL,
					owner_stamp TEXT NOT NULL,
					lesson_id TEXT NOT NULL,
					evidence_id TEXT NOT NULL,
					decision_version INTEGER NOT NULL CHECK (decision_version BETWEEN 1 AND 9007199254740991),
					request_token TEXT NOT NULL CHECK (length(request_token) = 64 AND request_token NOT GLOB '*[^0-9a-f]*'),
					payload_token TEXT NOT NULL CHECK (length(payload_token) = 64 AND payload_token NOT GLOB '*[^0-9a-f]*'),
					action TEXT NOT NULL CHECK (action IN ('approve', 'correct', 'narrow', 'undo', 'dismiss', 'snooze')),
					decided_at_ms INTEGER NOT NULL CHECK (decided_at_ms BETWEEN 0 AND 9007199254740991),
					snooze_until_ms INTEGER CHECK (snooze_until_ms BETWEEN 0 AND 9007199254740991),
					correction TEXT,
					scope_json TEXT,
					CHECK (
						(action = 'snooze' AND snooze_until_ms IS NOT NULL AND snooze_until_ms > decided_at_ms)
						OR (action <> 'snooze' AND snooze_until_ms IS NULL)
					),
					CHECK (
						(action = 'correct' AND correction IS NOT NULL AND length(correction) BETWEEN 1 AND 256)
						OR (action <> 'correct' AND correction IS NULL)
					),
					CHECK (
						(action = 'narrow' AND scope_json IS NOT NULL AND json_type(scope_json) = 'object' AND scope_json <> '{}')
						OR (action <> 'narrow' AND scope_json IS NULL)
					),
					PRIMARY KEY (owner_stamp, lesson_id, evidence_id, decision_version),
					UNIQUE (owner_stamp, request_token),
					FOREIGN KEY (display_revision, owner_stamp, lesson_id, evidence_id)
						REFERENCES project_learning_review_proposals(display_revision, owner_stamp, lesson_id, evidence_id)
						ON DELETE CASCADE
				) STRICT;
				CREATE INDEX idx_project_learning_review_decision_display
					ON project_learning_review_decisions(display_revision);

				CREATE TRIGGER project_learning_review_check_decision BEFORE INSERT ON project_learning_review_decisions
				BEGIN
					SELECT RAISE(ABORT, 'learning_review_stale_revision') WHERE NOT EXISTS (
						SELECT 1 FROM project_learning_review_proposals p CROSS JOIN (
							SELECT strftime('%Y-%m-%dT%H:%M:%fZ', NEW.decided_at_ms / 1000.0, 'unixepoch') AS at
						) clock
						WHERE p.display_revision = NEW.display_revision AND p.is_current = 1 AND p.channel = 'review'
						AND p.owner_stamp = NEW.owner_stamp AND p.lesson_id = NEW.lesson_id AND p.evidence_id = NEW.evidence_id
						AND clock.at IS NOT NULL
						AND EXISTS (SELECT 1 FROM project_learning_review_dependencies d WHERE d.display_revision = p.display_revision)
						AND NOT EXISTS (
							SELECT 1 FROM project_learning_review_dependencies d LEFT JOIN learning_claim_applicability a
								ON a.revision_id = d.claim_revision_id AND a.version = d.applicability_version
							WHERE d.display_revision = p.display_revision
							AND (a.version IS NULL OR a.valid_from > clock.at OR a.valid_until <= clock.at)
						)
					);
					SELECT RAISE(ABORT, 'learning_review_decision_version') WHERE NEW.decision_version <>
						(SELECT COALESCE(MAX(decision_version), 0) + 1 FROM project_learning_review_decisions
						 WHERE owner_stamp = NEW.owner_stamp AND lesson_id = NEW.lesson_id AND evidence_id = NEW.evidence_id);
				END;
				CREATE TRIGGER project_learning_review_immutable_decision BEFORE UPDATE ON project_learning_review_decisions
				BEGIN SELECT RAISE(ABORT, 'learning_review_immutable_decision'); END;
				CREATE TRIGGER project_learning_review_immutable_display
				BEFORE UPDATE OF display_revision, owner_stamp, lesson_id, evidence_id, display_stamp, channel
				ON project_learning_review_proposals
				BEGIN SELECT RAISE(ABORT, 'learning_review_immutable_display'); END;
				CREATE TRIGGER project_learning_review_retire_display BEFORE UPDATE OF is_current ON project_learning_review_proposals
				WHEN OLD.is_current = 0 OR NEW.is_current <> 0
				BEGIN SELECT RAISE(ABORT, 'learning_review_stale_revision'); END;

				-- Evidence is append-only. Even a second passage from the same root
				-- changes the display, but must not reset the lesson's dismissal history.
				CREATE TRIGGER project_learning_review_added_passage AFTER INSERT ON learning_claim_evidence
				BEGIN
					UPDATE project_learning_review_proposals SET is_current = 0
					WHERE is_current = 1 AND display_revision IN (
						SELECT display_revision FROM project_learning_review_dependencies
						WHERE claim_revision_id = NEW.revision_id
					);
				END;

				-- Keep the links visible until the parent trigger has found every dependent proposal.
				CREATE TRIGGER project_learning_review_purge_claim BEFORE DELETE ON learning_claim_revisions
				BEGIN
					DELETE FROM project_learning_review_proposals WHERE display_revision IN (
						SELECT display_revision FROM project_learning_review_dependencies WHERE claim_revision_id = OLD.revision_id
					);
				END;
				-- Losing any decision snapshot discards its stream. A prior action must not
				-- become current because the source of a later reversal was removed.
				CREATE TRIGGER project_learning_review_purge_proposal BEFORE DELETE ON project_learning_review_proposals
				BEGIN
					-- Retire any surviving display before the stream's versions can be reused.
					UPDATE project_learning_review_proposals SET is_current = 0
					WHERE is_current = 1 AND display_revision <> OLD.display_revision
					AND (owner_stamp, lesson_id, evidence_id) IN (
						SELECT owner_stamp, lesson_id, evidence_id FROM project_learning_review_decisions
						WHERE display_revision = OLD.display_revision
					);
					DELETE FROM project_learning_review_decisions WHERE (owner_stamp, lesson_id, evidence_id) IN (
						SELECT owner_stamp, lesson_id, evidence_id FROM project_learning_review_decisions
						WHERE display_revision = OLD.display_revision
					);
					DELETE FROM project_learning_review_dependencies WHERE display_revision = OLD.display_revision;
				END;
			`);
		},
	},
	{
		id: 4,
		name: "local_learning_retry_slots",
		// Only the unreleased shadow harness consumed inline retries. Earlier
		// releases never run this processor, so ordinary clients can still open.
		up: installLearningRetrySchema,
	},
	{
		id: 5,
		name: "local_learning_delivery",
		up(db) {
			// Retain only opaque deduplication keys. Withdrawal cannot refund an
			// interruption that might already have reached the user.
			db.exec(`
				CREATE TABLE project_learning_delivery_slots (
					owner_key TEXT NOT NULL,
					session_key TEXT NOT NULL,
					lesson_evidence_key TEXT NOT NULL,
					local_day INTEGER NOT NULL,
					PRIMARY KEY (owner_key, session_key),
					UNIQUE (owner_key, lesson_evidence_key)
				) STRICT;
				CREATE INDEX idx_learning_delivery_day ON project_learning_delivery_slots(owner_key, local_day);
				CREATE TABLE project_learning_delivery_channels (
					owner_key TEXT NOT NULL,
					channel TEXT NOT NULL CHECK (channel IN ('question','notice','digest')),
					PRIMARY KEY (owner_key, channel)
				) STRICT;
			`);
		},
	},
	{
		id: 6,
		name: "local_learning_confirmations",
		up: installLearningConfirmationSchema,
	},
	{
		id: 7,
		name: "local_learning_capture_check",
		up(db) {
			db.exec(`
				CREATE TABLE project_learning_capture_check (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					token TEXT NOT NULL,
					verified_ids TEXT NOT NULL DEFAULT '[]',
					phase TEXT NOT NULL,
					before_count INTEGER
				) STRICT;
				DROP TRIGGER project_learning_guard_memory_insert;
				CREATE TRIGGER project_learning_begin_capture BEFORE INSERT ON memory_items BEGIN
					UPDATE project_learning_capture_check SET
						before_count = CASE WHEN phase = 'reuse' THEN (SELECT count(*) FROM memory_items) END,
						phase = CASE WHEN phase IN ('full','reuse') THEN 'checking' ELSE 'dirty' END;
				END;
				CREATE TRIGGER project_learning_dirty_capture BEFORE INSERT ON learning_source_refs
				WHEN NOT EXISTS (SELECT 1 FROM memory_items WHERE id = NEW.memory_id)
				BEGIN UPDATE project_learning_capture_check SET phase = 'dirty'; END;
				CREATE TRIGGER project_learning_move_capture BEFORE UPDATE OF memory_id ON learning_source_refs
				BEGIN UPDATE project_learning_capture_check SET phase = 'dirty'; END;
				-- Raw inserts, reentry, and changes to the row count other than a single
				-- addition must check every reference. REPLACE may skip delete triggers.
				CREATE TRIGGER project_learning_guard_memory_insert AFTER INSERT ON memory_items BEGIN
					SELECT CASE
						WHEN EXISTS (SELECT 1 FROM learning_source_refs WHERE memory_id = NEW.id)
						THEN RAISE(ABORT, 'learning_source_replacement')
						WHEN NOT EXISTS (SELECT 1 FROM project_learning_capture_check
							WHERE phase = 'checking' AND before_count IS NOT NULL
							AND before_count + 1 = (SELECT count(*) FROM memory_items))
						AND EXISTS (SELECT 1 FROM learning_source_refs LEFT JOIN memory_items
							ON memory_items.id = memory_id WHERE memory_items.id IS NULL)
						THEN RAISE(ABORT, 'learning_source_replacement')
					END;
					-- A nested row can require a full check without invalidating a
					-- successful check for the outer row. Never reuse after reentry.
					UPDATE project_learning_capture_check SET verified_ids = json_insert(verified_ids, '$[#]', NEW.id),
						phase = CASE WHEN phase = 'checking' THEN 'verified' ELSE 'dirty' END;
				END;
			`);
		},
	},
	{
		id: 8,
		name: "skip_unchanged_memory_fts_updates",
		up(db) {
			db.exec(`DROP TRIGGER IF EXISTS memory_items_au;
				${MEMORY_FTS_UPDATE_V8}`);
		},
	},
	{
		id: 9,
		name: "local_learning_passage_corrections",
		up(db) {
			db.exec(`
				CREATE TABLE project_learning_corrections (
					memory_id INTEGER NOT NULL,
					scope_key TEXT NOT NULL,
					retain_start INTEGER NOT NULL CHECK(retain_start > 1),
					generation INTEGER NOT NULL CHECK(generation > 0),
					active INTEGER NOT NULL CHECK(active IN (0,1)),
					proof TEXT NOT NULL,
					PRIMARY KEY(memory_id, scope_key)
				) STRICT;
				CREATE TRIGGER project_learning_erase_corrections AFTER DELETE ON learning_source_refs
				WHEN OLD.revision_id = '' AND OLD.event_token = ''
				BEGIN
					DELETE FROM project_learning_corrections WHERE memory_id = OLD.memory_id;
				END;
				CREATE TRIGGER project_learning_invalidate_corrections AFTER UPDATE OF source_stamp ON learning_source_refs
				WHEN OLD.revision_id = '' AND OLD.event_token = '' AND NEW.source_stamp IS NOT OLD.source_stamp
				BEGIN
					DELETE FROM project_learning_corrections WHERE memory_id = OLD.memory_id;
				END;
				-- Step 2 covers the source fields. Corrections also bind the ordinary
				-- rendering fields. Rotate only preview anchors, never tracked claims.
				CREATE TRIGGER project_learning_change_correction_source
				AFTER UPDATE OF facts, kind, confidence, created_at, metadata_json ON memory_items
				WHEN NEW.facts IS NOT OLD.facts OR NEW.kind IS NOT OLD.kind
					OR NEW.confidence IS NOT OLD.confidence OR NEW.created_at IS NOT OLD.created_at
					OR NEW.metadata_json IS NOT OLD.metadata_json
				BEGIN
					UPDATE learning_source_refs SET source_stamp = hex(randomblob(32))
					WHERE memory_id = OLD.id AND revision_id = '' AND event_token = ''
						AND owner_stamp = hex(zeroblob(32));
				END;
			`);
		},
	},
	{
		id: 10,
		name: "local_learning_replacement_decisions",
		up(db) {
			db.exec(`
				CREATE TABLE project_learning_replacements (
					from_revision_id TEXT NOT NULL,
					to_revision_id TEXT NOT NULL,
					evidence_id TEXT NOT NULL,
					generation INTEGER NOT NULL CHECK(generation>0),
					active INTEGER NOT NULL CHECK(active IN (0,1)),
					proof TEXT NOT NULL,
					PRIMARY KEY(from_revision_id,to_revision_id,evidence_id)
				) STRICT;
				CREATE TRIGGER project_learning_purge_replacement AFTER DELETE ON learning_claim_relationships
				WHEN OLD.kind='supersedes'
				BEGIN
					DELETE FROM project_learning_replacements WHERE from_revision_id=OLD.from_revision_id
						AND to_revision_id=OLD.to_revision_id AND evidence_id=OLD.evidence_id;
				END;
			`);
		},
	},
	{
		id: 11,
		name: "local_learning_digest_members",
		up(db) {
			// The first member occupies the session slot. Extra members need
			// only a deduplication key, not another interruption or a roster.
			db.exec(`CREATE TABLE project_learning_digest_members (
				owner_key TEXT NOT NULL,
				lesson_evidence_key TEXT NOT NULL,
				PRIMARY KEY (owner_key, lesson_evidence_key)
			) STRICT;`);
		},
	},
	{
		id: 12,
		name: "local_adaptive_learning",
		up(db) {
			db.exec(`CREATE TABLE local_adaptive_learning (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
				version INTEGER NOT NULL CHECK (version > 0)
			) STRICT;`);
		},
	},
	{
		id: 13,
		name: "local_learning_standing_intent",
		up(db) {
			db.exec(`CREATE TABLE project_learning_standing_intent (
				event_id TEXT PRIMARY KEY REFERENCES project_learning_confirmations(event_id) ON DELETE CASCADE,
				owner_stamp TEXT NOT NULL CHECK (length(owner_stamp) = 64),
				generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
				preference INTEGER NOT NULL CHECK (preference > 0),
				binding TEXT CHECK (binding IS NULL OR length(binding) = 64)
			) STRICT;
			-- Ordinary SQLite writers may have foreign key enforcement disabled.
			CREATE TRIGGER project_learning_purge_standing_intent AFTER DELETE ON project_learning_confirmations
			BEGIN
				DELETE FROM project_learning_standing_intent WHERE event_id = OLD.event_id;
			END;`);
		},
	},
	{
		id: 14,
		name: "local_learning_judgments",
		up(db) {
			db.exec(`
				CREATE TABLE project_learning_judgments (
					id TEXT PRIMARY KEY,
					from_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					to_id TEXT NOT NULL REFERENCES learning_claim_revisions ON DELETE CASCADE,
					input_json TEXT NOT NULL,
					result_json TEXT NOT NULL,
					CHECK (from_id <> to_id)
				) STRICT;
				CREATE INDEX idx_judgments_from ON project_learning_judgments(from_id);
				CREATE INDEX idx_judgments_to ON project_learning_judgments(to_id);
				CREATE TABLE project_learning_feedback (
					judgment_id TEXT NOT NULL REFERENCES project_learning_judgments ON DELETE CASCADE,
					event_key TEXT NOT NULL,
					outcome TEXT NOT NULL CHECK (outcome IN ('verified','rejected','inconclusive')),
					PRIMARY KEY (judgment_id, event_key)
				) STRICT;
				-- Erasure must also work for writers with foreign keys disabled.
				CREATE TRIGGER project_learning_purge_judgments AFTER DELETE ON learning_claim_revisions
				BEGIN
					DELETE FROM project_learning_judgments WHERE from_id = OLD.revision_id OR to_id = OLD.revision_id;
				END;
				CREATE TRIGGER project_learning_purge_feedback AFTER DELETE ON project_learning_judgments
				BEGIN
					DELETE FROM project_learning_feedback WHERE judgment_id = OLD.id;
				END;`);
		},
	},
	{
		id: 15,
		name: "local_learning_observation_comparisons",
		up(db) {
			db.exec(`
				CREATE TABLE project_learning_comparisons (
					id TEXT PRIMARY KEY,
					from_id INTEGER NOT NULL,
					to_id INTEGER NOT NULL CHECK (to_id <> from_id),
					lease TEXT NOT NULL,
					retry_at INTEGER NOT NULL,
					attempts INTEGER NOT NULL CHECK (attempts > 0),
					input_json TEXT NOT NULL,
					result_json TEXT
				) STRICT;
				CREATE INDEX idx_learning_comparisons_from ON project_learning_comparisons(from_id);
				CREATE INDEX idx_learning_comparisons_to ON project_learning_comparisons(to_id);
				CREATE TRIGGER project_learning_erase_comparisons AFTER DELETE ON learning_source_refs
				WHEN OLD.revision_id = '' AND OLD.event_token = ''
				BEGIN
					DELETE FROM project_learning_comparisons WHERE from_id = OLD.memory_id OR to_id = OLD.memory_id;
				END;
				CREATE TRIGGER project_learning_invalidate_comparisons
				AFTER UPDATE OF source_stamp, owner_stamp ON learning_source_refs
				WHEN OLD.revision_id = '' AND OLD.event_token = ''
					AND (NEW.source_stamp IS NOT OLD.source_stamp OR NEW.owner_stamp IS NOT OLD.owner_stamp)
				BEGIN
					DELETE FROM project_learning_comparisons WHERE from_id = OLD.memory_id OR to_id = OLD.memory_id;
				END;`);
		},
	},
	{
		id: 16,
		name: "local_learning_discovery",
		up(db) {
			db.exec(`
				CREATE TABLE local_learning_discovery (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					preference INTEGER NOT NULL,
					owner TEXT NOT NULL,
					started_at TEXT NOT NULL,
					after_id INTEGER NOT NULL
				) STRICT;
				CREATE TABLE local_learning_pending (
					memory_id INTEGER PRIMARY KEY,
					revision INTEGER NOT NULL,
					owner_stamp TEXT NOT NULL
				) STRICT;
				CREATE TRIGGER local_learning_reset_discovery AFTER UPDATE ON local_adaptive_learning
				BEGIN
					DELETE FROM local_learning_pending;
					DELETE FROM local_learning_discovery;
				END;
				CREATE TRIGGER local_learning_drop_pending AFTER DELETE ON memory_items
				BEGIN
					DELETE FROM local_learning_pending WHERE memory_id = OLD.id;
					-- SQLite can reuse the largest deleted rowid on the next insert.
					UPDATE local_learning_discovery SET after_id = COALESCE(
						(SELECT MAX(id) FROM memory_items WHERE id <= after_id), 0
					) WHERE after_id = OLD.id;
				END;
				CREATE TRIGGER local_learning_refresh_pending AFTER UPDATE OF
					rev, active, deleted_at, session_id, actor_id, origin_device_id, scope_id,
					import_key, visibility, body_text, title ON memory_items
				BEGIN
					DELETE FROM local_learning_pending WHERE memory_id = OLD.id;
				END;`);
		},
	},
	{
		id: 17,
		name: "local_learning_rechecks",
		up(db) {
			db.exec(`
				CREATE TABLE local_learning_rechecks (
					memory_id INTEGER PRIMARY KEY,
					waiting INTEGER NOT NULL CHECK (waiting IN (0,1))
				) STRICT;
				CREATE INDEX idx_learning_rechecks_ready ON local_learning_rechecks(waiting);
				CREATE TRIGGER local_learning_reset_rechecks AFTER UPDATE ON local_adaptive_learning
				BEGIN
					DELETE FROM local_learning_rechecks;
				END;
				CREATE TRIGGER local_learning_drop_recheck AFTER DELETE ON memory_items
				BEGIN
					DELETE FROM local_learning_rechecks WHERE memory_id=OLD.id;
				END;
				-- Step 16 removes the old pointer after the edit. Only revisit rows
				-- already seen during this opt-in, never arbitrary historical edits.
				CREATE TRIGGER local_learning_recheck_edit BEFORE UPDATE OF
					rev, active, deleted_at, session_id, actor_id, origin_device_id, scope_id,
					import_key, visibility, body_text, title ON memory_items
				BEGIN
					INSERT INTO local_learning_rechecks(memory_id,waiting)
					SELECT memory_id,0 FROM local_learning_pending WHERE memory_id=OLD.id
					ON CONFLICT(memory_id) DO NOTHING;
					DELETE FROM local_learning_rechecks WHERE memory_id=OLD.id AND
						(NEW.active IS NOT 1 OR NEW.deleted_at IS NOT NULL OR NEW.id IS NOT OLD.id
						 OR NEW.session_id IS NOT OLD.session_id OR NEW.actor_id IS NOT OLD.actor_id
						 OR NEW.origin_device_id IS NOT OLD.origin_device_id OR NEW.scope_id IS NOT OLD.scope_id
						 OR NEW.import_key IS NOT OLD.import_key);
				END;
				CREATE TRIGGER local_learning_repository_arrived AFTER UPDATE OF metadata_json ON sessions
				WHEN ${repositoryIdentitySql("NEW.metadata_json")} IS NOT ${repositoryIdentitySql("OLD.metadata_json")}
				BEGIN
					DELETE FROM local_learning_pending WHERE memory_id IN
						(SELECT id FROM memory_items WHERE session_id=NEW.id);
					-- A known repository changing is a scope change, not late metadata.
					DELETE FROM local_learning_rechecks WHERE waiting=0 AND memory_id IN
						(SELECT id FROM memory_items WHERE session_id=NEW.id);
					UPDATE local_learning_rechecks SET waiting=0 WHERE waiting=1 AND memory_id IN
						(SELECT id FROM memory_items WHERE session_id=NEW.id);
				END;`);
		},
	},
	{
		id: 18,
		name: "local_learning_queue_lifetime",
		up(db) {
			const trimWaiting = `DELETE FROM local_learning_rechecks WHERE memory_id IN (
				SELECT memory_id FROM local_learning_rechecks WHERE waiting=1
				ORDER BY memory_id DESC LIMIT -1 OFFSET 1024
			);`;
			db.exec(`
				${trimWaiting}
				CREATE TRIGGER local_learning_limit_waiting AFTER INSERT ON local_learning_rechecks
				WHEN NEW.waiting=1
				BEGIN
					${trimWaiting}
				END;
				-- A skipped UPDATE OR IGNORE could leave both the original pending
				-- revision and a recheck from step 17's BEFORE trigger.
				DELETE FROM local_learning_rechecks WHERE waiting=0 AND EXISTS (
					SELECT 1 FROM local_learning_pending p WHERE p.memory_id=local_learning_rechecks.memory_id
				);
				DROP TRIGGER local_learning_recheck_edit;
				DROP TRIGGER local_learning_refresh_pending;
				-- Move the pointer in one trigger, only after the row actually changed.
				CREATE TRIGGER local_learning_recheck_edit AFTER UPDATE OF
					id, rev, active, deleted_at, session_id, actor_id, origin_device_id, scope_id,
					import_key, visibility, body_text, title ON memory_items
				BEGIN
					INSERT INTO local_learning_rechecks(memory_id,waiting)
					SELECT memory_id,0 FROM local_learning_pending WHERE memory_id=OLD.id
					ON CONFLICT(memory_id) DO NOTHING;
					DELETE FROM local_learning_pending WHERE memory_id=OLD.id;
					DELETE FROM local_learning_rechecks WHERE memory_id=OLD.id AND
						(NEW.active IS NOT 1 OR NEW.deleted_at IS NOT NULL OR NEW.id IS NOT OLD.id
						 OR NEW.session_id IS NOT OLD.session_id OR NEW.actor_id IS NOT OLD.actor_id
						 OR NEW.origin_device_id IS NOT OLD.origin_device_id OR NEW.scope_id IS NOT OLD.scope_id
						 OR NEW.import_key IS NOT OLD.import_key);
				END;`);
		},
	},
	{
		id: 19,
		name: "local_learning_candidate_selection",
		up(db) {
			db.exec(`
				ALTER TABLE local_learning_pending ADD COLUMN ranked INTEGER NOT NULL DEFAULT 0
					CHECK (ranked IN (0,1));
				ALTER TABLE local_learning_pending ADD COLUMN earlier_id INTEGER;
				CREATE INDEX local_learning_unranked ON local_learning_pending(memory_id) WHERE ranked=0;
				CREATE INDEX local_learning_owner_history ON local_learning_pending(owner_stamp, memory_id);
				CREATE INDEX local_learning_earlier ON local_learning_pending(earlier_id) WHERE earlier_id IS NOT NULL;
				CREATE TRIGGER local_learning_retire_candidate AFTER DELETE ON local_learning_pending
				BEGIN
					UPDATE local_learning_pending SET ranked=0, earlier_id=NULL WHERE earlier_id=OLD.memory_id;
				END;`);
		},
	},
	{
		id: 20,
		name: "local_learning_rank_order",
		up(db) {
			db.exec(`
				ALTER TABLE local_learning_discovery ADD COLUMN last_rank INTEGER NOT NULL DEFAULT 0;
				ALTER TABLE local_learning_pending ADD COLUMN rank_order INTEGER;
				UPDATE local_learning_pending SET rank_order=memory_id WHERE ranked=1;
				UPDATE local_learning_discovery SET last_rank=COALESCE(
					(SELECT MAX(rank_order) FROM local_learning_pending),0);
				CREATE INDEX local_learning_ready ON local_learning_pending(rank_order) WHERE ranked=1;
				CREATE TRIGGER local_learning_sequence AFTER UPDATE OF ranked ON local_learning_pending
				WHEN NEW.ranked=1 AND OLD.ranked=0
				BEGIN
					UPDATE local_learning_discovery SET last_rank=last_rank+1 WHERE id=1;
					UPDATE local_learning_pending SET rank_order=(
						SELECT last_rank FROM local_learning_discovery WHERE id=1
					) WHERE memory_id=NEW.memory_id;
				END;`);
		},
	},
	{
		id: 21,
		name: "local_learning_comparison_consent",
		up(db) {
			db.exec("ALTER TABLE local_learning_discovery ADD COLUMN comparison_grant TEXT");
		},
	},
	{
		id: 22,
		name: "local_learning_comparison_feedback",
		up(db) {
			db.exec(`CREATE TABLE project_learning_comparison_feedback (
				comparison_id TEXT NOT NULL REFERENCES project_learning_comparisons(id) ON DELETE CASCADE,
				version INTEGER NOT NULL CHECK(version>0),
				token TEXT NOT NULL,
				rating TEXT NOT NULL CHECK(rating IN ('accurate','inaccurate','unsure','undo')),
				recorded_at TEXT NOT NULL,
				PRIMARY KEY(comparison_id,version)
			) STRICT;
			CREATE TRIGGER project_learning_purge_comparison_feedback AFTER DELETE ON project_learning_comparisons
			BEGIN
				DELETE FROM project_learning_comparison_feedback WHERE comparison_id=OLD.id;
			END;`);
		},
	},
	{
		id: 23,
		name: "local_learning_checkout_outcome",
		up(db) {
			db.exec("ALTER TABLE project_learning_comparisons ADD COLUMN checkout_outcome TEXT");
		},
	},
	{
		id: 24,
		name: "local_learning_budget",
		up(db) {
			db.exec(`CREATE TABLE local_learning_budget (
				id INTEGER PRIMARY KEY CHECK(id=1),
				day INTEGER NOT NULL CHECK(day>=0),
				attempts INTEGER NOT NULL CHECK(attempts>=0),
				daily_limit INTEGER NOT NULL DEFAULT 50 CHECK(daily_limit BETWEEN 0 AND 10000),
				version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0)
			) STRICT;
			INSERT INTO local_learning_budget(id,day,attempts) VALUES(1,0,0);`);
		},
	},
	{
		id: 25,
		name: "local_learning_correction_permission",
		up(db) {
			// The discovery row is deleted on opt-out. Existing comparisons confer no permission.
			db.exec(`ALTER TABLE local_learning_discovery ADD COLUMN correction_grant TEXT;
				ALTER TABLE local_learning_discovery ADD COLUMN correction_version INTEGER
				NOT NULL DEFAULT 0 CHECK(correction_version>=0);`);
		},
	},
	{
		id: 26,
		name: "local_turn_feedback",
		up(db) {
			db.exec(`CREATE TABLE local_training_preference (
				id INTEGER PRIMARY KEY CHECK(id=1),
				enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
				version INTEGER NOT NULL CHECK(version>=0)
			) STRICT;
			INSERT INTO local_training_preference VALUES(1,0,0);
			CREATE TABLE local_training_attempts (
				attempt_id TEXT PRIMARY KEY,
				turn_key TEXT NOT NULL,
				request_id TEXT NOT NULL,
				generation INTEGER NOT NULL
			) STRICT;
			CREATE INDEX local_training_turn ON local_training_attempts(turn_key,generation);
			CREATE TABLE local_training_sources (
				attempt_id TEXT NOT NULL,
				memory_id INTEGER NOT NULL,
				stamp TEXT NOT NULL,
				PRIMARY KEY(memory_id,attempt_id)
			) STRICT;
			CREATE INDEX local_training_attempt_sources ON local_training_sources(attempt_id);
			CREATE TABLE local_training_feedback (
				target TEXT PRIMARY KEY,
				attempt_id TEXT NOT NULL,
				claim_json TEXT,
				version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
				rating TEXT,
				correction TEXT
			) STRICT;
			CREATE INDEX local_training_attempt_feedback ON local_training_feedback(attempt_id);
			-- Erasure must also work on handles with foreign_keys disabled. A turn-level
			-- correction can mention any source, including a replaced predecessor.
			CREATE TRIGGER local_training_drop_attempt AFTER DELETE ON local_training_attempts BEGIN
				DELETE FROM local_training_feedback WHERE attempt_id=OLD.attempt_id;
				DELETE FROM local_training_sources WHERE attempt_id=OLD.attempt_id;
			END;
			CREATE TRIGGER local_training_forget_attempt AFTER DELETE ON retrieval_attempts BEGIN
				DELETE FROM local_training_attempts WHERE attempt_id=OLD.attempt_id;
			END;
			CREATE TRIGGER local_training_forget_source AFTER DELETE ON learning_source_refs
			WHEN OLD.revision_id='' AND OLD.event_token='' BEGIN
				DELETE FROM local_training_attempts WHERE attempt_id IN
					(SELECT attempt_id FROM local_training_sources WHERE memory_id=OLD.memory_id);
			END;
			CREATE TRIGGER local_training_changed_source AFTER UPDATE OF source_stamp ON learning_source_refs
			WHEN OLD.revision_id='' AND OLD.event_token='' AND NEW.source_stamp IS NOT OLD.source_stamp BEGIN
				DELETE FROM local_training_attempts WHERE attempt_id IN
					(SELECT attempt_id FROM local_training_sources WHERE memory_id=OLD.memory_id);
			END;`);
		},
	},
	{
		id: 27,
		name: "local_training_history_owner",
		up(db) {
			// A turn digest cannot prove who owns an earlier attempt without its original inputs.
			db.exec(`ALTER TABLE local_training_attempts ADD COLUMN history_owner TEXT;
				CREATE INDEX local_training_history ON local_training_attempts(history_owner);`);
		},
	},
	{
		id: 28,
		name: "local_training_modes",
		up(db) {
			db.exec(`ALTER TABLE local_training_preference ADD COLUMN mode TEXT NOT NULL
				DEFAULT 'on_demand' CHECK(mode IN ('on_demand','active','intensive'));
				ALTER TABLE local_training_preference ADD COLUMN mode_version INTEGER NOT NULL DEFAULT 0;
				ALTER TABLE local_training_attempts ADD COLUMN sample_json TEXT;`);
		},
	},
	{
		id: 29,
		name: "project_space_cache",
		up(db) {
			// This device's copy of the coordinator's Project-to-Space records (ADR 0009): the
			// records, notices that a Project left one of its Spaces, and each group's refresh state.
			db.exec(`CREATE TABLE project_space_records (
		coordinator_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		project_name TEXT NOT NULL,
		scope_id TEXT NOT NULL,
		approved_remotes_json TEXT NOT NULL,
		revision INTEGER NOT NULL,
		PRIMARY KEY (coordinator_id, group_id, project_name)
	);
	CREATE TABLE project_space_removals (
		coordinator_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		revision INTEGER NOT NULL,
		project_name TEXT NOT NULL,
		scope_id TEXT NOT NULL,
		applied_at TEXT,
		PRIMARY KEY (coordinator_id, group_id, revision, scope_id)
	);
	CREATE TABLE project_space_cache_state (
		coordinator_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		change_cursor INTEGER NOT NULL DEFAULT 0,
		member_scope_ids_json TEXT NOT NULL DEFAULT '[]',
		last_attempt_at TEXT NOT NULL,
		last_success_at TEXT,
		last_error TEXT,
		PRIMARY KEY (coordinator_id, group_id)
	)`);
		},
	},
	{
		id: 30,
		name: "raw_event_session_project_name_source",
		up(db) {
			// "chosen" when the capture host's Project name came from CODEMEM_PROJECT (ADR 0009).
			db.exec("ALTER TABLE raw_event_sessions ADD COLUMN project_name_source TEXT");
		},
	},
	{
		id: 31,
		name: "project_space_refiles",
		up(db) {
			// Record changes this device read, so it refiles the memories it wrote for each Project
			// (ADR 0009 Decision 6). A notice stays pending until the refile commits.
			db.exec(`CREATE TABLE project_space_refiles (
		coordinator_id TEXT NOT NULL,
		group_id TEXT NOT NULL,
		revision INTEGER NOT NULL,
		project_name TEXT NOT NULL,
		applied_at TEXT,
		PRIMARY KEY (coordinator_id, group_id, revision)
	)`);
		},
	},
	{
		id: 32,
		name: "local_memory_corrections",
		up(db) {
			// A correction records its target revision in the same transaction, before the
			// body changes. Other rewrites (including redaction) must not retain old text.
			db.exec(`
				CREATE TABLE local_memory_corrections (
					memory_id INTEGER NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
					revision INTEGER NOT NULL,
					before_text TEXT NOT NULL,
					after_text TEXT NOT NULL,
					changed_at TEXT NOT NULL,
					PRIMARY KEY (memory_id, revision)
				);
				CREATE TRIGGER clear_memory_corrections AFTER UPDATE ON memory_items
				WHEN NEW.active IS NOT 1 OR NEW.deleted_at IS NOT NULL
					OR NEW.import_key IS NOT OLD.import_key OR NEW.actor_id IS NOT OLD.actor_id
					OR NEW.origin_device_id IS NOT OLD.origin_device_id
					OR ((NEW.body_text IS NOT OLD.body_text OR NEW.narrative IS NOT OLD.narrative
						OR NEW.facts IS NOT OLD.facts) AND NOT EXISTS (
						SELECT 1 FROM local_memory_corrections WHERE memory_id = OLD.id
							AND revision = NEW.rev AND NEW.rev = OLD.rev + 1 AND after_text = NEW.body_text
					))
				BEGIN
					DELETE FROM local_memory_corrections WHERE memory_id = OLD.id;
				END;
				CREATE TRIGGER erase_memory_corrections AFTER DELETE ON memory_items
				BEGIN
					DELETE FROM local_memory_corrections WHERE memory_id = OLD.id;
				END;
			`);
		},
	},
	{
		id: 33,
		name: "independent_training_erasure",
		blocksOlderReleases: true,
		up(db) {
			const affected = `SELECT attempt_id FROM local_training_sources WHERE memory_id=OLD.memory_id`;
			// Any note may quote another source. Keep the empty history anchor and
			// invalidate every open draft, even with foreign keys off.
			const erase = `
				DELETE FROM local_training_feedback WHERE attempt_id IN (${affected})
					AND claim_json IS NOT NULL AND CASE WHEN json_valid(claim_json) THEN
						json_extract(claim_json,'$.selected.id') IS OLD.memory_id OR
						json_extract(claim_json,'$.replacement.id') IS OLD.memory_id
					ELSE 1 END;
				UPDATE local_training_feedback SET correction=NULL, version=version+1,
					rating=CASE WHEN claim_json IS NULL THEN NULL ELSE rating END
					WHERE attempt_id IN (${affected});
				DELETE FROM local_training_attempts WHERE attempt_id IN (${affected})
					AND NOT EXISTS (SELECT 1 FROM local_training_feedback f
						WHERE f.attempt_id=local_training_attempts.attempt_id AND f.claim_json IS NOT NULL);
				-- Removing a successor can leave every selected predecessor intact.
				UPDATE local_training_sources SET stamp='partial:' || stamp
					WHERE attempt_id IN (${affected}) AND stamp NOT LIKE 'partial:%';`;
			// After an edit the stale proof cannot authorize a claim, but a later
			// deletion still needs the link to erase notes added since that edit.
			db.exec(`
				DROP TRIGGER local_training_forget_source;
				DROP TRIGGER local_training_changed_source;
				CREATE TRIGGER local_training_forget_source AFTER DELETE ON learning_source_refs
				WHEN OLD.revision_id='' AND OLD.event_token='' BEGIN
					${erase}
					DELETE FROM local_training_sources WHERE memory_id=OLD.memory_id;
				END;
				CREATE TRIGGER local_training_changed_source AFTER UPDATE OF source_stamp ON learning_source_refs
				WHEN OLD.revision_id='' AND OLD.event_token='' AND NEW.source_stamp IS NOT OLD.source_stamp
				BEGIN ${erase} END;`);
		},
	},
	{
		id: 34,
		name: EXCLUSIVE_UPGRADE_STEP,
		blocksOlderReleases: true,
		needsExclusiveStore: true,
		up() {
			// Changes no tables. A process of an earlier release that kept the store open could
			// undo a correction or a Forget. An existing store is locked exclusively while this
			// runs, and releases that check the recorded steps refuse to open it afterwards. That
			// can't show that every earlier writer, such as a paused import, has stopped.
		},
	},
	{
		id: 35,
		name: "memory_copy_foreign_writes",
		up(db) {
			// Which copies created here another device or an import has changed, for good: the
			// rows with an op_id. memory_foreign_revisions says only that this happened to some
			// copy of a memory. Triggers keep the table, so they also run for a writer of an earlier
			// release. Step 34 makes such a writer less likely but can't rule it out.
			//
			// Every release that records copies changes a copy's revision and then records the op
			// for it, in one transaction. It links its own op to the copy, and never an op it
			// applied for another device. So a row holds a new revision until its op arrives,
			// takes that op's ID, and goes when the link does. An op that is stale or repeats
			// what is stored changes no revision, and finds no row.
			ensureMemoryCopyProvenanceSchema(db);
			db.exec(`
				CREATE TABLE memory_copy_foreign_writes (
					copy_id TEXT PRIMARY KEY NOT NULL,
					op_id TEXT,
					rev INTEGER,
					updated_at TEXT
				);
				CREATE TRIGGER memory_copy_foreign_writes_no_update BEFORE UPDATE ON memory_copy_foreign_writes
				WHEN OLD.op_id IS NOT NULL AND (NEW.op_id IS NOT '' OR NEW.copy_id <> OLD.copy_id)
				BEGIN SELECT RAISE(ABORT, 'memory_copy_identity_immutable'); END;
				CREATE TRIGGER memory_copy_foreign_writes_no_delete BEFORE DELETE ON memory_copy_foreign_writes
				WHEN OLD.op_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM replication_op_copies
					WHERE op_id = OLD.op_id AND copy_id = OLD.copy_id)
				BEGIN SELECT RAISE(ABORT, 'memory_copy_identity_immutable'); END;
			`);
			// An earlier foreign write may have changed any copy of its memory, so it counts
			// against all of them. Without that history, no existing copy is known to be unchanged.
			const suspects = tableExists(db, "memory_foreign_revisions")
				? `memory_foreign_revisions JOIN memory_items ON import_key = entity_id
					JOIN memory_copy_identities ON memory_id = memory_items.id
					JOIN memory_copy_creations USING (copy_id)`
				: "memory_copy_creations";
			db.exec(`INSERT INTO memory_copy_foreign_writes(copy_id, op_id)
				SELECT DISTINCT copy_id, '' FROM ${suspects}`);
			recordUnverifiedMoves(db);
			const createdCopy = `FROM memory_copy_identities JOIN memory_copy_creations USING (copy_id)
				WHERE memory_id = NEW.id`;
			db.exec(`
				-- A capture replaces its own summary under a check that allows no other writes
				-- (learning-capture.ts). It holds that check only inside its own transaction.
				CREATE TRIGGER memory_copy_revision_changed AFTER UPDATE OF rev ON memory_items
				WHEN NOT (NEW.kind = 'session_summary' AND NEW.active = 0
					AND EXISTS (SELECT 1 FROM project_learning_capture_check))
				BEGIN
					INSERT INTO memory_copy_foreign_writes(copy_id, rev, updated_at)
					SELECT copy_id, NEW.rev, NEW.updated_at ${createdCopy}
					ON CONFLICT(copy_id) DO UPDATE SET rev = excluded.rev, updated_at = excluded.updated_at
						WHERE op_id IS NULL;
				END;
				-- The same op ID can be recorded and linked again once the op is pruned. That is not
				-- the write that changed the copy, so the row stops naming an op and stays.
				CREATE TRIGGER memory_copy_revision_recorded AFTER INSERT ON replication_ops BEGIN
					UPDATE memory_copy_foreign_writes
					SET op_id = CASE WHEN op_id IS NULL THEN NEW.op_id ELSE '' END
					WHERE copy_id IN (SELECT copy_id FROM memory_items
							JOIN memory_copy_identities ON memory_id = memory_items.id
							WHERE import_key = NEW.entity_id)
						AND (op_id = NEW.op_id OR (op_id IS NULL
							AND rev IS NEW.clock_rev AND updated_at IS NEW.clock_updated_at));
				END;
				CREATE TRIGGER memory_copy_revision_linked AFTER INSERT ON replication_op_copies BEGIN
					DELETE FROM memory_copy_foreign_writes
					WHERE copy_id = NEW.copy_id AND op_id = NEW.op_id;
				END;
				-- An import that links a stored copy to a prompt records an op as if it were an edit
				-- made here. Nothing else changes a stored copy's prompt but an applied op.
				CREATE TRIGGER memory_copy_prompt_linked AFTER UPDATE OF user_prompt_id ON memory_items
				WHEN NEW.user_prompt_id IS NOT NULL AND NEW.user_prompt_id IS NOT OLD.user_prompt_id
				BEGIN
					INSERT INTO memory_copy_foreign_writes(copy_id, op_id) SELECT copy_id, '' ${createdCopy}
					ON CONFLICT(copy_id) DO UPDATE SET op_id = '' WHERE op_id IS NULL;
				END;
			`);
		},
	},
	{
		id: 36,
		name: "memory_numbers_used_once",
		// Every other codemem lets SQLite pick the number of a new memory.
		blocksOlderReleases: true,
		needsExclusiveStore: true,
		up(db) {
			// SQLite numbers a new row one above the highest in the table, so after the highest
			// memory was removed the next one took its number. A Viewer page that still showed the
			// removed memory then forgot the other one, here and on the device that wrote it.
			//
			// This keeps the highest number removed since the step ran, and `memoryItems.id` in
			// schema.ts picks a number above it. Numbers removed before the step are not known.
			db.exec(`
				CREATE TABLE memory_highest_removed (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					memory_id INTEGER NOT NULL
				) STRICT;
				INSERT INTO memory_highest_removed(id, memory_id) VALUES (1, 0);
				-- While a higher number is in use, the next one is above both.
				CREATE TRIGGER memory_number_removed AFTER DELETE ON memory_items
				WHEN NOT EXISTS (SELECT 1 FROM memory_items WHERE id > OLD.id)
				BEGIN
					UPDATE memory_highest_removed SET memory_id = OLD.id WHERE memory_id < OLD.id;
				END;
			`);
		},
	},
	{
		id: 37,
		name: "memory_copy_placements",
		up(db) {
			// Which stay in its Space each stored copy belongs to (memory-placement.ts). It starts
			// empty: nothing already stored, such as a value in a memory's metadata, proves one.
			//
			// An ID holds for one copy in one Space, so it goes with the copy and with the Space.
			ensureMemoryCopyProvenanceSchema(db);
			db.exec(`
				CREATE TABLE memory_copy_placements (
					copy_id TEXT PRIMARY KEY NOT NULL,
					placement_id TEXT NOT NULL
				) STRICT;
				CREATE TRIGGER memory_copy_placements_forget AFTER DELETE ON memory_copy_identities
				BEGIN DELETE FROM memory_copy_placements WHERE copy_id = OLD.copy_id; END;
				CREATE TRIGGER memory_copy_placements_end AFTER UPDATE OF scope_id ON memory_items
				WHEN NEW.scope_id IS NOT OLD.scope_id
				BEGIN
					DELETE FROM memory_copy_placements WHERE copy_id =
						(SELECT copy_id FROM memory_copy_identities WHERE memory_id = NEW.id);
				END;
			`);
		},
	},
	{
		id: 38,
		name: "no_memory_retirement_delivery_rows",
		up(db) {
			// codemem no longer delivers memory retirements or resets them, and no release ever
			// wrote a row for either. A store that holds one came from an unreleased build, so
			// stop here instead of leaving a pending delivery that nothing will send. The rows
			// that keep a retired memory out of its old Space stay in memory_scope_retirements.
			const held = [
				"memory_retirement_deliveries",
				"memory_retirement_receipts",
				"memory_retirement_reset_receivers",
				"memory_retirement_reset_manifests",
			].filter((table) => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
			if (held.length === 0) return;
			throw new Error(
				`This store holds memory retirement rows that this version of codemem cannot handle (${held.join(", ")}). The upgrade stopped and deleted nothing. Keep using your previous codemem version and report this at https://github.com/kunickiaj/codemem/issues`,
			);
		},
	},
	{
		id: 39,
		name: "unused_step_39",
		// Does nothing. The change this number was meant for was withdrawn before any release, and
		// the runner needs consecutive numbers.
		up() {},
	},
	{
		id: 40,
		name: "no_prepared_serving_groups",
		// The device opener makes the same check on every open, because a row can be added
		// after this step is recorded.
		up: (db) => assertNoPreparedServingGroups(db),
	},
	{
		id: 41,
		name: "pair_acceptance",
		// Existing pairings get no acceptance, so none of them sends or applies anything without
		// a coordinator until a person accepts it again.
		up: (db) => addPairAcceptanceSchema(db),
	},
	{
		id: 42,
		name: "space_read_denials",
		up(db) {
			// Spaces whose coordinator refuses this device (space-read-denials.ts). Earlier releases
			// ignore the table and show what they show today. An empty Space means the whole group.
			db.exec(`
				CREATE TABLE IF NOT EXISTS space_read_denials (
					coordinator_id TEXT NOT NULL,
					group_id TEXT NOT NULL,
					device_id TEXT NOT NULL,
					key_id TEXT NOT NULL,
					scope_id TEXT NOT NULL,
					reason TEXT NOT NULL,
					denied_at TEXT NOT NULL,
					PRIMARY KEY (coordinator_id, group_id, device_id, key_id, scope_id)
				) STRICT, WITHOUT ROWID;
			`);
		},
	},
	{
		id: 43,
		name: "unapplied_changes",
		up: (db) => addUnappliedChangesSchema(db),
	},
	{
		id: 44,
		name: "memory_author_check",
		// Nothing stored earlier counts as a confirmation, an accepted key or evidence.
		up: (db) => addMemoryAuthorSchema(db),
	},
	{
		id: 45,
		name: "memory_author_original_request",
		up: (db) => replaceEvidenceContentTrigger(db),
	},
	{
		id: 46,
		name: "sent_memory_persons",
		// Copies stored earlier have the person they arrived with, so none needs a row. Earlier
		// releases don't know the table. They would send a copy that it holds back, and an update
		// that they store would leave an old row beside it.
		blocksOlderReleases: true,
		needsExclusiveStore: true,
		up: (db) => addSentPersonSchema(db),
	},
	{
		id: 47,
		name: "group_access_state",
		// Earlier releases delete old records of which memories a session used. Those records keep a
		// session with a hidden memory from being sent to the observer model.
		blocksOlderReleases: true,
		needsExclusiveStore: true,
		up: (db) => addAccessStateColumns(db),
	},
	{
		id: 48,
		name: "memory_writer_statements",
		up: (db) => addWriterStatementSchema(db),
	},
	{
		id: 49,
		name: "adopted_coordinator_groups",
		up(db) {
			// Groups seen as adopted (coordinator-adopted-groups.ts). Earlier releases ignore the
			// table. The coordinator refuses what they would change in such a group.
			db.exec(`
				CREATE TABLE IF NOT EXISTS adopted_coordinator_groups (
					coordinator_id TEXT NOT NULL,
					group_id TEXT NOT NULL,
					seen_at TEXT NOT NULL,
					PRIMARY KEY (coordinator_id, group_id)
				) STRICT, WITHOUT ROWID;
			`);
		},
	},
	{
		id: 50,
		name: "exchange_positions",
		// Earlier releases ignore the tables. The triggers write only to them.
		up: (db) => addExchangeSchema(db),
	},
	{
		id: 51,
		name: "sync_transfer_scope_pulls",
		// Earlier releases ignore the table. It only changes which errors are shown.
		up: (db) => addSyncTransferScopeSchema(db),
	},
	{
		id: 52,
		name: "exchange_waiting",
		// Earlier releases ignore the tables.
		up: (db) => addExchangeWaitingSchema(db),
	},
	{
		id: 53,
		name: "passed_projects",
		// Earlier releases ignore the table.
		up: (db) => addExchangePassedSchema(db),
	},
	{
		id: 54,
		name: "exchange_failures",
		// Earlier releases ignore the table and the column.
		up: (db) => addExchangeFailureSchema(db),
	},
	{
		id: 55,
		name: "exchange_starts",
		// Earlier releases ignore the table.
		up: (db) => addExchangeStartsSchema(db),
	},
	{
		id: 56,
		name: "older_version_seen",
		// Earlier releases ignore the column and the triggers.
		up: (db) => addOlderVersionSchema(db),
	},
	{
		id: 57,
		name: "memory_copies_set_aside",
		// Earlier releases ignore the table and show the copy.
		up: (db) => addCopiesSetAsideSchema(db),
	},
	{
		id: 58,
		name: "withheld_notice_delivery",
		// Earlier releases ignore the columns.
		up: (db) => addWithheldDeliverySchema(db),
	},
	{
		id: 59,
		name: "exchange_read_again",
		// Earlier releases ignore the columns.
		up: (db) => addReadAgainSchema(db),
	},
	{
		id: 60,
		name: "accepted_person_invitations",
		// Earlier releases ignore the table.
		up: (db) => addAcceptedInvitationSchema(db),
	},
	{
		id: 61,
		name: "facts_in_keyword_index",
		// The triggers are in the store, so earlier releases keep the index right as well.
		up: (db) => addFactIndexSchema(db),
	},
	{
		id: 62,
		name: "removal_notice_records",
		// Earlier releases ignore the list, and the trigger adds to it for them as well.
		up: (db) => addRemovalNoticeSchema(db),
	},
];

/** The metadata keys under which releases before step 35 noted a move made on this device. */
const LOCAL_MOVE_KEYS = [
	"last_scope_reassignment",
	"last_project_scope_mapping",
	"last_project_space_refile",
];

interface MovedCopy {
	copy_id: string;
	import_key: string;
	rev: number | null;
	scope_id: string | null;
	/** The Space it was created in. */
	first_scope_id: string | null;
	metadata: string;
	/** Whether it was created with a note of a move, by the record of its creation. */
	created_noted: 0 | 1;
}

/** What a move writes in the metadata of the copy. A Project move writes it in its two ops too. */
interface MoveNote {
	operation_id?: unknown;
	old_scope_id?: unknown;
	new_scope_id?: unknown;
	/** Only a Project move notes its revision, and only the other moves note their time. */
	revision?: unknown;
	reassigned_at?: unknown;
	updated_at?: unknown;
}

type NotedMetadata = Record<string, MoveNote | null> | null;

interface StoredCopyOp {
	op_type: string;
	clock_rev: number;
	clock_updated_at: string;
	scope_id: string | null;
	payload: string | null;
}

interface CopyOp extends Omit<StoredCopyOp, "payload"> {
	/** `side` says which half of a Project move the op is, `old` or `new`. */
	payload: (MoveNote & { side?: unknown; metadata_json?: NotedMetadata }) | null;
}

/**
 * Step 35: counts a copy created here as changed by another device when it has moved between
 * Spaces and this store can't show that this device made every move.
 *
 * Earlier releases let an older revision from another device move a copy along with its Project,
 * with no new revision and no record (keepMoveCopy). Later moves made here, and pruned ops, can
 * leave the same rows as a copy only this device moved, so some of those are counted too. A store
 * with no record of a Project's move gets no exception, because 0.50 could delete that record.
 *
 * A copy still in its first Space with no note of a local move never moved. Such a Project move
 * ends in a managed Space, and the coordinator moves no Project out of one.
 */
function recordUnverifiedMoves(db: Database): void {
	if (!tableExists(db, "memory_local_creation_snapshots")) return;
	const metadata = "CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END";
	const noted = (json: string, path: string) =>
		LOCAL_MOVE_KEYS.map((key) => `json_type(${json}, '${path}.${key}') IS NOT NULL`).join(" OR ");
	const copies = db
		.prepare(`SELECT copy_id, import_key, rev, memory_items.scope_id,
				creation.scope_id AS first_scope_id, ${metadata} AS metadata,
				-- The creation record holds the metadata last.
				(${noted("creation.content_json", "$[#-1]")}) AS created_noted
			FROM memory_copy_creations JOIN memory_copy_identities USING (copy_id)
			JOIN memory_items ON memory_items.id = memory_id
			JOIN memory_local_creation_snapshots AS creation ON creation.entity_id = import_key
			WHERE memory_items.scope_id IS NOT creation.scope_id OR ${noted(metadata, "$")}`)
		.all() as MovedCopy[];
	// An op recorded late names the Space the copy was in by then, not how it got there.
	const ops = db.prepare(`SELECT op_type, clock_rev, clock_updated_at, scope_id,
			CASE WHEN json_valid(payload_json) THEN payload_json END AS payload
		FROM replication_ops JOIN replication_op_copies USING (op_id)
		WHERE entity_type = 'memory_item' AND entity_id = ? AND copy_id = ?
			AND op_id NOT LIKE 'backfill:%'
		ORDER BY clock_rev, json_extract(payload, '$.side') DESC`);
	const readOps = (copy: MovedCopy): CopyOp[] => {
		const rows = ops.all(copy.import_key, copy.copy_id) as StoredCopyOp[];
		return rows.map((op) => ({ ...op, payload: JSON.parse(op.payload ?? "null") }));
	};
	const record = db.prepare(
		"INSERT OR IGNORE INTO memory_copy_foreign_writes(copy_id, op_id) VALUES (?, '')",
	);
	for (const copy of copies) {
		if (notesShowLocalMoves(copy) || opsShowLocalMoves(copy, readOps(copy))) continue;
		record.run(copy.copy_id);
	}
}

function moveNotes(metadata: NotedMetadata | undefined): MoveNote[] {
	return LOCAL_MOVE_KEYS.map((key) => metadata?.[key]).filter((note) => note != null);
}

/** Whether what this device noted on the copy is enough to show that it made every move. */
function notesShowLocalMoves(copy: MovedCopy): boolean {
	// Whoever saves a memory chooses its metadata, so a note it was created with shows no move.
	if (copy.created_noted) return false;
	const notes = moveNotes(JSON.parse(copy.metadata));
	const arrivals = notes.filter((note) => note.new_scope_id === copy.scope_id);
	// Each move made here takes a revision and creation is revision 1, so a move that took
	// revision 2 had none before it.
	return (
		notes.length === 1 &&
		arrivals.some((note) => note.revision === 2 && note.old_scope_id === copy.first_scope_id)
	);
}

/**
 * Whether the ops cover every revision since the copy was created, each in the Space where the
 * one before it left the copy. The record of its creation stands in for a pruned first op.
 */
function opsShowLocalMoves(copy: MovedCopy, ops: CopyOp[]): boolean {
	let rev = 1;
	let scopeId = copy.first_scope_id;
	// The op that left the old Space, until the next one arrives in the new Space.
	let leaving: CopyOp | undefined;
	for (const op of ops) {
		const follows = leaving
			? isLocalMove(leaving, op)
			: op.scope_id === scopeId && (op.clock_rev === rev || !notesProjectMove(op));
		if (!follows || op.clock_rev > rev + 1) return false;
		// A delete that leaves no Space is Forget, and a forgotten copy can't be shared.
		leaving = !leaving && op.op_type !== "upsert" ? op : undefined;
		rev = op.clock_rev;
		scopeId = op.scope_id;
	}
	return !leaving && rev === copy.rev && scopeId === copy.scope_id;
}

/**
 * Whether an op shows that a Project move took its revision. Resuming sync of a Project records
 * an op for the copy as it is by then, so the two ops of the move itself can be gone.
 */
function notesProjectMove(op: CopyOp): boolean {
	return moveNotes(op.payload?.metadata_json).some((note) => note.revision === op.clock_rev);
}

/**
 * Whether two ops in a row are the halves of one move this device made. The Spaces and revisions
 * of the ops don't show that, because the second can be recorded after another device moved the
 * copy on. What the move wrote in the copy still names the Space it went to.
 */
function isLocalMove(leaves: CopyOp, arrives: CopyOp): boolean {
	const namesMove = (note: MoveNote) =>
		note.old_scope_id === leaves.scope_id && note.new_scope_id === arrives.scope_id;
	const arrived = arrives.payload ?? {};
	if (leaves.payload?.side === "old")
		return arrived.operation_id === leaves.payload.operation_id && namesMove(arrived);
	// Any other move notes the time that its delete carries.
	const notes = moveNotes(arrived.metadata_json).filter(
		(note) => (note.reassigned_at ?? note.updated_at) === leaves.clock_updated_at,
	);
	return notes.length > 0 && notes.every(namesMove);
}

// Only precomputed tokens are copied. SQLite runs this on ordinary handles, with
// no runtime functions. Keep refs after a claim is invalidated so erasing its
// source later can still block a replay of the event.
const SESSION_MEMORY_IDS = "SELECT id FROM memory_items WHERE session_id = OLD.id";

const invalidateLearningSources = (sourceIds: string) => `
	DELETE FROM learning_claim_revisions WHERE revision_id IN (
		SELECT revision_id FROM learning_source_refs WHERE memory_id IN (${sourceIds})
	);
	UPDATE learning_source_refs SET source_stamp = hex(randomblob(32))
	WHERE memory_id IN (${sourceIds}) AND revision_id = '' AND event_token = '';
`;

const learningErasureBody = (sourceIds: string) => `
	INSERT INTO learning_erasure_markers (token)
	SELECT token FROM (
		SELECT source_token AS token FROM learning_source_refs WHERE memory_id IN (${sourceIds})
		UNION
		SELECT event_token FROM learning_source_refs WHERE memory_id IN (${sourceIds}) AND event_token <> ''
	) AS erased
	WHERE NOT EXISTS (SELECT 1 FROM learning_erasure_markers WHERE token = erased.token);

	DELETE FROM learning_claim_revisions WHERE revision_id IN (
		SELECT revision_id FROM learning_source_refs WHERE memory_id IN (${sourceIds})
		UNION
		SELECT revision_id FROM learning_source_refs
		WHERE event_token IN (
			SELECT event_token FROM learning_source_refs WHERE memory_id IN (${sourceIds}) AND event_token <> ''
		)
	);
	UPDATE learning_checkpoints SET generation = generation + 1, cursor_key = '${LEARNING_RESTART_CURSOR}';
	DELETE FROM learning_source_refs WHERE memory_id IN (${sourceIds}) OR event_token IN (
		SELECT token FROM learning_erasure_markers
	);
`;

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL,
	applied_at TEXT NOT NULL,
	blocks_older_releases INTEGER NOT NULL DEFAULT 0
)`;

interface RecordedStep {
	name: string;
	blocksOlderReleases: boolean;
}

/** A store that a newer codemem changed in a way this one cannot use. */
export class StoreNeedsNewerCodememError extends Error {
	readonly stepId: number;
	readonly stepName: string;

	constructor(stepId: number, stepName: string) {
		super(
			`A newer codemem changed this store (schema step ${stepId}, ${stepName}) and this version cannot use it. Upgrade this codemem to the newest release.`,
		);
		this.name = "StoreNeedsNewerCodememError";
		this.stepId = stepId;
		this.stepName = stepName;
	}
}

/** An upgrade that must run alone found the store open in another connection. */
export class StoreUpgradeBlockedError extends Error {
	constructor(
		options?: ErrorOptions,
		message = "codemem has to upgrade this store once, and another process still has it open. The store was not upgraded. Quit the apps that run codemem's plugin or MCP server, stop the Viewer (`codemem serve stop`) and any codemem background service, then try again.",
	) {
		super(message, options);
		this.name = "StoreUpgradeBlockedError";
	}
}

/**
 * An upgrade that must run alone found a store that isn't in WAL mode. An idle client holds
 * no lock on such a store, so SQLite can't show whether an earlier release has it open.
 */
export class StoreUpgradeNeedsCopyError extends StoreUpgradeBlockedError {
	constructor() {
		super(
			undefined,
			"codemem has to upgrade this store once, but the store doesn't use SQLite's write-ahead log (WAL), so codemem can't tell whether an older version still has it open. The store was not upgraded. Quit the apps that run codemem, then make a new database file on a local disk, run `PRAGMA journal_mode=WAL;` in it, and restore a SQLite backup of this store into it. Start codemem with `--db-path` or `CODEMEM_DB` set to the new file, and keep this store as it is.",
		);
		this.name = "StoreUpgradeNeedsCopyError";
	}
}

/** Throws unless the steps are numbered 1, 2, 3 and so on, each with its own name. */
export function assertSchemaMigrationsOrdered(migrations: readonly SchemaMigration[]): void {
	const names = new Set<string>();
	migrations.forEach((migration, index) => {
		if (migration.id !== index + 1) {
			throw new Error(
				`schema_migrations_out_of_order: step ${index + 1} in the list has id ${migration.id}`,
			);
		}
		if (!migration.name || names.has(migration.name)) {
			throw new Error(`schema_migrations_name_invalid: step ${migration.id}`);
		}
		names.add(migration.name);
	});
}

/** The steps a store has recorded, by number. Empty for a store with no ledger. */
function recordedSteps(db: Database): Map<number, RecordedStep> {
	const ledger = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
		.get();
	if (!ledger) return new Map();
	const rows = db
		.prepare("SELECT id, name, blocks_older_releases FROM schema_migrations ORDER BY id")
		.all() as { id: number; name: string; blocks_older_releases: number }[];
	return new Map(
		rows.map((row) => [
			row.id,
			{ name: row.name, blocksOlderReleases: row.blocks_older_releases !== 0 },
		]),
	);
}

/** Throws when the store has run a step this list lacks that earlier releases must not open. */
function assertNoBlockingNewerStep(
	recorded: ReadonlyMap<number, RecordedStep>,
	migrations: readonly SchemaMigration[],
): void {
	for (const [id, step] of recorded) {
		if (id > migrations.length && step.blocksOlderReleases) {
			throw new StoreNeedsNewerCodememError(id, step.name);
		}
	}
}

/**
 * Throws `StoreNeedsNewerCodememError` when a newer codemem changed the store in a way
 * this one cannot use. Reads only. `device-database-open.ts` calls it for every handle.
 */
export function assertStoreUsableByThisCodemem(
	db: Database,
	migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): void {
	assertNoBlockingNewerStep(recordedSteps(db), migrations);
}

/**
 * Throws when the store's record is not a history this list can continue: a number is
 * missing, or a number names another change than the list does.
 */
function assertSameHistory(
	recorded: ReadonlyMap<number, RecordedStep>,
	migrations: readonly SchemaMigration[],
): void {
	[...recorded.keys()].forEach((id, index) => {
		if (id !== index + 1) throw new Error(`schema_migrations_ledger_gap: step ${index + 1}`);
	});
	for (const migration of migrations) {
		const name = recorded.get(migration.id)?.name;
		if (name !== undefined && name !== migration.name) {
			throw new Error(
				`schema_migrations_ledger_mismatch: step ${migration.id} is recorded as "${name}" and this codemem calls it "${migration.name}"`,
			);
		}
	}
}

function checkedHistory(db: Database, migrations: readonly SchemaMigration[]) {
	assertSchemaMigrationsOrdered(migrations);
	const recorded = recordedSteps(db);
	assertNoBlockingNewerStep(recorded, migrations);
	assertSameHistory(recorded, migrations);
	return recorded;
}

/**
 * The steps a store has recorded. Throws on a record this codemem can't continue, and on any step
 * it doesn't know, also one that doesn't block older releases.
 */
export function knownRecordedSteps(db: Database): ReadonlySet<number> {
	const recorded = checkedHistory(db, SCHEMA_MIGRATIONS);
	const unknown = [...recorded.keys()].find((id) => id > SCHEMA_MIGRATIONS.length);
	if (unknown !== undefined)
		throw new Error(
			`A newer codemem changed this store (step ${unknown}). Run the command with that version.`,
		);
	return new Set(recorded.keys());
}

/** Read-only check so direct writers skip baseline repair on an up-to-date store. */
export function hasPendingSchemaMigrations(db: Database): boolean {
	const recorded = checkedHistory(db, SCHEMA_MIGRATIONS);
	return SCHEMA_MIGRATIONS.some((migration) => !recorded.has(migration.id));
}

/** True when a store on disk lacks a step that must run while nothing else has it open. */
export function hasPendingExclusiveMigration(db: Database): boolean {
	if (db.memory) return false;
	const recorded = checkedHistory(db, SCHEMA_MIGRATIONS);
	return SCHEMA_MIGRATIONS.some(
		(migration) => migration.needsExclusiveStore && !recorded.has(migration.id),
	);
}

/**
 * Throws unless the connection uses exclusive locking on a store in WAL mode, as the one that
 * `withOfflineDeviceDatabase` opens on such a store does. A store in memory passes. Never switch
 * a store to WAL to pass this check: a client that was idle before the switch stays hidden.
 */
export function assertOnlyStoreConnection(db: Database): void {
	if (db.memory) return;
	if (db.pragma("journal_mode", { simple: true }) !== "wal") throw new StoreUpgradeNeedsCopyError();
	if (db.pragma("locking_mode", { simple: true }) !== "exclusive")
		throw new StoreUpgradeBlockedError();
}

/** An upgrade step stopped, or failed. Nothing of the upgrade is kept. */
export class SchemaMigrationFailedError extends Error {
	constructor(message: string, options: ErrorOptions) {
		super(message, options);
		this.name = "SchemaMigrationFailedError";
	}
}

/** Runs one step and records it. A failure names the step, which a raw SQLite error does not. */
function runStep(db: Database, migration: SchemaMigration): void {
	try {
		migration.up(db);
		db.prepare(
			"INSERT INTO schema_migrations(id, name, applied_at, blocks_older_releases) VALUES (?, ?, ?, ?)",
		).run(
			migration.id,
			migration.name,
			new Date().toISOString(),
			Number(migration.blocksOlderReleases === true),
		);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new SchemaMigrationFailedError(
			`schema_migration_failed: step ${migration.id} "${migration.name}": ${reason}`,
			{ cause: error },
		);
	}
}

/**
 * Runs the steps the store has not recorded, in order, and returns their numbers.
 *
 * All of them run in one transaction with their ledger rows. When a step throws, none of
 * them is kept and the error reaches the caller, so a store never holds part of a
 * change. A second process that waited on the transaction finds nothing left to run.
 *
 * A store that a newer codemem took further is left as it is, unless one of the newer
 * steps blocks earlier releases, which throws `StoreNeedsNewerCodememError`.
 *
 * Throws `StoreUpgradeBlockedError` when a pending step needs the store to itself and
 * another codemem has already recorded steps in it, or `StoreUpgradeNeedsCopyError` when the
 * store isn't in WAL mode. An empty record is a store that this connection is creating,
 * because `ensureAdditiveSchemaCompatibility` refuses older ones.
 */
export function applySchemaMigrations(
	db: Database,
	migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): number[] {
	const recorded = checkedHistory(db, migrations);
	if (migrations.every((migration) => recorded.has(migration.id))) return [];
	return db
		.transaction(() => {
			db.exec(LEDGER_DDL);
			// Read again: another process can have run them while this one waited.
			const current = recordedSteps(db);
			assertNoBlockingNewerStep(current, migrations);
			assertSameHistory(current, migrations);
			const pending = migrations.filter((migration) => !current.has(migration.id));
			const needsExclusiveStore = pending.some((migration) => migration.needsExclusiveStore);
			if (needsExclusiveStore && current.size > 0) assertOnlyStoreConnection(db);
			// A trigger that is already gone is the store's own loss, which the repair command ends.
			assertMemoryAuthorTriggers(db);
			for (const migration of pending) runStep(db, migration);
			// Inside the transaction, so a step that loses one of these triggers isn't kept.
			assertMemoryAuthorTriggers(db, { removedByUpgrade: true });
			return pending.map((migration) => migration.id);
		})
		.immediate();
}
