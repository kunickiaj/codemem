import {
	closeSync,
	constants,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	openSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "./db.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";

/*
 * Store guards the Space migration's restamp uses: its batch size, the backup it writes before
 * moving memories, and whether this device may file memories under a destination Project.
 */

type Authority = { groupId: string; coordinatorId: string };
export const BATCH_SIZE = 200;

export function authorizedBoundary(db: Database, scopeId: string, authority?: Authority) {
	const self = db.prepare("SELECT device_id, public_key FROM sync_device").get() as
		| { device_id: string; public_key: string }
		| undefined;
	if (!self) return null;
	const proof = getEffectiveCachedScopeAuthorization(db, {
		scopeId,
		deviceId: self.device_id,
		expectedPublicKey: self.public_key,
		authority,
	});
	if (
		!proof.authorized ||
		proof.scope?.kind !== "managed_project" ||
		proof.scope.authority_type !== "coordinator"
	)
		return null;
	if (
		authority &&
		(proof.scope.group_id !== authority.groupId ||
			proof.scope.coordinator_id !== authority.coordinatorId)
	)
		return null;
	return self.device_id;
}

export function isOlderScope(db: Database, source: string, authority: Authority) {
	return (
		db
			.prepare(`SELECT 1 FROM replication_scopes WHERE scope_id = ? AND coordinator_id = ?
	 AND group_id = ? AND authority_type = 'coordinator' AND status = 'active'
		 AND kind NOT IN ('managed_project', 'personal')
		 AND scope_id NOT IN ('local-default', 'legacy-shared-review')
	 AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'`)
			.get(source, authority.coordinatorId, authority.groupId) !== undefined
	);
}

function safeExistingBackup(path: string): boolean {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return false;
	if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size === 0)
		throw new Error("Project move backup is not a private, regular file.");
	return true;
}

export async function ensureBackup(db: Database) {
	if (db.memory || !db.name) throw new Error("Project moves require a file-backed database.");
	const backup = `${db.name}.before-project-moves.sqlite`;
	if (safeExistingBackup(backup)) {
		syncBackupPath(dirname(backup));
		return;
	}
	const directory = mkdtempSync(join(dirname(db.name), ".project-move-backup-"));
	const temporary = join(directory, "store.sqlite");
	try {
		closeSync(openSync(temporary, "wx", 0o600));
		await db.backup(temporary);
		syncBackupPath(temporary);
		try {
			linkSync(temporary, backup);
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					error.code === "EEXIST" &&
					safeExistingBackup(backup)
				)
			)
				throw error;
		}
		syncBackupPath(dirname(backup));
	} finally {
		rmSync(directory, { recursive: true });
	}
}

function syncBackupPath(path: string): void {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function needsAttention(db: Database): boolean {
	return (
		db.prepare("SELECT phase FROM sync_daemon_state WHERE id = 1").pluck().get() ===
		"needs_attention"
	);
}
