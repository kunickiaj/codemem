import { createHash } from "node:crypto";
import {
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
} from "./coordinator-actions.js";
import {
	type CommitProjectMoveInput,
	MAX_PROJECT_MOVE_EXCLUSIONS,
	PROJECT_MOVE_COMMIT_PATH,
	type ProjectMove,
} from "./coordinator-project-moves.js";
import { type CoordinatorSyncConfig, isCoordinatorAdminDevice } from "./coordinator-sync-config.js";
import { coordinatorListTeamMemberRemovalsAction } from "./coordinator-team-member-removal-client.js";
import type { CoordinatorTeamMemberRemoval } from "./coordinator-team-member-removals.js";
import type { Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { clearProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { recordedRepositories, remapProject } from "./project-move-device.js";
import {
	cachedProjectMoveMembers,
	listProjectMoveCandidates,
	type ProjectMoveCandidate,
	type ProjectMoveDevice,
	type ProjectMovePlan,
	type ProjectMoveSource,
	planProjectMove,
} from "./project-move-plan.js";
import {
	clearCompletedProjectMoveWaits,
	listProjectMoveWaitIssues,
	recordProjectMoveWait,
} from "./project-move-waits.js";
import { columnExists } from "./schema-lookups.js";
import { buildBaseUrl, normalizedCoordinatorId, requestJson } from "./sync-http-client.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";

export interface ProjectMoveIssue {
	projectIdentity: string;
	projectName: string;
	reason:
		| "multiple_sources"
		| "team_in_another_group"
		| "git_remote_missing"
		| "unlinked_devices"
		| "devices_not_updated"
		| "device_keys_missing"
		| "access_needs_attention";
	devices: ProjectMoveDevice[];
}

const lastIssues = new WeakMap<Database, ProjectMoveIssue[]>();

function issue(
	{ projectIdentity, projectName }: ProjectMoveCandidate,
	reason: ProjectMoveIssue["reason"],
	devices: ProjectMoveDevice[] = [],
): ProjectMoveIssue {
	return { projectIdentity, projectName, reason, devices };
}

export function listProjectMoveIssues(db: Database): ProjectMoveIssue[] {
	return [...(lastIssues.get(db) ?? []), ...listProjectMoveWaitIssues(db)];
}

interface SourceAccess {
	authorized: string[];
	enrollments: ReadonlyMap<
		string,
		{ enabled: boolean; identityId: string | null; name?: string | null }
	>;
}

type MoveResult =
	| { kind: "moved"; deviceIds: string[]; excludedDeviceIds: string[]; createdAt: string }
	| { kind: "devices_not_updated" | "device_keys_missing"; deviceIds: string[] }
	| { kind: "team_removals_changed" }
	| { kind: "unavailable" }
	| { kind: "refused" };

type MoveIntent = {
	request: CommitProjectMoveInput;
	coordinatorId: string;
	projectIdentity: string;
	recipients: ProjectMovePlan["recipients"];
};

export interface ProjectMoveAdminEffects {
	readAccess(source: ProjectMoveSource): Promise<SourceAccess>;
	readTeamRemovals(source: ProjectMoveSource): Promise<CoordinatorTeamMemberRemoval[]>;
	move(input: CommitProjectMoveInput): Promise<MoveResult>;
}

function projectMoveRequestBody({
	sourceScopeId,
	boundaryScopeId,
	deviceId,
	excludedDeviceIds,
	teamRemovalSeq,
}: CommitProjectMoveInput) {
	return {
		source_scope_id: sourceScopeId,
		boundary_scope_id: boundaryScopeId,
		device_id: deviceId,
		excluded_device_ids: excludedDeviceIds,
		team_removal_seq: teamRemovalSeq,
	};
}

function asDeviceIds(value: unknown): string[] | null {
	if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && id.length > 0))
		return null;
	return [...new Set(value)];
}

function readMoveResult(
	status: number,
	body: Record<string, unknown> | null,
	expected: CommitProjectMoveInput,
): MoveResult {
	if (status === 404 || (status === 503 && body?.error === "project_moves_unavailable"))
		return { kind: "unavailable" };
	if (status === 409 && body?.error === "project_move_refused") return readMoveRefusal(body);
	const move = body?.move as Partial<ProjectMove> | undefined;
	if (
		status === 200 &&
		move?.version === 1 &&
		move.group_id === expected.groupId &&
		move.source_scope_id === expected.sourceScopeId &&
		move.boundary_scope_id === expected.boundaryScopeId &&
		(body?.repeated === true || move.committed_by_device_id === expected.deviceId) &&
		typeof move.created_at === "string" &&
		Array.isArray(move.granted_devices)
	) {
		const deviceIds = asDeviceIds(move.granted_devices.map((device) => device?.device_id));
		const excludedDeviceIds = asDeviceIds(move.excluded_devices);
		if (deviceIds?.length && excludedDeviceIds)
			return { kind: "moved", deviceIds, excludedDeviceIds, createdAt: move.created_at };
	}
	return { kind: "unavailable" };
}

function readMoveRefusal(body: Record<string, unknown>): MoveResult {
	const reason = body.reason;
	if (reason === "team_removals_changed") return { kind: reason };
	if (reason === "devices_not_updated" || reason === "device_keys_missing") {
		const deviceIds = asDeviceIds(body.device_ids);
		if (deviceIds?.length) return { kind: reason, deviceIds };
	}
	return { kind: "refused" };
}

export function projectMoveAdminEffects(config: CoordinatorSyncConfig): ProjectMoveAdminEffects {
	const remoteUrl = buildBaseUrl(config.syncCoordinatorUrl);
	const adminSecret = config.syncCoordinatorAdminSecret;
	const readAccess = createSourceAccessReader(config, remoteUrl);
	return {
		readAccess,
		readTeamRemovals: (source) =>
			coordinatorListTeamMemberRemovalsAction({
				groupId: source.group_id,
				remoteUrl,
				adminSecret,
				timeoutS: config.syncCoordinatorTimeoutS,
			}),
		async move(input) {
			const path = PROJECT_MOVE_COMMIT_PATH.replace(":group_id", encodeURIComponent(input.groupId));
			const [status, response] = await requestJson("POST", `${remoteUrl}${path}`, {
				headers: { "X-Codemem-Coordinator-Admin": adminSecret },
				body: projectMoveRequestBody(input),
				timeoutS: config.syncCoordinatorTimeoutS,
				maxResponseBytes: 256 * 1024,
			});
			return readMoveResult(status, response, input);
		},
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

function recordRecipients(db: Database, intent: MoveIntent, now: string): void {
	const {
		projectIdentity,
		recipients,
		request: { boundaryScopeId, sourceScopeId, groupId },
	} = intent;
	db.transaction(() => {
		const confirmed = db
			.prepare(`UPDATE project_boundary_migrations
			SET state = 'committed', admin_intent_json = NULL, updated_at = ?
			WHERE boundary_scope_id = ? AND source_scope_id = ? AND admin_intent_json = ?
			AND generation = 1 AND state IN ('requested', 'committed')`)
			.run(now, boundaryScopeId, sourceScopeId, JSON.stringify(intent));
		if (!confirmed.changes) return;
		const insert = db.prepare(
			`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id, status,
			 provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES (?, ?, ?, 'active', 'project_boundary_migration', ?, 'applied', ?, ?, ?)
			 ON CONFLICT(canonical_project_identity, recipient_kind, recipient_id) DO NOTHING`,
		);
		for (const { recipientKind, recipientId } of recipients) {
			const key = createHash("sha256")
				.update(JSON.stringify([boundaryScopeId, recipientKind, recipientId]))
				.digest("hex");
			insert.run(projectIdentity, recipientKind, recipientId, key, `project-move:${key}`, now, now);
		}
		remapProject(
			db,
			{ source_scope_id: sourceScopeId, boundary_scope_id: boundaryScopeId },
			groupId,
			recordedRepositories(db),
			projectIdentity,
		);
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
	}).immediate();
}

async function sendMoveIntent(db: Database, intent: MoveIntent, effects: ProjectMoveAdminEffects) {
	const result = await effects.move(intent.request);
	if (result.kind === "moved") recordRecipients(db, intent, result.createdAt);
	else if (result.kind !== "unavailable") {
		const key = [intent.request.boundaryScopeId, JSON.stringify(intent)];
		db.prepare(`DELETE FROM project_boundary_migrations WHERE boundary_scope_id = ?
			AND admin_intent_json = ? AND state = 'requested'`).run(...key);
		db.prepare(`UPDATE project_boundary_migrations SET admin_intent_json = NULL
			WHERE boundary_scope_id = ? AND admin_intent_json = ?`).run(...key);
	}
	return result;
}

function planIssue(project: ProjectMoveCandidate, plan: ProjectMovePlan): ProjectMoveIssue | null {
	if (plan.teamInAnotherGroup) return issue(project, "team_in_another_group");
	if (plan.unlinkedDevices.length) return issue(project, "unlinked_devices", plan.unlinkedDevices);
	if (plan.needsAttention) return issue(project, "access_needs_attention");
	return null;
}

function sourceBindingsMatch(
	db: Database,
	deviceIds: readonly string[],
	access: SourceAccess,
): boolean {
	const lookup = db
		.prepare("SELECT identity_id FROM identity_devices WHERE device_id = ? AND status = 'active'")
		.pluck();
	return deviceIds.every((id) => {
		const enrollment = access.enrollments.get(id);
		return (
			enrollment && (enrollment.identityId === null || enrollment.identityId === lookup.get(id))
		);
	});
}

function highestAppliedTeamRemoval(db: Database, source: ProjectMoveSource): number {
	const coordinator = normalizedCoordinatorId(source.coordinator_id);
	const rows = db
		.prepare(
			`SELECT coordinator_id, MAX(removal_seq) AS seq FROM policy_team_member_removals
		 WHERE group_id = ? GROUP BY coordinator_id`,
		)
		.all(source.group_id) as Array<{ coordinator_id: string; seq: number }>;
	return rows.reduce(
		(seq, row) =>
			normalizedCoordinatorId(row.coordinator_id) === coordinator ? Math.max(seq, row.seq) : seq,
		0,
	);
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

async function moveCandidate(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	access: SourceAccess,
	deviceId: string,
	effects: ProjectMoveAdminEffects,
): Promise<ProjectMoveIssue | null> {
	const boundaryScopeId = managedProjectScopeId(source.group_id, project.projectIdentity);
	const fallbackName = (id: string) => access.enrollments.get(id)?.name;
	const { plan, teamRemovalSeq } = db
		.transaction(() => ({
			plan: planProjectMove(db, project.projectIdentity, source, access.authorized, fallbackName),
			teamRemovalSeq: highestAppliedTeamRemoval(db, source),
		}))
		.deferred();
	const problem = planIssue(project, plan);
	if (problem) return problem;
	const excluded = new Set(plan.excludedDevices.map(({ deviceId }) => deviceId));
	if (
		excluded.size > MAX_PROJECT_MOVE_EXCLUSIONS ||
		excluded.has(deviceId) ||
		!sourceBindingsMatch(
			db,
			access.authorized.filter((id) => !excluded.has(id)),
			access,
		)
	)
		return issue(project, "access_needs_attention");
	const intent: MoveIntent = {
		coordinatorId: source.coordinator_id,
		projectIdentity: project.projectIdentity,
		recipients: plan.recipients,
		request: {
			groupId: source.group_id,
			sourceScopeId: source.scope_id,
			boundaryScopeId,
			deviceId,
			excludedDeviceIds: [...excluded],
			teamRemovalSeq,
		},
	};
	const staged = db
		.prepare(`INSERT INTO project_boundary_migrations
			(boundary_scope_id,source_scope_id,state,generation,admin_intent_json,created_at,updated_at)
			VALUES (?,?,'requested',1,?,datetime('now'),datetime('now'))
			ON CONFLICT(boundary_scope_id) DO UPDATE SET admin_intent_json = excluded.admin_intent_json
			WHERE project_boundary_migrations.state = 'committed' AND project_boundary_migrations.generation = 1
			AND project_boundary_migrations.source_scope_id = excluded.source_scope_id
			AND project_boundary_migrations.hold_cleared_generation IS NULL
			AND project_boundary_migrations.admin_intent_json IS NULL`)
		.run(boundaryScopeId, source.scope_id, JSON.stringify(intent));
	if (!staged.changes) return null;
	const result = await sendMoveIntent(db, intent, effects);
	if (result.kind === "unavailable" || result.kind === "moved") return null;
	if ("deviceIds" in result) {
		recordProjectMoveWait(db, source.scope_id, result.kind, result.deviceIds);
		return null;
	}
	if (result.kind === "team_removals_changed") await refreshTeamRemovals(db, source, effects);
	return issue(project, "access_needs_attention");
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
		.prepare(`SELECT boundary_scope_id, state, updated_at, admin_intent_json FROM project_boundary_migrations
		WHERE admin_intent_json IS NOT NULL AND state IN ('requested', 'committed')`)
		.all() as Array<{
		boundary_scope_id: string;
		state: string;
		updated_at: string;
		admin_intent_json: string;
	}>;
	for (const row of rows) {
		attempted.add(row.boundary_scope_id);
		try {
			const intent = JSON.parse(row.admin_intent_json) as MoveIntent;
			if (
				intent.request.boundaryScopeId !== row.boundary_scope_id ||
				normalizedCoordinatorId(intent.coordinatorId) !==
					normalizedCoordinatorId(config.syncCoordinatorUrl) ||
				!config.syncCoordinatorGroups.includes(intent.request.groupId)
			)
				continue;
			if (row.state === "committed") recordRecipients(db, intent, row.updated_at);
			else await sendMoveIntent(db, intent, effects);
		} catch {
			// The coordinator can have committed before the response or local transaction failed.
		}
	}
	return attempted;
}

export async function runProjectMoves(
	db: Database,
	config: CoordinatorSyncConfig,
	deviceId: string,
	effects = projectMoveAdminEffects(config),
): Promise<void> {
	const attempted = await retryMoveIntents(db, config, effects);
	if (config.syncBoundaryMigrationEnabled !== true) {
		lastIssues.delete(db);
		return;
	}
	const results: ProjectMoveIssue[] = [];
	const coordinator = normalizedCoordinatorId(config.syncCoordinatorUrl);
	const canMove = isCoordinatorAdminDevice(config) && coordinator !== null;
	const forSource = createSourceMover(db, deviceId, effects);
	for (const project of listProjectMoveCandidates(db)) {
		const source = project.sources[0];
		if (!source) continue;
		if (project.sources.length > 1) {
			results.push(issue(project, "multiple_sources"));
			continue;
		}
		if (project.identityUnavailable) {
			results.push(issue(project, "git_remote_missing"));
			continue;
		}
		const matchesConfig =
			canMove &&
			!attempted.has(managedProjectScopeId(source.group_id, project.projectIdentity)) &&
			normalizedCoordinatorId(source.coordinator_id) === coordinator &&
			config.syncCoordinatorGroups.includes(source.group_id);
		const problem = matchesConfig
			? await forSource(project, source)
			: planIssue(
					project,
					planProjectMove(
						db,
						project.projectIdentity,
						source,
						cachedProjectMoveMembers(db, source),
					),
				);
		if (problem) results.push(problem);
	}
	lastIssues.set(db, results);
	if (canMove) clearCompletedProjectMoveWaits(db);
}

function createSourceMover(db: Database, deviceId: string, effects: ProjectMoveAdminEffects) {
	const accessBySource = new Map<string, SourceAccess>();
	return async (
		project: ProjectMoveCandidate,
		source: ProjectMoveSource,
	): Promise<ProjectMoveIssue | null> => {
		try {
			let access = accessBySource.get(source.scope_id);
			if (!access) {
				access = await effects.readAccess(source);
				accessBySource.set(source.scope_id, access);
			}
			if (!access.authorized.length) return null;
			// The existing reconciler needs the local managed mapping, and only a
			// member can read the copied boundary from the coordinator.
			if (!access.authorized.includes(deviceId)) return issue(project, "access_needs_attention");
			return await moveCandidate(db, project, source, access, deviceId, effects);
		} catch {
			return issue(project, "access_needs_attention");
		}
	};
}
