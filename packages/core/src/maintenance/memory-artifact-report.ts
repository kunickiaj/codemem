import type { Database } from "../db.js";
import { classifyMemoryWorthiness, type MemoryArtifactClass } from "../memory-quality.js";
import { projectColumnClause } from "../project.js";
import { safeParseMetadata } from "./memory-role-helpers.js";
import { type ReportReadability, reportReadability } from "./report-readability.js";
import type {
	MemoryArtifactClassCount,
	MemoryArtifactReport,
	MemoryArtifactReportOptions,
} from "./types.js";
import { withReadOnlySnapshot } from "./with-db.js";

const ARTIFACTS: MemoryArtifactClass[] = [
	"session_summary",
	"derived_fact",
	"telemetry",
	"unknown",
];

/** Append structured facts (JSON array or text) to the body for classification. */
function appendFactsToBody(bodyText: string, facts: string | null): string {
	if (!facts) return bodyText;
	let factLines = "";
	try {
		const parsed = JSON.parse(facts);
		if (Array.isArray(parsed) && parsed.length > 0) {
			factLines = parsed.map((fact) => `- ${String(fact)}`).join("\n");
		}
	} catch {
		factLines = facts.trim();
	}
	if (!factLines) return bodyText;
	return bodyText ? `${bodyText}\n\n${factLines}` : factLines;
}

function emptyArtifactCounts(): MemoryArtifactClassCount {
	return {
		session_summary: 0,
		derived_fact: 0,
		telemetry: 0,
		unknown: 0,
	};
}

function incrementNestedArtifactCount(
	target: Record<string, Partial<MemoryArtifactClassCount>>,
	key: string,
	artifact: MemoryArtifactClass,
): void {
	const bucket = target[key] ?? {};
	target[key] = bucket;
	bucket[artifact] = (bucket[artifact] ?? 0) + 1;
}

function loadRows(db: Database, visibility: ReportReadability, opts: MemoryArtifactReportOptions) {
	const projectFilter = opts.allProjects ? null : opts.project?.trim() || null;
	const activeClause = opts.includeInactive ? "" : "AND m.active = 1";
	// Basename-aware matching so a path-style filter (e.g. /Users/me/codemem)
	// matches sessions.project stored as "codemem".
	const { clause: projectMatch, params: projectParams } = projectFilter
		? projectColumnClause(visibility.projectColumn, projectFilter)
		: { clause: "", params: [] as string[] };
	const projectClause = projectMatch ? `AND ${projectMatch} AND ${visibility.readableOnly}` : "";

	return db
		.prepare(
			`SELECT
				m.id,
				m.session_id,
				m.kind,
				m.title,
				m.body_text,
				m.narrative,
				m.metadata_json,
				m.facts,
				m.active,
				${visibility.projectColumn} AS project,
				${visibility.readableColumn},
				CASE
					WHEN s.ended_at IS NOT NULL THEN (julianday(s.ended_at) - julianday(s.started_at)) * 24 * 60
					ELSE NULL
				END AS session_minutes
			FROM memory_items m
			JOIN sessions s ON s.id = m.session_id
			WHERE ${visibility.notSetAside} ${activeClause} ${projectClause}`,
		)
		.all(...visibility.params, ...projectParams) as Array<{
		id: number;
		readable: number;
		session_id: number;
		kind: string;
		title: string;
		body_text: string;
		narrative: string | null;
		metadata_json: string | null;
		facts: string | null;
		active: number;
		project: string | null;
		session_minutes: number | null;
	}>;
}

type ArtifactReportRow = ReturnType<typeof loadRows>[number];

function classify(row: ArtifactReportRow) {
	// Fold narrative + structured facts into the classified text so durable
	// content stored only in `narrative` (structured observations) or only
	// in `facts` (e.g. after backfill/replication) is not missed by a
	// body-only classification.
	const bodyForClassification = appendFactsToBody(
		row.narrative ? `${row.narrative}\n\n${row.body_text}`.trim() : row.body_text,
		row.facts,
	);
	return classifyMemoryWorthiness({
		kind: row.kind,
		title: row.title,
		body_text: bodyForClassification,
		metadata: safeParseMetadata(row.metadata_json),
		project: row.project,
		session_minutes: row.session_minutes,
	});
}

function addTelemetry(
	telemetry: MemoryArtifactReport["high_confidence_telemetry"],
	row: ArtifactReportRow,
	reasons: readonly string[],
): void {
	telemetry.total += 1;
	for (const reason of reasons) {
		telemetry.by_reason[reason] = (telemetry.by_reason[reason] ?? 0) + 1;
	}
	if (telemetry.examples.length < 5) {
		telemetry.examples.push({
			id: row.id,
			kind: row.kind,
			project: row.project,
			title: row.title,
			reasons: [...reasons],
		});
	}
}

function reportOn(
	counted: ReturnType<typeof loadRows>,
	visibility: ReportReadability,
): MemoryArtifactReport {
	const countsByArtifact = emptyArtifactCounts();
	const countsByAction: MemoryArtifactReport["counts_by_action"] = {
		store: 0,
		store_demoted: 0,
		suppress: 0,
	};
	const countsByReason: Record<string, number> = {};
	const countsByKind: MemoryArtifactReport["counts_by_kind"] = {};
	const countsByProject: MemoryArtifactReport["counts_by_project"] = {};
	const highConfidenceTelemetry: MemoryArtifactReport["high_confidence_telemetry"] = {
		total: 0,
		by_reason: {},
		examples: [],
	};
	const rows = counted
		.filter((row) => row.readable === 1)
		.map((row) =>
			visibility.isWithheld(row.session_id) ? { ...row, session_minutes: null } : row,
		);

	for (const row of rows) {
		const result = classify(row);
		countsByArtifact[result.artifact] += 1;
		countsByAction[result.action] += 1;
		incrementNestedArtifactCount(countsByKind, row.kind, result.artifact);
		incrementNestedArtifactCount(countsByProject, row.project ?? "(none)", result.artifact);
		for (const reason of result.reasons) {
			countsByReason[reason] = (countsByReason[reason] ?? 0) + 1;
		}

		if (result.artifact === "telemetry" && result.action === "suppress") {
			addTelemetry(highConfidenceTelemetry, row, result.reasons);
		}
	}

	for (const artifact of ARTIFACTS) {
		countsByArtifact[artifact] ??= 0;
	}

	return {
		totals: {
			memories: counted.length,
			active: counted.filter((row) => row.active === 1).length,
			sessions: new Set(counted.map((row) => row.session_id)).size,
			unreadable: counted.length - rows.length,
		},
		counts_by_artifact: countsByArtifact,
		counts_by_action: countsByAction,
		counts_by_reason: countsByReason,
		counts_by_kind: countsByKind,
		counts_by_project: countsByProject,
		high_confidence_telemetry: highConfidenceTelemetry,
	};
}

export function getMemoryArtifactReport(
	dbPath?: string,
	opts: MemoryArtifactReportOptions = {},
): MemoryArtifactReport {
	return withReadOnlySnapshot(dbPath, (db) => {
		const visibility = reportReadability(db);
		return reportOn(loadRows(db, visibility, opts), visibility);
	});
}
