import { createHash } from "node:crypto";
import {
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
} from "./coordinator-actions.js";
import { type ProjectMove, unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { type CoordinatorSyncConfig, isCoordinatorAdminDevice } from "./coordinator-sync-config.js";
import { coordinatorListTeamMemberRemovalsAction } from "./coordinator-team-member-removal-client.js";
import type { CoordinatorTeamMemberRemoval } from "./coordinator-team-member-removals.js";
import { type Database, tableExists } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { clearProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import {
	canInstallInventoryMapping,
	inventoryMoveCandidates,
	readSavedProjectInventory,
} from "./project-inventory-client.js";
import {
	displayProjectRemote,
	projectRepositoryLooksSecret,
} from "./project-inventory-repository.js";
import { planProjectRemap, recordedRepositories } from "./project-move-device.js";
import {
	olderProjectScopes,
	type ProjectMoveCandidate,
	type ProjectMoveDevice,
	type ProjectMovePlan,
	type ProjectMoveSource,
	planCommittedProjectMove,
	projectMoveDevices,
} from "./project-move-plan.js";
import {
	activeProjectRecipientIds,
	deriveRecipientPolicyEffectiveDevicesFromDatabase,
} from "./recipient-policy-reconciliation.js";
import { columnExists } from "./schema-lookups.js";
import { fetchCoordinatorProjectMoveLog } from "./scope-membership-cache.js";
import { buildBaseUrl, normalizedCoordinatorId } from "./sync-http-client.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";

export interface ProjectMoveIssue {
	projectIdentity: string;
	projectName: string;
	reason:
		| "multiple_sources"
		| "team_in_another_group"
		| "git_remote_missing"
		| "repository_alias_conflict"
		| "remote_required"
		| "remote_looks_secret"
		| "identity_unavailable"
		| "new_receivers"
		| "mapping_conflict"
		| "unlinked_devices"
		| "removed_from_assumed_team"
		| "devices_not_updated"
		| "device_keys_missing"
		| "access_needs_attention";
	devices: ProjectMoveDevice[];
	people?: string[];
}

function issue(
	{ projectIdentity, projectName }: ProjectMoveCandidate,
	reason: ProjectMoveIssue["reason"],
	devices: ProjectMoveDevice[] = [],
): ProjectMoveIssue {
	return { projectIdentity, projectName, reason, devices };
}

/** The Viewer's Project move notices: devices a recovered move started sending a Project to. */
export function listProjectMoveIssues(db: Database): ProjectMoveIssue[] {
	return listInventoryReceiverChanges(db);
}

export function listInventoryReceiverChanges(db: Database): ProjectMoveIssue[] {
	if (!tableExists(db, "project_move_receiver_notices")) return [];
	const rows = db
		.prepare("SELECT notice_json FROM project_move_receiver_notices ORDER BY rowid")
		.pluck()
		.all() as string[];
	return rows.map((row) => JSON.parse(row) as ProjectMoveIssue);
}

function recordInventoryReceiverChange(db: Database, boundary: string, notice: ProjectMoveIssue) {
	db.exec(`CREATE TABLE IF NOT EXISTS project_move_receiver_notices (
		boundary_scope_id TEXT PRIMARY KEY, notice_json TEXT NOT NULL
	)`);
	db.prepare("INSERT OR IGNORE INTO project_move_receiver_notices VALUES (?, ?)").run(
		boundary,
		JSON.stringify(notice),
	);
}

interface SourceAccess {
	authorized: string[];
	enrollments: ReadonlyMap<
		string,
		{ enabled: boolean; identityId: string | null; name?: string | null }
	>;
}

export interface ProjectMoveAdminEffects {
	readAccess(source: ProjectMoveSource): Promise<SourceAccess>;
	readMoveLog(db: Database, groupId: string): Promise<Record<string, unknown> | null>;
	readTeamRemovals(source: ProjectMoveSource): Promise<CoordinatorTeamMemberRemoval[]>;
}

function asDeviceIds(value: unknown): string[] | null {
	if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && id.length > 0))
		return null;
	return [...new Set(value)];
}

function readLoggedMove(value: unknown, groupId: string) {
	const move = value as Partial<ProjectMove> | null | undefined;
	if (
		move?.version !== 1 ||
		move.group_id !== groupId ||
		typeof move.source_scope_id !== "string" ||
		typeof move.boundary_scope_id !== "string" ||
		typeof move.created_at !== "string" ||
		!Array.isArray(move.granted_devices)
	)
		return null;
	const deviceIds = asDeviceIds(move.granted_devices.map((device) => device?.device_id));
	const excludedDeviceIds = asDeviceIds(move.excluded_devices);
	if (!deviceIds?.length || !excludedDeviceIds) return null;
	return {
		sourceScopeId: move.source_scope_id,
		boundaryScopeId: move.boundary_scope_id,
		committedBy: move.committed_by_device_id,
		result: { kind: "moved" as const, deviceIds, excludedDeviceIds, createdAt: move.created_at },
	};
}

function indexMoveLog(body: Record<string, unknown> | null, groupId: string) {
	if (!Array.isArray(body?.moves)) throw new Error("project_move_log_invalid");
	const moves = new Map<string, NonNullable<ReturnType<typeof readLoggedMove>>>();
	for (const entry of body.moves) {
		const move = readLoggedMove(entry, groupId);
		if (!move || moves.has(move.boundaryScopeId)) throw new Error("project_move_log_invalid");
		moves.set(move.boundaryScopeId, move);
	}
	return moves;
}

export function projectMoveAdminEffects(config: CoordinatorSyncConfig): ProjectMoveAdminEffects {
	const remoteUrl = buildBaseUrl(config.syncCoordinatorUrl);
	const adminSecret = config.syncCoordinatorAdminSecret;
	const readAccess = createSourceAccessReader(config, remoteUrl);
	return {
		readAccess,
		readMoveLog: (db, groupId) =>
			fetchCoordinatorProjectMoveLog(db, remoteUrl, groupId, {
				dbPath: db.name,
				keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
			}),
		readTeamRemovals: (source) =>
			coordinatorListTeamMemberRemovalsAction({
				groupId: source.group_id,
				remoteUrl,
				adminSecret,
				timeoutS: config.syncCoordinatorTimeoutS,
			}),
	};
}

function createSourceAccessReader(
	config: CoordinatorSyncConfig,
	remoteUrl: string,
): ProjectMoveAdminEffects["readAccess"] {
	return async (source) => {
		const target = {
			groupId: source.group_id,
			remoteUrl,
			adminSecret: config.syncCoordinatorAdminSecret,
		};
		const [devices, members] = await Promise.all([
			coordinatorListDevicesAction({
				...target,
				includeDisabled: true,
				timeoutS: config.syncCoordinatorTimeoutS,
			}),
			coordinatorListScopeMembershipsAction({ ...target, scopeId: source.scope_id }),
		]);
		const enrollments = new Map(
			devices.map((device) => [
				device.device_id,
				{
					enabled: device.enabled === 1 && !device.revoked,
					identityId: device.identity_id,
					name: device.display_name,
				},
			]),
		);
		return {
			enrollments,
			authorized: members
				.filter(
					(member) =>
						member.scope_id === source.scope_id &&
						member.status === "active" &&
						member.membership_epoch >= source.membership_epoch &&
						enrollments.get(member.device_id)?.enabled,
				)
				.map((member) => member.device_id),
		};
	};
}

function recordRecipients(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	deviceIds: string[],
	now: string,
): ProjectMoveIssue | null {
	const { projectIdentity } = project;
	const boundaryScopeId = managedProjectScopeId(source.group_id, projectIdentity);
	const intent = JSON.stringify(projectIdentity);
	return db
		.transaction(() => {
			const confirmed = db
				.prepare(`UPDATE project_boundary_migrations
			SET state = 'committed', admin_intent_json = NULL, updated_at = ?
			WHERE boundary_scope_id = ? AND source_scope_id = ? AND admin_intent_json = ?
			AND generation = 1 AND state IN ('requested', 'committed')`)
				.run(now, boundaryScopeId, source.scope_id, intent);
			if (!confirmed.changes) return null;
			const remap = planProjectRemap(
				db,
				{ source_scope_id: source.scope_id, boundary_scope_id: boundaryScopeId },
				source.group_id,
				recordedRepositories(db),
				projectIdentity,
			);
			if (!remap) throw new Error("project_move_mapping_conflict");
			const { plan, recipients, teamsToRetire, requiredDeviceIds } = planCommittedProjectMove(
				db,
				projectIdentity,
				source,
				deviceIds,
			);
			writeMoveRecipientPolicy(
				db,
				projectIdentity,
				boundaryScopeId,
				recipients,
				teamsToRetire,
				now,
			);
			remap();
			const { devices } = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, projectIdentity);
			const covered = new Set(devices.map(({ deviceId }) => deviceId));
			if (requiredDeviceIds.some((id) => !covered.has(id)))
				throw new Error("project_move_current_members_uncovered");
			if (
				!clearProjectBoundaryMigrationHold(db, {
					boundaryScopeId,
					generation: 1,
					reason: "migration_recipients_recorded",
					now,
				})
			) {
				throw new Error("project_move_hold_not_cleared");
			}
			const added = plan.newReceivers.filter(({ deviceId }) => covered.has(deviceId));
			if (added.length)
				recordInventoryReceiverChange(db, boundaryScopeId, issue(project, "new_receivers", added));
			return planIssue(project, plan);
		})
		.immediate();
}

function writeMoveRecipientPolicy(
	db: Database,
	projectId: string,
	boundary: string,
	recipients: ProjectMovePlan["recipients"],
	teamsToRetire: string[],
	now: string,
) {
	const existingDirect = new Set(activeProjectRecipientIds(db, projectId, "identity"));
	const write =
		db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id, status,
		provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'project_boundary_migration', ?, 'applied', ?, ?, ?)
		ON CONFLICT(canonical_project_identity, recipient_kind, recipient_id) DO UPDATE
		SET status = excluded.status, policy_revision = excluded.policy_revision,
			provenance = CASE WHEN excluded.status = 'active' THEN excluded.provenance ELSE project_recipients.provenance END,
			migration_state = CASE WHEN excluded.status = 'active' THEN excluded.migration_state ELSE project_recipients.migration_state END,
			updated_at = MAX(project_recipients.updated_at, excluded.updated_at)
		WHERE (excluded.status = 'revoked' AND project_recipients.status = 'active')
			OR (excluded.status = 'active' AND project_recipients.status = 'revoked')`);
	const record = (kind: "identity" | "team", id: string, status: "active" | "revoked") => {
		const key = createHash("sha256")
			.update(JSON.stringify([boundary, kind, id]))
			.digest("hex");
		write.run(projectId, kind, id, status, key, `project-move:${key}`, now, now);
	};
	for (const id of teamsToRetire) record("team", id, "revoked");
	for (const { recipientKind, recipientId } of recipients) {
		if (recipientKind === "team" || !existingDirect.has(recipientId))
			record(recipientKind, recipientId, "active");
	}
}

async function completeMove(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	createdAt: string,
	effects: ProjectMoveAdminEffects,
) {
	const { projectIdentity } = project;
	const boundary = managedProjectScopeId(source.group_id, projectIdentity);
	// Keep confirmation even if writing the mapping or recipients rolls back.
	db.prepare(`UPDATE project_boundary_migrations SET state = 'committed', updated_at = ?
		WHERE boundary_scope_id = ? AND source_scope_id = ? AND admin_intent_json = ?
		AND generation = 1 AND state IN ('requested', 'committed')`).run(
		createdAt,
		boundary,
		source.scope_id,
		JSON.stringify(projectIdentity),
	);
	await refreshTeamRemovals(db, source, effects);
	const { authorized } = await effects.readAccess({
		...source,
		scope_id: boundary,
		kind: "managed_project",
		membership_epoch: 1,
	});
	return recordRecipients(db, project, source, authorized, createdAt);
}

function planIssue(project: ProjectMoveCandidate, plan: ProjectMovePlan): ProjectMoveIssue | null {
	if (plan.teamInAnotherGroup) return issue(project, "team_in_another_group");
	if (plan.formerTeamMembers?.length)
		return { ...issue(project, "removed_from_assumed_team"), people: plan.formerTeamMembers };
	if (plan.unlinkedDevices.length) return issue(project, "unlinked_devices", plan.unlinkedDevices);
	if (plan.needsAttention) return issue(project, "access_needs_attention");
	return null;
}

async function refreshTeamRemovals(
	db: Database,
	source: ProjectMoveSource,
	effects: ProjectMoveAdminEffects,
): Promise<void> {
	const removals = await effects.readTeamRemovals(source);
	applyTeamMemberRemovals(db, {
		coordinatorId: buildBaseUrl(source.coordinator_id),
		groupId: source.group_id,
		removals,
		now: new Date().toISOString(),
	});
}

function recordMoveIntent(db: Database, boundary: string, source: string, intent: string) {
	return db
		.prepare(`INSERT INTO project_boundary_migrations
			(boundary_scope_id,source_scope_id,state,generation,admin_intent_json,created_at,updated_at)
			VALUES (?,?,'requested',1,?,datetime('now'),datetime('now'))
			ON CONFLICT(boundary_scope_id) DO UPDATE SET admin_intent_json = excluded.admin_intent_json
			WHERE project_boundary_migrations.state = 'committed' AND project_boundary_migrations.generation = 1
			AND project_boundary_migrations.source_scope_id = excluded.source_scope_id
			AND project_boundary_migrations.hold_cleared_generation IS NULL
			AND project_boundary_migrations.admin_intent_json IS NULL`)
		.run(boundary, source, intent).changes;
}

async function retryMoveIntents(
	db: Database,
	config: CoordinatorSyncConfig,
	effects: ProjectMoveAdminEffects,
) {
	const attempted = new Set<string>();
	if (
		!isCoordinatorAdminDevice(config) ||
		!columnExists(db, "project_boundary_migrations", "admin_intent_json")
	)
		return attempted;
	const rows = db
		.prepare(`SELECT boundary_scope_id, source_scope_id, state, admin_intent_json FROM project_boundary_migrations
		WHERE admin_intent_json IS NOT NULL AND state IN ('requested', 'committed')`)
		.all() as Array<{
		boundary_scope_id: string;
		source_scope_id: string;
		state: string;
		admin_intent_json: string;
	}>;
	if (!rows.length) return attempted;
	const logs = new Map<string, Promise<ReturnType<typeof indexMoveLog>>>();
	const sources = new Map(olderProjectScopes(db).map((source) => [source.scope_id, source]));
	for (const row of rows) {
		attempted.add(row.boundary_scope_id);
		try {
			const projectIdentity: unknown = JSON.parse(row.admin_intent_json);
			const source = sources.get(row.source_scope_id);
			if (typeof projectIdentity !== "string" || !source || !canUseSource(config, source)) continue;
			if (managedProjectScopeId(source.group_id, projectIdentity) !== row.boundary_scope_id)
				continue;
			const project = { projectIdentity, projectName: projectIdentity, sources: [source] };
			const groupId = source.group_id;
			const log =
				logs.get(groupId) ??
				effects.readMoveLog(db, groupId).then((body) => indexMoveLog(body, groupId));
			logs.set(groupId, log);
			const entry = (await log).get(row.boundary_scope_id);
			await resumeMove(db, project, source, effects, entry, row.state);
		} catch {
			// Without this pass's log, neither send nor discard a request that may have committed.
		}
	}
	return attempted;
}

/**
 * Finishes an intent this device recorded. A logged move completes here. A request that never
 * reached the log is dropped, since this release sends no move requests.
 */
async function resumeMove(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	effects: ProjectMoveAdminEffects,
	logged: NonNullable<ReturnType<typeof readLoggedMove>> | undefined,
	state: string,
) {
	if (!logged && state !== "requested") return null;
	if (!logged) {
		db.prepare(`DELETE FROM project_boundary_migrations
			WHERE boundary_scope_id = ? AND source_scope_id = ? AND admin_intent_json = ?
			AND hold_cleared_generation IS NULL AND state = 'requested'`).run(
			managedProjectScopeId(source.group_id, project.projectIdentity),
			source.scope_id,
			JSON.stringify(project.projectIdentity),
		);
		return null;
	}
	if (logged.sourceScopeId === source.scope_id)
		return completeMove(db, project, source, logged.result.createdAt, effects);
	// This device did not request the logged move. Let ordinary adoption take its record.
	db.prepare(`DELETE FROM project_boundary_migrations
		WHERE boundary_scope_id = ? AND source_scope_id = ? AND admin_intent_json = ?
		AND hold_cleared_generation IS NULL AND state IN ('requested', 'committed')`).run(
		logged.boundaryScopeId,
		source.scope_id,
		JSON.stringify(project.projectIdentity),
	);
	return null;
}

function canUseSource(config: CoordinatorSyncConfig, source: ProjectMoveSource): boolean {
	const coordinator = normalizedCoordinatorId(config.syncCoordinatorUrl);
	return (
		coordinator !== null &&
		config.syncCoordinatorGroups.includes(source.group_id) &&
		normalizedCoordinatorId(source.coordinator_id) === coordinator
	);
}

/**
 * Completes moves the coordinator already logged. Devices no longer request new moves.
 * Spaces move into Projects through the Space migration instead.
 */
export async function runProjectMoves(
	db: Database,
	config: CoordinatorSyncConfig,
	deviceId: string,
	effects = projectMoveAdminEffects(config),
): Promise<void> {
	const attempted = await retryMoveIntents(db, config, effects);
	await recoverLoggedMoves(db, config, effects, deviceId, attempted);
}

async function recoverLoggedMoves(
	db: Database,
	config: CoordinatorSyncConfig,
	effects: ProjectMoveAdminEffects,
	deviceId: string,
	attempted: ReadonlySet<string>,
) {
	if (!canRecoverLoggedMoves(db, config)) return;
	const needsRecovery = db.prepare(`SELECT 1 FROM project_boundary_migrations
		WHERE boundary_scope_id = ? AND source_scope_id = ? AND state = 'committed'
		AND generation = 1 AND admin_intent_json IS NULL AND hold_cleared_generation IS NULL`);
	const logs = new Map<string, Promise<ReturnType<typeof indexMoveLog>>>();
	const candidates = inventoryMoveCandidates(db, readSavedProjectInventory(db), deviceId);
	for (const project of candidates) {
		const [source] = project.sources;
		if (!source || project.sources.length !== 1 || !canUseSource(config, source)) continue;
		const group = source.group_id;
		const boundary = managedProjectScopeId(group, project.projectIdentity);
		if (attempted.has(boundary) || !needsRecovery.get(boundary, source.scope_id)) continue;
		const log =
			logs.get(group) ?? effects.readMoveLog(db, group).then((body) => indexMoveLog(body, group));
		logs.set(group, log);
		try {
			const move = (await log).get(boundary);
			if (move?.sourceScopeId === source.scope_id)
				await finishRecoveredMove(db, project, source, move.result.createdAt, effects);
		} catch {
			// A failed refresh cannot authorize a takeover. Existing intents retry on the next pass.
		}
	}
}

async function finishRecoveredMove(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	createdAt: string,
	effects: ProjectMoveAdminEffects,
) {
	const boundary = managedProjectScopeId(source.group_id, project.projectIdentity);
	if (recordMoveIntent(db, boundary, source.scope_id, JSON.stringify(project.projectIdentity)))
		await completeMove(db, project, source, createdAt, effects);
}

function canRecoverLoggedMoves(db: Database, config: CoordinatorSyncConfig) {
	return (
		config.syncBoundaryMigrationEnabled &&
		isCoordinatorAdminDevice(config) &&
		tableExists(db, "project_boundary_migrations")
	);
}

export function projectInventoryIssue(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
) {
	if (projectRepositoryLooksSecret(project.projectIdentity))
		return issue(
			{
				...project,
				projectIdentity: managedProjectScopeId(source.group_id, project.projectIdentity),
				projectName: displayProjectRemote(project.projectName),
			},
			"remote_looks_secret",
		);
	if (project.sources.length > 1) return issue(project, "multiple_sources");
	if (project.conflictingAliases)
		return issue(
			project,
			"repository_alias_conflict",
			projectMoveDevices(db, project.conflictingAliases),
		);
	if (
		project.inventoryOnly &&
		!canInstallInventoryMapping(
			db,
			project.projectIdentity,
			source.scope_id,
			managedProjectScopeId(source.group_id, project.projectIdentity),
		)
	)
		return issue(project, "mapping_conflict");
	if (project.projectIdentity === unassignedProjectIdentity(source.scope_id)) return null;
	if (project.identityUnavailable)
		return issue(project, "identity_unavailable", projectMoveDevices(db, project.deviceIds ?? []));
	if (!project.supportedRemote)
		return issue(project, "remote_required", projectMoveDevices(db, project.deviceIds ?? []));
	return null;
}
