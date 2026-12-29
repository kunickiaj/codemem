import { createHash } from "node:crypto";
import { parseSshEd25519PublicKeyForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { tableExists } from "./schema-lookups.js";
import {
	normalizeScopeSnapshot,
	type ScopeMembershipSnapshot,
} from "./scope-membership-snapshot.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Batch = ReturnType<typeof normalizeScopeSnapshot>;
type Authority = { coordinatorId: string; groupId: string };
type EvidenceRow = { scope_id: string; device_id: string; evidence_json: string };

// Deliberately excludes presentation labels and timestamps, not authority facts.
const SCOPE_AUTHORITY_FIELDS = [
	"scope_id",
	"kind",
	"authority_type",
	"coordinator_id",
	"group_id",
	"manifest_issuer_device_id",
	"membership_epoch",
	"manifest_hash",
	"status",
] as const;
const MEMBER_AUTHORITY_FIELDS = [
	"scope_id",
	"device_id",
	"role",
	"status",
	"membership_epoch",
	"coordinator_id",
	"group_id",
	"manifest_issuer_device_id",
	"manifest_hash",
	"signed_manifest_json",
] as const;

export function scopeEvidenceTableExists(db: Database): boolean {
	return !!db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get("scope_membership_authorization_evidence");
}

function ensureEvidenceTable(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS scope_membership_authorization_evidence (
		coordinator_id TEXT NOT NULL, group_id TEXT NOT NULL,
		scope_id TEXT NOT NULL, device_id TEXT NOT NULL, evidence_json TEXT NOT NULL,
		PRIMARY KEY (coordinator_id, group_id, scope_id, device_id)
	)`);
}

function sameFields<T>(left: T, right: T, fields: readonly (keyof T)[]): boolean {
	return fields.every((field) => left[field] === right[field]);
}

function matchesRows(
	batch: Batch,
	scope: CoordinatorScope,
	member: CoordinatorScopeMembership,
): boolean {
	const captured = batch.memberships[0];
	if (!captured) return false;
	return (
		sameFields(batch.scope, scope, SCOPE_AUTHORITY_FIELDS) &&
		batch.memberships.length === 1 &&
		sameFields(captured, member, MEMBER_AUTHORITY_FIELDS)
	);
}

function parseEvidence(raw: string, authority: Authority): Batch | null {
	try {
		const snapshot = JSON.parse(raw) as ScopeMembershipSnapshot;
		const batch = normalizeScopeSnapshot(
			snapshot,
			snapshot.scope,
			authority.groupId,
			authority.coordinatorId,
		);
		return batch.evidence.items.length === 1 ? batch : null;
	} catch {
		return null;
	}
}

function singleMemberEvidence(batch: Batch, index: number): ScopeMembershipSnapshot {
	const item = batch.evidence.items[index];
	if (!item) throw new Error("Scope authorization evidence unavailable.");
	return { ...batch.evidence, items: [item] };
}

/** Called only inside the whole-group cache transaction; never backfills historical rows. */
export function reconcileScopeAuthorizationEvidence(
	db: Database,
	batches: Batch[],
	authority: Authority,
	options: { removalOnly: boolean },
): void {
	if (options.removalOnly) {
		pruneEvidence(db, batches, authority);
		return;
	}
	ensureEvidenceTable(db);
	db.prepare(
		"DELETE FROM scope_membership_authorization_evidence WHERE coordinator_id = ? AND group_id = ?",
	).run(authority.coordinatorId, authority.groupId);
	const insert = db.prepare(`INSERT INTO scope_membership_authorization_evidence
		(coordinator_id, group_id, scope_id, device_id, evidence_json) VALUES (?, ?, ?, ?, ?)`);
	for (const batch of batches) {
		for (const [index, member] of batch.memberships.entries()) {
			insert.run(
				authority.coordinatorId,
				authority.groupId,
				batch.scope.scope_id,
				member.device_id,
				JSON.stringify(singleMemberEvidence(batch, index)),
			);
		}
	}
}

function sameProof(previous: Batch, current: Batch): boolean {
	const oldItem = previous.evidence.items[0];
	const item = current.evidence.items[0];
	const member = current.memberships[0];
	if (!oldItem || !item || !member) return false;
	return (
		matchesRows(previous, current.scope, member) &&
		previous.sourceCoordinatorId === current.sourceCoordinatorId &&
		oldItem.key_id === item.key_id &&
		sameFields(oldItem.membership, item.membership, MEMBER_AUTHORITY_FIELDS) &&
		sameFields(oldItem.enrollment, item.enrollment, [
			"group_id",
			"device_id",
			"fingerprint",
			"identity_id",
			"enabled",
		])
	);
}

function pruneEvidence(db: Database, batches: Batch[], authority: Authority): void {
	if (!scopeEvidenceTableExists(db)) return;
	const rows = db
		.prepare(`SELECT scope_id, device_id, evidence_json
		FROM scope_membership_authorization_evidence WHERE coordinator_id = ? AND group_id = ?`)
		.all(authority.coordinatorId, authority.groupId) as EvidenceRow[];
	const remove = db.prepare(`DELETE FROM scope_membership_authorization_evidence
		WHERE coordinator_id = ? AND group_id = ? AND scope_id = ? AND device_id = ?`);
	for (const row of rows) {
		const batch = batches.find((item) => item.scope.scope_id === row.scope_id);
		const index =
			batch?.memberships.findIndex((member) => member.device_id === row.device_id) ?? -1;
		const old = parseEvidence(row.evidence_json, authority);
		const current =
			batch && index >= 0
				? normalizeScopeSnapshot(
						singleMemberEvidence(batch, index),
						batch.evidence.scope,
						authority.groupId,
						authority.coordinatorId,
					)
				: null;
		if (!old || !current || !sameProof(old, current))
			remove.run(authority.coordinatorId, authority.groupId, row.scope_id, row.device_id);
	}
}

const REMOVAL_STATE_TABLE = "scope_membership_removal_state";

/**
 * Counts changes of access across the whole database: a device removed here, and a group's refusal
 * of this device that is stored or lifted. A cache refresh reads it before contacting the
 * coordinator and writes nothing if it changed by commit time. So no answer older than the change
 * can bring access back, whichever address or group it was asked for. 0 until the first change.
 */
export function readScopeAuthorizationRemovalGeneration(db: Database): number {
	const table = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(REMOVAL_STATE_TABLE);
	if (!table) return 0;
	const row = db.prepare(`SELECT generation FROM ${REMOVAL_STATE_TABLE} WHERE id = 1`).get() as
		| { generation: number }
		| undefined;
	return row?.generation ?? 0;
}

/**
 * Makes every refresh that began earlier discard its answer and ask again. Run it inside the
 * transaction that changes access.
 */
export function dropRefreshesUnderWay(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS ${REMOVAL_STATE_TABLE} (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		generation INTEGER NOT NULL
	)`);
	db.prepare(
		`INSERT INTO ${REMOVAL_STATE_TABLE}(id, generation) VALUES (1, 1)
		 ON CONFLICT(id) DO UPDATE SET generation = generation + 1`,
	).run();
}

/**
 * Deletes every retained proof for the devices, in every group, so the cached
 * scope authorization denies them on every coordinator scope. Membership rows
 * and other devices' proofs stay. Advancing the removal generation makes any
 * refresh that began earlier discard its answer. A refresh that starts later
 * carries the coordinator's current answer and restores what it grants.
 * Run it inside the caller's removal transaction. Returns the proofs deleted.
 */
export function endRetainedScopeAuthorization(db: Database, deviceIds: readonly string[]): number {
	if (deviceIds.length === 0) return 0;
	dropRefreshesUnderWay(db);
	if (!scopeEvidenceTableExists(db)) return 0;
	const remove = db.prepare(
		"DELETE FROM scope_membership_authorization_evidence WHERE device_id = ?",
	);
	return deviceIds.reduce((total, deviceId) => total + remove.run(deviceId).changes, 0);
}

const AUTHORITY_STATE = "scope_membership_cache_state WHERE coordinator_id = ? AND group_id = ?";

/**
 * Counts the group's answers about this device's access: each refresh that was stored without an
 * error, and each refusal that was stored. Whoever asks the coordinator reads it first, and acts on
 * the answer only if it hasn't changed. Failures and lifts don't raise it.
 */
export function readAccessRevision(db: Database, authority: Authority): number {
	const revision =
		db
			.prepare(`SELECT access_revision FROM ${AUTHORITY_STATE}`)
			.pluck()
			.get(authority.coordinatorId, authority.groupId) ?? 0;
	if (!Number.isSafeInteger(revision)) throw new Error("Access revision unavailable.");
	return revision as number;
}

/** Counts a stored refusal. Access that came back earlier has ended with it. */
export function raiseAccessRevision(db: Database, authority: Authority, now: string): void {
	db.prepare(`INSERT INTO scope_membership_cache_state(
			coordinator_id, group_id, last_refresh_at, updated_at, access_revision
		) VALUES (?, ?, ?, ?, 1)
		ON CONFLICT(coordinator_id, group_id) DO UPDATE SET
			access_revision = scope_membership_cache_state.access_revision + 1,
			access_restored_at = NULL`).run(authority.coordinatorId, authority.groupId, now, now);
}

/** Notes when the group's refusal was lifted, so that status can say whether sync ran since. */
export function recordAccessRestored(db: Database, authority: Authority, now: string): void {
	db.prepare(`UPDATE scope_membership_cache_state SET access_restored_at = ?
		WHERE coordinator_id = ? AND group_id = ?`).run(
		now,
		authority.coordinatorId,
		authority.groupId,
	);
}

/** Evidence is not a lease: freshness policy remains with the caller. Malformed storage denies. */
export function getRetainedScopeAuthorizationKey(
	db: Database,
	scope: CoordinatorScope,
	member: CoordinatorScopeMembership,
	expectedPublicKey?: string,
	expectedFingerprint?: string,
): string | null {
	return (
		getRetainedScopeAuthorizationMember(db, scope, member, expectedPublicKey, expectedFingerprint)
			?.key_id ?? null
	);
}

export function getRetainedScopeAuthorizationMember(
	db: Database,
	scope: CoordinatorScope,
	member: CoordinatorScopeMembership,
	expectedPublicKey?: string,
	expectedFingerprint?: string,
): ScopeMembershipSnapshot["items"][number] | null {
	try {
		if (!scope.coordinator_id || !scope.group_id || !scopeEvidenceTableExists(db)) return null;
		const authority = { coordinatorId: scope.coordinator_id, groupId: scope.group_id };
		const row = db
			.prepare(`SELECT evidence_json FROM scope_membership_authorization_evidence
			WHERE coordinator_id = ? AND group_id = ? AND scope_id = ? AND device_id = ?`)
			.get(authority.coordinatorId, authority.groupId, scope.scope_id, member.device_id) as
			| EvidenceRow
			| undefined;
		const proof = row && parseEvidence(row.evidence_json, authority);
		if (!proof || !matchesRows(proof, scope, member)) return null;
		const captured = proof.evidence.items[0];
		const keyId = captured?.key_id;
		if (!keyId) return null;
		if (expectedPublicKey !== undefined) {
			const parsed = parseSshEd25519PublicKeyForRevocation(expectedPublicKey);
			if (
				parsed.kind !== "ed25519" ||
				createHash("sha256").update(parsed.blob).digest("hex") !== keyId
			)
				return null;
		}
		// A pin with no stored key binds the proof through the fingerprint of the enrolled key.
		if (expectedFingerprint !== undefined) {
			const enrolledKey = captured.enrollment.public_key;
			if (
				typeof enrolledKey !== "string" ||
				fingerprintPublicKey(enrolledKey) !== expectedFingerprint
			)
				return null;
		}
		return captured;
	} catch {
		return null;
	}
}

/** Whether a refresh of the group succeeded after `time`. */
export function hasAnsweredSince(
	db: Database,
	authority: { coordinatorId: string; groupId: string },
	time: string,
): boolean {
	if (!tableExists(db, "scope_membership_cache_state")) return false;
	return !!db
		.prepare(`SELECT 1 FROM ${AUTHORITY_STATE} AND last_success_at > ?`)
		.get(authority.coordinatorId, authority.groupId, time);
}

/** The groups that accepted this device again after `time`, and haven't refused it since. */
export function groupsRestoredAfter(db: Database, time: string): string[] {
	if (!tableExists(db, "scope_membership_cache_state")) return [];
	return db
		.prepare(`SELECT DISTINCT group_id FROM scope_membership_cache_state
			WHERE access_restored_at > ? ORDER BY group_id`)
		.pluck()
		.all(time) as string[];
}

/** The coordinator and group that a Space's record names. Null for each that it doesn't. */
export function readScopeCoordinatorGroup(db: Database, scopeId: string) {
	const sql = `SELECT coordinator_id AS coordinatorId, group_id AS groupId
		FROM replication_scopes WHERE scope_id = ?`;
	const found = db.prepare(sql).get(scopeId);
	return (found ?? { coordinatorId: null, groupId: null }) as {
		readonly coordinatorId: string | null;
		readonly groupId: string | null;
	};
}
