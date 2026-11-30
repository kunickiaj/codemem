import {
	type BoundaryFilterEvidence,
	readBoundaryFilterEvidence,
} from "./boundary-filter-evidence.js";
import { readBoundaryMigrationMode, readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { type Database, tableExists } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { inventoryMoveCandidates, readSavedProjectInventory } from "./project-inventory-client.js";
import { displayProjectRemote } from "./project-inventory-repository.js";
import { listInventoryReceiverChanges, projectInventoryIssue } from "./project-move-admin.js";
import {
	planProjectRemap,
	projectMoveBackupInfo,
	projectMoveSourceCounts,
	recordedRepositories,
} from "./project-move-device.js";
import {
	cachedProjectMoveMembers,
	listProjectMoveInventory,
	olderProjectScopes,
	olderSharingSetupLabel,
	type ProjectMoveCandidate,
	type ProjectMoveUnmatchedReceived,
	planProjectMove,
} from "./project-move-plan.js";
import { listProjectMoveWaitIssues } from "./project-move-waits.js";
import { columnExists } from "./schema-lookups.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { buildBaseUrl } from "./sync-http-client.js";

/** These are observations on one store, never permission to migrate a Project. */
type LocalInventory = {
	candidate_projects: number;
	multiple_sources: number;
	own_source_rows: number;
};

function hasHistory(db: Database, table: string, predicate = "1"): boolean {
	return (
		tableExists(db, table) &&
		Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE ${predicate} LIMIT 1`).get())
	);
}

function hasCoordinatorHistory(db: Database): boolean {
	return (
		hasHistory(db, "replication_scopes", "authority_type = 'coordinator'") ||
		hasHistory(db, "peer_project_filter_management") ||
		hasHistory(db, "scope_membership_cache_state") ||
		hasHistory(db, "coordinator_group_preferences") ||
		(columnExists(db, "project_boundary_migrations", "state") &&
			hasHistory(db, "project_boundary_migrations", "state != 'requested'")) ||
		hasHistory(db, "policy_team_coordinator_links") ||
		(columnExists(db, "sync_peers", "discovered_via_coordinator_id") &&
			hasHistory(db, "sync_peers", "discovered_via_coordinator_id IS NOT NULL"))
	);
}

function inventory(
	db: Database,
	moves: NonNullable<ReturnType<typeof reportProjectMoves>>,
): LocalInventory | null {
	const device = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	const sources = olderProjectScopes(db);
	if (typeof device !== "string" || !device.trim() || !sources.length) return null;
	const ownRows = db
		.prepare(
			`SELECT COUNT(*) FROM memory_items mi JOIN sessions s ON mi.session_id = s.id
		 WHERE mi.scope_id IN (SELECT value FROM json_each(?))
		 AND mi.active = 1 AND mi.deleted_at IS NULL AND COALESCE(mi.origin_device_id, '') IN ('', 'local', ?)
		 AND COALESCE(s.user, '') <> 'sync' AND COALESCE(s.tool_version, '') <> 'sync_replication'
		 AND substr(COALESCE(s.cwd, ''), 1, ?) <> ?`,
		)
		.pluck()
		.get(
			JSON.stringify(sources.map(({ scope_id }) => scope_id)),
			device,
			SYNC_BOOTSTRAP_CWD_PREFIX.length,
			SYNC_BOOTSTRAP_CWD_PREFIX,
		);
	return {
		candidate_projects: moves.length,
		multiple_sources: moves.filter(({ multipleSources }) => multipleSources).length,
		own_source_rows: Number(ownRows),
	};
}

export function readLocalProjectMigrationReport(db: Database, config: Record<string, unknown>) {
	const report = migrationReport(db, config);
	const backup = projectMoveBackupInfo(db);
	const waiting = listProjectMoveWaitIssues(db).map(displayReportProject);
	const receiverChanges = listInventoryReceiverChanges(db).map(displayReportProject);
	return {
		...report,
		...(backup ? { backup } : {}),
		...(waiting.length ? { waiting_for_devices: waiting } : {}),
		...(receiverChanges.length ? { recipient_changes: receiverChanges } : {}),
		...(report.mode === "on" && coordinatorRefreshIncomplete(db)
			? { coordinator_refresh_incomplete: true as const }
			: {}),
	};
}

function coordinatorRefreshIncomplete(db: Database): boolean {
	if (!tableExists(db, "scope_membership_cache_state")) return false;
	return !!db
		.prepare(`SELECT 1 FROM scope_membership_cache_state WHERE last_error IS NOT NULL LIMIT 1`)
		.get();
}

function adoptionReportRows(db: Database) {
	const rows = projectMoveSourceCounts(db);
	if (!rows.length) return [];
	const label = db.prepare("SELECT label FROM replication_scopes WHERE scope_id = ?").pluck();
	return rows.map((row) => ({
		...row,
		label: olderSharingSetupLabel(row.source_scope_id, label.get(row.source_scope_id)),
	}));
}

function migrationReport(db: Database, config: Record<string, unknown>) {
	const mode = readBoundaryMigrationMode(config);
	const settings = readCoordinatorSyncConfig(config);
	return db
		.transaction(() => {
			const adoptedSources = adoptionReportRows(db);
			if (!settings.syncCoordinatorUrl) {
				const managed = settings.syncCoordinatorGroups.length > 0 || hasCoordinatorHistory(db);
				return {
					mode,
					state: managed ? "waiting_for_coordinator" : "not_applicable",
					...(adoptedSources.length ? { adopted_sources: adoptedSources } : {}),
				} as const;
			}
			let filters: BoundaryFilterEvidence = "unknown";
			try {
				filters = readBoundaryFilterEvidence(db, config);
			} catch {
				// A historical table can predate the columns read by current code.
			}
			return {
				mode,
				state: "local_report",
				...(mode === "on" && /^http:\/\//iu.test(buildBaseUrl(settings.syncCoordinatorUrl))
					? { project_discovery_requires_https: true as const }
					: {}),
				local_filters: filters,
				adopted_sources: adoptedSources,
				...readProjectPlans(db),
				maintenance_window:
					"Before transitioning this store, drain transfers and proof refreshes and stop every client that uses it, including current versions. Neither the exclusive lock nor the format change can recall bytes a process has already read.",
				storage_fence:
					"The transition stops released clients from reading memory content or syncing. It does not erase data from disk: SQLite planner statistics keep sampled index values and freed pages are not overwritten, so protect the file and its backups. If recreated reference tables ever hold rows, current clients refuse the store: stop clients, back up, quarantine only those verified tables offline and leave the project_* tables unchanged.",
			} as const;
		})
		.deferred();
}

function readProjectPlans(db: Database): {
	projects: LocalInventory | null;
	project_moves: ReturnType<typeof reportProjectMoves>;
	unmatched_received?: ProjectMoveUnmatchedReceived[];
} {
	try {
		const { unmatchedReceived } = listProjectMoveInventory(db);
		const device = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
		const projects = inventoryMoveCandidates(
			db,
			readSavedProjectInventory(db),
			typeof device === "string" ? device : undefined,
		);
		const plans = reportProjectMoves(db, projects);
		return {
			projects: plans ? inventory(db, plans) : null,
			project_moves: plans,
			...(unmatchedReceived.length ? { unmatched_received: unmatchedReceived } : {}),
		};
	} catch {
		// Historical stores can lack the recipient policy tables.
		return { projects: null, project_moves: null };
	}
}

function displayReportProject<T extends { projectIdentity: string; projectName: string }>(
	project: T,
): T {
	return {
		...project,
		projectIdentity: displayProjectRemote(project.projectIdentity),
		projectName: displayProjectRemote(project.projectName),
	};
}

function reportProjectMoves(db: Database, candidates: ProjectMoveCandidate[]) {
	if (!tableExists(db, "project_recipients")) return null;
	if (!candidates.length) return [];
	const repositories = recordedRepositories(db);
	return candidates.map((project) => {
		const { projectIdentity, projectName, sources } = project;
		const source = sources[0];
		const issue = source ? projectInventoryIssue(db, project, source) : null;
		const plan =
			source && sources.length === 1 && !issue
				? planProjectMove(db, projectIdentity, source, cachedProjectMoveMembers(db, source))
				: null;
		const mappingConflict =
			source &&
			plan &&
			!planProjectRemap(
				db,
				{
					source_scope_id: source.scope_id,
					boundary_scope_id: managedProjectScopeId(source.group_id, projectIdentity),
				},
				source.group_id,
				repositories,
				projectIdentity,
			);
		return displayReportProject({
			projectIdentity: issue?.projectIdentity ?? projectIdentity,
			projectName: issue?.projectName ?? projectName,
			multipleSources: sources.length > 1,
			plan,
			issue: issue ? displayReportProject(issue) : null,
			...(mappingConflict ? { mappingConflict } : {}),
		});
	});
}
