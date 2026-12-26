/* Raw-event relink — group/plan/apply helpers for canonicalizing
 * opencode session linkage.
 */

import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type Database, tableExists } from "../db.js";
import { localReadContext } from "../local-read-context.js";
import * as schema from "../schema.js";
import { snapshotSessionExportKeysForMemoryIds } from "../session-export-identity-mutation.js";
import { shownSessionSql, withWithheldSessions } from "../session-reads.js";
import type {
	RawEventRelinkAction,
	RawEventRelinkApplyOptions,
	RawEventRelinkApplyResult,
	RawEventRelinkGroup,
	RawEventRelinkPlan,
	RawEventRelinkPlanOptions,
	RawEventRelinkReport,
	RawEventRelinkReportOptions,
} from "./types.js";
import { readingOneSnapshot, withDb, withWritableDb } from "./with-db.js";

function hasOutOfGroupBridgeRows(
	db: Database,
	sessionIds: number[],
	source: string,
	stableId: string,
): boolean {
	if (sessionIds.length === 0) return false;
	const placeholders = sessionIds.map(() => "?").join(", ");
	const row = db
		.prepare(
			`SELECT 1
			 FROM opencode_sessions
			 WHERE session_id IN (${placeholders})
			   AND NOT (source = ? AND stream_id = ?)
			 LIMIT 1`,
		)
		.get(...sessionIds, source, stableId);
	return row != null;
}

function countActiveMemories(db: Database, sessionIds: number[]): Map<number, number> {
	const count = db
		.prepare("SELECT COUNT(*) FROM memory_items WHERE session_id = ? AND active = 1")
		.pluck();
	return new Map(sessionIds.map((id) => [id, Number(count.get(id))]));
}

/**
 * What a report reads. It leaves out the Project name of a session with an unreadable memory, and
 * doesn't find a group by a Project that only such sessions have. Whether and how a group is merged
 * is told from all its sessions, so that the report says what a change would do.
 */
interface RelinkReadOptions extends RawEventRelinkReportOptions {
	countAll?: boolean;
	shown?: ReturnType<typeof shownSessionSql>;
}

function loadRelinkSessions(db: Database, opts: RelinkReadOptions) {
	const shown = opts.shown ?? { sql: "1", params: [] };
	const projectFilter = opts.allProjects ? null : opts.project?.trim() || null;
	const projectClauseSql = projectFilter ? "AND s.project = ?" : "";
	const params = [...shown.params, ...(projectFilter ? [projectFilter] : [])];
	return db
		.prepare(
			`SELECT
				s.id,
				COALESCE(
					json_extract(s.metadata_json, '$.session_context.source'),
					json_extract(s.metadata_json, '$.source'),
					'opencode'
				) AS source,
				s.project,
				${shown.sql} AS session_shown,
				s.started_at,
				s.ended_at,
				COALESCE(
					json_extract(s.metadata_json, '$.session_context.streamId'),
					json_extract(s.metadata_json, '$.session_context.opencodeSessionId')
				) AS stable_id,
				CASE WHEN os.session_id IS NULL THEN 0 ELSE 1 END AS has_mapping
			FROM sessions s
			LEFT JOIN opencode_sessions os
				ON os.session_id = s.id
				AND os.source = COALESCE(
					json_extract(s.metadata_json, '$.session_context.source'),
					json_extract(s.metadata_json, '$.source'),
					'opencode'
				)
				AND os.stream_id = COALESCE(
					json_extract(s.metadata_json, '$.session_context.streamId'),
					json_extract(s.metadata_json, '$.session_context.opencodeSessionId')
				)
			WHERE json_extract(s.metadata_json, '$.session_context.flusher') = 'raw_events'
			  AND COALESCE(
					json_extract(s.metadata_json, '$.session_context.streamId'),
					json_extract(s.metadata_json, '$.session_context.opencodeSessionId')
				  ) IS NOT NULL
			  ${projectClauseSql}
			-- The unary plus reads the table in order and sorts, because on a large store
			-- following the started_at index means one disk read per session.
			ORDER BY +s.started_at DESC, s.id DESC`,
		)
		.all(...params) as Array<{
		id: number;
		source: string;
		project: string | null;
		session_shown: number;
		started_at: string | null;
		ended_at: string | null;
		stable_id: string;
		has_mapping: number;
	}>;
}

function shownProject(session: { project: string | null; session_shown: number }): string | null {
	return session.session_shown ? session.project : null;
}

type RelinkSession = ReturnType<typeof loadRelinkSessions>[number];

function groupRelinkSessions(db: Database, opts: RelinkReadOptions): Map<string, RelinkSession[]> {
	const groups = new Map<string, RelinkSession[]>();
	for (const row of loadRelinkSessions(db, opts)) {
		const stableId = String(row.stable_id || "").trim();
		const source = String(row.source || "opencode").trim() || "opencode";
		const key = `${source}:${stableId}`;
		const list = groups.get(key) ?? [];
		list.push(row);
		groups.set(key, list);
	}
	if (opts.allProjects || !opts.project?.trim()) return groups;
	return new Map([...groups].filter(([, group]) => group.some((row) => row.session_shown)));
}

function getRawEventRelinkReportFromDb(
	db: Database,
	opts: RelinkReadOptions = {},
): RawEventRelinkReport {
	const limit = Math.max(1, opts.limit ?? 25);
	const groups = groupRelinkSessions(db, opts);
	const rows = [...groups.values()].flat();

	// Applying the plan runs every time the Viewer starts. Counting memories for sessions with
	// nothing to merge took 11 seconds on a 13 GB store, so only the report counts them all.
	const countedRows = opts.countAll
		? rows
		: [...groups.values()].filter((group) => group.length > 1).flat();
	const activeBySession = countActiveMemories(
		db,
		countedRows.map((row) => row.id),
	);

	const reportGroups: RawEventRelinkGroup[] = [];
	let activeMemories = 0;
	let repointableActiveMemories = 0;
	let groupsWithMappedSession = 0;
	let groupsWithoutMappedSession = 0;
	let eligibleGroups = 0;
	let ineligibleGroups = 0;

	for (const [groupKey, groupRows] of groups.entries()) {
		const stableId = groupRows[0]?.stable_id ?? groupKey;
		const groupSource = groupRows[0]?.source ?? "opencode";
		const sorted = [...groupRows].sort((a, b) => {
			if (b.has_mapping !== a.has_mapping) return b.has_mapping - a.has_mapping;
			const aStarted = a.started_at ?? "";
			const bStarted = b.started_at ?? "";
			if (aStarted !== bStarted) return aStarted.localeCompare(bStarted);
			return a.id - b.id;
		});
		const canonical = sorted[0];
		if (!canonical) continue;
		const mappedSessions = groupRows.filter((row) => row.has_mapping === 1).length;
		const unmappedSessions = groupRows.length - mappedSessions;
		const totalActiveMemories = groupRows.reduce(
			(sum, row) => sum + (activeBySession.get(row.id) ?? 0),
			0,
		);
		const canonicalActiveMemories = activeBySession.get(canonical.id) ?? 0;
		const repointable = Math.max(0, totalActiveMemories - canonicalActiveMemories);
		const canonicalReason =
			canonical.has_mapping === 1 ? "existing_mapped_session" : "oldest_unmapped_session";
		const projectValues = new Set(groupRows.map((row) => row.project ?? null));
		const blockers: string[] = [];
		if (mappedSessions > 1) blockers.push("multiple_mapped_sessions");
		if (projectValues.size > 1) blockers.push("mixed_projects");
		if (
			hasOutOfGroupBridgeRows(
				db,
				groupRows.map((row) => row.id),
				groupSource,
				stableId,
			)
		) {
			blockers.push("out_of_group_bridge_rows");
		}
		const eligible = blockers.length === 0;
		activeMemories += totalActiveMemories;
		repointableActiveMemories += repointable;
		if (mappedSessions > 0) groupsWithMappedSession += 1;
		else groupsWithoutMappedSession += 1;
		if (eligible) eligibleGroups += 1;
		else ineligibleGroups += 1;

		reportGroups.push({
			source: groupSource,
			stable_id: stableId,
			local_sessions: groupRows.length,
			mapped_sessions: mappedSessions,
			unmapped_sessions: unmappedSessions,
			eligible,
			blockers,
			canonical_session_id: canonical.id,
			canonical_reason: canonicalReason,
			would_create_bridge: canonical.has_mapping === 0,
			sessions_to_compact: Math.max(0, groupRows.length - 1),
			all_session_ids: groupRows.map((row) => row.id),
			sample_session_ids: groupRows.slice(0, 5).map((row) => row.id),
			active_memories: totalActiveMemories,
			repointable_active_memories: repointable,
			oldest_started_at:
				[...groupRows]
					.map((row) => row.started_at)
					.filter(Boolean)
					.sort()[0] ?? null,
			latest_started_at:
				[...groupRows]
					.map((row) => row.started_at)
					.filter(Boolean)
					.sort()
					.at(-1) ?? null,
			project: shownProject(canonical),
		});
	}

	reportGroups.sort((a, b) => {
		if (b.repointable_active_memories !== a.repointable_active_memories) {
			return b.repointable_active_memories - a.repointable_active_memories;
		}
		if (b.local_sessions !== a.local_sessions) return b.local_sessions - a.local_sessions;
		return a.stable_id.localeCompare(b.stable_id);
	});

	return {
		totals: {
			recoverable_sessions: rows.length,
			distinct_stable_ids: groups.size,
			groups_with_multiple_sessions: reportGroups.filter((group) => group.local_sessions > 1)
				.length,
			groups_with_mapped_session: groupsWithMappedSession,
			groups_without_mapped_session: groupsWithoutMappedSession,
			eligible_groups: eligibleGroups,
			ineligible_groups: ineligibleGroups,
			active_memories: activeMemories,
			repointable_active_memories: repointableActiveMemories,
		},
		groups: reportGroups.slice(0, limit),
	};
}

function repointRelinkMemories(
	db: Database,
	options: { survivingSessionId: number; redundantSessionIds: number[] },
): number {
	const d = drizzle(db, { schema });
	const survivingMemories = d
		.select({ id: schema.memoryItems.id })
		.from(schema.memoryItems)
		.where(eq(schema.memoryItems.session_id, options.survivingSessionId))
		.all();
	snapshotSessionExportKeysForMemoryIds(
		db,
		survivingMemories.map((row) => row.id),
	);
	// Compaction preserves the survivor's marker, not aliases of removed sessions.
	return Number(
		d
			.update(schema.memoryItems)
			.set({ session_id: options.survivingSessionId })
			.where(inArray(schema.memoryItems.session_id, options.redundantSessionIds))
			.run().changes ?? 0,
	);
}

function createRelinkBridge(db: Database, group: RawEventRelinkGroup, now: string): void {
	const row = db
		.prepare(`SELECT json_extract(metadata_json, '$.session_context.opencodeSessionId') AS host_id
		FROM sessions WHERE id = ?`)
		.get(group.canonical_session_id) as { host_id: string | null } | undefined;
	drizzle(db, { schema })
		.insert(schema.opencodeSessions)
		.values({
			source: group.source,
			stream_id: group.stable_id,
			opencode_session_id: row?.host_id ?? group.stable_id,
			session_id: group.canonical_session_id,
			created_at: now,
		})
		.onConflictDoUpdate({
			target: [schema.opencodeSessions.source, schema.opencodeSessions.stream_id],
			set: {
				opencode_session_id: sql`excluded.opencode_session_id`,
				session_id: sql`excluded.session_id`,
			},
		})
		.run();
}

export function applyRawEventRelinkPlanWithDb(
	db: Database,
	opts: RawEventRelinkApplyOptions = {},
): RawEventRelinkApplyResult {
	const d = drizzle(db, { schema });
	const report = getRawEventRelinkReportFromDb(db, {
		...opts,
		limit: opts.limit ?? Number.MAX_SAFE_INTEGER,
	});
	const skippedGroups: Array<{ stable_id: string; blockers: string[] }> = [];
	let eligibleGroups = 0;
	let bridgeCreations = 0;
	let memoryRepoints = 0;
	let sessionCompactions = 0;
	const now = new Date().toISOString();
	const hasRetrievalAttempts = tableExists(db, "retrieval_attempts");
	const hasOutcomeEvidence = tableExists(db, "outcome_evidence");

	const reconcile = db.transaction(() => {
		for (const group of report.groups) {
			if (!group.eligible) {
				skippedGroups.push({ stable_id: group.stable_id, blockers: group.blockers });
				continue;
			}
			eligibleGroups += 1;
			if (group.would_create_bridge) {
				createRelinkBridge(db, group, now);
				bridgeCreations += 1;
			}

			const redundantSessionIds = group.all_session_ids.filter(
				(id) => id !== group.canonical_session_id,
			);
			if (redundantSessionIds.length === 0) continue;

			memoryRepoints += repointRelinkMemories(db, {
				survivingSessionId: group.canonical_session_id,
				redundantSessionIds,
			});
			d.update(schema.artifacts)
				.set({ session_id: group.canonical_session_id })
				.where(inArray(schema.artifacts.session_id, redundantSessionIds))
				.run();
			d.update(schema.usageEvents)
				.set({ session_id: group.canonical_session_id })
				.where(inArray(schema.usageEvents.session_id, redundantSessionIds))
				.run();
			d.update(schema.userPrompts)
				.set({ session_id: group.canonical_session_id })
				.where(inArray(schema.userPrompts.session_id, redundantSessionIds))
				.run();
			d.update(schema.sessionSummaries)
				.set({ session_id: group.canonical_session_id })
				.where(inArray(schema.sessionSummaries.session_id, redundantSessionIds))
				.run();
			if (hasRetrievalAttempts) {
				d.update(schema.retrievalAttempts)
					.set({ session_id: group.canonical_session_id })
					.where(inArray(schema.retrievalAttempts.session_id, redundantSessionIds))
					.run();
			}
			if (hasOutcomeEvidence) {
				d.update(schema.outcomeEvidence)
					.set({ session_id: group.canonical_session_id })
					.where(inArray(schema.outcomeEvidence.session_id, redundantSessionIds))
					.run();
			}
			sessionCompactions += Number(
				d.delete(schema.sessions).where(inArray(schema.sessions.id, redundantSessionIds)).run()
					.changes ?? 0,
			);
		}
	});

	reconcile();
	return {
		totals: {
			groups: report.groups.length,
			eligible_groups: eligibleGroups,
			skipped_groups: skippedGroups.length,
			bridge_creations: bridgeCreations,
			memory_repoints: memoryRepoints,
			session_compactions: sessionCompactions,
		},
		skipped_groups: skippedGroups,
	};
}

export function getRawEventRelinkReport(
	dbPath?: string,
	opts: RawEventRelinkReportOptions = {},
): RawEventRelinkReport {
	return readingOneSnapshot(withDb)(dbPath, (db) => {
		const shown = shownSessionSql(withWithheldSessions(db, localReadContext(db)));
		return getRawEventRelinkReportFromDb(db, { ...opts, countAll: true, shown });
	});
}

export function getRawEventRelinkPlan(
	dbPath?: string,
	opts: RawEventRelinkPlanOptions = {},
): RawEventRelinkPlan {
	const report = getRawEventRelinkReport(dbPath, opts);
	const actions: RawEventRelinkAction[] = [];
	let bridgeCreations = 0;
	let memoryRepoints = 0;
	let sessionCompactions = 0;
	const skippedGroups: Array<{ stable_id: string; blockers: string[] }> = [];
	let eligibleGroups = 0;

	for (const group of report.groups) {
		if (!group.eligible) {
			skippedGroups.push({ stable_id: group.stable_id, blockers: group.blockers });
			continue;
		}
		eligibleGroups += 1;
		if (group.would_create_bridge) {
			bridgeCreations += 1;
			actions.push({
				action: "create_bridge",
				stable_id: group.stable_id,
				canonical_session_id: group.canonical_session_id,
				session_ids: [group.canonical_session_id],
				memory_count: 0,
				reason: group.canonical_reason,
			});
		}

		if (group.repointable_active_memories > 0) {
			memoryRepoints += group.repointable_active_memories;
			actions.push({
				action: "repoint_memories",
				stable_id: group.stable_id,
				canonical_session_id: group.canonical_session_id,
				session_ids: group.all_session_ids.filter((id) => id !== group.canonical_session_id),
				memory_count: group.repointable_active_memories,
				reason: group.canonical_reason,
			});
		}

		if (group.sessions_to_compact > 0) {
			sessionCompactions += group.sessions_to_compact;
			actions.push({
				action: "compact_sessions",
				stable_id: group.stable_id,
				canonical_session_id: group.canonical_session_id,
				session_ids: group.all_session_ids.filter((id) => id !== group.canonical_session_id),
				memory_count: group.repointable_active_memories,
				reason: group.canonical_reason,
			});
		}
	}

	return {
		totals: {
			groups: report.groups.length,
			eligible_groups: eligibleGroups,
			skipped_groups: skippedGroups.length,
			actions: actions.length,
			bridge_creations: bridgeCreations,
			memory_repoints: memoryRepoints,
			session_compactions: sessionCompactions,
		},
		actions,
		skipped_groups: skippedGroups,
	};
}

export function applyRawEventRelinkPlan(
	dbPath?: string,
	opts: RawEventRelinkApplyOptions = {},
): RawEventRelinkApplyResult {
	return withWritableDb(dbPath, (db) => applyRawEventRelinkPlanWithDb(db, opts));
}
