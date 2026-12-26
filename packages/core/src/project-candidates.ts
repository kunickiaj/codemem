import type { Database } from "./db.js";
import { type OwnershipFilterContext, unreadableMemoriesSql } from "./filters.js";
import { projectColumnClause } from "./project.js";
import type { MemoryFilters } from "./types.js";

const MAX_PROJECT_CANDIDATES = 5000;

/**
 * Every memory that can match the project filter, or null when there are too many to list.
 *
 * Memory rows are wide, and the filter columns come after the metadata, so testing each row of a
 * large store reads most of the table. This reads two narrow indexes instead. The list can include
 * memories that the full filter rejects. It grants no access, so callers still apply every filter.
 */
export function projectCandidateIds(
	db: Database,
	filters: MemoryFilters | null | undefined,
	ownership?: OwnershipFilterContext,
): number[] | null {
	if (!filters?.project) return null;
	const { clause, params } = projectColumnClause("sessions.project", filters.project);
	if (!clause) return null;
	const alias = filters.projectRecallAlias?.label ?? null;
	const withheld = unreadableMemoriesSql(ownership, "session_id");
	// In a session without a project, or one that is withheld, the project on the memory counts.
	const ids = db
		.prepare(`SELECT memory_items.id FROM sessions
		CROSS JOIN memory_items ON memory_items.session_id = sessions.id
		WHERE ${clause} OR sessions.project = ? OR sessions.project IS NULL
		${withheld ? `OR sessions.id IN (${withheld.sql})` : ""}
		LIMIT ?`)
		.pluck()
		.all(...params, alias, ...(withheld?.params ?? []), MAX_PROJECT_CANDIDATES + 1) as number[];
	return ids.length > MAX_PROJECT_CANDIDATES ? null : ids;
}
