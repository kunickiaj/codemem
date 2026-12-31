import type { Database } from "./db.js";
import { projectColumnClause } from "./project.js";
import { sharedRead } from "./shared-reads.js";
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
): number[] | null {
	if (!filters?.project) return null;
	const session = projectColumnClause("sessions.project", filters.project);
	const memory = projectColumnClause("labels.project", filters.project);
	if (!session.clause) return null;
	const alias = filters.projectRecallAlias?.label ?? null;
	// The full filter compares the session's project or the memory's own, so one of them matches.
	// Each half stops at the limit, because UNION reads both to the end. `labels` jumps through the index from one distinct label to the next.
	const sql = `WITH RECURSIVE labels(project) AS (
			SELECT MIN(project) FROM memory_items
			UNION ALL
			SELECT (SELECT MIN(project) FROM memory_items WHERE project > labels.project)
			FROM labels WHERE labels.project IS NOT NULL
		)
		SELECT id FROM (SELECT memory_items.id FROM sessions
			CROSS JOIN memory_items ON memory_items.session_id = sessions.id
			WHERE ${session.clause} OR sessions.project = ? LIMIT ?)
		UNION
		SELECT id FROM (SELECT memory_items.id FROM labels
			CROSS JOIN memory_items ON memory_items.project = labels.project
			WHERE ${memory.clause} OR labels.project = ? LIMIT ?)`;
	const limit = MAX_PROJECT_CANDIDATES + 1;
	const params = [...session.params, alias, limit, ...memory.params, alias, limit];
	const ids = sharedRead(
		db,
		{ sql, params },
		() =>
			db
				.prepare(sql)
				.pluck()
				.all(...params) as number[],
	);
	return ids.length > MAX_PROJECT_CANDIDATES ? null : ids;
}

/**
 * A condition for a newest-first read of one Project, or null when there are too many memories. The
 * `+` keeps the read on its date index, where SQLite tests the ID before it opens the wide row.
 */
export function projectCandidateClause(
	db: Database,
	filters: MemoryFilters | null | undefined,
): { clause: string; params: unknown[] } | null {
	const ids = projectCandidateIds(db, filters);
	if (!ids) return null;
	return {
		clause: "+memory_items.id IN (SELECT value FROM json_each(?))",
		params: [JSON.stringify(ids)],
	};
}
