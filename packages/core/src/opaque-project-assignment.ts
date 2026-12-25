import { randomBytes, randomUUID } from "node:crypto";
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { Database } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import {
	attachmentKeyJson,
	isInstalledCancelledLegacyAssignment,
	readInstalledAttachmentKeys,
	readLegacySourceHistoryGroup,
	readLegacySourceHistoryState,
	readPreparedLegacyAssignment,
} from "./legacy-source-history-store.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
import { tableExists } from "./schema-lookups.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const INTENTS = "legacy_source_local_assignment_ids";
const PRIVATE = "legacy_source_private_assignments";

// Names never live in the coordinator history or in AttachmentKey. Keep this schema dormant
// until a caller allocates an intent or binds an authorized prepared attempt.
const INTENT_SCHEMA = `CREATE TABLE IF NOT EXISTS ${INTENTS} (
	source_scope_id TEXT NOT NULL REFERENCES legacy_source_fences(source_scope_id),
	project_name TEXT NOT NULL COLLATE BINARY,
	destination_scope_id TEXT NOT NULL CHECK (destination_scope_id <> source_scope_id),
	creates_destination INTEGER NOT NULL CHECK (creates_destination IN (0, 1)),
	assignment_id TEXT NOT NULL UNIQUE,
	attempt_id TEXT NOT NULL UNIQUE CHECK (attempt_id <> assignment_id),
	PRIMARY KEY (source_scope_id, project_name),
	UNIQUE (source_scope_id, destination_scope_id)
);`;
const PRIVATE_SCHEMA = `CREATE TABLE IF NOT EXISTS ${PRIVATE} (
	attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES legacy_source_cutoff_attempts(attempt_id),
	project_name TEXT NOT NULL COLLATE BINARY,
	unnamed_before_binding INTEGER
);`;

interface ProjectIntent {
	groupId: string;
	sourceScopeId: string;
	projectName: string | null;
}

interface OpaqueAssignment {
	key: AttachmentKey;
	createsDestination: boolean;
}

interface IntentRow {
	destination_scope_id: string;
	assignment_id: string;
	attempt_id: string;
	creates_destination: number;
}

function storedProjectName(name: string | null): string | undefined {
	if (name === null) return "";
	if (typeof name !== "string") return;
	const canonical = name.trim().normalize("NFC");
	if (canonical && canonical.length <= 512 && !canonical.includes("\0")) return canonical;
}

function validScopeId(id: string): boolean {
	return (
		typeof id === "string" &&
		id.length > 0 &&
		id.length <= 256 &&
		id === id.trim() &&
		!id.includes("\0") &&
		!isReservedSpaceId(id)
	);
}

function readIntentRow(db: Database, sourceScopeId: string, name: string) {
	if (!tableExists(db, INTENTS)) return;
	return db
		.prepare<
			[string, string],
			IntentRow
		>(`SELECT destination_scope_id, assignment_id, attempt_id, creates_destination
			FROM ${INTENTS} WHERE source_scope_id = ? AND project_name = ?`)
		.get(sourceScopeId, name);
}

function opaqueAssignment(intent: ProjectIntent, row: IntentRow): OpaqueAssignment {
	return {
		key: {
			groupId: intent.groupId,
			sourceScopeId: intent.sourceScopeId,
			destinationScopeId: row.destination_scope_id,
			assignmentId: row.assignment_id,
			attemptId: row.attempt_id,
		},
		createsDestination: row.creates_destination === 1,
	};
}

export function readOpaqueProjectAssignment(
	db: Database,
	intent: ProjectIntent,
): OpaqueAssignment | null {
	const name = storedProjectName(intent.projectName);
	if (
		name === undefined ||
		readLegacySourceHistoryGroup(db, intent.sourceScopeId) !== intent.groupId
	)
		return null;
	const row = readIntentRow(db, intent.sourceScopeId, name);
	return row ? opaqueAssignment(intent, row) : null;
}

/** Recover the local name for an exact opaque intent without allocating any IDs. */
export function readPrivateProjectIntent(db: Database, key: AttachmentKey) {
	if (
		!tableExists(db, INTENTS) ||
		readLegacySourceHistoryGroup(db, key.sourceScopeId) !== key.groupId
	)
		return null;
	const row = db
		.prepare<
			[string, string, string, string],
			{ project_name: string; creates_destination: number }
		>(
			`SELECT project_name, creates_destination FROM ${INTENTS}
			WHERE attempt_id = ? AND assignment_id = ? AND source_scope_id = ? AND destination_scope_id = ?`,
		)
		.get(key.attemptId, key.assignmentId, key.sourceScopeId, key.destinationScopeId);
	return row
		? {
				projectName: installationName(row.project_name),
				createsDestination: row.creates_destination === 1,
			}
		: null;
}

export function getOrCreateOpaqueProjectAssignment(
	db: Database,
	intent: ProjectIntent & { destinationScopeId?: string },
): OpaqueAssignment {
	const name = storedProjectName(intent.projectName);
	const { sourceScopeId, destinationScopeId } = intent;
	if (
		name === undefined ||
		!validScopeId(sourceScopeId) ||
		(destinationScopeId !== undefined &&
			(!validScopeId(destinationScopeId) || destinationScopeId === sourceScopeId))
	)
		throw new Error("private_assignment_invalid_intent");
	return db
		.transaction(() => {
			const existing = readOpaqueProjectAssignment(db, intent);
			if (existing) {
				if (
					destinationScopeId !== undefined &&
					existing.key.destinationScopeId !== destinationScopeId
				)
					throw new Error("private_assignment_destination_conflict");
				return existing;
			}
			if (
				readLegacySourceHistoryGroup(db, sourceScopeId) !== intent.groupId ||
				readLegacySourceHistoryState(db, sourceScopeId).kind !== "installed"
			)
				throw new Error("private_assignment_source_unavailable");
			return insertOpaqueAssignment(db, intent, name);
		})
		.immediate();
}

function insertOpaqueAssignment(
	db: Database,
	intent: ProjectIntent & { destinationScopeId?: string },
	name: string,
) {
	db.exec(INTENT_SCHEMA);
	const row = {
		destination_scope_id:
			intent.destinationScopeId ?? `managed-project:${randomBytes(32).toString("hex")}`,
		creates_destination: intent.destinationScopeId === undefined ? 1 : 0,
		assignment_id: randomUUID(),
		attempt_id: randomUUID(),
	};
	const inserted = db
		.prepare(`INSERT INTO ${INTENTS}
		(source_scope_id, project_name, destination_scope_id, creates_destination, assignment_id, attempt_id)
		VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source_scope_id, destination_scope_id) DO NOTHING`)
		.run(
			intent.sourceScopeId,
			name,
			row.destination_scope_id,
			row.creates_destination,
			row.assignment_id,
			row.attempt_id,
		);
	if (inserted.changes !== 1) throw new Error("private_assignment_destination_conflict");
	return opaqueAssignment(intent, row);
}

/** A cancelled attempt can be retried with a new attempt ID and the same assignment and destination. */
export function renewCancelledProjectAttempt(db: Database, key: AttachmentKey): boolean {
	return db
		.transaction(() => {
			if (!tableExists(db, INTENTS) || !isInstalledCancelledLegacyAssignment(db, key)) return false;
			return (
				db
					.prepare(`UPDATE ${INTENTS} SET attempt_id = ?
			WHERE attempt_id = ? AND assignment_id = ? AND source_scope_id = ? AND destination_scope_id = ?`)
					.run(
						randomUUID(),
						key.attemptId,
						key.assignmentId,
						key.sourceScopeId,
						key.destinationScopeId,
					).changes === 1
			);
		})
		.immediate();
}

interface PrivateProjectInstallation {
	localDeviceId: string;
	/** The caller must authenticate the initiator and its signing key before invoking this store. */
	initiatorDeviceId: string;
	initiatorKeyId: string;
	sourceGeneration: number;
	projectName: string | null;
}

function currentPeerKeyId(db: Database, peerDeviceId: string): string | null {
	if (!tableExists(db, "sync_peers")) return null;
	const row = db
		.prepare<[string], { public_key: string | null; pinned_fingerprint: string | null }>(
			"SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?",
		)
		.get(peerDeviceId);
	if (!row?.public_key || fingerprintPublicKey(row.public_key) !== row.pinned_fingerprint)
		return null;
	return canonicalKeyId(row.public_key);
}

function installationAuthorized(
	db: Database,
	key: AttachmentKey,
	installation: PrivateProjectInstallation,
	name: string,
) {
	const { localDeviceId, initiatorDeviceId, initiatorKeyId, sourceGeneration } = installation;
	const prepared = readPreparedLegacyAssignment(db, key);
	if (
		!prepared ||
		prepared.sourceGeneration !== sourceGeneration ||
		prepared.initiatorDeviceId !== initiatorDeviceId ||
		prepared.initiatorKeyId !== initiatorKeyId ||
		!prepared.participantDeviceIds.includes(localDeviceId) ||
		!tableExists(db, "sync_device")
	)
		return false;
	const localKey = verifiedLocalKeyId(db, localDeviceId);
	if (!localKey) return false;
	if (localDeviceId !== initiatorDeviceId)
		return currentPeerKeyId(db, initiatorDeviceId) === initiatorKeyId;
	const intent = readPrivateProjectIntent(db, key);
	return (
		localKey === initiatorKeyId &&
		intent?.projectName === installationName(name) &&
		intent.createsDestination === prepared.createsDestination
	);
}

/** The checks and the immutable name write share a transaction with the history reader. */
export function persistPrivateProjectAssignment(
	db: Database,
	key: AttachmentKey,
	installation: PrivateProjectInstallation,
): boolean {
	const name = storedProjectName(installation.projectName);
	if (name === undefined) return false;
	return db
		.transaction(() => {
			if (!installationAuthorized(db, key, installation, name)) return false;
			db.exec(PRIVATE_SCHEMA);
			const cutoff = name === "" ? unnamedBindingCutoff(db) : null;
			db.prepare(`INSERT INTO ${PRIVATE}(attempt_id, project_name, unnamed_before_binding)
			VALUES (?, ?, ?) ON CONFLICT(attempt_id) DO NOTHING`).run(key.attemptId, name, cutoff);
			return readPrivateProjectAssignment(db, key)?.projectName === installationName(name);
		})
		.immediate();
}

function unnamedBindingCutoff(db: Database): number {
	if (!tableExists(db, "memory_source_bindings")) return 0;
	return (
		db.prepare<[], number | null>("SELECT max(rowid) FROM memory_source_bindings").pluck().get() ??
		0
	);
}

function installationName(name: string): string | null {
	return name === "" ? null : name;
}

/**
 * Every committed attachment of one older Space installed here, with the Project name this
 * device holds for it. Both the initiator and a participant that pulled the name have it. A
 * null `projectName` with `named: false` means this device never received the name.
 */
export function readCommittedSpaceAttachments(db: Database, sourceScopeId: string | null) {
	if (!sourceScopeId) return [];
	const groupId = readLegacySourceHistoryGroup(db, sourceScopeId);
	if (!groupId) return [];
	return readInstalledAttachmentKeys(db, groupId, sourceScopeId)
		.filter(({ state }) => state === "committed")
		.map(({ key }) => {
			const assignment = readPrivateProjectAssignment(db, key);
			return { key, named: assignment !== null, projectName: assignment?.projectName ?? null };
		});
}

/** Reads local storage only. This does not authorize a send or an acknowledgement. */
export function readPrivateProjectAssignment(db: Database, key: AttachmentKey) {
	if (!tableExists(db, PRIVATE)) return null;
	const row = db
		.prepare<
			[string, string],
			{
				project_name: string;
				unnamed_before_binding: number | null;
			}
		>(`SELECT p.project_name, p.unnamed_before_binding
		FROM ${PRIVATE} p JOIN legacy_source_cutoff_attempts a USING(attempt_id)
		WHERE a.attempt_id = ? AND a.attachment_key_json = ?
	`)
		.get(key.attemptId, attachmentKeyJson(key));
	return row
		? {
				projectName: installationName(row.project_name),
				unnamedBeforeBinding: row.unnamed_before_binding,
			}
		: null;
}
