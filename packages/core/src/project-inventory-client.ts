import {
	PROJECT_INVENTORY_MAX_BYTES,
	PROJECT_INVENTORY_MAX_ITEMS,
	PROJECT_INVENTORY_PATH,
	type ProjectInventoryEntry,
	parseInventoryEntry,
	type ReportedProject,
} from "./coordinator-project-inventory.js";
import { type Database, tableExists } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import {
	projectRepositoryAddress,
	projectRepositoryIdentity,
	repositoryComparisonKey,
} from "./project-inventory-repository.js";
import {
	listProjectMoveCandidates,
	olderProjectScopes,
	type ProjectMoveCandidate,
} from "./project-move-plan.js";
import {
	repositoryIdentitiesByWorkspace,
	withRepositoryMappingAliasesFromIdentities,
} from "./repository-mapping-aliases.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import { resolveProjectScope, type ScopeMapping } from "./scope-resolution.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { normalizedCoordinatorId, requestJson } from "./sync-http-client.js";
import { ensureDeviceIdentity } from "./sync-identity.js";

type Authority = { coordinatorId: string; groupId: string };

function recordedGitRemotes(db: Database): Set<string> {
	const rows = db
		.prepare(`SELECT DISTINCT git_remote FROM sessions
		WHERE git_remote IS NOT NULL AND COALESCE(user, '') <> 'sync'
		AND COALESCE(tool_version, '') <> 'sync_replication'
		AND substr(COALESCE(cwd, ''), 1, ?) <> ?`)
		.pluck()
		.all(SYNC_BOOTSTRAP_CWD_PREFIX.length, SYNC_BOOTSTRAP_CWD_PREFIX) as string[];
	return new Set(
		rows.flatMap((raw) => {
			const address = projectRepositoryAddress(raw.trim());
			return address ? [projectRepositoryIdentity(address).replace(/\/$/u, "")] : [];
		}),
	);
}

function localMappings(db: Database) {
	const mappings = db.prepare("SELECT * FROM project_scope_mappings").all() as ScopeMapping[];
	return withRepositoryMappingAliasesFromIdentities(mappings, repositoryIdentitiesByWorkspace(db));
}

function belongs(source: ProjectMoveCandidate["sources"][number], authority: Authority) {
	return (
		source.group_id === authority.groupId &&
		normalizedCoordinatorId(source.coordinator_id) === authority.coordinatorId
	);
}

export function mappedProjectInventory(
	db: Database,
	authority: Authority,
	loggedBoundaries: ReadonlySet<string> = new Set(),
): ProjectInventoryEntry[] {
	const remotes = recordedGitRemotes(db);
	return listProjectMoveCandidates(db).flatMap((project) => {
		if (
			!remotes.has(project.projectIdentity) ||
			loggedBoundaries.has(managedProjectScopeId(authority.groupId, project.projectIdentity))
		)
			return [];
		const repository = projectRepositoryAddress(project.projectIdentity);
		if (!repository || projectRepositoryIdentity(repository) !== project.projectIdentity) return [];
		return project.sources
			.filter(
				(source) => project.mappedSources?.includes(source.scope_id) && belongs(source, authority),
			)
			.map((source) => ({
				...repository,
				source_scope_id: source.scope_id,
			}));
	});
}

export async function sendProjectInventory(
	db: Database,
	authority: Authority,
	paths: { keysDir?: string | null; dbPath?: string; signal?: AbortSignal },
	loggedBoundaries: ReadonlySet<string>,
): Promise<void> {
	if (!authority.coordinatorId.startsWith("https://")) return;
	const [deviceId] = ensureDeviceIdentity(db, { keysDir: paths.keysDir ?? undefined });
	const publicKey = db
		.prepare("SELECT public_key FROM sync_device WHERE device_id = ?")
		.pluck()
		.get(deviceId);
	if (typeof publicKey !== "string") return;
	const projects = mappedProjectInventory(db, authority, loggedBoundaries)
		.filter(
			({ source_scope_id: scopeId }) =>
				getEffectiveCachedScopeAuthorization(db, {
					authority,
					scopeId,
					deviceId,
					expectedPublicKey: publicKey,
				}).authorized,
		)
		.slice(0, PROJECT_INVENTORY_MAX_ITEMS);
	const data = { group_id: authority.groupId, projects };
	const encode = () => Buffer.from(JSON.stringify(data));
	let bodyBytes = encode();
	while (bodyBytes.length > PROJECT_INVENTORY_MAX_BYTES && projects.length) {
		projects.pop();
		bodyBytes = encode();
	}
	const url = `${authority.coordinatorId}${PROJECT_INVENTORY_PATH}`;
	const headers = buildAuthHeaders({
		deviceId,
		method: "PUT",
		url,
		bodyBytes,
		keysDir: paths.keysDir ?? undefined,
		dbPath: paths.dbPath,
	});
	await requestJson("PUT", url, {
		headers,
		bodyBytes,
		signal: paths.signal,
		redirect: "error",
		maxResponseBytes: 4096,
	});
}

export function parseReportedProjects(value: unknown): ReportedProject[] {
	if (!Array.isArray(value)) throw new Error("project_inventory_invalid");
	return value.map((item) => {
		const entry = parseInventoryEntry(item);
		if (!entry || typeof item.device_id !== "string" || !item.device_id)
			throw new Error("project_inventory_invalid");
		return { ...entry, device_id: item.device_id as string };
	});
}

export type GroupProjectInventory = Authority & { projects: ReportedProject[] };

export function saveProjectInventory(db: Database, reports: GroupProjectInventory[]) {
	db.exec(`CREATE TABLE IF NOT EXISTS project_move_inventory (
		id INTEGER PRIMARY KEY CHECK (id = 1), reports_json TEXT NOT NULL
	)`);
	db.prepare("INSERT OR REPLACE INTO project_move_inventory VALUES (1, ?)").run(
		JSON.stringify(reports),
	);
}

export function readSavedProjectInventory(db: Database): GroupProjectInventory[] {
	if (!tableExists(db, "project_move_inventory")) return [];
	const value = db
		.prepare("SELECT reports_json FROM project_move_inventory WHERE id = 1")
		.pluck()
		.get();
	return typeof value === "string" ? (JSON.parse(value) as GroupProjectInventory[]) : [];
}

/** Receipt recovery can still need the identity after the reporter has adopted the move. */
export function retainPendingProjectIdentities(db: Database, fresh: GroupProjectInventory[]) {
	const pending = new Map(
		listProjectBoundaryMigrationRecords(db).flatMap((record) =>
			record.state === "committed" &&
			getProjectBoundaryMigrationHold(db, record.boundaryScopeId)?.held
				? [[record.boundaryScopeId, record.sourceScopeId] as const]
				: [],
		),
	);
	const reports = readSavedProjectInventory(db);
	for (const current of fresh) {
		const prior = reports.find((report) => belongsToSameGroup(report, current));
		for (const entry of prior?.projects ?? []) {
			const id = managedProjectScopeId(current.groupId, projectRepositoryIdentity(entry));
			if (
				pending.get(id) === entry.source_scope_id &&
				!current.projects.some((project) => JSON.stringify(project) === JSON.stringify(entry))
			)
				current.projects.push(entry);
		}
	}
}

function belongsToSameGroup(a: Authority, b: Authority) {
	return a.groupId === b.groupId && a.coordinatorId === b.coordinatorId;
}

export function inventoryMoveCandidates(
	db: Database,
	reports: GroupProjectInventory[],
	localDeviceId?: string,
): ProjectMoveCandidate[] {
	const remotes = recordedGitRemotes(db);
	const candidates = new Map(
		listProjectMoveCandidates(db, { includeMoved: true }).map((project) => [
			project.projectIdentity,
			{ ...project, supportedRemote: remotes.has(project.projectIdentity) },
		]),
	);
	const sources = new Map(olderProjectScopes(db).map((source) => [source.scope_id, source]));
	for (const report of reports) {
		for (const item of report.projects) {
			const source = sources.get(item.source_scope_id);
			if (!source || !belongs(source, report)) continue;
			addReportedProject(candidates, item, source);
		}
	}
	markRepositoryConflicts([...candidates.values()], localDeviceId);
	return [...candidates.values()].filter((project) => !project.alreadyMoved);
}

function addReportedProject(
	candidates: Map<string, ProjectMoveCandidate>,
	item: ReportedProject,
	source: ProjectMoveCandidate["sources"][number],
) {
	const identity = projectRepositoryIdentity(item);
	const project = candidates.get(identity) ?? {
		projectIdentity: identity,
		projectName: item.display_name ?? identity,
		sources: [],
		inventoryOnly: true,
	};
	project.supportedRemote = true;
	if (project.projectName === identity && item.display_name)
		project.projectName = item.display_name;
	if (!project.sources.some((entry) => entry.scope_id === source.scope_id))
		project.sources.push(source);
	project.deviceIds ??= [];
	if (!project.deviceIds.includes(item.device_id)) project.deviceIds.push(item.device_id);
	candidates.set(identity, project);
}

function markRepositoryConflicts(projects: ProjectMoveCandidate[], localDeviceId?: string) {
	const aliases = new Map<string, ProjectMoveCandidate[]>();
	for (const project of projects) {
		if (!project.supportedRemote && !project.alreadyMoved) continue;
		const address = projectRepositoryAddress(project.projectIdentity);
		if (!address) continue;
		for (const source of project.sources) {
			const key = JSON.stringify([
				normalizedCoordinatorId(source.coordinator_id),
				source.group_id,
				repositoryComparisonKey(address),
			]);
			const group = aliases.get(key) ?? [];
			if (!group.includes(project)) group.push(project);
			aliases.set(key, group);
		}
	}
	for (const group of aliases.values()) {
		if (group.length > 1) markAliasGroup(group, localDeviceId);
	}
}

function markAliasGroup(group: ProjectMoveCandidate[], localDeviceId?: string) {
	const ids = group.flatMap((project) => {
		if (project.deviceIds?.length) return project.deviceIds;
		return localDeviceId && !project.inventoryOnly ? [localDeviceId] : [];
	});
	for (const project of group) project.conflictingAliases = [...new Set(ids)];
}

export function installInventoryMapping(
	db: Database,
	project: string,
	source: string,
	boundary: string,
	now: string,
) {
	const mappings = localMappings(db);
	if (!inventoryMappingAllowed(project, source, boundary, mappings))
		throw new Error("project_move_mapping_conflict");
	if (mappings.some((row) => row.workspace_identity === project && row.scope_id === boundary))
		return;
	db.prepare(`INSERT INTO project_scope_mappings
		(workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at)
		VALUES (?, ?, ?, 0, 'project_boundary_migration', ?, ?)`).run(
		project,
		project,
		boundary,
		now,
		now,
	);
}

export function inventoryMappingAllowed(
	project: string,
	source: string,
	boundary: string,
	mappings: ScopeMapping[],
) {
	const { scopeId, mapping } = resolveProjectScope({ repositoryIdentity: project, mappings });
	return (
		(!mapping || scopeId === source || scopeId === boundary) &&
		!mappings.some(
			(row) =>
				row.workspace_identity === project && row.scope_id !== source && row.scope_id !== boundary,
		)
	);
}

export function canInstallInventoryMapping(
	db: Database,
	project: string,
	source: string,
	boundary: string,
) {
	return inventoryMappingAllowed(project, source, boundary, localMappings(db));
}
