import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import {
	type ProjectRepositoryAddress,
	projectRepositoryAddress,
	projectRepositoryIdentity,
} from "./project-inventory-repository.js";

export const PROJECT_INVENTORY_PATH = "/v1/project-inventory";
export const ADMIN_PROJECT_INVENTORY_PATH = "/v1/admin/groups/:group_id/project-inventory";
export const PROJECT_INVENTORY_MAX_ITEMS = 256;
export const PROJECT_INVENTORY_MAX_BYTES = 64 * 1024;
export const PROJECT_INVENTORY_MIGRATION = "0059_add_project_inventory.sql";
export const PROJECT_INVENTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS coordinator_project_inventory (
  group_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  enrollment_created_at TEXT NOT NULL,
  public_key TEXT NOT NULL,
  projects_json TEXT NOT NULL,
  PRIMARY KEY (group_id, device_id)
);`;
export const PROJECT_INVENTORY_PRESENT = `SELECT EXISTS (SELECT 1 FROM sqlite_master
	WHERE type = 'table' AND name = 'coordinator_project_inventory') AS present`;
export const OLD_PROJECT_SCOPE_KINDS = "'team', 'team_default', 'org', 'client'";

export interface ProjectInventoryEntry extends ProjectRepositoryAddress {
	source_scope_id: string;
	display_name?: string;
}
export interface ReportedProject extends ProjectInventoryEntry {
	device_id: string;
}
export interface CoordinatorProjectInventoryStore {
	putProjectInventory(input: {
		groupId: string;
		deviceId: string;
		publicKey: string;
		enrollmentCreatedAt: string;
		projects: readonly ProjectInventoryEntry[];
	}): Promise<"stored" | "refused" | "unavailable">;
	listProjectInventory(groupId: string): Promise<ReportedProject[] | null>;
}

export function parseInventoryEntry(value: unknown): ProjectInventoryEntry | null {
	if (!value || typeof value !== "object") return null;
	const { source_scope_id, address, style, display_name } = value as Partial<ProjectInventoryEntry>;
	if (
		typeof source_scope_id !== "string" ||
		!source_scope_id.trim() ||
		source_scope_id.length > 256 ||
		typeof address !== "string" ||
		!style ||
		(display_name !== undefined &&
			(typeof display_name !== "string" || !safeInventoryName(display_name)))
	)
		return null;
	const remote = projectRepositoryAddress(projectRepositoryIdentity({ address, style }));
	if (remote?.address !== address || remote.style !== style) return null;
	return { source_scope_id, address, style, ...(display_name ? { display_name } : {}) };
}

export function safeInventoryName(value: string) {
	return /^[\p{L}\p{N}_. -]{1,100}$/u.test(value) && value !== "." && value !== "..";
}

const ACTIVE_ENROLLMENT = `e.enabled = 1 AND length(e.key_id) = 64 AND g.archived_at IS NULL
	AND NOT EXISTS (SELECT 1 FROM coordinator_device_removals t WHERE t.group_id = e.group_id
		AND t.device_id = e.device_id AND t.lifted_at IS NULL)
	AND NOT EXISTS (SELECT 1 FROM coordinator_device_revocations r
		WHERE (r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
		   OR (r.subject_kind = 'ed25519_key' AND r.subject_value = e.key_id))`;
const SOURCE_ACCESS = `EXISTS (SELECT 1 FROM coordinator_scopes s
	JOIN coordinator_scope_memberships m ON m.scope_id = s.scope_id AND m.device_id = e.device_id
	WHERE s.scope_id = json_extract(p.value, '$.source_scope_id') AND s.group_id = e.group_id
	AND s.status = 'active' AND s.authority_type = 'coordinator'
	AND s.kind IN (${OLD_PROJECT_SCOPE_KINDS})
	AND m.status = 'active' AND m.membership_epoch >= s.membership_epoch
	AND (m.group_id IS NULL OR m.group_id = s.group_id)
	AND (m.coordinator_id IS NULL OR m.coordinator_id = s.coordinator_id)
	AND (m.manifest_issuer_device_id IS NULL OR m.manifest_issuer_device_id = s.manifest_issuer_device_id)
	AND (m.manifest_hash IS NULL OR m.manifest_hash = s.manifest_hash))`;
const UNMOVED_ENTRY = `NOT EXISTS (SELECT 1 FROM coordinator_project_moves moved
	WHERE moved.group_id = e.group_id
	  AND moved.boundary_scope_id = json_extract(p.value, '$.boundary_scope_id'))`;

function rows<T>(result: unknown): T[] {
	const receipt = result as { success?: boolean; results?: unknown } | null;
	if (receipt?.success === false || !Array.isArray(receipt?.results))
		throw new Error("project_inventory_unavailable");
	return receipt.results as T[];
}

export class ProjectInventoryOperations implements CoordinatorProjectInventoryStore {
	constructor(private readonly backend: Pick<DeviceRemovalBackend, "all">) {}

	private async storagePresent() {
		const result = await this.backend.all({
			sql: PROJECT_INVENTORY_PRESENT,
			values: [],
			read: true,
		});
		return rows<{ present: number }>(result)[0]?.present === 1;
	}

	async putProjectInventory(
		input: Parameters<CoordinatorProjectInventoryStore["putProjectInventory"]>[0],
	) {
		if (!Array.isArray(input.projects) || input.projects.length > PROJECT_INVENTORY_MAX_ITEMS)
			return "refused" as const;
		const projects = input.projects.map(parseInventoryEntry);
		if (
			projects.includes(null) ||
			new TextEncoder().encode(JSON.stringify(projects)).length > PROJECT_INVENTORY_MAX_BYTES
		)
			return "refused" as const;
		if (!(await this.storagePresent())) return "unavailable" as const;
		const payload = JSON.stringify(
			projects.flatMap((entry) =>
				entry
					? [
							{
								...entry,
								boundary_scope_id: managedProjectScopeId(
									input.groupId,
									projectRepositoryIdentity(entry),
								),
							},
						]
					: [],
			),
		);
		// The write pins the enrollment authenticated by the route and checks every source.
		const result = await this.backend.all({
			sql: `INSERT INTO coordinator_project_inventory
				(group_id, device_id, enrollment_created_at, public_key, projects_json)
				SELECT e.group_id, e.device_id, e.created_at, e.public_key,
					(SELECT json_group_array(json(p.value)) FROM json_each(?) p WHERE ${UNMOVED_ENTRY})
				FROM enrolled_devices e JOIN groups g USING (group_id)
				WHERE e.group_id = ? AND e.device_id = ? AND e.public_key = ? AND e.created_at = ?
				AND ${ACTIVE_ENROLLMENT}
				AND NOT EXISTS (SELECT 1 FROM json_each(?) p WHERE ${UNMOVED_ENTRY} AND NOT ${SOURCE_ACCESS})
				ON CONFLICT(group_id, device_id) DO UPDATE SET
					enrollment_created_at = excluded.enrollment_created_at,
					public_key = excluded.public_key, projects_json = excluded.projects_json
				RETURNING device_id`,
			values: [
				payload,
				input.groupId,
				input.deviceId,
				input.publicKey,
				input.enrollmentCreatedAt,
				payload,
			],
		});
		return rows(result).length === 1 ? ("stored" as const) : ("refused" as const);
	}

	async listProjectInventory(groupId: string): Promise<ReportedProject[] | null> {
		if (!(await this.storagePresent())) return null;
		const result = await this.backend.all({
			sql: `SELECT i.device_id, p.value AS project FROM coordinator_project_inventory i
				JOIN enrolled_devices e USING (group_id, device_id) JOIN groups g USING (group_id),
				json_each(i.projects_json) p
				WHERE i.group_id = ? AND i.public_key = e.public_key AND i.enrollment_created_at = e.created_at
				AND ${ACTIVE_ENROLLMENT} AND ${SOURCE_ACCESS}
				AND ${UNMOVED_ENTRY}
				ORDER BY i.device_id, p.key`,
			values: [groupId],
			read: true,
		});
		return rows<{ device_id: string; project: string }>(result).flatMap(
			({ device_id, project }) => {
				const entry = parseInventoryEntry(JSON.parse(project));
				return entry ? [{ ...entry, device_id }] : [];
			},
		);
	}
}
