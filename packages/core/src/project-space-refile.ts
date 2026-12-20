/**
 * Refiles the memories this device wrote for a Project when its record changes (ADR 0009 Decision
 * 6). Each notice names a Project whose record changed. The device moves its own memories of that
 * Project to where the record now puts them, as Save Space does: a delete in the old Space and an
 * upsert in the new one. Copies it received from other devices stay put, because removal notices
 * drop those and each author refiles its own.
 *
 * The target is read from the current records, not from the change, so applying a notice again
 * moves nothing and several changes to one Project move each memory once.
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
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

interface AuthorMemoryRow {
	id: number;
	import_key: string | null;
	rev: number | null;
	scope_id: string | null;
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
const AUTHOR_MEMORIES = `SELECT m.id, m.import_key, m.rev, m.scope_id, m.origin_device_id, m.metadata_json,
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
 * check, such as one from a remote the record does not approve, stays put.
 */
function refileTarget(record: CachedProjectSpace | null, row: AuthorMemoryRow): string | null {
	const current = clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID;
	if (!record) return current === LOCAL_DEFAULT_SCOPE_ID ? null : LOCAL_DEFAULT_SCOPE_ID;
	if (current === record.scopeId || !filesInto(record, row)) return null;
	return record.scopeId;
}

function refileProject(db: Database, rules: ProjectSpaceRules, project: string, now: string) {
	const deviceId = rules.localDeviceId;
	if (!deviceId) throw new Error("local_device_id_required");
	const record = rules.recordFor(project);
	const rows = (db.prepare(AUTHOR_MEMORIES).all(project, deviceId) as AuthorMemoryRow[]).filter(
		(row) => isOwnCopy(db, rules, row.id, row.origin_device_id),
	);
	const moved: number[] = [];
	for (const row of rows) {
		const target = refileTarget(record, row);
		if (!target) continue;
		const oldScopeId = clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID;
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
 * Applies the refile notices of these groups in one transaction, so a crash leaves them pending
 * and nothing half moved. Returns the ids of the memories it moved.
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
		 WHERE coordinator_id = ? AND group_id = ? AND applied_at IS NULL`,
	);
	return db
		.transaction(() => {
			const now = new Date().toISOString();
			const projects = new Set<string>();
			for (const authority of authorities) {
				const key = [authority.coordinatorId, authority.groupId] as const;
				for (const name of pending.pluck().all(...key) as string[]) projects.add(name);
				markApplied.run(now, ...key);
			}
			return [...projects].flatMap((project) => refileProject(db, rules, project, now));
		})
		.immediate();
}

/**
 * Refiles the memories this device wrote for each Project whose record changed: to the Space the
 * record now puts them in, or back to this device when it has no record here. The notices wait
 * until a full refresh confirmed every group's records, because the target reads all of them.
 * Returns the moved memory ids.
 */
export function applyProjectSpaceRefiles(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): number[] {
	const rules = loadProjectSpaceRules(db, config);
	// Without its device id this device cannot tell its own memories, so the notices wait.
	if (!rules?.localDeviceId) return [];
	// A stale group can disagree with a confirmed one, which reads as no record and would send
	// memories to Local only, so notices wait until every group is confirmed.
	if (!rules.confirmed) return [];
	return applyRefileNotices(db, rules, confirmedAuthorities(db, config));
}
