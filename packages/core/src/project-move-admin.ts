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
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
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
import { deriveRecipientPolicyEffectiveDevicesFromDatabase } from "./recipient-policy-reconciliation.js";
import { buildBaseUrl, normalizedCoordinatorId, requestJson } from "./sync-http-client.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";

export interface ProjectMoveIssue {
	projectIdentity: string;
	projectName: string;
	reason:
		| "multiple_sources"
		| "team_in_another_group"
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
	return { kind: "refused" };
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

function recordRecipients(
	db: Database,
	project: ProjectMoveCandidate,
	plan: ProjectMovePlan,
	boundaryScopeId: string,
	now: string,
): void {
	db.transaction(() => {
		const insert = db.prepare(
			`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id, status,
			 provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES (?, ?, ?, 'active', 'project_boundary_migration', ?, 'applied', ?, ?, ?)
			 ON CONFLICT(canonical_project_identity, recipient_kind, recipient_id) DO NOTHING`,
		);
		for (const { recipientKind, recipientId } of plan.recipients) {
			const key = createHash("sha256")
				.update(JSON.stringify([boundaryScopeId, recipientKind, recipientId]))
				.digest("hex");
			insert.run(
				project.projectIdentity,
				recipientKind,
				recipientId,
				key,
				`project-move:${key}`,
				now,
				now,
			);
		}
		const actual = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, project.projectIdentity);
		const expected = new Set(plan.receivingDevices.map(({ deviceId }) => deviceId));
		if (
			actual.status !== "eligible" ||
			actual.devices.length !== expected.size ||
			actual.devices.some(({ deviceId }) => !expected.has(deviceId))
		) {
			throw new Error("project_move_recipient_intent_conflict");
		}
		// Device adoption installs the migration record before exposing the mapping.
		// Only this transaction releases the reconciler to use the saved recipients.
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

async function requestProjectMove(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	access: SourceAccess,
	deviceId: string,
	effects: ProjectMoveAdminEffects,
): Promise<
	| { problem: ProjectMoveIssue }
	| { result: MoveResult; boundaryScopeId: string; excluded: Set<string> }
> {
	const boundaryScopeId = managedProjectScopeId(source.group_id, project.projectIdentity);
	const fallbackName = (id: string) => access.enrollments.get(id)?.name;
	for (let attempt = 1; attempt <= 3; attempt++) {
		const { plan, teamRemovalSeq } = db
			.transaction(() => ({
				plan: planProjectMove(db, project.projectIdentity, source, access.authorized, fallbackName),
				teamRemovalSeq: highestAppliedTeamRemoval(db, source),
			}))
			.deferred();
		const problem = planIssue(project, plan);
		if (problem) return { problem };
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
			break;
		const result = await effects.move({
			groupId: source.group_id,
			sourceScopeId: source.scope_id,
			boundaryScopeId,
			deviceId,
			excludedDeviceIds: [...excluded],
			teamRemovalSeq,
		});
		if (result.kind !== "team_removals_changed") return { result, boundaryScopeId, excluded };
		if (attempt === 3) break;
		await refreshTeamRemovals(db, source, effects);
	}
	return { problem: issue(project, "access_needs_attention") };
}

async function moveCandidate(
	db: Database,
	project: ProjectMoveCandidate,
	source: ProjectMoveSource,
	access: SourceAccess,
	deviceId: string,
	effects: ProjectMoveAdminEffects,
): Promise<ProjectMoveIssue | null> {
	const request = await requestProjectMove(db, project, source, access, deviceId, effects);
	if ("problem" in request) return request.problem;
	const { result, boundaryScopeId, excluded } = request;
	const fallbackName = (id: string) => access.enrollments.get(id)?.name;
	if (result.kind === "unavailable") return null;
	if (result.kind !== "moved") {
		if ("deviceIds" in result) {
			recordProjectMoveWait(db, source.scope_id, result.kind, result.deviceIds);
			return null;
		}
		return issue(project, "access_needs_attention");
	}

	recordProjectBoundaryMigration(db, {
		boundaryScopeId,
		sourceScopeId: source.scope_id,
		state: "committed",
		generation: 1,
		now: result.createdAt,
	});
	const boundary = await effects.readAccess({
		...source,
		scope_id: boundaryScopeId,
		kind: "managed_project",
		membership_epoch: 1,
	});
	await refreshTeamRemovals(db, source, effects);
	const copied = result.deviceIds.filter((id) => boundary.enrollments.get(id)?.enabled !== false);
	const committedPlan = planProjectMove(db, project.projectIdentity, source, copied, fallbackName);
	const committedProblem = planIssue(project, committedPlan);
	if (committedProblem) return committedProblem;
	for (const id of result.excludedDeviceIds) excluded.add(id);
	if (
		result.excludedDeviceIds.some((id) => boundary.authorized.includes(id)) ||
		committedPlan.receivingDevices.some(({ deviceId }) => excluded.has(deviceId))
	)
		return issue(project, "access_needs_attention");
	if (!boundaryMatchesPlan(db, boundary, copied, committedPlan))
		return issue(project, "access_needs_attention");
	recordRecipients(db, project, committedPlan, boundaryScopeId, result.createdAt);
	return null;
}

function boundaryMatchesPlan(
	db: Database,
	boundary: SourceAccess,
	copied: string[],
	plan: ProjectMovePlan,
): boolean {
	// Only the ordinary reconciler removes copied devices that have since lost access.
	const withdrawn = new Set(plan.excludedDevices.map(({ deviceId }) => deviceId));
	const continuing = copied.filter((id) => !withdrawn.has(id));
	const current = new Set(boundary.authorized);
	const desired = new Set(plan.receivingDevices.map(({ deviceId }) => deviceId));
	return (
		boundary.authorized.every((id) => desired.has(id) || withdrawn.has(id)) &&
		continuing.every((id) => current.has(id) && desired.has(id)) &&
		sourceBindingsMatch(db, continuing, boundary)
	);
}

export async function runProjectMoves(
	db: Database,
	config: CoordinatorSyncConfig,
	deviceId: string,
	effects = projectMoveAdminEffects(config),
): Promise<void> {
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
			results.push(issue(project, "access_needs_attention"));
			continue;
		}
		const matchesConfig =
			canMove &&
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
