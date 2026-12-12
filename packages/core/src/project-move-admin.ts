import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { type Database, tableExists } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { canInstallInventoryMapping } from "./project-inventory-client.js";
import {
	displayProjectRemote,
	projectRepositoryLooksSecret,
} from "./project-inventory-repository.js";
import {
	type ProjectMoveCandidate,
	type ProjectMoveDevice,
	type ProjectMoveSource,
	projectMoveDevices,
} from "./project-move-plan.js";

/*
 * The migration report's and the Viewer's Project move notices. Devices no longer finish or
 * adopt Project moves, so nothing records new receiver notices. A store from an earlier
 * release keeps the ones it recorded.
 */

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
