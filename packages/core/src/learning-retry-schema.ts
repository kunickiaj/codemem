import { createHmac } from "node:crypto";
import type { Database } from "better-sqlite3";
import { LEARNING_RESTART_CURSOR } from "./learning-checkpoint-restart.js";
import { tableExists } from "./schema-lookups.js";

export const SHADOW_LEARNING_PROCESSOR = "shadow-revisions-v1";

export function learningProcessorKey(storeId: string, processorKey: string): string {
	return createHmac("sha256", storeId)
		.update(JSON.stringify(["learning-processor", processorKey]))
		.digest("hex");
}

type LegacyRetry = { id: number; rev: number; failures: number; at: number | null };

function isInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value);
}

function legacyRetry(value: unknown): LegacyRetry | undefined {
	if (typeof value !== "object" || value === null) return;
	const { id, rev, failures, at } = value as Record<string, unknown>;
	if (!isInteger(id) || !isInteger(rev) || rev < 0 || !isInteger(failures)) return;
	if (failures === 8 && at === undefined) return { id, rev, failures, at: null };
	if (failures >= 1 && failures < 8 && isInteger(at)) return { id, rev, failures, at };
}

function parseLegacyCursor(cursorKey: string): Record<string, unknown> | undefined {
	try {
		const cursor: unknown = JSON.parse(cursorKey);
		if (typeof cursor === "object" && cursor !== null && !Array.isArray(cursor))
			return cursor as Record<string, unknown>;
	} catch {
		// The restart marker and malformed legacy cursors are never retry state.
	}
}

function stageLegacyRetries(db: Database): void {
	if (!tableExists(db, "store_identity")) return;
	const storeId = db.prepare("SELECT store_id FROM store_identity WHERE id = 1").pluck().get();
	if (typeof storeId !== "string" || !storeId) return;
	const processorKey = learningProcessorKey(storeId, SHADOW_LEARNING_PROCESSOR);
	const checkpoints = db
		.prepare<[string], { scopeKey: string; cursorKey: string }>(
			`SELECT scope_key AS scopeKey, cursor_key AS cursorKey FROM learning_checkpoints
			WHERE processor_key = ?`,
		)
		.all(processorKey);
	const stage = db.prepare(`
		INSERT INTO project_learning_retry_slots
			(processor_key, scope_key, memory_id, memory_rev, failures, retry_at)
		SELECT ?, ?, id, rev, ?, ? FROM memory_items
		WHERE id = ? AND rev = ? AND active = 1 AND deleted_at IS NULL
			AND EXISTS (SELECT 1 FROM learning_source_refs
				WHERE memory_id = memory_items.id AND revision_id = '' AND event_token = '')
			AND EXISTS (SELECT 1 FROM learning_source_refs
				WHERE memory_id = memory_items.id AND revision_id = '' AND owner_stamp = ? AND event_token <> '')
	`);
	const stripRetry = db.prepare(`UPDATE learning_checkpoints SET cursor_key = ?
		WHERE processor_key = ? AND scope_key = ?`);
	for (const { scopeKey, cursorKey } of checkpoints) {
		const cursor = parseLegacyCursor(cursorKey);
		if (!cursor || !Object.hasOwn(cursor, "retry")) continue;
		const { retry, ...position } = cursor;
		const numeric = legacyRetry(retry);
		if (numeric && /^[0-9a-f]{64}$/.test(scopeKey)) {
			const { failures, at, id, rev } = numeric;
			stage.run(processorKey, scopeKey, failures, at, id, rev, scopeKey);
		}
		stripRetry.run(JSON.stringify(position), processorKey, scopeKey);
	}
}

/** The name stays the same across offline conversion, including with older converters. */
export function installLearningRetrySchema(db: Database): void {
	db.exec(`
		CREATE TABLE project_learning_retry_slots (
			processor_key TEXT NOT NULL CHECK (length(processor_key) = 64),
			scope_key TEXT NOT NULL CHECK (length(scope_key) = 64),
			memory_id INTEGER NOT NULL,
			memory_rev INTEGER NOT NULL CHECK (memory_rev BETWEEN 0 AND 9007199254740991),
			binding_stamp TEXT CHECK (length(binding_stamp) = 64),
			event_token TEXT CHECK (length(event_token) = 64),
			root_token TEXT CHECK (length(root_token) = 64),
			failures INTEGER NOT NULL CHECK (failures BETWEEN 1 AND 8),
			retry_at INTEGER CHECK (retry_at BETWEEN -9007199254740991 AND 9007199254740991),
			CHECK ((retry_at IS NULL) = (failures = 8)),
			CHECK ((binding_stamp IS NULL) = (event_token IS NULL) AND
				(binding_stamp IS NULL) = (root_token IS NULL)),
			PRIMARY KEY (processor_key, scope_key)
		) STRICT;
		CREATE INDEX idx_project_learning_retry_slots_memory ON project_learning_retry_slots(memory_id);

		-- Erasure removes the source anchor or the linked event/root receipts.
		-- Use triggers so raw handles with foreign keys disabled also purge slots.
		CREATE TRIGGER project_learning_purge_erased_retry AFTER DELETE ON learning_source_refs
		BEGIN
			DELETE FROM project_learning_retry_slots WHERE memory_id = OLD.memory_id
				AND (binding_stamp IS NULL OR (OLD.revision_id = ''
					AND (OLD.event_token = '' OR OLD.event_token IN (event_token, root_token))));
		END;

		-- Source edits and offline conversion both rotate the anchor nonce.
		CREATE TRIGGER project_learning_purge_changed_retry
		AFTER UPDATE OF source_stamp ON learning_source_refs
		WHEN OLD.revision_id = '' AND OLD.event_token = '' AND NEW.source_stamp IS NOT OLD.source_stamp
		BEGIN
			DELETE FROM project_learning_retry_slots WHERE memory_id = OLD.memory_id;
		END;

		ALTER TABLE learning_checkpoints ADD COLUMN last_write_generation INTEGER NOT NULL DEFAULT 0;
		CREATE TRIGGER project_learning_checkpoint_insert_generation AFTER INSERT ON learning_checkpoints
		WHEN NEW.cursor_key <> '${LEARNING_RESTART_CURSOR}'
		BEGIN
			UPDATE learning_checkpoints SET last_write_generation = NEW.generation
			WHERE processor_key = NEW.processor_key AND scope_key = NEW.scope_key;
		END;
		CREATE TRIGGER project_learning_checkpoint_update_generation
		AFTER UPDATE OF generation ON learning_checkpoints
		WHEN NEW.cursor_key <> '${LEARNING_RESTART_CURSOR}'
		BEGIN
			UPDATE learning_checkpoints SET last_write_generation = NEW.generation
			WHERE processor_key = NEW.processor_key AND scope_key = NEW.scope_key;
		END;
	`);
	stageLegacyRetries(db);
}
