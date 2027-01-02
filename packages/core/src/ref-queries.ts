/**
 * Indexed query functions for finding memories by file path or concept.
 *
 * These use the `memory_file_refs` and `memory_concept_refs` junction tables
 * (populated at write time) to efficiently answer questions like
 * "what decisions affected auth.ts?" and "what do we know about auth?".
 *
 * Uses raw SQL with `db.prepare()` (not Drizzle) since these are JOIN queries
 * with dynamic WHERE clauses — same pattern as search.ts.
 */

import type { Database } from "./db.js";
import {
	buildFilterClausesWithContext,
	type CheckedReadContext,
	memoryProjectClause,
} from "./filters.js";
import { inOneSnapshot } from "./memory-reads.js";
import { normalizeConcept } from "./ref-populate.js";
import { summaryLikeSqlPredicate } from "./summary-memory.js";

export interface RefQueryOptions {
	/** Filter by memory kind (e.g. "decision", "bugfix") */
	kind?: string;
	/** Filter by session project, falling back to the memory project when absent. */
	project?: string;
	/** Filter file refs by relation type */
	relation?: "read" | "modified";
	/** Max results to return. Default 20. */
	limit?: number;
	/** Only return memories created after this ISO timestamp */
	since?: string;
	/** Automatic recall only: admit summaries from this numeric session, or none when null. */
	summarySessionId?: number | null;
}

export interface RefQueryResult {
	id: number;
	session_id: number;
	kind: string;
	title: string;
	subtitle: string | null;
	body_text: string;
	narrative: string | null;
	confidence: number;
	tags_text: string;
	created_at: string;
	updated_at: string;
	files_read: string | null;
	files_modified: string | null;
	concepts: string | null;
	metadata_json: string | null;
}

function escapeSqlLikePattern(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function appendSummaryEligibility(
	clauses: string[],
	params: unknown[],
	summarySessionId: number | null | undefined,
): void {
	if (summarySessionId === undefined) return;
	const summaryPredicate = summaryLikeSqlPredicate("mi");
	if (summarySessionId == null) {
		clauses.push(`NOT ${summaryPredicate}`);
		return;
	}
	clauses.push(`(NOT ${summaryPredicate} OR mi.session_id = ?)`);
	params.push(summarySessionId);
}

/**
 * Looks up what the reader may read. It is called in the snapshot that also reads the rows, so
 * access that another process ends meanwhile hides later text.
 */
export type ReadContextLookup = () => CheckedReadContext;

/** The rows a reference index names, checked and filtered, newest first. */
function referencedMemories(
	db: Database,
	reference: { sql: string; params: unknown[] },
	readContext: ReadContextLookup,
	options: RefQueryOptions | undefined,
): RefQueryResult[] {
	return inOneSnapshot(db, () => readReferenced(db, reference, readContext(), options));
}

function readReferenced(
	db: Database,
	reference: { sql: string; params: unknown[] },
	ownership: CheckedReadContext,
	options: RefQueryOptions | undefined,
): RefQueryResult[] {
	const clauses: string[] = ["mi.active = 1", "mi.deleted_at IS NULL"];
	const params: unknown[] = [...reference.params];
	let joinClause = "";
	if (options?.project) {
		const project = memoryProjectClause(options.project, ownership, { memories: "mi" });
		if (project) {
			joinClause = " JOIN sessions ON sessions.id = mi.session_id";
			clauses.push(project.clause);
			params.push(...project.params);
		}
	}
	if (options?.kind) {
		clauses.push("mi.kind = ?");
		params.push(options.kind);
	}
	if (options?.since) {
		clauses.push("mi.created_at > ?");
		params.push(options.since);
	}
	appendSummaryEligibility(clauses, params, options?.summarySessionId);
	const visibility = buildFilterClausesWithContext(null, ownership);
	// The shared predicates qualify memory_items; this query uses the mi alias.
	clauses.push(...visibility.clauses.map((clause) => clause.replaceAll("memory_items.", "mi.")));
	params.push(...visibility.params, options?.limit ?? 20);

	const sql = `
		SELECT mi.id, mi.session_id, mi.kind, mi.title, mi.subtitle,
			mi.body_text, mi.narrative, mi.confidence, mi.tags_text,
			mi.created_at, mi.updated_at, mi.files_read, mi.files_modified,
			mi.concepts, mi.metadata_json
		FROM memory_items mi${joinClause}
		WHERE mi.id IN (${reference.sql})
		AND ${clauses.join(" AND ")}
		ORDER BY mi.created_at DESC
		LIMIT ?
	`;
	return db.prepare(sql).all(...params) as RefQueryResult[];
}

/**
 * Find memories associated with a file path via the `memory_file_refs` index.
 *
 * If `filePath` ends with `/`, it is treated as a directory prefix and matches
 * all files under that directory. Otherwise, it performs an exact match.
 */
export function findByFile(
	db: Database,
	filePath: string,
	readContext: ReadContextLookup,
	options?: RefQueryOptions,
): RefQueryResult[] {
	const trimmed = filePath.trim();
	if (!trimmed) return [];
	const isDir = trimmed.endsWith("/");
	const clauses = [isDir ? "mfr.file_path LIKE ? ESCAPE '\\'" : "mfr.file_path = ?"];
	const params: unknown[] = [isDir ? `${escapeSqlLikePattern(trimmed)}%` : trimmed];
	if (options?.relation) {
		clauses.push("mfr.relation = ?");
		params.push(options.relation);
	}
	const sql = `SELECT DISTINCT mfr.memory_id FROM memory_file_refs mfr WHERE ${clauses.join(" AND ")}`;
	return referencedMemories(db, { sql, params }, readContext, options);
}

/**
 * Find memories associated with a concept via the `memory_concept_refs` index.
 *
 * The input concept is normalized to `trim().toLowerCase()` before querying,
 * matching the normalization applied at write time.
 */
export function findByConcept(
	db: Database,
	concept: string,
	readContext: ReadContextLookup,
	options?: RefQueryOptions,
): RefQueryResult[] {
	const normalized = normalizeConcept(concept);
	if (!normalized) return [];
	const sql = "SELECT DISTINCT mcr.memory_id FROM memory_concept_refs mcr WHERE mcr.concept = ?";
	return referencedMemories(db, { sql, params: [normalized] }, readContext, options);
}
