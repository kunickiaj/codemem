/**
 * Captured conversations in which a memory was used that this device may not read any more. What a
 * person or a model wrote in one isn't sent to the observer model until access returns. The record of
 * uses (`retrieval_exposures`) tells which ones they are. Without a stored refusal nothing is withheld.
 */
import type { Database } from "./db.js";
import { type CheckedReadContext, withSetAsideCopies } from "./filters.js";
import { NO_ACCESS, spaceClassifier } from "./hidden-memories.js";
import { extractAdapterEvent, projectAdapterToolEvent } from "./ingest-events.js";
import { localReadContext, readableMemorySql, resolveLocalDeviceId } from "./local-read-context.js";
import { localCreationBeforeMoveClause } from "./memory-creation-provenance.js";
import { localCreationSourceIds } from "./memory-local-capture.js";
import { inOneSnapshot } from "./memory-reads.js";
import { tableExists } from "./schema-lookups.js";
import { hasSpaceReadDenials } from "./space-read-denials.js";
import { isViewerRunningElsewhere } from "./viewer-writer-lock.js";
import { waitingUses } from "./waiting-uses.js";

/** A captured conversation: which coding tool it came from, and its ID there. */
export interface CapturedSession {
	source: string;
	streamId: string;
}

/** A store, or what a command without one knows about its reader. */
export interface SessionReader {
	readonly db: Database;
	readonly deviceId: string;
	ownershipFilterContext(): CheckedReadContext;
}

/** The reader for a caller that has only the database. */
export function localSessionReader(db: Database): SessionReader {
	return {
		db,
		deviceId: resolveLocalDeviceId(db),
		ownershipFilterContext: () => localReadContext(db),
	};
}

interface Sql {
	sql: string;
	params: Array<string | number>;
}

/** The attempts of a conversation. MCP hosts can name the conversation too, with their own source. */
const ATTEMPT_IN_SESSION = `((attempts.source IN (session.source, 'mcp')
		AND attempts.stream_id IN (session.stream_id, session.opencode_session_id))
	OR attempts.session_id IN (SELECT linked.session_id FROM opencode_sessions linked
		WHERE linked.source = session.source AND linked.stream_id = session.stream_id))`;

/** Conversations with events that extraction, or the recovery of a failed one, can still send. */
const WAITING_SESSIONS: Sql = {
	sql: `SELECT source, stream_id, opencode_session_id FROM raw_event_sessions waiting
		WHERE EXISTS (SELECT 1 FROM raw_events
			WHERE raw_events.source = waiting.source AND raw_events.stream_id = waiting.stream_id
			AND raw_events.event_seq > waiting.last_flushed_event_seq)
		OR EXISTS (SELECT 1 FROM raw_event_flush_batches batches
			WHERE batches.source = waiting.source AND batches.stream_id = waiting.stream_id
			AND batches.status IN ('failed', 'gave_up')
			AND batches.observer_error_code = 'auth_missing')`,
	params: [],
};

function oneSession({ source, streamId }: CapturedSession): Sql {
	return {
		sql: `SELECT ? AS source, ? AS stream_id, COALESCE((SELECT opencode_session_id
			FROM raw_event_sessions WHERE source = ? AND stream_id = ?), ?) AS opencode_session_id`,
		params: [source, streamId, source, streamId, streamId],
	};
}

/**
 * SQL that lists the uses of memories that this device may not read, with their Space. A memory that
 * is still stored is judged as a read would judge it, so one that was written here doesn't count. A
 * removed one lost its link to the use, and is found by its key. The Space that it had when it was
 * used counts too, unless the memory was written here in that Space and only one move has changed it
 * since. When no row is left, nothing tells which Space it had last, so it counts, with null as its
 * Space if the earlier one is readable. So does an attempt that returned more memories than it
 * recorded, and uses that this process couldn't store yet. Null when no refusal is stored. With
 * `countMoved`, one that moved always counts.
 */
function deniedUses(reader: SessionReader, sessions: Sql, { countMoved = false } = {}): Sql | null {
	const { db, deviceId } = reader;
	if (!hasSpaceReadDenials(db, deviceId) || !tableExists(db, "retrieval_exposures")) return null;
	const context = reader.ownershipFilterContext();
	const { visibleScopeIds } = context;
	if (!visibleScopeIds) throw new Error("The context doesn't check Spaces");
	const readable = readableMemorySql(withSetAsideCopies(context), "memory");
	const writtenThere = countMoved ? { sql: "0", params: [] } : writtenThereSql(db, context);
	const waiting = waitingUses(db);
	return {
		sql: `SELECT source, stream_id, attempt_id,
				CASE WHEN readable = 0 THEN space_now WHEN then_unreadable THEN space_then END AS space_id
			FROM (SELECT *, TRIM(COALESCE(space_then, '')) <> ''
				AND space_then NOT IN (SELECT value FROM json_each(?)) AS then_unreadable
			FROM (SELECT session.source, session.stream_id, attempts.attempt_id,
					uses.memory_scope_id AS space_then, memory.scope_id AS space_now,
					CASE WHEN memory.id IS NOT NULL THEN ${readable.sql} END AS readable,
					${writtenThere.sql} AS written_there
				FROM (${sessions.sql}) session
				CROSS JOIN retrieval_attempts attempts ON ${ATTEMPT_IN_SESSION}
				CROSS JOIN retrieval_exposures uses ON uses.attempt_id = attempts.attempt_id
				LEFT JOIN memory_items memory ON memory.id IN (SELECT uses.memory_id
					UNION ALL SELECT id FROM memory_items
						WHERE uses.memory_id IS NULL AND import_key = uses.memory_import_key)
				WHERE uses.disposition = 'selected'))
			WHERE readable = 0 OR readable IS NULL
				OR (then_unreadable AND space_now IS NOT space_then AND NOT written_there)
			UNION ALL SELECT session.source, session.stream_id, attempts.attempt_id, NULL
				FROM (${sessions.sql}) session
				CROSS JOIN retrieval_attempts attempts ON ${ATTEMPT_IN_SESSION}
				WHERE attempts.selected_count > (SELECT COUNT(*) FROM retrieval_exposures uses
					WHERE uses.attempt_id = attempts.attempt_id AND uses.disposition = 'selected')
			UNION ALL SELECT session.source, session.stream_id, NULL, NULL
				FROM (SELECT json_extract(value, '$.source') AS source,
						json_extract(value, '$.streamId') AS stream_id,
						json_extract(value, '$.sessionId') AS session_id FROM json_each(?)) attempts
				CROSS JOIN (${sessions.sql}) session ON ${ATTEMPT_IN_SESSION}`,
		params: [
			JSON.stringify(visibleScopeIds),
			...(readable.params as Array<string | number>),
			...writtenThere.params,
			...sessions.params,
			...sessions.params,
			JSON.stringify(waiting),
			...sessions.params,
		],
	};
}

/**
 * SQL that is 1 when `memory` is the row that was used, this device wrote it in the Space of the use,
 * and one move from there is its only change. It is never null, because `NOT` of that would send. A
 * row found by its key can be a replacement, so that one is never exempt.
 */
function writtenThereSql(db: Database, context: CheckedReadContext): Sql {
	const created = localCreationBeforeMoveClause(db, "uses.memory_scope_id");
	const sources = localCreationSourceIds(db, context.deviceId, context);
	if (!created || sources.length === 0) return { sql: "0", params: [] };
	return {
		sql: `(uses.memory_id IS NOT NULL AND ${created.replaceAll("memory_items.", "memory.")} AND EXISTS (
			SELECT 1 FROM memory_source_bindings source WHERE source.entity_id = memory.import_key
				AND source.evidence = 'local_creation'
				AND source.source_device_id IN (SELECT value FROM json_each(?))))`,
		params: [JSON.stringify(sources)],
	};
}

/**
 * Runs `check` in one snapshot, and tells it whether extraction is left to a Viewer in another
 * process. While a refusal is stored, only that Viewer knows which uses aren't stored yet. It is
 * looked up before the snapshot begins, so what a Viewer stored before it stopped is in there. A
 * refusal that is stored after the first look counts as if a Viewer were running, until the next try.
 */
export function inExtractionSnapshot<T>(
	{ db, deviceId }: Pick<SessionReader, "db" | "deviceId">,
	check: (leftToViewer: boolean) => T,
): T {
	const mayBeElsewhere = !hasSpaceReadDenials(db, deviceId) || isViewerRunningElsewhere(db.name);
	return inOneSnapshot(db, () => check(mayBeElsewhere && hasSpaceReadDenials(db, deviceId)));
}

/**
 * Whether a memory was used in this conversation that this device may not read, or this process can't
 * tell because a Viewer is running.
 */
export function isSessionWithheld(reader: SessionReader, session: CapturedSession): boolean {
	return inExtractionSnapshot(reader, (leftToViewer) => {
		if (leftToViewer) return true;
		const uses = deniedUses(reader, oneSession(session));
		return !!uses && reader.db.prepare(`${uses.sql} LIMIT 1`).get(...uses.params) !== undefined;
	});
}

/** Condition on `s.source` and `s.stream_id` that leaves out waiting conversations that are withheld. */
export function notWithheldSql(reader: SessionReader): Sql {
	const uses = deniedUses(reader, WAITING_SESSIONS);
	if (!uses) return { sql: "", params: [] };
	return {
		sql: `AND (s.source, s.stream_id) NOT IN (SELECT source, stream_id FROM (${uses.sql}))`,
		params: uses.params,
	};
}

/**
 * Condition on `attempt_id` that keeps every record of uses of a waiting conversation that is
 * withheld. If retention removed those, the conversation would be sent, now or when the refusal of
 * one Space ends while that of another begins. A memory that was written here and moved counts for
 * the same reason: the record can also name a memory of a Space that is refused later. Call it in the
 * transaction that deletes.
 */
export function notWithholdingSql(db: Database): Sql {
	if (!tableExists(db, "raw_event_sessions")) return { sql: "", params: [] };
	const uses = deniedUses(localSessionReader(db), WAITING_SESSIONS, { countMoved: true });
	if (!uses) return { sql: "", params: [] };
	return {
		sql: `AND attempt_id NOT IN (SELECT attempts.attempt_id
			FROM (SELECT DISTINCT source, stream_id FROM (${uses.sql})) withheld
			CROSS JOIN raw_event_sessions session USING (source, stream_id)
			CROSS JOIN retrieval_attempts attempts ON ${ATTEMPT_IN_SESSION}
			WHERE attempts.selected_count > 0)`,
		params: uses.params,
	};
}

export interface WithheldSessions {
	/** Null when a memory that was used isn't stored any more, or wasn't recorded, or not yet. */
	space_id: string | null;
	sessions: number;
	/** `uses_unknown`, `no_access`, or the reason of the coordinator's refusal. */
	reason: string;
}

/**
 * Counts, per Space, the conversations that wait for access before extraction sends them. One in
 * which memories of two Spaces were used counts for both.
 */
export function withheldSessionReport(reader: SessionReader): WithheldSessions[] {
	return inOneSnapshot(reader.db, () => {
		const uses = deniedUses(reader, WAITING_SESSIONS);
		if (!uses) return [];
		const context = reader.ownershipFilterContext();
		const publicKey = context.expectedPublicKey ?? context.loadExpectedPublicKey?.();
		const classify = publicKey ? spaceClassifier(reader, publicKey) : null;
		const rows = reader.db
			.prepare(`SELECT space_id, COUNT(*) AS sessions
				FROM (SELECT DISTINCT space_id, source, stream_id FROM (${uses.sql}))
				GROUP BY space_id ORDER BY space_id`)
			.all(...uses.params) as Array<{ space_id: string | null; sessions: number }>;
		return rows.map((row) => ({
			...row,
			reason:
				row.space_id === null ? "uses_unknown" : (classify?.(row.space_id).reason ?? NO_ACCESS),
		}));
	});
}

/** The conversation can't be sent to a model again, because of what was used in it. */
export class SessionWithheldError extends Error {
	readonly code = "session_withheld";
	constructor(message: string) {
		super(message);
		this.name = "SessionWithheldError";
	}
}

/**
 * For a repeat of an earlier extraction, which nobody has to run. It also stops when no lookup that
 * finished is recorded, because the record can have expired.
 */
export function assertSessionRepeatable(reader: SessionReader, session: CapturedSession): void {
	inExtractionSnapshot(reader, (leftToViewer) => {
		if (!hasSpaceReadDenials(reader.db, reader.deviceId)) return;
		if (leftToViewer) {
			throw new SessionWithheldError(
				"This device may not read some Spaces any more, and a running Viewer may still have to store which memories this session used. Stop the Viewer and try again",
			);
		}
		if (isSessionWithheld(reader, session)) {
			throw new SessionWithheldError(
				"A memory was used in this session that this device may not read any more",
			);
		}
		const { sql, params } = oneSession(session);
		const recorded = reader.db
			.prepare(`SELECT 1 FROM (${sql}) session
				CROSS JOIN retrieval_attempts attempts ON ${ATTEMPT_IN_SESSION}
				WHERE attempts.retrieval_status IN ('succeeded', 'no_results') LIMIT 1`)
			.get(...params);
		if (recorded) return;
		throw new SessionWithheldError(
			"Nothing records which memories were used in this session, and this device may not read some Spaces any more",
		);
	});
}

/** `codemem` as a command or as the name of a script, wherever it stands in the command line. */
const CODEMEM_COMMAND = /(^|[\s;&|(`'"/=$])codemem(@[\w.-]+)?(\.[cm]?js)?(?=$|[\s;&|)`'"])/i;

function mayShowMemories(event: Record<string, unknown>): boolean {
	const adapter = extractAdapterEvent(event);
	const tool = adapter ? projectAdapterToolEvent(adapter, event) : event;
	if (tool?.type !== "tool.execute.after") return false;
	// Older captures don't say which calls such a tool made.
	if (tool.execution_wrapper === true) return true;
	const args = tool.args as Record<string, unknown> | null | undefined;
	const command = args?.command ?? args?.cmd;
	const words = Array.isArray(command) ? command.join(" ") : command;
	return typeof words === "string" && CODEMEM_COMMAND.test(words);
}

/**
 * Leaves out tool calls whose output can be codemem's own, where nothing records which memories it
 * showed. Without a stored refusal all events stay.
 */
export function withoutUntracedMemories<T extends Record<string, unknown>>(
	reader: Pick<SessionReader, "db" | "deviceId">,
	events: T[],
): T[] {
	if (!hasSpaceReadDenials(reader.db, reader.deviceId)) return events;
	return events.filter((event) => !mayShowMemories(event));
}

/**
 * The check for an extraction that sends `events`: whether it may still be sent, and its answer kept.
 * Events chosen before the first refusal can hold output that is left out after it.
 */
export function extractionCheck(
	reader: SessionReader,
	session: CapturedSession | null,
	events: Array<Record<string, unknown>>,
): () => boolean {
	const untraced = events.some(mayShowMemories);
	return () =>
		inExtractionSnapshot(reader, (leftToViewer) => {
			if (leftToViewer) return false;
			if (untraced && hasSpaceReadDenials(reader.db, reader.deviceId)) return false;
			return !session || !isSessionWithheld(reader, session);
		});
}

/** Runs `write` in one transaction with the check, or gives null when the session is withheld. */
export function unlessWithheld<T>(
	reader: SessionReader,
	session: CapturedSession,
	write: () => T,
): T | null {
	return reader.db
		.transaction(() => (isSessionWithheld(reader, session) ? null : write()))
		.immediate();
}
