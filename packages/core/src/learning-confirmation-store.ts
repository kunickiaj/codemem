import type { Database } from "better-sqlite3";
import type { LearningApplicability } from "./learning-claim-store.js";
import type { LearningSpan } from "./learning-signals.js";

export interface LearningConfirmationInput {
	repositoryIdentity: string;
	memoryId: number;
	memoryRev: number;
	field: LearningSpan["field"];
	start: number;
	end: number;
	expectedExcerpt: string;
	kind: "explicit_request" | "correction";
	applicability: LearningApplicability;
	requestKey: string;
}

export type LearningConfirmationIds = { eventId: string; rootInteractionId: string };
export const CONFIRMATION_EVENT_PREFIX = "confirmation:";

type Receipt = LearningConfirmationIds &
	Pick<LearningSpan, "memoryImportKey" | "memoryRev"> &
	Pick<LearningConfirmationInput, "memoryId" | "field" | "start" | "end" | "kind"> & {
		owner: string;
		requestDigest: string;
		bindingDigest: string;
		revisionToken: string;
		eventToken: string;
		rootToken: string;
		scopeJson: string;
	};

const MAX_EXCERPT = 16_384;
const MAX_LABEL = 256;
const SELECT_RECEIPT = `SELECT c.event_id AS eventId, c.root_id AS rootInteractionId,
	c.memory_id AS memoryId, c.memory_rev AS memoryRev, m.import_key AS memoryImportKey,
	c.field, c.span_start AS start, c.span_end AS end, c.kind, c.owner_stamp AS owner,
	c.request_digest AS requestDigest, c.binding_digest AS bindingDigest, c.revision_token AS revisionToken,
	c.event_token AS eventToken, c.root_token AS rootToken, c.scope_json AS scopeJson
	FROM project_learning_confirmations c CROSS JOIN memory_items m ON m.id = c.memory_id`;

function validLabel(value: unknown, max = MAX_LABEL): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= max &&
		value.trim() === value &&
		!value.includes("\0") &&
		Buffer.from(value).toString() === value
	);
}

function validTime(value: unknown): value is string {
	if (typeof value !== "string" || value.length !== 24) return false;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function normalizeScope(
	scope: LearningApplicability,
	repositoryIdentity: string,
): LearningApplicability {
	if (!scope || typeof scope !== "object") throw new Error("learning_confirmation_invalid_scope");
	const {
		version,
		projectKey,
		taskKey,
		branch,
		tool,
		toolVersion,
		environment,
		validFrom,
		validUntil,
	} = scope;
	if (
		projectKey !== repositoryIdentity ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		!validTime(validFrom) ||
		(validUntil !== null && (!validTime(validUntil) || validUntil <= validFrom)) ||
		(toolVersion !== null && tool === null) ||
		[taskKey, branch, tool, toolVersion, environment].some(
			(label) => label !== null && !validLabel(label),
		)
	)
		throw new Error("learning_confirmation_invalid_scope");
	return {
		version,
		projectKey,
		taskKey,
		branch,
		tool,
		toolVersion,
		environment,
		validFrom,
		validUntil,
	};
}

export function normalizeConfirmation(input: LearningConfirmationInput): LearningConfirmationInput {
	const {
		repositoryIdentity,
		memoryId,
		memoryRev,
		field,
		start,
		end,
		expectedExcerpt,
		kind,
		requestKey,
	} = input;
	if (
		!validLabel(repositoryIdentity, 4_096) ||
		!validLabel(requestKey) ||
		!Number.isSafeInteger(memoryId) ||
		memoryId <= 0 ||
		!Number.isSafeInteger(memoryRev) ||
		memoryRev < 0 ||
		(field !== "title" && field !== "narrative" && field !== "body_text") ||
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		end <= start ||
		typeof expectedExcerpt !== "string" ||
		expectedExcerpt.length !== end - start ||
		expectedExcerpt.length > MAX_EXCERPT ||
		!expectedExcerpt.trim() ||
		Buffer.from(expectedExcerpt).toString() !== expectedExcerpt ||
		(kind !== "explicit_request" && kind !== "correction")
	)
		throw new Error("learning_confirmation_invalid_request");
	const applicability = normalizeScope(input.applicability, repositoryIdentity);
	return {
		repositoryIdentity,
		memoryId,
		memoryRev,
		field,
		start,
		end,
		expectedExcerpt,
		kind,
		applicability,
		requestKey,
	};
}

export function confirmationScope(scopeJson: string, repositoryIdentity: string) {
	try {
		const scope = normalizeScope(JSON.parse(scopeJson), repositoryIdentity);
		if (isConfirmationScopeCurrent(scope)) return scope;
	} catch {
		// Unreadable stored metadata cannot attest an applicable scope.
	}
}

export function isConfirmationScopeCurrent(scope: LearningApplicability) {
	const at = new Date().toISOString();
	return at >= scope.validFrom && (scope.validUntil === null || at < scope.validUntil);
}

export function findConfirmationEvent(db: Database, owner: string, eventId: string) {
	return db
		.prepare<[string, string], Receipt>(
			`${SELECT_RECEIPT} WHERE c.owner_stamp = ? AND c.event_id = ?`,
		)
		.get(owner, eventId);
}

export function findConfirmationRevision(
	db: Database,
	owner: string,
	memoryId: number,
	rev: number,
) {
	return db
		.prepare<[string, number, number], Receipt>(
			`${SELECT_RECEIPT} WHERE c.owner_stamp = ? AND c.memory_id = ? AND c.memory_rev = ?`,
		)
		.get(owner, memoryId, rev);
}

/** Receipt metadata only. This lookup never projects memory content. */
export function findConfirmationSource(
	db: Database,
	owner: string,
	{ memoryImportKey, memoryRev }: Pick<LearningSpan, "memoryImportKey" | "memoryRev">,
) {
	const rows = db
		.prepare<[string, string, number], Receipt>(
			`${SELECT_RECEIPT} WHERE c.owner_stamp = ? AND m.import_key = ?
			AND m.rev = ? AND c.memory_rev = m.rev AND m.active = 1 AND m.deleted_at IS NULL LIMIT 2`,
		)
		.all(owner, memoryImportKey, memoryRev);
	return rows.length === 1 ? rows[0] : undefined;
}

const CURRENT_CONFIRMATIONS = `FROM project_learning_confirmations c CROSS JOIN memory_items m
	WHERE c.owner_stamp = @owner AND m.id = c.memory_id AND m.rev = c.memory_rev
		AND m.active = 1 AND m.deleted_at IS NULL AND m.import_key IS NOT NULL
		AND json_extract(c.scope_json, '$.validFrom') <= @now
		AND (json_extract(c.scope_json, '$.validUntil') IS NULL OR json_extract(c.scope_json, '$.validUntil') > @now)`;

/** Sort once per page. Only IDs cross into JS, and every preview still checks its source. */
export function standingCandidateIds(
	db: Database,
	owner: string,
	after: readonly [string, number] | null,
) {
	const seek = after ? "AND (m.updated_at, m.id) > (@at, @id)" : "";
	return db
		.prepare<Record<string, string | number>, number>(
			`SELECT m.id ${CURRENT_CONFIRMATIONS}
				AND COALESCE(m.narrative, '') = '' AND COALESCE(m.facts, '') = ''
				${seek}
			ORDER BY m.updated_at, m.id`,
		)
		.pluck()
		.all({
			owner,
			now: new Date().toISOString(),
			...(after ? { at: after[0], id: after[1] } : {}),
		});
}

export function findConfirmationCandidate(
	db: Database,
	owner: string,
	position: { after: readonly [string, number] | null } | { id: number; rev: number },
) {
	// Start with this owner's receipts. Do not walk the memory timestamp index
	// to find the few memories with explicit confirmations.
	const retry = "id" in position;
	const after = "after" in position ? position.after : null;
	let seek = "";
	if (retry) seek = "AND c.memory_id = @id AND c.memory_rev = @rev";
	else if (after) seek = "AND (m.updated_at, m.id) > (@at, @id)";
	return db
		.prepare<
			Record<string, string | number>,
			{ id: number; updatedAt: string; memoryImportKey: string; memoryRev: number }
		>(
			`SELECT m.id, m.updated_at AS updatedAt, m.import_key AS memoryImportKey, m.rev AS memoryRev
			${CURRENT_CONFIRMATIONS}
				${seek}
			ORDER BY m.updated_at, m.id LIMIT 1`,
		)
		.get({
			owner,
			now: new Date().toISOString(),
			...(retry ? position : {}),
			...(after ? { at: after[0], id: after[1] } : {}),
		});
}

export function insertConfirmation(db: Database, receipt: Omit<Receipt, "memoryImportKey">) {
	db.prepare(`INSERT INTO project_learning_confirmations
		(event_id, root_id, memory_id, memory_rev, field, span_start, span_end, kind,
		 owner_stamp, request_digest, binding_digest, revision_token, event_token, root_token, scope_json)
		VALUES (@eventId, @rootInteractionId, @memoryId, @memoryRev, @field, @start, @end, @kind,
		 @owner, @requestDigest, @bindingDigest, @revisionToken, @eventToken, @rootToken, @scopeJson)`).run(
		receipt,
	);
}

/** Keep the private physical name in both formats. Conversion rotates the source nonce. */
export function installLearningConfirmationSchema(db: Database): void {
	db.exec(`
		CREATE TABLE project_learning_confirmations (
			event_id TEXT PRIMARY KEY CHECK (length(event_id) = 77 AND substr(event_id, 1, 13) = 'confirmation:'),
			root_id TEXT NOT NULL UNIQUE CHECK (length(root_id) = 64),
			memory_id INTEGER NOT NULL,
			memory_rev INTEGER NOT NULL CHECK (memory_rev BETWEEN 0 AND 9007199254740991),
			field TEXT NOT NULL CHECK (field IN ('title', 'narrative', 'body_text')),
			span_start INTEGER NOT NULL CHECK (span_start >= 0),
			span_end INTEGER NOT NULL CHECK (span_end > span_start AND span_end - span_start <= 16384),
			kind TEXT NOT NULL CHECK (kind IN ('explicit_request', 'correction')),
			owner_stamp TEXT NOT NULL CHECK (length(owner_stamp) = 64),
			request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
			binding_digest TEXT NOT NULL CHECK (length(binding_digest) = 64),
			revision_token TEXT NOT NULL CHECK (length(revision_token) = 64),
			event_token TEXT NOT NULL CHECK (length(event_token) = 64),
			root_token TEXT NOT NULL CHECK (length(root_token) = 64),
			scope_json TEXT NOT NULL CHECK (json_valid(scope_json)),
			UNIQUE (owner_stamp, memory_id, memory_rev)
		) STRICT;
		CREATE INDEX idx_project_learning_confirmation_memory ON project_learning_confirmations(memory_id);

		CREATE TRIGGER project_learning_purge_erased_confirmation AFTER DELETE ON learning_source_refs
		WHEN OLD.revision_id = ''
		BEGIN
			DELETE FROM project_learning_confirmations WHERE memory_id = OLD.memory_id
				AND (OLD.event_token = '' OR OLD.event_token IN (event_token, root_token));
		END;
		CREATE TRIGGER project_learning_purge_changed_confirmation AFTER UPDATE OF source_stamp ON learning_source_refs
		WHEN OLD.revision_id = '' AND OLD.event_token = '' AND NEW.source_stamp IS NOT OLD.source_stamp
		BEGIN
			DELETE FROM project_learning_confirmations WHERE memory_id = OLD.memory_id;
		END;
		CREATE TRIGGER project_learning_bar_removed_confirmation AFTER DELETE ON project_learning_confirmations
		BEGIN
			INSERT INTO learning_erasure_markers(token) VALUES (OLD.event_token), (OLD.revision_token)
				ON CONFLICT DO NOTHING;
		END;
	`);
}
