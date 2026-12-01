import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	type CommitProjectMoveInput,
	type CommitProjectMoveResult,
	type CoordinatorProjectMoveStore,
	MAX_PROJECT_MOVE_EXCLUSIONS,
	PROJECT_MOVE_SYNC_FEATURE,
	PROJECT_MOVES_STORAGE_PRESENT_SQL,
	type ProjectMove,
	type ProjectMoveGrantedDevice,
	type ProjectMoveRefusal,
} from "./coordinator-project-moves.js";

/*
 * Moves one Project to its own boundary (docs/contracts/coordinator-project-moves.md).
 * A read decides whether to refuse and why. The write is one atomic batch on
 * SQLite and D1 that copies the older scope's authorized members, minus the
 * exclusions, with one INSERT ... SELECT, so it copies whatever is true when it
 * runs. Its checks run against what it wrote, and a failed check aborts the
 * whole batch, after which the move reads again to say why.
 */

const MANAGED_PROJECT_SCOPE_ID = /^managed-project:[0-9a-f]{64}$/u;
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

interface MemberRow {
	device_id: string;
	updated: number;
	key_filled: number;
}

interface MoveState {
	move: MoveRow | null;
	/** The asking device's enrollment and revocation state, or null when it is not enrolled and enabled. */
	asker: string | null;
	sourceValid: boolean;
	boundaryUsed: boolean;
	/** The highest Team removal sequence of the group, 0 for none. */
	teamRemovalSeq: number;
	/**
	 * The older scope's members that are authorized but for their key, and not
	 * excluded: whether each runs 0.50 and has a key ID to check against revocations.
	 */
	members: MemberRow[];
}

const abort = (code: string) => `json('${code}')`;
const check = (condition: string, values: Statement["values"]): Statement => ({
	sql: `SELECT CASE WHEN ${condition} THEN 1 ELSE ${abort("project_move_changed")} END AS ok`,
	values,
	read: true,
});

const READ_MOVE_SQL = "SELECT * FROM coordinator_project_moves WHERE boundary_scope_id = ?";
const LIST_MOVES_SQL = `SELECT * FROM coordinator_project_moves WHERE group_id = ?
	ORDER BY created_at, boundary_scope_id`;
// The asking device's enabled enrollment with its key and Identity, and whether either is revoked.
const ASKER_SQL = `SELECT json_array(e.public_key, e.key_id, e.identity_id,
	EXISTS (SELECT 1 FROM coordinator_device_revocations r WHERE
		(r.subject_kind = 'device_id' AND r.subject_value = e.device_id) OR
		(r.subject_kind = 'ed25519_key' AND r.subject_value = e.key_id))) AS asker
	FROM enrolled_devices e WHERE e.group_id = ? AND e.device_id = ? AND e.enabled = 1`;
const BOUNDARY_USED_SQL = `SELECT (EXISTS (SELECT 1 FROM coordinator_scopes WHERE scope_id = ?)
	OR EXISTS (SELECT 1 FROM coordinator_scope_memberships WHERE scope_id = ?)) AS used`;
// An active older coordinator scope of the group, in a group that is not archived.
const SOURCE_SCOPE = `FROM coordinator_scopes s JOIN groups g ON g.group_id = s.group_id
	WHERE s.scope_id = ? AND s.group_id = ? AND s.status = 'active' AND s.authority_type = 'coordinator'
	AND s.kind <> 'managed_project' AND g.archived_at IS NULL`;
const SOURCE_VALID_SQL = `SELECT EXISTS (SELECT 1 ${SOURCE_SCOPE}) AS valid`;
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
 * A key that isn't SSH Ed25519 is stored with an empty key ID. Such a device can't
 * sign a request, and scope authorization leaves it out, so the move leaves it out
 * too and logs it as excluded.
 */
const NO_ED25519_KEY = "e.key_id IS ''";
/*
 * The members a move waits for. One whose key ID was never filled in can't be
 * checked against key revocations yet, so the move waits until the fill reaches it.
 */
const MEMBERS = `${SOURCE_MEMBERS} AND NOT ${NO_ED25519_KEY}`;
const KEY_FILLED = "COALESCE(length(e.key_id), 0) = 64";
const AUTHORIZED_MEMBERS = `${MEMBERS} AND ${KEY_FILLED}`;
export const TEAM_REMOVAL_SEQ_SQL = `SELECT COALESCE(MAX(removal_seq), 0) AS seq
	FROM coordinator_team_member_removals WHERE group_id = ?`;
const NOT_EXCLUDED = "AND m.device_id NOT IN (SELECT value FROM json_each(?))";
// Whether a device's stored presence lists the move feature. The gate trusts stored presence.
const UPDATED = `EXISTS (SELECT 1 FROM presence_records p, json_each(p.capabilities_json, '$.sync_features') f
	WHERE p.group_id = s.group_id AND p.device_id = m.device_id AND json_valid(p.capabilities_json)
	AND f.value = '${PROJECT_MOVE_SYNC_FEATURE}')`;
const MEMBERS_SQL = `SELECT m.device_id, ${UPDATED} AS updated, ${KEY_FILLED} AS key_filled
	${MEMBERS} ${NOT_EXCLUDED} ORDER BY m.device_id`;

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

function cleanInput(raw: CommitProjectMoveInput): CommitProjectMoveInput {
	const excluded = raw.excludedDeviceIds;
	if (
		!Array.isArray(excluded) ||
		excluded.length > MAX_PROJECT_MOVE_EXCLUSIONS ||
		!excluded.every((id) => typeof id === "string" && id.trim())
	)
		throw new Error("invalid_input");
	if (!Number.isSafeInteger(raw.teamRemovalSeq) || raw.teamRemovalSeq < 0)
		throw new Error("invalid_input");
	const input = {
		teamRemovalSeq: raw.teamRemovalSeq,
		groupId: String(raw.groupId ?? "").trim(),
		sourceScopeId: String(raw.sourceScopeId ?? "").trim(),
		boundaryScopeId: String(raw.boundaryScopeId ?? "").trim(),
		deviceId: String(raw.deviceId ?? "").trim(),
		excludedDeviceIds: [...new Set(excluded.map((id) => id.trim()))].toSorted(),
	};
	if (!input.groupId || !input.sourceScopeId || !input.deviceId) throw new Error("invalid_input");
	return input;
}

const refused = (reason: ProjectMoveRefusal, deviceIds: string[] = []) =>
	({ kind: "refused", reason, deviceIds }) as const;

/** Whether the asking device is enrolled, enabled and not revoked. */
/**
 * Why the asking device may not move, or null when it may. A key ID that was
 * never filled in cannot be matched against key revocations, so it waits. A
 * device without an Ed25519 key can't sign requests, so it isn't enrolled here.
 */
function askerRefusal(asker: string | null, deviceId: string): CommitProjectMoveResult | null {
	if (!asker) return refused("device_not_enrolled");
	const [, keyId, , revoked] = JSON.parse(asker) as [string, string | null, string | null, number];
	if (revoked !== 0 || keyId === "") return refused("device_not_enrolled");
	if (keyId?.length !== 64) return refused("device_keys_missing", [deviceId]);
	return null;
}

/** The refusal or repeated move the state calls for, or null when the move may go ahead. */
function decide(state: MoveState, input: CommitProjectMoveInput): CommitProjectMoveResult | null {
	const askerRefused = askerRefusal(state.asker, input.deviceId);
	if (askerRefused) return askerRefused;
	// A move logged from another scope also created the boundary, which refuses below.
	const logged = state.move;
	if (logged?.group_id === input.groupId && logged.source_scope_id === input.sourceScopeId)
		return { kind: "moved", move: moveFromRow(logged), repeated: true };
	// The exclusions were built from the removals up to this sequence.
	if (state.teamRemovalSeq !== input.teamRemovalSeq) return refused("team_removals_changed");
	if (!state.sourceValid) return refused("source_scope_invalid");
	if (state.members.length === 0) return refused("source_has_no_members");
	if (state.boundaryUsed) return refused("boundary_exists");
	const ids = (test: (member: MemberRow) => boolean) =>
		state.members.filter(test).map((member) => member.device_id);
	const unkeyed = ids((member) => member.key_filled !== 1);
	if (unkeyed.length > 0) return refused("device_keys_missing", unkeyed);
	const waiting = ids((member) => member.updated !== 1);
	if (waiting.length > 0) return refused("devices_not_updated", waiting);
	return null;
}

export class ProjectMoveOperations implements CoordinatorProjectMoveStore {
	constructor(
		private readonly backend: DeviceRemovalBackend,
		private readonly clock: () => number = Date.now,
	) {}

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

	/** Everything the decision needs, read in one transaction. */
	private async readState(input: CommitProjectMoveInput): Promise<MoveState> {
		const boundary = input.boundaryScopeId;
		const source = [input.sourceScopeId, input.groupId];
		const results = await this.backend.batch([
			{ sql: READ_MOVE_SQL, values: [boundary], read: true },
			{ sql: ASKER_SQL, values: [input.groupId, input.deviceId], read: true },
			{ sql: SOURCE_VALID_SQL, values: source, read: true },
			{ sql: BOUNDARY_USED_SQL, values: [boundary, boundary], read: true },
			{ sql: TEAM_REMOVAL_SEQ_SQL, values: [input.groupId], read: true },
			{
				sql: MEMBERS_SQL,
				values: [...source, JSON.stringify(input.excludedDeviceIds)],
				read: true,
			},
		]);
		if (results.length !== 6) throw new Error("project_move_incomplete");
		return {
			move: first<MoveRow>(results[0]),
			asker: first<{ asker: string }>(results[1])?.asker ?? null,
			sourceValid: first<{ valid: number }>(results[2])?.valid === 1,
			boundaryUsed: first<{ used: number }>(results[3])?.used === 1,
			teamRemovalSeq: Number(first<{ seq: number }>(results[4])?.seq ?? 0),
			members: rows<MemberRow>(results[5]),
		};
	}

	async commitProjectMove(raw: CommitProjectMoveInput): Promise<CommitProjectMoveResult> {
		const input = cleanInput(raw);
		if (!MANAGED_PROJECT_SCOPE_ID.test(input.boundaryScopeId))
			return refused("boundary_scope_invalid");
		if (!(await this.storagePresent())) return { kind: "unavailable" };
		const state = await this.readState(input);
		const refusal = decide(state, input);
		if (refusal) return refusal;
		try {
			const results = await this.backend.batch(this.moveStatements(input, state.asker ?? ""));
			const row = first<MoveRow>(results.at(-1));
			if (!row) throw new Error("project_move_incomplete");
			return { kind: "moved", move: moveFromRow(row), repeated: false };
		} catch (error) {
			// A failed check or a row that appeared aborts the batch. Anything else is a fault.
			const message = error instanceof Error ? error.message : "";
			if (!/malformed JSON|constraint failed/iu.test(message)) throw error;
			// Something the decision read changed. Read again to say what.
			return decide(await this.readState(input), input) ?? refused("changed_during_commit");
		}
	}

	private moveStatements(input: CommitProjectMoveInput, asker: string): Statement[] {
		const now = new Date(this.clock()).toISOString();
		const boundary = input.boundaryScopeId;
		const source = [input.sourceScopeId, input.groupId];
		const excluded = JSON.stringify(input.excludedDeviceIds);
		const boundaryMembers = "FROM coordinator_scope_memberships WHERE scope_id = ?";
		const writes = projectMoveProvisioningStatements({
			boundary,
			sourceScopeId: input.sourceScopeId,
			groupId: input.groupId,
			deviceId: input.deviceId,
			excluded,
			now,
		});
		return [
			check(`(${ASKER_SQL}) = ?`, [input.groupId, input.deviceId, asker]),
			check(`(${BOUNDARY_USED_SQL}) = 0`, [boundary, boundary]),
			check(`(${TEAM_REMOVAL_SEQ_SQL}) = ?`, [input.groupId, input.teamRemovalSeq]),
			...writes.create,
			// The copy is not empty, and is complete: every member it had to copy has a
			// key ID and runs 0.50.
			check(
				`EXISTS (SELECT 1 ${boundaryMembers}) AND NOT EXISTS (SELECT 1 ${MEMBERS}
				${NOT_EXCLUDED} AND NOT (${KEY_FILLED} AND ${UPDATED}))`,
				[boundary, ...source, excluded],
			),
			writes.audit,
			// The log names what the copy wrote, the members the exclusions left out, and the
			// members without an Ed25519 key.
			{
				sql: `INSERT INTO coordinator_project_moves(boundary_scope_id, group_id, source_scope_id,
					committed_by_device_id, granted_devices_json, excluded_devices_json, created_at)
					SELECT ?, ?, ?, ?,
					(SELECT json_group_array(json_object('device_id', device_id, 'role', role))
						FROM (SELECT device_id, role ${boundaryMembers} ORDER BY device_id)),
					(SELECT json_group_array(device_id) FROM (SELECT m.device_id ${SOURCE_MEMBERS}
						AND ((${KEY_FILLED} AND m.device_id IN (SELECT value FROM json_each(?)))
							OR ${NO_ED25519_KEY}) ORDER BY m.device_id)),
					?`,
				values: [
					boundary,
					input.groupId,
					input.sourceScopeId,
					input.deviceId,
					boundary,
					...source,
					excluded,
					now,
				],
			},
			{ sql: READ_MOVE_SQL, values: [boundary], read: true },
		];
	}
}

/** A store's move operations. */
export function projectMoveOperations(
	backend: DeviceRemovalBackend,
	clock?: () => number,
): ProjectMoveOperations {
	return new ProjectMoveOperations(backend, clock);
}
