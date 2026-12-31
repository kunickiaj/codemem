/* Memory-role reporting — builds the role/mapping/probe report used by
 * the CLI's `bd memory role-report` and related tooling.
 */

import type { Database } from "../db.js";
import { isSummaryLikeMemory } from "../summary-memory.js";
import {
	classifyProjectQuality,
	compareProbeResults,
	safeParseMetadata,
	subtractKeyedCounts,
} from "./memory-role-helpers.js";
import {
	emptyRoleCounts,
	inferMemoryRoleForReport,
	mappingOf,
	runRoleProbes,
	sessionPostMetadata,
} from "./memory-role-probes.js";
import { type ReportReadability, reportReadability } from "./report-readability.js";
import type {
	MemoryRoleReport,
	MemoryRoleReportComparison,
	MemoryRoleReportComparisonOptions,
	MemoryRoleReportOptions,
} from "./types.js";
import { readingOneSnapshot, withDb as withExistingDb, withWritableDb } from "./with-db.js";

export function getMemoryRoleReport(
	dbPath?: string,
	opts: MemoryRoleReportOptions = {},
): MemoryRoleReport {
	// Probes open a MemoryStore, which can't upgrade the store while this connection has it
	// open. So a report with probes upgrades it first.
	const withDb = opts.probes?.length ? withWritableDb : withExistingDb;
	return readingOneSnapshot(withDb)(dbPath, (db, resolvedPath) =>
		roleReportOf(db, resolvedPath, opts),
	);
}

function projectCondition(visibility: ReportReadability, project: string | null) {
	if (!project) return { clause: "", params: [] };
	return {
		clause: `AND ${visibility.projectColumn} = ? AND ${visibility.readableOnly}`,
		params: [project],
	};
}

/** The readable memories. A withheld session tells nothing about itself. */
function loadRows(
	db: Database,
	visibility: ReportReadability,
	project: string | null,
	includeInactive: boolean,
) {
	const inProject = projectCondition(visibility, project);
	const activeClause = includeInactive ? "" : "AND m.active = 1";
	const storedRows = db
		.prepare(
			`SELECT
				m.id,
				m.session_id,
				m.import_key,
				m.kind,
				m.title,
				m.body_text,
				m.active,
				m.metadata_json,
				m.facts,
				${visibility.projectColumn} AS project,
				${visibility.readableColumn},
				s.metadata_json AS session_metadata_json,
				CASE
					WHEN s.ended_at IS NOT NULL THEN (julianday(s.ended_at) - julianday(s.started_at)) * 24 * 60
					ELSE NULL
				END AS session_minutes,
				CASE WHEN os.session_id IS NULL THEN 0 ELSE 1 END AS has_opencode_mapping
			FROM memory_items m
			JOIN sessions s ON s.id = m.session_id
			LEFT JOIN (
				SELECT DISTINCT session_id
				FROM opencode_sessions
				WHERE session_id IS NOT NULL
			) os ON os.session_id = m.session_id
			WHERE ${visibility.notSetAside} ${activeClause} ${inProject.clause}`,
		)
		.all(...visibility.params, ...inProject.params) as Array<{
		id: number;
		readable: number;
		session_id: number;
		import_key: string | null;
		kind: string;
		title: string;
		body_text: string;
		active: number;
		metadata_json: string | null;
		facts: string | null;
		project: string | null;
		session_metadata_json: string | null;
		session_minutes: number | null;
		has_opencode_mapping: number;
	}>;

	return storedRows
		.filter((row) => row.readable === 1)
		.map((row) =>
			visibility.isWithheld(row.session_id)
				? { ...row, session_metadata_json: null, session_minutes: null, has_opencode_mapping: 0 }
				: row,
		);
}

function loadTotals(
	db: Database,
	visibility: ReportReadability,
	project: string | null,
): MemoryRoleReport["totals"] {
	const inProject = projectCondition(visibility, project);
	return db
		.prepare(
			`SELECT
				COUNT(*) AS memories,
				SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active,
				COUNT(DISTINCT session_id) AS sessions,
				SUM(1 - readable) AS unreadable
			 FROM (SELECT m.active, m.session_id, ${visibility.readableColumn}
				FROM memory_items m
				JOIN sessions s ON s.id = m.session_id
				WHERE ${visibility.notSetAside} ${inProject.clause})`,
		)
		.get(...visibility.params, ...inProject.params) as MemoryRoleReport["totals"];
}

type RoleReportRow = ReturnType<typeof loadRows>[number];

function increment<K extends string>(counts: Partial<Record<K, number>>, key: K): void {
	counts[key] = (counts[key] ?? 0) + 1;
}

const DURATION_BUCKETS: [limit: number, name: string][] = [
	[1, "<1m"],
	[5, "1-5m"],
	[30, "5-30m"],
	[120, "30-120m"],
	[Number.POSITIVE_INFINITY, "120m+"],
];

function durationBucket(minutes: number | null): string {
	if (minutes == null) return "open";
	return DURATION_BUCKETS.find(([limit]) => minutes < limit)?.[1] ?? "120m+";
}

/** The parts of the report that count sessions, from the first row of each. */
function countSessions(rows: readonly RoleReportRow[]) {
	const durations: Record<string, number> = {};
	for (const [, name] of DURATION_BUCKETS) durations[name] = 0;
	durations.open = 0;
	const classes: Record<string, number> = {};
	const summaryDispositions: Record<string, number> = {};
	const seen = new Set<number>();
	for (const row of rows) {
		if (seen.has(row.session_id)) continue;
		seen.add(row.session_id);
		const post = sessionPostMetadata(row.session_metadata_json);
		increment(classes, String(post.session_class ?? "unknown").trim() || "unknown");
		increment(
			summaryDispositions,
			String(post.summary_disposition ?? "unknown").trim() || "unknown",
		);
		increment(durations, durationBucket(row.session_minutes));
	}
	return {
		session_duration_buckets: durations,
		session_class_buckets: classes,
		summary_disposition_buckets: summaryDispositions,
	};
}

function countSummaries(rows: readonly RoleReportRow[]) {
	const lineages = { session_summary: 0, legacy_metadata_summary: 0 };
	const mapping = { mapped: 0, unmapped: 0 };
	for (const row of rows) {
		const metadata = safeParseMetadata(row.metadata_json);
		if (row.kind === "session_summary") lineages.session_summary += 1;
		if (row.kind === "change" && metadata?.is_summary === true)
			lineages.legacy_metadata_summary += 1;
		if (isSummaryLikeMemory({ kind: row.kind, metadata })) mapping[mappingOf(row)] += 1;
	}
	return { summary_lineages: lineages, summary_mapping: mapping };
}

function countRoles(rows: readonly RoleReportRow[]) {
	const counts = emptyRoleCounts();
	const examples: MemoryRoleReport["role_examples"] = {};
	for (const row of rows) {
		const { role, reason } = inferMemoryRoleForReport(row);
		counts[role] += 1;
		const shown = examples[role] ?? [];
		examples[role] = shown;
		if (shown.length < 3)
			shown.push({ id: row.id, kind: row.kind, title: row.title, role_reason: reason });
	}
	return { counts_by_role: counts, role_examples: examples };
}

function roleReportOf(
	db: Database,
	resolvedPath: string,
	opts: MemoryRoleReportOptions,
): MemoryRoleReport {
	const visibility = reportReadability(db);
	const project = opts.allProjects ? null : opts.project?.trim() || null;
	const rows = loadRows(db, visibility, project, opts.includeInactive === true);
	const kinds: Record<string, number> = {};
	const mapping = { mapped: 0, unmapped: 0 };
	const projectQuality = { normal: 0, empty: 0, garbage_like: 0 };
	for (const row of rows) {
		increment(kinds, row.kind);
		mapping[mappingOf(row)] += 1;
		projectQuality[classifyProjectQuality(row.project)] += 1;
	}
	const totals = loadTotals(db, visibility, project);
	return {
		totals: {
			memories: Number(totals.memories ?? 0),
			active: Number(totals.active ?? 0),
			sessions: Number(totals.sessions ?? 0),
			unreadable: Number(totals.unreadable ?? 0),
		},
		counts_by_kind: kinds,
		counts_by_mapping: mapping,
		project_quality: projectQuality,
		...countRoles(rows),
		...countSummaries(rows),
		...countSessions(rows),
		probe_results: runRoleProbes(resolvedPath, opts.probes ?? [], project, rows),
	};
}

export function compareMemoryRoleReports(
	baselineDbPath: string,
	candidateDbPath: string,
	opts: MemoryRoleReportComparisonOptions = {},
): MemoryRoleReportComparison {
	const baseline = getMemoryRoleReport(baselineDbPath, opts);
	const candidate = getMemoryRoleReport(candidateDbPath, opts);
	return {
		baseline,
		candidate,
		delta: {
			totals: {
				memories: candidate.totals.memories - baseline.totals.memories,
				active: candidate.totals.active - baseline.totals.active,
				sessions: candidate.totals.sessions - baseline.totals.sessions,
				unreadable: candidate.totals.unreadable - baseline.totals.unreadable,
			},
			counts_by_role: subtractKeyedCounts(baseline.counts_by_role, candidate.counts_by_role),
			counts_by_mapping: subtractKeyedCounts(
				baseline.counts_by_mapping,
				candidate.counts_by_mapping,
			),
			summary_mapping: subtractKeyedCounts(baseline.summary_mapping, candidate.summary_mapping),
			session_duration_buckets: subtractKeyedCounts(
				baseline.session_duration_buckets,
				candidate.session_duration_buckets,
			),
			session_class_buckets: subtractKeyedCounts(
				baseline.session_class_buckets,
				candidate.session_class_buckets,
			),
			summary_disposition_buckets: subtractKeyedCounts(
				baseline.summary_disposition_buckets,
				candidate.summary_disposition_buckets,
			),
		},
		probe_comparisons: compareProbeResults(baseline.probe_results, candidate.probe_results),
	};
}
