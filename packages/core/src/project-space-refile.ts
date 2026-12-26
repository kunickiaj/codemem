/**
 * Refiles the memories this device wrote for a Project when its record changes (ADR 0009 Decision
 * 6). Each notice names a Project whose record changed. The device moves its own memories of that
 * Project to where the record now puts them, as saving a folder's Space once did: a delete in the
 * old Space and an upsert in the new one. Copies it received from other devices stay put, because
 * removal notices drop those and each author refiles its own.
 *
 * The target is read from the current records, not from the change, so applying a notice again
 * moves nothing and several changes to one Project move each memory once.
 *
 * A memory leaves a coordinator Space this device is a current member of only when this device
 * also read a removal notice for the Project there. The notice reaches every member there, and each
 * drops its copy, including one sent before this device had a sync id, which would refuse this
 * device's cleanup. A change that doesn't name the Space, such as one whose admin device saw no
 * memories there, leaves the memory where it is until a change that names it. Memories leave Local
 * only, and Spaces this device is no longer in, on any change: no device it could send to holds
 * them there.
 *
 * Which Spaces this device is in must be read after the change. A device removed from a Space can
 * read the change first, and the coordinator sends it no removal notice for that Space, so its
 * stored memberships would leave the memory there for good. The sync pass therefore reads the
 * memberships before it applies a notice, and the notice waits while they can't be read.
 */
import {
	type CoordinatorSyncConfig,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import type { CachedProjectSpace, ProjectSpaceAuthority } from "./project-space-cache.js";
import { memoryFilingCheck } from "./project-space-filing.js";
import {
	confirmedAuthorities,
	isOwnCopy,
	loadProjectSpaceRules,
	type ProjectSpaceRules,
} from "./project-space-send.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";
import { belongsInLegacyReview, type LegacyReviewRow } from "./scope-backfill.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

interface AuthorMemoryRow extends LegacyReviewRow {
	id: number;
	import_key: string | null;
	rev: number | null;
	origin_device_id: string | null;
	metadata_json: string | null;
	memory_project: string | null;
	session_project: string | null;
	git_remote: string | null;
	session_metadata_json: string | null;
}

/**
 * Memories that may be written here: the origin is this device or names none, and no peer sent the
 * session. `isOwnCopy` then leaves out imports, whose origin names no device either.
 */
const AUTHOR_MEMORIES = `SELECT m.id, m.import_key, m.rev, m.scope_id, m.visibility, m.workspace_kind,
		m.workspace_id, m.origin_device_id, m.metadata_json,
		m.project AS memory_project, s.project AS session_project, s.git_remote,
		s.metadata_json AS session_metadata_json
	FROM memory_items m JOIN sessions s ON s.id = m.session_id
	WHERE m.active = 1 AND COALESCE(NULLIF(TRIM(m.project), ''), s.project) = ?
		AND COALESCE(TRIM(m.origin_device_id), '') IN (?, 'local', '')
		AND COALESCE(TRIM(s.user), '') <> 'sync'
		AND COALESCE(TRIM(s.tool_version), '') <> 'sync_replication'`;

function clean(value: string | null): string | null {
	return value?.trim() || null;
}

/**
 * Whether the memory may file into the record's Space by how its Project name was set. An older
 * memory without the evidence (unknown) stays where it is.
 */
function filesInto(record: CachedProjectSpace, row: AuthorMemoryRow): boolean {
	const evidence = {
		project: clean(row.session_project) ?? clean(row.memory_project),
		gitRemote: row.git_remote,
		metadataJson: row.session_metadata_json,
		memoryMetadataJson: row.metadata_json,
	};
	return memoryFilingCheck(record, evidence) === "passes";
}

/**
 * Where the record puts this memory now, or null when it stays where it is. Without a record in
 * this device's Spaces the memory comes back to this device. A memory that fails the filing
 * check, such as one from a remote the record does not approve, stays put. So does one shared
 * before Spaces, which belongs in its review because no record ties it to the device that wrote it.
 */
function refileTarget(record: CachedProjectSpace | null, row: AuthorMemoryRow): string | null {
	if (belongsInLegacyReview(row)) return null;
	const current = clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID;
	if (!record) return current === LOCAL_DEFAULT_SCOPE_ID ? null : LOCAL_DEFAULT_SCOPE_ID;
	if (current === record.scopeId || !filesInto(record, row)) return null;
	return record.scopeId;
}

function ownMemories(db: Database, rules: ProjectSpaceRules, project: string, deviceId: string) {
	return (db.prepare(AUTHOR_MEMORIES).all(project, deviceId) as AuthorMemoryRow[]).filter((row) =>
		isOwnCopy(db, rules, row.id, row.origin_device_id),
	);
}

/**
 * This device's memories of a recorded Project that a change naming their Space would move into its
 * record's Space: those that pass the check and sit in Local only or another Space. Only such a
 * change moves them, because it also sends the removal notices for the Spaces they leave.
 */
export function memoriesARecordChangeWouldFile(
	db: Database,
	rules: ProjectSpaceRules,
	project: string,
): number[] {
	const record = rules.recordFor(project);
	if (!record || !rules.localDeviceId) return [];
	return ownMemories(db, rules, project, rules.localDeviceId)
		.filter((row) => refileTarget(record, row) !== null)
		.map((row) => row.id);
}

/**
 * Whether this device is a current member of a coordinator Space: an active membership at the
 * Space's epoch, in a Space that is still active. Only then can it send there, and only then does
 * its own move need the Space's members to drop their copies too.
 */
const ACTIVE_COORDINATOR_MEMBER = `SELECT 1 FROM scope_memberships sm
	JOIN replication_scopes rs ON rs.scope_id = sm.scope_id
	WHERE sm.scope_id = ? AND sm.device_id = ? AND sm.status = 'active'
		AND rs.status = 'active' AND rs.authority_type = 'coordinator'
		AND sm.membership_epoch >= rs.membership_epoch`;

/** A reserved Space is never one, even where a coordinator's Space replaced the record of it. */
function isCoordinatorSpaceMember(db: Database, scopeId: string, deviceId: string): boolean {
	if (isReservedSpaceId(scopeId)) return false;
	return !!db.prepare(ACTIVE_COORDINATOR_MEMBER).get(scopeId, deviceId);
}

/**
 * Whether a memory may leave this Space now. Leaving a coordinator Space this device is a current
 * member of needs a removal notice for the Project there. Any other Space needs none: Local only,
 * a Space another authority manages, and a coordinator Space this device left, was never in, or
 * has no row for. This device can't send to those, so its own move changes nothing their members
 * hold. A former member reads a change only through its other Spaces, which never name the one it
 * left, so requiring a notice would strand its memory there.
 *
 * Any removal notice for the Space counts, however old. Members there receive this device's copy
 * only while the record names the Space, and the coordinator writes each change from the record's
 * current Space, so every change that takes the Project out of the Space again notifies its
 * members. A notice from before a later return is therefore never the only one.
 */
function leavesSpace(db: Database, project: string, scopeId: string, deviceId: string) {
	if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return true;
	if (!isCoordinatorSpaceMember(db, scopeId, deviceId)) return true;
	return !!db
		.prepare("SELECT 1 FROM project_space_removals WHERE project_name = ? AND scope_id = ?")
		.get(project, scopeId);
}

/**
 * The coordinator Spaces this device's own memories of a Project sit in, other than `target`, where
 * a record change must name the Space before those memories may leave it: the same active
 * memberships `leavesSpace` checks. Memories in an inactive Space, or one this device left, move on
 * any change, and the coordinator would refuse such a Space as a source. Only the memories in
 * `shown` count, those that may be shown as this Project's.
 */
export function ownMemoryCoordinatorSpaces(
	db: Database,
	rules: ProjectSpaceRules,
	project: string,
	target: string | null,
	shown: ReadonlySet<number>,
): string[] {
	const deviceId = rules.localDeviceId;
	if (!deviceId) return [];
	const scopes = ownMemories(db, rules, project, deviceId)
		.filter((row) => shown.has(row.id))
		.map((row) => clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID);
	return [...new Set(scopes)]
		.filter((scopeId) => scopeId !== target && isCoordinatorSpaceMember(db, scopeId, deviceId))
		.sort();
}

function refileProject(db: Database, rules: ProjectSpaceRules, project: string, now: string) {
	const deviceId = rules.localDeviceId;
	if (!deviceId) throw new Error("local_device_id_required");
	const record = rules.recordFor(project);
	const moved: number[] = [];
	for (const row of ownMemories(db, rules, project, deviceId)) {
		const target = refileTarget(record, row);
		if (!target) continue;
		const oldScopeId = clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID;
		// Without a removal notice there, a peer's copy in the old Space would stay readable.
		if (!leavesSpace(db, project, oldScopeId, deviceId)) continue;
		recordOwnMemoryScopeMove(db, row, {
			deviceId,
			oldScopeId,
			newScopeId: target,
			now,
			reason: {
				key: "last_project_space_refile",
				value: { project, old_scope_id: oldScopeId, new_scope_id: target, updated_at: now },
			},
		});
		moved.push(row.id);
	}
	return moved;
}

/**
 * Whether the record names a Space this device isn't in, so its records and memberships disagree.
 * One of the two changed between the reads, and the next pass's records settle it.
 */
function recordsAnotherSpace(db: Database, rules: ProjectSpaceRules, project: string): boolean {
	const record = rules.recordFor(project);
	if (!record || !rules.localDeviceId) return false;
	return !isCoordinatorSpaceMember(db, record.scopeId, rules.localDeviceId);
}

/**
 * Applies the refile notices of these groups. Returns the ids of the memories it moved.
 *
 * A record that names a reserved Space says neither where the Project belongs nor that it was
 * withdrawn. Its notices stay pending until the record is repaired or gone. The memories stay where
 * they are, unsent, and `awaitsRefile` keeps a snapshot from replacing them meanwhile. The same
 * holds for a record that names a Space this device isn't in.
 */
function applyRefileNotices(
	db: Database,
	rules: ProjectSpaceRules,
	authorities: readonly ProjectSpaceAuthority[],
): number[] {
	const pending = db.prepare(
		`SELECT DISTINCT project_name FROM project_space_refiles
		 WHERE coordinator_id = ? AND group_id = ? AND applied_at IS NULL ORDER BY project_name`,
	);
	const markApplied = db.prepare(
		`UPDATE project_space_refiles SET applied_at = ?
		 WHERE coordinator_id = ? AND group_id = ? AND project_name = ? AND applied_at IS NULL`,
	);
	const now = new Date().toISOString();
	const projects = new Set<string>();
	for (const authority of authorities) {
		const key = [authority.coordinatorId, authority.groupId] as const;
		for (const name of pending.pluck().all(...key) as string[]) {
			if (rules.recordNamesReservedSpace(name) || recordsAnotherSpace(db, rules, name)) continue;
			projects.add(name);
			markApplied.run(now, ...key, name);
		}
	}
	return [...projects].flatMap((project) => refileProject(db, rules, project, now));
}

/** Whether a refile notice waits that current memberships could settle. */
export function hasRefileNotices(db: Database, config: CoordinatorSyncConfig): boolean {
	const rules = loadProjectSpaceRules(db, config);
	if (!rules?.localDeviceId || !rules.confirmedAt) return false;
	const pending = db
		.prepare(
			`SELECT DISTINCT project_name FROM project_space_refiles
			 WHERE coordinator_id = ? AND group_id = ? AND applied_at IS NULL`,
		)
		.pluck();
	return confirmedAuthorities(db, config).some(({ coordinatorId, groupId }) =>
		(pending.all(coordinatorId, groupId) as string[]).some(
			(name) => !rules.recordNamesReservedSpace(name),
		),
	);
}

/**
 * Refiles the memories this device wrote for each Project whose record changed: to the Space the
 * record now puts them in, or back to this device when it has no record here. The notices wait
 * until a full refresh confirmed every group's records, because the target reads all of them.
 * Returns the moved memory ids.
 *
 * Call it only once the memberships were read after those records. It settles a notice for good,
 * including for a memory that may not leave its Space. One transaction reads the records and
 * memberships it decides by and moves the memories, so a crash leaves the notices pending and
 * nothing half moved.
 */
export function applyProjectSpaceRefiles(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): number[] {
	return db
		.transaction(() => {
			const rules = loadProjectSpaceRules(db, config);
			// Without its device id this device cannot tell its own memories, so the notices wait.
			if (!rules?.localDeviceId) return [];
			// A stale group can disagree with a confirmed one, which reads as no record and would send
			// memories to Local only, so notices wait until every group is confirmed. How long ago
			// doesn't matter, because the caller just read them. With a short sync interval, a slow
			// membership read would otherwise outlast the confirmation in every pass.
			if (!rules.confirmedAt) return [];
			return applyRefileNotices(db, rules, confirmedAuthorities(db, config));
		})
		.immediate();
}
