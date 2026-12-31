import type { Database } from "./db.js";
import {
	type CheckedReadContext,
	hasMemoriesInOtherSpaces,
	readUnreadableSessionIds,
	shownProjectSql,
	unreadableMemoriesSql,
} from "./filters.js";
import { readableMemorySql } from "./local-read-context.js";
import { inOneSnapshot } from "./memory-reads.js";

/**
 * Sessions with a stored memory that the reader may not read, forgotten memories included.
 *
 * A session has no Space of its own. Its folder, Project name, remote, prompts, summaries and
 * artifacts can come from any of its memories, so they are released only when all of those are
 * readable. From these sessions, callers release the ID and the readable memories, nothing else.
 *
 * `sessionIds` limits the answer to those sessions. Call it in the transaction that also reads what
 * is released.
 */
export function sessionsWithUnreadableMemories(
	db: Database,
	context: CheckedReadContext,
	sessionIds?: readonly number[],
): Set<number> {
	const unreadable = unreadableMemoriesSql(context, "session_id");
	if (!unreadable) throw new Error("The context doesn't check Spaces");
	if (!sessionIds) return new Set(readUnreadableSessionIds(db, unreadable));
	const rows = db
		.prepare(`SELECT DISTINCT session_id FROM (${unreadable.sql})
			WHERE session_id IN (SELECT value FROM json_each(?))`)
		.pluck()
		.all(...unreadable.params, JSON.stringify(sessionIds)) as number[];
	return new Set(rows);
}

/**
 * The context with the withheld sessions looked up once, for a read that needs them in several
 * queries. Use it only inside the transaction it was made in.
 */
export function withWithheldSessions(
	db: Database,
	context: CheckedReadContext,
): CheckedReadContext {
	if (!db.inTransaction) throw new Error("withheld_sessions_transaction_required");
	const withheldSessionIds = hasMemoriesInOtherSpaces(db, context.visibleScopeIds)
		? [...sessionsWithUnreadableMemories(db, context)]
		: [];
	return { ...context, withheldSessionIds };
}

/**
 * A condition on a session ID that leaves out the sessions with an unreadable memory. In the `ON` of
 * a left join it keeps their readable memories without the session's folder, Project name and
 * remote. Without a context it leaves out nothing, for decisions that have to know every session.
 */
export function shownSessionSql(
	context: CheckedReadContext | undefined,
	sessionId = "s.id",
): { sql: string; params: unknown[] } {
	const unreadable = unreadableMemoriesSql(context, "session_id");
	if (!unreadable) return { sql: "1", params: [] };
	return { sql: `${sessionId} NOT IN (${unreadable.sql})`, params: unreadable.params };
}

/** A captured conversation: which coding tool it came from, and its ID there. */
interface Capture {
	source: string;
	stream_id: string;
}

/**
 * Tells which captured conversations became a session with an unreadable memory. A session names its
 * conversation in its metadata too, which is all there is while the link to it is missing.
 */
export function readWithheldCaptures(
	db: Database,
	readContext: () => CheckedReadContext,
): { has(capture: Capture): boolean; streamIds(source: string): string[] } {
	const context = withWithheldSessions(db, readContext());
	const withheld = JSON.stringify(context.withheldSessionIds ?? []);
	const rows = db
		.prepare(`SELECT source, stream_id FROM opencode_sessions
				WHERE session_id IN (SELECT value FROM json_each(?))
			UNION
			SELECT COALESCE(session_context ->> 'source', metadata ->> 'source', 'opencode'),
				COALESCE(session_context ->> 'streamId', session_context ->> 'opencodeSessionId')
			FROM (SELECT metadata_json AS metadata, metadata_json -> 'session_context' AS session_context
				FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND json_valid(metadata_json))
			WHERE COALESCE(session_context ->> 'streamId', session_context ->> 'opencodeSessionId')
				IS NOT NULL`)
		.all(withheld, withheld) as Capture[];
	const keyOf = ({ source, stream_id }: Capture) => JSON.stringify([source, stream_id]);
	const keys = new Set(rows.map(keyOf));
	return {
		has: (capture) => keys.has(keyOf(capture)),
		streamIds: (source) =>
			rows.filter((row) => row.source === source).map(({ stream_id }) => stream_id),
	};
}

/**
 * Captured sessions as a list may show them: one that became a session with an unreadable memory
 * doesn't tell its folder and Project. `read` runs in the snapshot in which access is looked up.
 */
export function shownCapturedSessions<
	T extends Capture & { cwd: string | null; project: string | null },
>(db: Database, readContext: () => CheckedReadContext, read: () => T[]): T[] {
	return inOneSnapshot(db, () => {
		const withheld = readWithheldCaptures(db, readContext);
		return read().map((row) => (withheld.has(row) ? { ...row, cwd: null, project: null } : row));
	});
}

/** Whether no session has an unreadable memory, so that what is shown is what decisions read. */
export function everySessionShown(db: Database, context: CheckedReadContext): boolean {
	const unreadable = unreadableMemoriesSql(context, "session_id");
	if (!unreadable) throw new Error("The context doesn't check Spaces");
	return !db.prepare(`SELECT 1 FROM (${unreadable.sql}) LIMIT 1`).get(...unreadable.params);
}

/**
 * The Project to show for each memory. One that isn't in the answer has no session, or isn't readable
 * any more. Access is looked up in the snapshot that reads the rows.
 */
export function shownProjects(
	db: Database,
	readContext: () => CheckedReadContext,
	memoryIds: readonly number[],
): Map<number, string | null> {
	if (memoryIds.length === 0) return new Map();
	const rows = inOneSnapshot(db, () => {
		const context = readContext();
		const project = shownProjectSql(context);
		const readable = readableMemorySql(context);
		return db
			.prepare(`SELECT memory_items.id, ${project.sql} AS project
				FROM memory_items JOIN sessions ON sessions.id = memory_items.session_id
				WHERE memory_items.id IN (SELECT value FROM json_each(?)) AND ${readable.sql}`)
			.all(...project.params, JSON.stringify(memoryIds), ...readable.params) as Array<{
			id: number;
			project: string | null;
		}>;
	});
	return new Map(rows.map((row) => [row.id, row.project]));
}
