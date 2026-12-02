import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import type { Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import { projectMoveTeamExclusions, projectMoveTeamLinks } from "./project-move-team-links.js";
import {
	activeProjectRecipientIds,
	deriveRecipientPolicyEffectiveDevicesFromDatabase,
} from "./recipient-policy-reconciliation.js";
import {
	canonicalRepositoryProjectIdentity,
	type RepositoryIdentitySnapshot,
	readRepositoryIdentitySnapshot,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
} from "./repository-mapping-aliases.js";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import { resolveProjectScope, type ScopeMapping } from "./scope-resolution.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { readTeamDeviceEligibility } from "./team-device-eligibility-read.js";
import { teamMemberRemovalRefusesScope } from "./team-member-removal-admission.js";
import { removedTeamMemberIdentityIds } from "./team-member-removal-lookup.js";
import { canonicalWorkspaceIdentity } from "./workspace-identity.js";

export interface ProjectMoveSource {
	scope_id: string;
	group_id: string;
	coordinator_id: string;
	membership_epoch: number;
	kind: string;
	label: string;
}

export interface ProjectMoveCandidate {
	projectIdentity: string;
	projectName: string;
	sources: ProjectMoveSource[];
	identityUnavailable?: boolean;
	mappedSources?: string[];
	deviceIds?: string[];
	supportedRemote?: boolean;
	inventoryOnly?: boolean;
	conflictingAliases?: string[];
	alreadyMoved?: boolean;
}

export interface ProjectMoveDevice {
	deviceId: string;
	name: string;
}

export interface ProjectMoveUnmatchedReceived {
	sourceScopeId: string;
	label: string;
	memoryCount: number;
	devices?: ProjectMoveDevice[];
}

export function olderSharingSetupLabel(id: string, label: unknown): string {
	const name = typeof label === "string" ? label.trim() : "";
	return name && name !== id ? name : "Older sharing setup";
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
	skippedAssumedTeam?: string;
	formerTeamMembers?: string[];
}

interface ProjectMemoryEvidence {
	scope_id: string;
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	metadata_json: string | null;
	workspace_id: string | null;
	received: number;
	memory_count: number;
	origin_device_id: string | null;
}

export function olderProjectScopes(db: Database): ProjectMoveSource[] {
	return db
		.prepare(
			`SELECT scope_id, coordinator_id, group_id, membership_epoch, kind, label FROM replication_scopes
		 WHERE authority_type = 'coordinator' AND coordinator_id IS NOT NULL AND group_id IS NOT NULL
		 AND status = 'active' AND kind NOT IN ('managed_project', 'personal')
		 AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'
		 ORDER BY scope_id`,
		)
		.all() as ProjectMoveSource[];
}

function readMoveProgress(db: Database) {
	const pendingSources = new Map<string, string>();
	const finished = new Map<string, string>();
	for (const { boundaryScopeId, sourceScopeId, state } of listProjectBoundaryMigrationRecords(db)) {
		if (state !== "committed") continue;
		const hold = getProjectBoundaryMigrationHold(db, boundaryScopeId);
		if (hold?.held) pendingSources.set(boundaryScopeId, sourceScopeId);
		if (hold?.clearedReason === "migration_recipients_recorded")
			finished.set(boundaryScopeId, sourceScopeId);
	}
	return { pendingSources, finished };
}

/** Read the mappings and stored copies, including copies received from other devices. */
export function listProjectMoveCandidates(db: Database, options?: { includeMoved?: boolean }) {
	return listProjectMoveInventory(db, options).projects;
}

export function listProjectMoveInventory(
	db: Database,
	{
		includeMoved = false,
		repositoryIdentitySnapshot,
	}: { includeMoved?: boolean; repositoryIdentitySnapshot?: RepositoryIdentitySnapshot } = {},
) {
	return db
		.transaction(() => readProjectMoveInventory(db, includeMoved, repositoryIdentitySnapshot))
		.deferred();
}

function readProjectMoveInventory(
	db: Database,
	includeMoved: boolean,
	repositoryIdentitySnapshot?: RepositoryIdentitySnapshot,
) {
	const scopes = new Map(olderProjectScopes(db).map((scope) => [scope.scope_id, scope]));
	const unmatched = new Map<string, ProjectMoveUnmatchedReceived & { authorIds: Set<string> }>();
	if (!scopes.size) return { projects: [], unmatchedReceived: [] };
	const { pendingSources, finished } = readMoveProgress(db);
	const snapshot = repositoryIdentitySnapshot ?? readRepositoryIdentitySnapshot(db);
	const repositories = repositoryIdentitiesByWorkspace(db, {
		repositoryIdentitySnapshot: { ...snapshot, workspaces: [] },
	});
	const candidates = new Map<string, ProjectMoveCandidate>();
	const mappings = db
		.prepare("SELECT * FROM project_scope_mappings ORDER BY id")
		.all() as ScopeMapping[];
	const add = (evidence: MoveEvidence) => {
		const { identity, scopeId } = evidence;
		if (identity.startsWith("unmapped:") && !evidence.identityUnavailable) return;
		const source = scopes.get(pendingSources.get(scopeId) ?? finished.get(scopeId) ?? scopeId);
		if (!source) return;
		const alreadyMoved = finished.has(managedProjectScopeId(source.group_id, identity));
		if (alreadyMoved && !includeMoved) return;
		addProjectCandidate(candidates, source, evidence, alreadyMoved);
	};
	addMappedProjectCandidates(repositories, mappings, add);
	for (const row of projectMoveMemoryEvidence(db, [...scopes.keys(), ...pendingSources.keys()])) {
		const scopeId = pendingSources.get(row.scope_id) ?? row.scope_id;
		const evidence = readMemoryMoveEvidence(row, scopeId, repositories, mappings);
		if (evidence) add(evidence);
		else countUnmatchedReceived(unmatched, scopes.get(row.scope_id), row);
	}
	return {
		projects: [...candidates.values()].sort((a, b) =>
			a.projectIdentity.localeCompare(b.projectIdentity),
		),
		unmatchedReceived: [...unmatched.values()].map(({ authorIds, ...entry }) => ({
			...entry,
			...(authorIds.size ? { devices: projectMoveDevices(db, authorIds) } : {}),
		})),
	};
}

interface MoveEvidence {
	identity: string;
	scopeId: string;
	name?: string | null;
	identityUnavailable?: boolean;
	deviceId?: string | null;
	mapped?: boolean;
}

function addMappedProjectCandidates(
	repositories: ReadonlyMap<string, string>,
	mappings: ScopeMapping[],
	add: (evidence: MoveEvidence) => void,
) {
	for (const { workspace_identity: workspace, scope_id: scopeId } of mappings) {
		if (!workspace) continue;
		const identity = canonicalRepositoryProjectIdentity(repositories, workspace);
		const current = resolveProjectScope({ repositoryIdentity: identity, cwd: workspace, mappings });
		add({ identity, scopeId, mapped: current.scopeId === scopeId });
	}
}

function readMemoryMoveEvidence(
	row: ProjectMemoryEvidence,
	scopeId: string,
	repositories: ReadonlyMap<string, string>,
	mappings: ScopeMapping[],
): MoveEvidence | null {
	const identity = projectMoveMemoryIdentity(row, repositories);
	const identityUnavailable = identity.source === "unmapped";
	if (identityUnavailable && !row.project?.trim())
		return { identity: unassignedProjectIdentity(scopeId), scopeId, name: "Unassigned" };
	if (row.received && (identityUnavailable || identity.value.startsWith("unmapped:"))) return null;
	const project = canonicalRepositoryProjectIdentity(repositories, identity.value);
	const current = resolveProjectScope({
		cwd: row.cwd?.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX) ? null : row.cwd,
		repositoryIdentity: identityUnavailable ? null : project,
		project: row.project,
		workspaceId: row.workspace_id === "shared:default" ? null : row.workspace_id,
		mappings,
	});
	return {
		identity: project,
		scopeId,
		name: identity.displayProject,
		identityUnavailable,
		deviceId: row.origin_device_id,
		mapped: current.scopeId === scopeId,
	};
}

function addProjectCandidate(
	candidates: Map<string, ProjectMoveCandidate>,
	source: ProjectMoveSource,
	{ identity, name, identityUnavailable, deviceId, mapped, scopeId }: MoveEvidence,
	alreadyMoved: boolean,
) {
	const existing = candidates.get(identity) ?? {
		projectIdentity: identity,
		projectName: name || identity,
		sources: [],
		alreadyMoved,
		...(identityUnavailable ? { identityUnavailable } : {}),
	};
	if (name && existing.projectName === identity) existing.projectName = name;
	if (!existing.sources.includes(source)) existing.sources.push(source);
	if (mapped && !alreadyMoved)
		existing.mappedSources = [...new Set([...(existing.mappedSources ?? []), scopeId])];
	if (deviceId && deviceId !== "local")
		existing.deviceIds = [...new Set([...(existing.deviceIds ?? []), deviceId])];
	candidates.set(identity, existing);
}

function countUnmatchedReceived(
	counts: Map<string, ProjectMoveUnmatchedReceived & { authorIds: Set<string> }>,
	source: ProjectMoveSource | undefined,
	row: ProjectMemoryEvidence,
): void {
	if (!source) return;
	const previous = counts.get(source.scope_id);
	const authorIds = previous?.authorIds ?? new Set<string>();
	if (row.origin_device_id && row.origin_device_id !== "local") authorIds.add(row.origin_device_id);
	counts.set(source.scope_id, {
		sourceScopeId: source.scope_id,
		label: olderSharingSetupLabel(source.scope_id, source.label),
		memoryCount: (previous?.memoryCount ?? 0) + row.memory_count,
		authorIds,
	});
}

function projectMoveMemoryEvidence(db: Database, scopeIds: string[]): ProjectMemoryEvidence[] {
	return db
		.prepare(
			`SELECT mi.scope_id, s.cwd, COALESCE(mi.project, s.project) AS project,
		        s.git_remote, s.metadata_json, mi.workspace_id, mi.origin_device_id, COUNT(*) AS memory_count,
		        (s.user = 'sync' OR s.tool_version = 'sync_replication' OR substr(s.cwd, 1, ?) = ?
		         OR COALESCE(mi.origin_device_id, '') NOT IN ('', 'local', COALESCE((SELECT device_id FROM sync_device LIMIT 1), ''))) AS received
		 FROM memory_items mi LEFT JOIN sessions s ON mi.session_id = s.id
		 WHERE mi.scope_id IN (SELECT value FROM json_each(?))
		 AND mi.active = 1 AND mi.deleted_at IS NULL
		 GROUP BY mi.scope_id, s.cwd, COALESCE(mi.project, s.project), s.git_remote, s.metadata_json, mi.workspace_id, mi.origin_device_id, received
		 ORDER BY mi.scope_id`,
		)
		.all(
			SYNC_BOOTSTRAP_CWD_PREFIX.length,
			SYNC_BOOTSTRAP_CWD_PREFIX,
			JSON.stringify(scopeIds),
		) as ProjectMemoryEvidence[];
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
	removed: ReadonlySet<string>,
	excluded: ReadonlySet<string>,
): Set<string> {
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

function teamMembersAlreadyReceive(db: Database, teamId: string, authorized: readonly string[]) {
	const roster = readTeamDeviceEligibility(db, teamId);
	if (roster?.status !== "eligible") return false;
	const current = roster.eligibleDeviceIds.filter((id) => authorized.includes(id));
	const people = new Set(
		db
			.prepare(`SELECT identity_id FROM identity_devices
		WHERE status = 'active' AND device_id IN (SELECT value FROM json_each(?))`)
			.pluck()
			.all(JSON.stringify(current)),
	);
	return roster.activeMemberIdentityIds.every((id) => people.has(id));
}

function formerAssumedTeamMembers(
	db: Database,
	authorized: readonly string[],
	removed: ReadonlySet<string>,
	existing: ReadonlySet<string>,
) {
	if (!removed.size) return [];
	const people = db
		.prepare(`SELECT DISTINCT person.actor_id, person.display_name FROM identity_devices AS device
		JOIN actors AS person ON person.actor_id = device.identity_id AND person.status = 'active'
		WHERE device.status = 'active' AND device.device_id IN (SELECT value FROM json_each(?))
		ORDER BY person.display_name, person.actor_id`)
		.all(JSON.stringify(authorized)) as Array<{
		actor_id: string;
		display_name: string;
	}>;
	return people
		.filter(({ actor_id }) => removed.has(actor_id) && !existing.has(actor_id))
		.map(({ display_name }) => display_name);
}

/** Derive the exact policy the reconciler will enforce, before writing any recipient. */
export function planProjectMove(
	db: Database,
	projectIdentity: string,
	source: ProjectMoveSource,
	authorizedDeviceIds: readonly string[],
	fallbackName?: (deviceId: string) => string | null | undefined,
): ProjectMovePlan {
	return analyzeProjectMove(db, projectIdentity, source, authorizedDeviceIds, fallbackName).plan;
}

export function planCommittedProjectMove(
	db: Database,
	projectIdentity: string,
	source: ProjectMoveSource,
	authorized: string[],
) {
	const { plan, withdrawn, existing, fallbackTeamIds } = analyzeProjectMove(
		db,
		projectIdentity,
		source,
		authorized,
	);
	const bound = db
		.prepare(`SELECT binding.device_id FROM identity_devices AS binding
		JOIN actors AS person ON person.actor_id = binding.identity_id
		WHERE binding.status = 'active' AND person.status = 'active'
		AND binding.device_id IN (SELECT value FROM json_each(?))`)
		.pluck()
		.all(JSON.stringify(authorized)) as string[];
	const requiredDeviceIds = bound.filter((id) => !withdrawn.has(id));
	if (!plan.needsAttention && !plan.teamInAnotherGroup && !plan.unlinkedDevices.length)
		return { plan, recipients: plan.recipients, teamsToRetire: [], requiredDeviceIds };
	// A committed move cannot wait for a better Team match. Keep only the people still receiving it.
	const { people } = directProjectMoveRecipients(db, authorized, {
		withdrawn,
		existing,
		covered: new Set(),
	});
	return { plan, recipients: people, teamsToRetire: fallbackTeamIds, requiredDeviceIds };
}

function projectMoveInputs(
	db: Database,
	projectIdentity: string,
	source: ProjectMoveSource,
	authorizedDeviceIds: readonly string[],
) {
	const projectTeamIds = activeProjectRecipientIds(db, projectIdentity, "team");
	const link = projectMoveTeamLinks(db, source, projectTeamIds);
	const assumed = !link.explicit && link.teams.length === 1 ? link.teams[0] : undefined;
	const skipped = assumed && !teamMembersAlreadyReceive(db, assumed.team_id, authorizedDeviceIds);
	const teams = skipped ? [] : link.teams;
	const removed = new Set(link.targets.flatMap((id) => [...removedTeamMemberIdentityIds(db, id)]));
	const explicitExclusions = projectMoveTeamExclusions(db, link.targets);
	const withdrawn = withdrawnProjectMoveDevices(
		db,
		source.scope_id,
		authorizedDeviceIds,
		removed,
		explicitExclusions,
	);
	const existing = new Set(activeProjectRecipientIds(db, projectIdentity, "identity"));
	const former = assumed
		? formerAssumedTeamMembers(db, authorizedDeviceIds, removed, existing)
		: [];
	const conflict =
		(link.explicit && teams.length !== link.targets.length) ||
		Boolean(skipped && projectTeamIds.includes(assumed.team_id)) ||
		teams.length > 1;
	return {
		teams,
		withdrawn,
		existing,
		former,
		explicitExclusions,
		conflict,
		teamInAnotherGroup: link.teamInAnotherGroup,
		skippedAssumedTeam: skipped ? assumed.display_name : undefined,
		fallbackTeamIds: projectTeamIds.filter(
			(id) => link.targets.includes(id) || link.projectTeamsInAnotherGroup.includes(id),
		),
	};
}

function analyzeProjectMove(
	db: Database,
	projectIdentity: string,
	source: ProjectMoveSource,
	authorizedDeviceIds: readonly string[],
	fallbackName?: (deviceId: string) => string | null | undefined,
) {
	const input = projectMoveInputs(db, projectIdentity, source, authorizedDeviceIds);
	const { teams, withdrawn, existing, former, explicitExclusions } = input;
	const recipients: MoveRecipient[] = teams.map((team) => ({
		recipientKind: "team",
		recipientId: team.team_id,
		name: team.display_name,
	}));
	const teamDevices = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, projectIdentity, {
		proposedRecipients: recipients,
	});
	const covered = new Set(teamDevices.devices.map(({ deviceId }) => deviceId));
	const { people, unlinked } = directProjectMoveRecipients(db, authorizedDeviceIds, {
		covered,
		withdrawn,
		existing,
	});
	recipients.push(...people);
	const desired = people.length
		? deriveRecipientPolicyEffectiveDevicesFromDatabase(db, projectIdentity, {
				proposedRecipients: recipients.map((recipient) =>
					recipient.recipientKind === "identity" && !existing.has(recipient.recipientId)
						? { ...recipient, excludedDeviceIds: explicitExclusions }
						: recipient,
				),
			})
		: teamDevices;
	const authorized = new Set(authorizedDeviceIds);
	const desiredIds = desired.devices.map((device) => device.deviceId);
	const planned = new Set(desiredIds);
	const excluded = new Set([...withdrawn].filter((id) => !planned.has(id)));
	const receivingDevices = projectMoveDevices(db, desiredIds, fallbackName);
	const plan: ProjectMovePlan = {
		recipients,
		receivingDevices,
		newReceivers: receivingDevices.filter(({ deviceId }) => !authorized.has(deviceId)),
		excludedDevices: projectMoveDevices(db, excluded, fallbackName),
		unlinkedDevices: projectMoveDevices(db, unlinked, fallbackName),
		teamInAnotherGroup: input.teamInAnotherGroup,
		...(input.skippedAssumedTeam ? { skippedAssumedTeam: input.skippedAssumedTeam } : {}),
		...(former.length ? { formerTeamMembers: former } : {}),
		needsAttention:
			former.length > 0 ||
			input.conflict ||
			desired.status !== "eligible" ||
			unexplainedMoveAccess(db, source.scope_id, authorizedDeviceIds, excluded, [
				...desiredIds,
				...unlinked,
			]),
	};
	return { plan, withdrawn, existing, fallbackTeamIds: input.fallbackTeamIds };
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
