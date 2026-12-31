/**
 * The review items that fold existing splits into one record per Project (ADR 0009 Decision 8).
 * On a device with a coordinator, each Project whose memories, as this device holds them, sit in
 * more than one Space, or in a coordinator Space its record does not name, is one item. The owner
 * resolves an item by writing the Project's record through the usual preview, and the item goes
 * away once the refile leaves the Project in one Space.
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { type CheckedReadContext, withSetAsideCopies } from "./filters.js";
import { type LocalReader, readableMemorySql, readContextOf } from "./local-read-context.js";
import { inOneSnapshot } from "./memory-reads.js";
import { readCommittedSpaceAttachments } from "./opaque-project-assignment.js";
import { memoryRemote } from "./project-space-filing.js";
import {
	memoriesARecordChangeWouldFile,
	ownMemoryCoordinatorSpaces,
} from "./project-space-refile.js";
import { configuredAuthorities, readProjectSpaceRules } from "./project-space-send.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { createReviewScopeResolver } from "./scope-stamping.js";
import { shownSessionSql } from "./session-reads.js";
import type { MemoryStore } from "./store.js";

/** Where the suggested Space came from: the record, a committed Space move, or mapping rows. */
export type ProjectSplitSuggestionSource = "record" | "committed_move" | "mapping";

export interface ProjectSplitReviewItem {
	project_name: string;
	/** The Space the Project's record names, or null without one. */
	record_scope_id: string | null;
	spaces: Array<{ scope_id: string; label: string | null; memories: number }>;
	/** Each remote with its memory count. A null remote counts memories with no remote identity. */
	remotes: Array<{ remote: string | null; memories: number }>;
	suggested_scope_id: string | null;
	suggestion_source: ProjectSplitSuggestionSource | null;
	/**
	 * The remotes a record that resolves this item approves: the record's approved remotes, then
	 * each known remote above. Memories with no remote can't be approved, so they never count.
	 */
	resolve_remotes: string[];
	/**
	 * The coordinator Spaces, other than the suggested one, where this device's own memories sit.
	 * The `set` command names each with `--source-space`, so their members drop their copies when
	 * this device moves its own.
	 */
	resolve_source_spaces: string[];
	/**
	 * Whether no `set` would move anything: the record already names the suggested Space, approves
	 * every known remote, and none of this device's memories outside that Space pass its check.
	 * Those that fail it, such as memories with no remote, stay where they are.
	 */
	record_matches: boolean;
	/** Whether this device holds the admin secret that writes records. */
	can_write_records: boolean;
}

interface ProjectSpaceCount {
	project: string;
	scope_id: string;
	memories: number;
}

interface ProjectMemoryEvidence {
	id: number;
	session_id: number;
	/** Whether the session may be used, which needs every memory in it to be readable. */
	session_shown: number;
	received: number;
	session_project: string | null;
	memory_project: string | null;
	git_remote: string | null;
	session_metadata_json: string | null;
	memory_metadata_json: string | null;
}

const PROJECT_NAME = "COALESCE(NULLIF(TRIM(m.project), ''), NULLIF(TRIM(s.project), ''))";

/**
 * The readable memories, each with its session unless that is withheld. Then only the memory's own
 * label names its Project, and only its own metadata tells a remote.
 */
function readableMemories(context: CheckedReadContext) {
	const session = shownSessionSql(context);
	const readable = readableMemorySql(context, "m");
	return {
		sql: `memory_items m LEFT JOIN sessions s ON s.id = m.session_id AND ${session.sql}
			WHERE m.active = 1 AND ${readable.sql}`,
		params: [...session.params, ...readable.params],
	};
}

const spaceCounts = (memories: string) => `SELECT ${PROJECT_NAME} AS project,
		COALESCE(NULLIF(TRIM(m.scope_id), ''), '${LOCAL_DEFAULT_SCOPE_ID}') AS scope_id,
		COUNT(*) AS memories
	FROM ${memories} AND ${PROJECT_NAME} IS NOT NULL
	GROUP BY 1, 2 ORDER BY 1, 2`;

const projectMemories = (
	memories: string,
) => `SELECT m.id, m.session_id, s.project AS session_project,
		m.project AS memory_project, s.git_remote, s.metadata_json AS session_metadata_json,
		m.metadata_json AS memory_metadata_json,
		(COALESCE(TRIM(s.user), '') = 'sync' OR COALESCE(TRIM(s.tool_version), '') = 'sync_replication')
			AS received, s.id IS NOT NULL AS session_shown
	FROM ${memories} AND ${PROJECT_NAME} = ?`;

/** A split: several Spaces, or a coordinator Space the record does not name. */
function isSplit(spaces: readonly ProjectSpaceCount[], recordScopeId: string | null): boolean {
	if (spaces.length > 1) return true;
	return spaces.some(
		(space) => space.scope_id !== LOCAL_DEFAULT_SCOPE_ID && space.scope_id !== recordScopeId,
	);
}

function countBy<T>(values: readonly T[]): Map<T, number> {
	const counts = new Map<T, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return counts;
}

function remoteCounts(rows: readonly ProjectMemoryEvidence[]): ProjectSplitReviewItem["remotes"] {
	const remotes = rows.map((row) =>
		memoryRemote({
			project: row.session_project ?? row.memory_project,
			gitRemote: row.git_remote,
			metadataJson: row.session_metadata_json,
			memoryMetadataJson: row.memory_metadata_json,
		}),
	);
	return [...countBy(remotes).entries()]
		.map(([remote, memories]) => ({ remote, memories }))
		.sort(
			(a, b) =>
				b.memories - a.memories || String(a.remote ?? "~").localeCompare(String(b.remote ?? "~")),
		);
}

/**
 * The destination of each committed Space move this device holds the Project name for. These
 * become suggested records for their destination; the owner still confirms each one.
 */
function committedMoveDestinations(db: Database): Map<string, string> {
	const table = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get("legacy_source_cutoff_attempts");
	if (!table) return new Map();
	const sources = db
		.prepare(
			`SELECT DISTINCT source_scope_id FROM legacy_source_cutoff_attempts
			 WHERE state = 'committed' ORDER BY source_scope_id`,
		)
		.pluck()
		.all() as string[];
	const destinations = new Map<string, string>();
	for (const source of sources)
		for (const attachment of readCommittedSpaceAttachments(db, source))
			if (attachment.projectName)
				destinations.set(attachment.projectName, attachment.key.destinationScopeId);
	return destinations;
}

/**
 * The Space this device's released mapping rows (0.51) put most of the Project's sessions in.
 * Only this device's own sessions count, and only rows that name a coordinator Space.
 */
function mappedScope(
	resolve: ReturnType<typeof createReviewScopeResolver>,
	rows: readonly ProjectMemoryEvidence[],
): string | null {
	const sessions = [
		...new Set(
			rows.filter((row) => row.session_shown && !row.received).map((row) => row.session_id),
		),
	];
	const scopes = sessions.flatMap((sessionId) => {
		const resolution = resolve(sessionId);
		const mapped = resolution.mapping !== null && resolution.scopeId !== LOCAL_DEFAULT_SCOPE_ID;
		return mapped ? [resolution.scopeId] : [];
	});
	const [best] = [...countBy(scopes).entries()].sort(
		(a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
	);
	return best?.[0] ?? null;
}

function scopeLabels(db: Database): Map<string, string> {
	const rows = db.prepare("SELECT scope_id, label FROM replication_scopes").all() as Array<{
		scope_id: string;
		label: string;
	}>;
	return new Map(rows.map((row) => [row.scope_id, row.label]));
}

function suggestion(
	recordScopeId: string | null,
	moved: string | undefined,
	mapped: () => string | null,
): Pick<ProjectSplitReviewItem, "suggested_scope_id" | "suggestion_source"> {
	// Mapping rows only seed a Project without a record. They are not read once one exists.
	if (recordScopeId) return { suggested_scope_id: recordScopeId, suggestion_source: "record" };
	if (moved) return { suggested_scope_id: moved, suggestion_source: "committed_move" };
	const scopeId = mapped();
	return { suggested_scope_id: scopeId, suggestion_source: scopeId ? "mapping" : null };
}

/** Pass only the local lookup keys and capabilities to the worker, never admin credentials. */
export function splitReviewInput(config: CoordinatorSyncConfig, reader: LocalReader) {
	if (!coordinatorEnabled(config)) return null;
	return {
		reader,
		authorities: configuredAuthorities(config),
		syncIntervalS: config.syncIntervalS,
		canWrite: config.syncCoordinatorAdminSecret.trim() !== "",
	};
}

export interface ProjectSplitReview {
	items: ProjectSplitReviewItem[];
	/**
	 * How many active memories in this store the items don't count, because this device may not read
	 * them. They are of any Project, which isn't told. Without a coordinator there is no review, so
	 * nothing is counted.
	 */
	unreadable: number;
}

/** Lists the review items. Without a coordinator there are none. Reads only. */
export function listProjectSplitReview(
	store: Pick<MemoryStore, "db" | "localReader">,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): ProjectSplitReview {
	const input = splitReviewInput(config, store.localReader());
	if (!input) return { items: [], unreadable: 0 };
	return inOneSnapshot(store.db, () => readProjectSplitReview(store.db, input));
}

function countUnreadable(db: Database, context: CheckedReadContext): number {
	const readable = readableMemorySql(withSetAsideCopies(context), "m");
	return db
		.prepare(`SELECT COUNT(*) FROM memory_items m WHERE m.active = 1 AND NOT ${readable.sql}`)
		.pluck()
		.get(...readable.params) as number;
}

export function readProjectSplitReview(
	db: Database,
	input: NonNullable<ReturnType<typeof splitReviewInput>>,
): ProjectSplitReview {
	const context = readContextOf(db, input.reader);
	const memories = readableMemories(context);
	const rules = readProjectSpaceRules(db, input.authorities, input);
	const byProject = new Map<string, ProjectSpaceCount[]>();
	for (const row of db
		.prepare(spaceCounts(memories.sql))
		.all(...memories.params) as ProjectSpaceCount[])
		byProject.set(row.project, [...(byProject.get(row.project) ?? []), row]);
	const labels = scopeLabels(db);
	const moves = committedMoveDestinations(db);
	const items: ProjectSplitReviewItem[] = [];
	const evidence = db.prepare(projectMemories(memories.sql));
	let resolve: ReturnType<typeof createReviewScopeResolver> | undefined;
	for (const [project, spaces] of byProject) {
		const record = rules.recordFor(project);
		const recordScopeId = record?.scopeId ?? null;
		if (!isSplit(spaces, recordScopeId)) continue;
		const rows = evidence.all(...memories.params, project) as ProjectMemoryEvidence[];
		const shown = new Set(rows.map(({ id }) => id));
		const remotes = remoteCounts(rows);
		const known = remotes.flatMap(({ remote }) => (remote ? [remote] : []));
		const suggested = suggestion(recordScopeId, moves.get(project), () => {
			resolve ??= createReviewScopeResolver(db);
			return mappedScope(resolve, rows);
		});
		items.push({
			project_name: project,
			record_scope_id: recordScopeId,
			spaces: spaces.map(({ scope_id, memories }) => ({
				scope_id,
				label: labels.get(scope_id) ?? null,
				memories,
			})),
			remotes,
			...suggested,
			resolve_remotes: [...new Set([...(record?.approvedRemotes ?? []), ...known])],
			resolve_source_spaces: ownMemoryCoordinatorSpaces(
				db,
				rules,
				project,
				suggested.suggested_scope_id,
				shown,
			),
			record_matches:
				record !== null &&
				known.every((remote) => record.approvedRemotes.includes(remote)) &&
				!memoriesARecordChangeWouldFile(db, rules, project).some((id) => shown.has(id)),
			can_write_records: input.canWrite,
		});
	}
	return { items, unreadable: countUnreadable(db, context) };
}
