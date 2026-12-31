import { notSetAsideSql } from "../copies-set-aside.js";
import type { Database } from "../db.js";
import type { CheckedReadContext } from "../filters.js";
import { localReadContext, readableMemorySql } from "../local-read-context.js";
import { sessionsWithUnreadableMemories } from "../session-reads.js";

/** What a report may show of the memories and sessions that it counts. */
export interface ReportReadability {
	/** Add this to a query's columns, with `params` first. The memories have the alias `m`. */
	readableColumn: string;
	/**
	 * The Project of a memory `m` in a session `s`. A session with an unreadable memory doesn't
	 * tell its name, so there the memory's own label counts.
	 */
	projectColumn: string;
	params: unknown[];
	/** A condition for every query. A report doesn't show or count a copy that was set aside. */
	notSetAside: string;
	/**
	 * A condition for queries with a Project filter. Unreadable memories aren't counted there,
	 * because the count would tell whether one belongs to that Project.
	 */
	readableOnly: string;
	isWithheld(sessionId: number): boolean;
}

export function reportReadability(
	db: Database,
	context: CheckedReadContext = localReadContext(db),
): ReportReadability {
	const withheld = sessionsWithUnreadableMemories(db, context);
	const readable = readableMemorySql(context, "m");
	const withheldIds = [...withheld].join(", ");
	return {
		readableColumn: `${readable.sql} AS readable`,
		projectColumn: withheldIds
			? `CASE WHEN m.session_id IN (${withheldIds}) THEN m.project ELSE s.project END`
			: "s.project",
		params: readable.params,
		notSetAside: notSetAsideSql(db, "m.id"),
		readableOnly: "readable = 1",
		isWithheld: (sessionId) => withheld.has(sessionId),
	};
}
