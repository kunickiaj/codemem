import type { Database } from "./db.js";
import {
	type CheckedReadContext,
	hasMemoriesInOtherSpaces,
	unreadableMemoriesSql,
} from "./filters.js";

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
	const inSessions = sessionIds ? "WHERE session_id IN (SELECT value FROM json_each(?))" : "";
	const rows = db
		.prepare(`SELECT DISTINCT session_id FROM (${unreadable.sql}) ${inSessions}`)
		.pluck()
		.all(...unreadable.params, ...(sessionIds ? [JSON.stringify(sessionIds)] : [])) as number[];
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
