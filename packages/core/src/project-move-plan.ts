import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import type { Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import {
	activeProjectRecipientIds,
	deriveRecipientPolicyEffectiveDevicesFromDatabase,
} from "./recipient-policy-reconciliation.js";
import {
	canonicalRepositoryProjectIdentity,
	readRepositoryIdentitySnapshot,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
} from "./repository-mapping-aliases.js";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { normalizedCoordinatorId } from "./sync-http-client.js";
import { teamMemberRemovalRefusesScope } from "./team-member-removal-admission.js";
import {
	removedTeamMemberIdentityIds,
	teamCoordinatorLinkState,
} from "./team-member-removal-lookup.js";
import { readEffectiveTeamDeviceDecisions } from "./team-recovery-exclusions.js";
import { canonicalWorkspaceIdentity } from "./workspace-identity.js";

export interface ProjectMoveSource {
	scope_id: string;
	group_id: string;
	coordinator_id: string;
	membership_epoch: number;
	kind: string;
}

export interface ProjectMoveCandidate {
	projectIdentity: string;
	projectName: string;
	sources: ProjectMoveSource[];
	identityUnavailable?: boolean;
}

export interface ProjectMoveDevice {
	deviceId: string;
	name: string;
}

interface MoveRecipient {
	recipientKind: "identity" | "team";
	recipientId: string;
	name: string;
}

export interface ProjectMovePlan {
	recipients: MoveRecipient[];
	receivingDevices: ProjectMoveDevice[];
	newReceivers: ProjectMoveDevice[];
	excludedDevices: ProjectMoveDevice[];
	unlinkedDevices: ProjectMoveDevice[];
	needsAttention: boolean;
	teamInAnotherGroup: boolean;
}

interface ProjectMemoryEvidence {
	scope_id: string;
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	metadata_json: string | null;
	workspace_id: string | null;
}

export function olderProjectScopes(db: Database): ProjectMoveSource[] {
	return db
		.prepare(
			`SELECT scope_id, coordinator_id, group_id, membership_epoch, kind FROM replication_scopes
		 WHERE authority_type = 'coordinator' AND coordinator_id IS NOT NULL AND group_id IS NOT NULL
		 AND status = 'active' AND kind NOT IN ('managed_project', 'personal')
		 AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'
		 ORDER BY scope_id`,
		)
		.all() as ProjectMoveSource[];
}

function readMoveProgress(db: Database) {
	const pendingSources = new Map<string, string>();
	const finished = new Set<string>();
	for (const { boundaryScopeId, sourceScopeId, state } of listProjectBoundaryMigrationRecords(db)) {
		if (state !== "committed") continue;
		const hold = getProjectBoundaryMigrationHold(db, boundaryScopeId);
		if (hold?.held) pendingSources.set(boundaryScopeId, sourceScopeId);
		if (hold?.clearedReason === "migration_recipients_recorded") finished.add(boundaryScopeId);
	}
	return { pendingSources, finished };
}

/** Read the mappings and stored copies, including copies received from other devices. */
export function listProjectMoveCandidates(db: Database): ProjectMoveCandidate[] {
	return db.transaction(() => readProjectMoveCandidates(db)).deferred();
}

function readProjectMoveCandidates(db: Database): ProjectMoveCandidate[] {
	const scopes = new Map(olderProjectScopes(db).map((scope) => [scope.scope_id, scope]));
	if (!scopes.size) return [];
	const { pendingSources, finished } = readMoveProgress(db);
	const snapshot = readRepositoryIdentitySnapshot(db);
	const repositories = repositoryIdentitiesByWorkspace(db, {
		repositoryIdentitySnapshot: { ...snapshot, workspaces: [] },
	});
	const canonical = (value: string) => canonicalRepositoryProjectIdentity(repositories, value);
	const candidates = new Map<string, ProjectMoveCandidate>();
	const add = (
		identity: string,
		scopeId: string,
		name?: string | null,
		identityUnavailable = false,
	) => {
		const source = scopes.get(pendingSources.get(scopeId) ?? scopeId);
		if (!source || finished.has(managedProjectScopeId(source.group_id, identity))) return;
		const existing = candidates.get(identity) ?? {
			projectIdentity: identity,
			projectName: name || identity,
			sources: [],
			...(identityUnavailable ? { identityUnavailable } : {}),
		};
		if (name && existing.projectName === identity) existing.projectName = name;
		if (!existing.sources.includes(source)) existing.sources.push(source);
		candidates.set(identity, existing);
	};
	const mappings = db
		.prepare(
			`SELECT workspace_identity, scope_id FROM project_scope_mappings
		 WHERE workspace_identity IS NOT NULL AND workspace_identity <> '' ORDER BY id`,
		)
		.all() as Array<{ workspace_identity: string; scope_id: string }>;
	for (const mapping of mappings) add(canonical(mapping.workspace_identity), mapping.scope_id);
	for (const row of projectMoveMemoryEvidence(db, [...scopes.keys(), ...pendingSources.keys()])) {
		const scopeId = pendingSources.get(row.scope_id) ?? row.scope_id;
		const identity = projectMoveMemoryIdentity(row, repositories);
		if (identity.source === "unmapped" && !row.project?.trim()) {
			add(unassignedProjectIdentity(scopeId), scopeId, "Unassigned");
			continue;
		}
		add(
			canonical(identity.value),
			scopeId,
			identity.displayProject,
			identity.source === "unmapped",
		);
	}
	return [...candidates.values()].sort((a, b) =>
		a.projectIdentity.localeCompare(b.projectIdentity),
	);
}

function projectMoveMemoryEvidence(db: Database, scopeIds: string[]): ProjectMemoryEvidence[] {
	return db
		.prepare(
			`SELECT DISTINCT mi.scope_id, s.cwd, COALESCE(mi.project, s.project) AS project,
		        s.git_remote, s.metadata_json, mi.workspace_id
		 FROM memory_items mi LEFT JOIN sessions s ON mi.session_id = s.id
		 WHERE mi.scope_id IN (SELECT value FROM json_each(?))
		 AND mi.active = 1 AND mi.deleted_at IS NULL`,
		)
		.all(JSON.stringify(scopeIds)) as ProjectMemoryEvidence[];
}

function projectMoveMemoryIdentity(
	row: ProjectMemoryEvidence,
	repositories: ReadonlyMap<string, string>,
) {
	const cwd = row.cwd?.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX) ? null : row.cwd;
	return canonicalWorkspaceIdentity({
		cwd,
		project: row.project,
		gitRemote: row.git_remote,
		repositoryIdentity: repositoryIdentityForWorkspace(repositories, {
			cwd,
			gitRemote: row.git_remote,
			metadataJson: row.metadata_json,
		}),
		workspaceId: row.workspace_id === "shared:default" ? null : row.workspace_id,
	});
}

export function cachedProjectMoveMembers(db: Database, source: ProjectMoveSource): string[] {
	return db
		.prepare(
			`SELECT device_id FROM scope_memberships WHERE scope_id = ? AND status = 'active'
		 AND membership_epoch >= ? ORDER BY device_id`,
		)
		.pluck()
		.all(source.scope_id, source.membership_epoch) as string[];
}

export function projectMoveDevices(
	db: Database,
	ids: Iterable<string>,
	fallbackName?: (deviceId: string) => string | null | undefined,
): ProjectMoveDevice[] {
	const rows = db
		.prepare(
			`SELECT
			COALESCE(NULLIF(peer.name, ''), NULLIF(binding.display_name, '')) AS name,
			wanted.value AS deviceId
		 FROM json_each(?) AS wanted
		 LEFT JOIN sync_peers AS peer ON peer.peer_device_id = wanted.value
		 LEFT JOIN identity_devices AS binding ON binding.device_id = wanted.value
		 ORDER BY wanted.value`,
		)
		.all(JSON.stringify([...new Set(ids)])) as Array<{ deviceId: string; name: string | null }>;
	return rows.map(({ deviceId, name }) => ({
		deviceId,
		name: name || fallbackName?.(deviceId) || deviceId,
	}));
}

/** A withdrawal can explain a missing grant, but doesn't override another recipient edge. */
function withdrawnProjectMoveDevices(
	db: Database,
	scopeId: string,
	authorized: readonly string[],
	teamIds: string[],
	exclusionTeamIds = teamIds,
): Set<string> {
	const removed = new Set(teamIds.flatMap((id) => [...removedTeamMemberIdentityIds(db, id)]));
	const excluded = new Set(
		readEffectiveTeamDeviceDecisions(db)
			.filter(
				({ team_id, decision }) => decision === "excluded" && exclusionTeamIds.includes(team_id),
			)
			.map(({ device_id }) => device_id),
	);
	const binding = db.prepare(
		`SELECT person.actor_id, person.status FROM identity_devices AS binding
		 JOIN actors AS person ON person.actor_id = binding.identity_id
		 WHERE binding.device_id = ? AND binding.status = 'active'`,
	);
	return new Set(
		authorized.filter((deviceId) => {
			if (excluded.has(deviceId)) return true;
			const person = binding.get(deviceId) as { actor_id: string; status: string } | undefined;
			// The planned Team might not have a Project recipient row for scope admission to read yet.
			if (person && (person.status === "deactivated" || removed.has(person.actor_id))) return true;
			return teamMemberRemovalRefusesScope(db, { scopeId, deviceId });
		}),
	);
}

function linkedProjectMoveTeams(db: Database, source: ProjectMoveSource, projectIdentity: string) {
	const targeted = db
		.prepare(
			`SELECT DISTINCT team.team_id, team.display_name FROM policy_teams AS team
		 JOIN legacy_team_setup_drafts AS draft ON draft.completed_team_id = team.team_id
		 JOIN legacy_team_setup_draft_projects AS project ON project.attempt_id = draft.attempt_id
		 WHERE project.target_scope_id = ? AND draft.state = 'completed'`,
		)
		.all(source.scope_id) as Array<{ team_id: string; display_name: string }>;
	const coordinator = normalizedCoordinatorId(source.coordinator_id);
	const location = (teamId: string) => {
		const link = teamCoordinatorLinkState(db, teamId);
		if (link.state !== "linked" || coordinator === null) return "unknown";
		return link.groupId === source.group_id &&
			normalizedCoordinatorId(link.coordinatorId) === coordinator
			? "source"
			: "other";
	};
	const teamInAnotherGroup = [
		...targeted.map(({ team_id }) => team_id),
		...activeProjectRecipientIds(db, projectIdentity, "team"),
	].some((id) => location(id) === "other");
	const matchesGroup = (team: { team_id: string }) => location(team.team_id) === "source";
	if (targeted.length > 0)
		return {
			teams: targeted.filter(matchesGroup),
			conflict: !targeted.every(matchesGroup),
			teamInAnotherGroup,
		};
	if (source.kind !== "team" && source.kind !== "team_default")
		return { teams: [], conflict: false, teamInAnotherGroup };
	const teams = db
		.prepare("SELECT team_id, display_name FROM policy_teams ORDER BY team_id")
		.all() as typeof targeted;
	return { teams: teams.filter(matchesGroup), conflict: false, teamInAnotherGroup };
}

/** Derive the exact policy the reconciler will enforce, before writing any recipient. */
export function planProjectMove(
	db: Database,
	projectIdentity: string,
	source: ProjectMoveSource,
	authorizedDeviceIds: readonly string[],
	fallbackName?: (deviceId: string) => string | null | undefined,
): ProjectMovePlan {
	const { teams, conflict, teamInAnotherGroup } = linkedProjectMoveTeams(
		db,
		source,
		projectIdentity,
	);
	const recipients: MoveRecipient[] = teams.map((team) => ({
		recipientKind: "team",
		recipientId: team.team_id,
		name: team.display_name,
	}));
	const teamDevices = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, projectIdentity, {
		proposedRecipients: recipients,
	});
	const withdrawn = withdrawnProjectMoveDevices(
		db,
		source.scope_id,
		authorizedDeviceIds,
		teams.map(({ team_id }) => team_id),
	);
	const covered = new Set(teamDevices.devices.map(({ deviceId }) => deviceId));
	const existing = new Set(activeProjectRecipientIds(db, projectIdentity, "identity"));
	const { people, unlinked } = directProjectMoveRecipients(db, authorizedDeviceIds, {
		covered,
		withdrawn,
		existing,
	});
	recipients.push(...people);
	const desired = people.length
		? deriveRecipientPolicyEffectiveDevicesFromDatabase(db, projectIdentity, {
				proposedRecipients: recipients,
			})
		: teamDevices;
	const authorized = new Set(authorizedDeviceIds);
	const desiredIds = desired.devices.map((device) => device.deviceId);
	const planned = new Set(desiredIds);
	const excluded = new Set([...withdrawn].filter((id) => !planned.has(id)));
	const receivingDevices = projectMoveDevices(db, desiredIds, fallbackName);
	return {
		recipients,
		receivingDevices,
		newReceivers: receivingDevices.filter(({ deviceId }) => !authorized.has(deviceId)),
		excludedDevices: projectMoveDevices(db, excluded, fallbackName),
		unlinkedDevices: projectMoveDevices(db, unlinked, fallbackName),
		teamInAnotherGroup,
		needsAttention:
			conflict ||
			teams.length > 1 ||
			desired.status !== "eligible" ||
			unexplainedMoveAccess(db, source.scope_id, authorizedDeviceIds, excluded, [
				...desiredIds,
				...unlinked,
			]),
	};
}

function directProjectMoveRecipients(
	db: Database,
	deviceIds: readonly string[],
	{
		covered,
		withdrawn,
		existing,
	}: Record<"covered" | "withdrawn" | "existing", ReadonlySet<string>>,
) {
	const binding = db.prepare(
		`SELECT person.actor_id, person.display_name FROM identity_devices AS device
		 JOIN actors AS person ON person.actor_id = device.identity_id AND person.status = 'active'
		 WHERE device.device_id = ? AND device.status = 'active'`,
	);
	const people = new Map<string, MoveRecipient>();
	const unlinked: string[] = [];
	for (const deviceId of deviceIds) {
		const person = binding.get(deviceId) as { actor_id: string; display_name: string } | undefined;
		if (!person) {
			if (!withdrawn.has(deviceId) && !covered.has(deviceId)) unlinked.push(deviceId);
			continue;
		}
		if (!existing.has(person.actor_id) && (covered.has(deviceId) || withdrawn.has(deviceId)))
			continue;
		people.set(person.actor_id, {
			recipientKind: "identity",
			recipientId: person.actor_id,
			name: person.display_name,
		});
	}
	return { people: [...people.values()], unlinked };
}

function unexplainedMoveAccess(
	db: Database,
	scopeId: string,
	authorized: readonly string[],
	excluded: ReadonlySet<string>,
	accountedFor: string[],
): boolean {
	const known = new Set(accountedFor);
	return authorized.some(
		(deviceId) =>
			!excluded.has(deviceId) &&
			(!known.has(deviceId) || isScopeDeviceAdmissionRefused(db, { scopeId, deviceId })),
	);
}
