import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	type CoordinatorProjectMoveStore,
	PROJECT_MOVES_STORAGE_PRESENT_SQL,
	type ProjectMove,
	type ProjectMoveGrantedDevice,
} from "./coordinator-project-moves.js";

/*
 * The coordinator's log of Project moves (docs/contracts/coordinator-project-moves.md), and the
 * scope provisioning the Space migration shares with the moves. The coordinator no longer takes
 * move requests. It lists the moves it logged, which devices still finish and adopt.
 */

const AUDIT_ACTOR = "project_move";

type Statement = Parameters<DeviceRemovalBackend["batch"]>[0][number];

interface MoveRow {
	boundary_scope_id: string;
	group_id: string;
	source_scope_id: string;
	committed_by_device_id: string;
	granted_devices_json: string;
	excluded_devices_json: string;
	created_at: string;
}

const LIST_MOVES_SQL = `SELECT * FROM coordinator_project_moves WHERE group_id = ?
	ORDER BY created_at, boundary_scope_id`;
// An active older coordinator scope of the group, in a group that is not archived.
const SOURCE_SCOPE = `FROM coordinator_scopes s JOIN groups g ON g.group_id = s.group_id
	WHERE s.scope_id = ? AND s.group_id = ? AND s.status = 'active' AND s.authority_type = 'coordinator'
	AND s.kind <> 'managed_project' AND g.archived_at IS NULL`;
/*
 * Members that the coordinator may authorize for scope sync: an active
 * membership at the scope's epoch whose source fields match the scope, an enabled
 * enrollment, and no revocation of the device or its key.
 */
export const ACTIVE_COORDINATOR_SCOPE_MEMBERS_FROM_SQL = `FROM coordinator_scope_memberships m
	JOIN coordinator_scopes s ON s.scope_id = m.scope_id
	JOIN groups g ON g.group_id = s.group_id
	JOIN enrolled_devices e ON e.group_id = s.group_id AND e.device_id = m.device_id
	WHERE s.status = 'active' AND s.authority_type = 'coordinator'
	AND g.archived_at IS NULL
	AND m.status = 'active' AND m.membership_epoch >= s.membership_epoch
	AND (m.group_id IS NULL OR m.group_id = s.group_id)
	AND (m.coordinator_id IS NULL OR m.coordinator_id = s.coordinator_id)
	AND (m.manifest_issuer_device_id IS NULL OR m.manifest_issuer_device_id = s.manifest_issuer_device_id)
	AND (m.manifest_hash IS NULL OR m.manifest_hash = s.manifest_hash)
	AND e.enabled = 1
	AND NOT EXISTS (SELECT 1 FROM coordinator_device_revocations r WHERE
		(r.subject_kind = 'device_id' AND r.subject_value = e.device_id) OR
		(r.subject_kind = 'ed25519_key' AND r.subject_value = e.key_id))`;
const SOURCE_MEMBERS = `${ACTIVE_COORDINATOR_SCOPE_MEMBERS_FROM_SQL}
	AND m.scope_id = ? AND s.group_id = ? AND s.kind <> 'managed_project'`;
/*
 * The members a new boundary copies: authorized, with an SSH Ed25519 key whose key ID is filled
 * in. A key that isn't Ed25519 is stored with an empty key ID, and scope authorization leaves
 * such a device out. A key ID never filled in can't be checked against key revocations.
 */
const AUTHORIZED_MEMBERS = `${SOURCE_MEMBERS} AND NOT e.key_id IS '' AND COALESCE(length(e.key_id), 0) = 64`;
export const TEAM_REMOVAL_SEQ_SQL = `SELECT COALESCE(MAX(removal_seq), 0) AS seq
	FROM coordinator_team_member_removals WHERE group_id = ?`;
const NOT_EXCLUDED = "AND m.device_id NOT IN (SELECT value FROM json_each(?))";

/** Insert the scope, inherited grants and their audits inside the caller's checked batch. */
export function projectMoveProvisioningStatements(input: {
	boundary: string;
	sourceScopeId: string;
	groupId: string;
	deviceId: string;
	excluded: string;
	now: string;
	auditKind?: "source_attachment";
}): { create: Statement[]; audit: Statement } {
	const { boundary, sourceScopeId, groupId, deviceId, excluded, now } = input;
	const attachment = input.auditKind === "source_attachment";
	return {
		create: [
			{
				sql: `INSERT INTO coordinator_scopes(scope_id, label, kind, authority_type, coordinator_id,
				group_id, manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at)
				SELECT ?, ?, 'managed_project', 'coordinator', s.coordinator_id, s.group_id, NULL, 1, NULL,
				'active', ?, ? ${SOURCE_SCOPE}`,
				values: [boundary, boundary, now, now, sourceScopeId, groupId],
			},
			{
				sql: `INSERT INTO coordinator_scope_memberships(scope_id, device_id, role, status,
				membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
				signed_manifest_json, updated_at)
				SELECT ?, m.device_id, m.role, 'active', 1, s.coordinator_id, s.group_id, NULL, NULL, NULL, ?
				${AUTHORIZED_MEMBERS} ${NOT_EXCLUDED}`,
				values: [boundary, now, sourceScopeId, groupId, excluded],
			},
		],
		audit: {
			sql: `INSERT INTO coordinator_scope_membership_audit_log(effect_id, action, scope_id, device_id,
				role, status, membership_epoch, previous_role, previous_status, previous_membership_epoch,
				coordinator_id, group_id, actor_type, actor_id, manifest_hash, created_at)
				SELECT ? || scope_id || ':' || device_id, 'grant', scope_id, device_id, role,
				status, membership_epoch, NULL, NULL, NULL, coordinator_id, group_id, ?, ?, NULL, ?
				FROM coordinator_scope_memberships WHERE scope_id = ?`,
			values: [
				attachment ? "source-attachment:" : "project-move:",
				attachment ? "source_attachment" : AUDIT_ACTOR,
				deviceId,
				now,
				boundary,
			],
		},
	};
}

function rows<T>(result: unknown): T[] {
	const found = (result as { results?: unknown } | null)?.results;
	if (!Array.isArray(found)) throw new Error("project_move_incomplete");
	return found as T[];
}

function first<T>(result: unknown): T | null {
	return rows<T>(result)[0] ?? null;
}

function moveFromRow(row: MoveRow): ProjectMove {
	return {
		version: 1,
		group_id: row.group_id,
		boundary_scope_id: row.boundary_scope_id,
		source_scope_id: row.source_scope_id,
		committed_by_device_id: row.committed_by_device_id,
		granted_devices: JSON.parse(row.granted_devices_json) as ProjectMoveGrantedDevice[],
		excluded_devices: JSON.parse(row.excluded_devices_json) as string[],
		created_at: row.created_at,
	};
}

export class ProjectMoveOperations implements CoordinatorProjectMoveStore {
	constructor(private readonly backend: DeviceRemovalBackend) {}

	private async storagePresent(): Promise<boolean> {
		const result = await this.backend.all({
			sql: PROJECT_MOVES_STORAGE_PRESENT_SQL,
			values: [],
			read: true,
		});
		return first<{ present: number }>(result)?.present === 1;
	}

	async listProjectMoves(groupId: string): Promise<ProjectMove[] | null> {
		if (!(await this.storagePresent())) return null;
		const result = await this.backend.all({ sql: LIST_MOVES_SQL, values: [groupId], read: true });
		return rows<MoveRow>(result).map(moveFromRow);
	}
}

/** A store's move log. */
export function projectMoveOperations(backend: DeviceRemovalBackend): ProjectMoveOperations {
	return new ProjectMoveOperations(backend);
}
