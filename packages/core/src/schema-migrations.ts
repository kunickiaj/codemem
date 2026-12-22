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
import { LEARNING_RESTART_CURSOR } from "./learning-checkpoint-restart.js";
import { installLearningConfirmationSchema } from "./learning-confirmation-store.js";
import { installLearningRetrySchema } from "./learning-retry-schema.js";
import { MEMORY_FTS_UPDATE_V8 } from "./memory-fts-update.js";
import { repositoryIdentitySql } from "./project.js";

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
	 * earlier release that already has the store open keeps using it until it restarts.
	 */
	blocksOlderReleases?: boolean;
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
				BEGIN ${erase} END;
				-- The foreign key does this only while enforcement is on. A restored copy can reuse
				-- the id and revision, and a turn from before the deletion must not reach it.
				CREATE TRIGGER local_training_detach_exposures AFTER DELETE ON memory_items BEGIN
					UPDATE retrieval_exposures SET memory_id=NULL WHERE memory_id=OLD.id;
				END;`);
		},
	},
];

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

/** Read-only check so direct writers skip baseline repair on an up-to-date store. */
export function hasPendingSchemaMigrations(db: Database): boolean {
	const recorded = checkedHistory(db, SCHEMA_MIGRATIONS);
	return SCHEMA_MIGRATIONS.some((migration) => !recorded.has(migration.id));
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
		throw new Error(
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
			for (const migration of pending) runStep(db, migration);
			return pending.map((migration) => migration.id);
		})
		.immediate();
}
