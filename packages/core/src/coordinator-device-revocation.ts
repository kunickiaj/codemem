import { isAuthControllerId } from "./coordinator-auth-controller.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { endBlockedAccess, NO_GROUP_ADOPTED } from "./coordinator-device-block-access.js";
import { hashEd25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	ed25519KeyIdForRevocation,
	parseSshEd25519PublicKeyForRevocation,
} from "./coordinator-ed25519-key-id-compat.js";
import { groupAccessStorage, spaceManagement } from "./coordinator-group-access-gate.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

export interface CoordinatorDeviceRevocationRecord {
	readonly subject_kind: "device_id" | "ed25519_key";
	readonly subject_value: string;
	readonly revocation_id: string;
	readonly evidence_group_id: string;
	readonly evidence_device_id: string;
	readonly evidence_public_key: string;
	readonly evidence_fingerprint: string;
	readonly actor_id: string | null;
	readonly created_at: string;
}

export type CoordinatorDeviceRevocationEvidenceKind = "enrollment" | "removal_tombstone";
export interface CoordinatorDeviceRevocationEvidence {
	groupId: string;
	deviceId: string;
	publicKey: string;
	fingerprint: string;
}
export interface CoordinatorCreateDeviceRevocationInput
	extends CoordinatorDeviceRevocationEvidence {
	/** Existing internal callers supply enrollment evidence. */
	evidenceKind?: CoordinatorDeviceRevocationEvidenceKind;
	/** Opt-in compound Block constraint, copied from the verified Remove receipt. */
	requiredRemovalId?: string;
	/** Audit evidence only; this internal capability requires a trusted caller. */
	actorId?: string | null;
}
export interface CoordinatorListDeviceRevocationsInput {
	deviceId?: string;
	publicKey?: string;
}
export interface CoordinatorRecordAuthorizedNonceInput {
	groupId: string;
	deviceId: string;
	publicKey: string;
	nonce: string;
	createdAt: string;
}
export type CoordinatorCreateDeviceRevocationResult =
	| { kind: "revoked"; records: CoordinatorDeviceRevocationRecord[] }
	| { kind: "rejected"; error: "invalid_input" | "enrollment_mismatch" };
export type CoordinatorAuthorizedNonceResult =
	| "recorded"
	| "nonce_replay"
	| "device_revoked"
	| "unknown_device"
	| "device_disabled"
	| "group_not_found"
	| "group_archived";

export interface CoordinatorDeviceRevocationStore {
	getDeviceRevocationTombstone(
		groupId: string,
		deviceId: string,
		requiredRemovalId?: string,
	): Promise<CoordinatorDeviceRevocationEvidence | null>;
	createDeviceRevocation(
		input: CoordinatorCreateDeviceRevocationInput,
	): Promise<CoordinatorCreateDeviceRevocationResult>;
	listDeviceRevocations(
		input: CoordinatorListDeviceRevocationsInput,
	): Promise<CoordinatorDeviceRevocationRecord[]>;
	recordAuthorizedNonce(
		input: CoordinatorRecordAuthorizedNonceInput,
	): Promise<CoordinatorAuthorizedNonceResult>;
	/** Every revoked subject, for marking listings. Stores without it report no revocations. */
	listRevokedSubjects?(): Promise<CoordinatorRevokedSubject[]>;
}

export interface CoordinatorRevokedSubject {
	readonly subject_kind: "device_id" | "ed25519_key";
	readonly subject_value: string;
}

/** Above this many subjects the read throws, and listings stay unmarked rather than read further. */
export const REVOKED_SUBJECT_LIST_LIMIT = 5_000;

export const DEVICE_REVOCATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coordinator_device_revocations (
  subject_kind TEXT NOT NULL CHECK(subject_kind IN ('device_id', 'ed25519_key')),
  subject_value TEXT NOT NULL CHECK(
    (subject_kind = 'device_id' AND length(subject_value) BETWEEN 1 AND 256) OR
    (subject_kind = 'ed25519_key' AND length(subject_value) = 64
      AND subject_value NOT GLOB '*[^a-f0-9]*')),
  revocation_id TEXT NOT NULL,
  evidence_group_id TEXT NOT NULL,
  evidence_device_id TEXT NOT NULL,
  evidence_public_key TEXT NOT NULL,
  evidence_fingerprint TEXT NOT NULL,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_kind, subject_value)
);
`;

interface RevocationStatement {
	sql: string;
	values: (string | null)[];
	read?: boolean;
}
export interface DeviceRevocationBackend {
	/** All statements, including reads, execute in one transaction. */
	batch(statements: RevocationStatement[]): Promise<unknown[]>;
	all(statement: RevocationStatement): Promise<unknown>;
}

const INVALID_SCALAR = Symbol("invalid_input");
function own(input: unknown, key: string): unknown {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(input, key);
	if (!descriptor) return undefined;
	return "value" in descriptor ? descriptor.value : INVALID_SCALAR;
}
function exactText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !value.includes("\0");
}
function captureRevocation(input: unknown): Readonly<CapturedRevocation> | null {
	const groupId = own(input, "groupId"),
		deviceId = own(input, "deviceId");
	const publicKey = own(input, "publicKey"),
		fingerprint = own(input, "fingerprint");
	const actorId = own(input, "actorId") ?? null;
	const suppliedKind = own(input, "evidenceKind");
	const evidenceKind = suppliedKind === undefined ? "enrollment" : suppliedKind;
	const requiredRemovalId = own(input, "requiredRemovalId");
	if (
		!isAuthControllerId(groupId) ||
		!isAuthControllerId(deviceId) ||
		!exactText(publicKey) ||
		!exactText(fingerprint) ||
		(evidenceKind !== "enrollment" && evidenceKind !== "removal_tombstone") ||
		(requiredRemovalId !== undefined &&
			(!isAuthControllerId(requiredRemovalId) || evidenceKind !== "removal_tombstone")) ||
		(actorId !== null && !isAuthControllerId(actorId))
	)
		return null;
	return Object.freeze({
		groupId,
		deviceId,
		publicKey,
		fingerprint,
		actorId,
		evidenceKind,
		requiredRemovalId,
	});
}
type CapturedRevocation = Required<
	Omit<CoordinatorCreateDeviceRevocationInput, "requiredRemovalId">
> &
	Pick<CoordinatorCreateDeviceRevocationInput, "requiredRemovalId">;
function captureNonce(input: unknown): Readonly<CoordinatorRecordAuthorizedNonceInput> {
	const groupId = own(input, "groupId"),
		deviceId = own(input, "deviceId");
	const publicKey = own(input, "publicKey"),
		nonce = own(input, "nonce");
	const createdAt = own(input, "createdAt");
	if (
		!exactText(groupId) ||
		!exactText(deviceId) ||
		!exactText(publicKey) ||
		!exactText(nonce) ||
		!exactText(createdAt)
	)
		throw new Error("invalid_input");
	return Object.freeze({ groupId, deviceId, publicKey, nonce, createdAt });
}
function resultRows<T>(result: unknown): T[] {
	if (
		!result ||
		typeof result !== "object" ||
		("success" in result && result.success === false) ||
		!("results" in result) ||
		!Array.isArray(result.results)
	)
		throw new Error("device_revocation_incomplete");
	return result.results as T[];
}
function resultChanges(result: unknown): number {
	if (
		!result ||
		typeof result !== "object" ||
		("success" in result && result.success === false) ||
		!("meta" in result) ||
		!result.meta ||
		typeof result.meta !== "object" ||
		!("changes" in result.meta) ||
		!Number.isSafeInteger(result.meta.changes) ||
		(result.meta.changes as number) < 0
	)
		throw new Error("device_revocation_incomplete");
	return result.meta.changes as number;
}

function incompleteResult(): never {
	throw new Error("device_revocation_incomplete");
}

const CURRENT_TUPLE_SQL = `SELECT 1 FROM main.enrolled_devices
WHERE group_id = ? AND device_id = ? AND public_key = ? AND fingerprint = ?`;
// Enrollment in the requested group has precedence, even if its key differs.
const ACTIVE_TOMBSTONE_SQL = `FROM main.coordinator_device_removals t
WHERE t.group_id = ? AND t.device_id = ? AND t.lifted_at IS NULL
AND NOT EXISTS (SELECT 1 FROM main.enrolled_devices e
  WHERE e.group_id = t.group_id AND e.device_id = t.device_id)`;
const CURRENT_TOMBSTONE_TUPLE_SQL = `SELECT 1 ${ACTIVE_TOMBSTONE_SQL}
AND t.public_key = ? AND t.fingerprint = ?`;
/** Bind the device ID and derived canonical key ID (or null), in that order. */
export const DEVICE_REVOCATION_SUBJECT_EXISTS_SQL = `EXISTS (
SELECT 1 FROM coordinator_device_revocations WHERE
(subject_kind = 'device_id' AND subject_value = ?) OR
(subject_kind = 'ed25519_key' AND subject_value = ?))`;
const SUBJECTS_SQL = `SELECT * FROM main.coordinator_device_revocations WHERE
(subject_kind = 'device_id' AND subject_value = ?) OR
(subject_kind = 'ed25519_key' AND subject_value = ?)
ORDER BY subject_kind, subject_value`;
const NONCE_CONTEXT_SQL = `WITH input(group_id, device_id, public_key, nonce, created_at, key_id)
AS (VALUES (?, ?, ?, ?, ?, ?))`;
const REVOKED_SQL = `EXISTS (SELECT 1 FROM coordinator_device_revocations r WHERE
(r.subject_kind = 'device_id' AND r.subject_value = i.device_id) OR
(r.subject_kind = 'ed25519_key' AND r.subject_value = i.key_id))`;
const AUTHORIZED_NONCE_SQL = `${NONCE_CONTEXT_SQL}
INSERT INTO request_nonces(device_id, nonce, created_at)
SELECT i.device_id, i.nonce, i.created_at FROM input i
JOIN enrolled_devices e ON e.group_id = i.group_id AND e.device_id = i.device_id
JOIN groups g ON g.group_id = i.group_id
WHERE e.public_key = i.public_key AND e.enabled = 1 AND g.archived_at IS NULL
AND NOT ${REVOKED_SQL}
ON CONFLICT(device_id, nonce) DO NOTHING`;
const NONCE_CLASSIFY_SQL = `${NONCE_CONTEXT_SQL}
SELECT CASE
WHEN ${REVOKED_SQL} THEN 'device_revoked'
WHEN g.group_id IS NULL THEN 'group_not_found'
WHEN g.archived_at IS NOT NULL THEN 'group_archived'
WHEN e.device_id IS NULL OR e.public_key != i.public_key THEN 'unknown_device'
WHEN e.enabled != 1 THEN 'device_disabled'
ELSE 'nonce_replay' END AS status
FROM input i LEFT JOIN groups g ON g.group_id = i.group_id
LEFT JOIN enrolled_devices e ON e.group_id = i.group_id AND e.device_id = i.device_id`;

const tupleOf = (input: CapturedRevocation) => [
	input.groupId,
	input.deviceId,
	input.publicKey,
	input.fingerprint,
];

/** Selects a row while the enrollment or removal that the request names is still there. */
function evidenceStatement(input: CapturedRevocation) {
	const tuple = tupleOf(input);
	let evidenceSql =
		input.evidenceKind === "enrollment" ? CURRENT_TUPLE_SQL : CURRENT_TOMBSTONE_TUPLE_SQL;
	const evidenceValues = [...tuple];
	if (input.requiredRemovalId !== undefined) {
		evidenceSql += " AND t.removal_id = ?";
		evidenceValues.push(input.requiredRemovalId);
	}
	return { sql: evidenceSql, values: evidenceValues };
}

function revocationStatements(
	input: CapturedRevocation,
	keyId: string | null,
	now: string,
): RevocationStatement[] {
	const tuple = tupleOf(input);
	const { sql: evidenceSql, values: evidenceValues } = evidenceStatement(input);
	const subjects = [{ kind: "device_id", value: input.deviceId }];
	if (keyId) subjects.push({ kind: "ed25519_key", value: keyId });
	const revocationId = globalThis.crypto.randomUUID();
	const writes = subjects.map(({ kind, value }) => ({
		sql: `INSERT INTO main.coordinator_device_revocations(subject_kind, subject_value, revocation_id,
evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, actor_id, created_at)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${evidenceSql})
ON CONFLICT(subject_kind, subject_value) DO NOTHING`,
		values: [kind, value, revocationId, ...tuple, input.actorId, now, ...evidenceValues],
	}));
	return [
		{ sql: evidenceSql, values: evidenceValues, read: true },
		...writes,
		{ sql: SUBJECTS_SQL, values: [input.deviceId, keyId], read: true },
	];
}

/** Internal storage capability only. Creation and retries require the exact evidence source. */
export class DeviceRevocationOperations implements CoordinatorDeviceRevocationStore {
	constructor(
		private readonly backend: DeviceRevocationBackend,
		private readonly clock: () => number = Date.now,
		private readonly storage: StorageLayoutOptions = {},
	) {}

	async getDeviceRevocationTombstone(
		groupId: string,
		deviceId: string,
		requiredRemovalId?: string,
	): Promise<CoordinatorDeviceRevocationEvidence | null> {
		if (
			!isAuthControllerId(groupId) ||
			!isAuthControllerId(deviceId) ||
			(requiredRemovalId !== undefined && !isAuthControllerId(requiredRemovalId))
		)
			throw new Error("invalid_input");
		try {
			const rows = resultRows<CoordinatorDeviceRevocationEvidence>(
				await this.backend.all({
					sql: `SELECT t.group_id AS groupId, t.device_id AS deviceId,
t.public_key AS publicKey, t.fingerprint ${ACTIVE_TOMBSTONE_SQL}${requiredRemovalId === undefined ? "" : " AND t.removal_id = ?"} LIMIT 2`,
					values:
						requiredRemovalId === undefined
							? [groupId, deviceId]
							: [groupId, deviceId, requiredRemovalId],
					read: true,
				}),
			);
			if (rows.length > 1) throw new Error("device_revocation_incomplete");
			return rows[0] ?? null;
		} catch (error) {
			// A pre-removal schema can still revoke an enrolled device.
			if (
				error instanceof Error &&
				/^(?:D1_ERROR: )?no such table: (?:main\.)?coordinator_device_removals(?:: SQLITE_ERROR)?$/u.test(
					error.message,
				)
			)
				return null;
			return incompleteResult();
		}
	}

	/** See `BlockedDevice.checkedKeys`. */
	private async checkedKeys(keyId: string | null): Promise<string> {
		const enrollments = resultRows<{ public_key: string }>(
			await this.backend.all({
				sql: "SELECT DISTINCT public_key FROM main.enrolled_devices WHERE key_id = ?",
				values: [keyId],
				read: true,
			}),
		);
		const checked = await Promise.all(
			enrollments.map(async ({ public_key }) => {
				const hasKey = (await ed25519KeyIdForRevocation(public_key)) === keyId;
				return [public_key, hasKey ? 1 : 0];
			}),
		);
		return JSON.stringify(checked);
	}

	/** What ends the blocked device's access, after a check that the storage hasn't changed. */
	private async accessStatements(
		input: CapturedRevocation,
		keyId: string | null,
		now: string,
	): Promise<RevocationStatement[]> {
		const first = async ({ sql, values }: AuthLinkStatement) =>
			resultRows(
				await this.backend.all({ sql, values: values as (string | null)[], read: true }),
			)[0];
		const stored = (await first(groupAccessStorage(this.storage))) as { storage: string };
		const layout = stored?.storage;
		const { managesSpaces, state, guard } = await spaceManagement(first, layout, this.storage);
		const check = { ...guard, read: true } as RevocationStatement;
		if (!managesSpaces) return [check];
		if (state !== "adopted")
			return [check, { ...NO_GROUP_ADOPTED, read: true } as RevocationStatement];
		const { deviceId, publicKey, actorId } = input;
		const { writes, complete } = endBlockedAccess(
			{
				deviceId,
				publicKey,
				keyId,
				checkedKeys: await this.checkedKeys(keyId),
				evidence: evidenceStatement(input),
			},
			{ commitId: globalThis.crypto.randomUUID(), actorId, now },
		);
		return [check, ...writes, { ...complete, read: true }] as RevocationStatement[];
	}

	/**
	 * Records the block and ends the access in one batch. When that fails, the block goes on
	 * record alone. The caller then has to report a failure, and repeating the block ends the access.
	 */
	private async record(input: CapturedRevocation, keyId: string | null) {
		const now = new Date(this.clock()).toISOString();
		const record = revocationStatements(input, keyId, now);
		try {
			const batch = [...record, ...(await this.accessStatements(input, keyId, now))];
			const results = await this.backend.batch(batch);
			if (results.length !== batch.length) return incompleteResult();
			return { results: results.slice(0, record.length), accessEnded: true };
		} catch {
			const results = await this.backend.batch(record).catch(incompleteResult);
			if (results.length !== record.length) return incompleteResult();
			return { results, accessEnded: false };
		}
	}

	async createDeviceRevocation(
		raw: CoordinatorCreateDeviceRevocationInput,
	): Promise<CoordinatorCreateDeviceRevocationResult> {
		const input = captureRevocation(raw);
		if (!input) return { kind: "rejected", error: "invalid_input" };
		const keyId = await ed25519KeyIdForRevocation(input.publicKey);
		if (input.evidenceKind === "removal_tombstone" && !keyId)
			return { kind: "rejected", error: "invalid_input" };
		const { results, accessEnded } = await this.record(input, keyId);
		for (const result of results.slice(1, -1)) resultChanges(result);
		// The first attempt may have been committed, so its evidence can't be called wrong any more.
		if (!accessEnded) return incompleteResult();
		if (resultRows(results[0]).length === 0)
			return { kind: "rejected", error: "enrollment_mismatch" };
		const records = resultRows<CoordinatorDeviceRevocationRecord>(results.at(-1));
		if (
			!records.some((r) => r.subject_kind === "device_id" && r.subject_value === input.deviceId) ||
			(keyId && !records.some((r) => r.subject_kind === "ed25519_key" && r.subject_value === keyId))
		)
			throw new Error("device_revocation_incomplete");
		return { kind: "revoked", records };
	}

	async listDeviceRevocations(
		input: CoordinatorListDeviceRevocationsInput,
	): Promise<CoordinatorDeviceRevocationRecord[]> {
		const deviceId = own(input, "deviceId"),
			publicKey = own(input, "publicKey");
		if (
			(deviceId !== undefined && !isAuthControllerId(deviceId)) ||
			(publicKey !== undefined && !exactText(publicKey)) ||
			(deviceId === undefined && publicKey === undefined)
		)
			throw new Error("invalid_input");
		const keyId =
			publicKey === undefined ? null : await ed25519KeyIdForRevocation(publicKey as string);
		return resultRows<CoordinatorDeviceRevocationRecord>(
			await this.backend
				.all({
					sql: SUBJECTS_SQL,
					values: [(deviceId as string | undefined) ?? null, keyId],
					read: true,
				})
				.catch(incompleteResult),
		);
	}

	async listRevokedSubjects(): Promise<CoordinatorRevokedSubject[]> {
		const rows = resultRows<CoordinatorRevokedSubject>(
			await this.backend
				.all({
					sql: `SELECT subject_kind, subject_value FROM coordinator_device_revocations
ORDER BY subject_kind, subject_value LIMIT ?`,
					values: [String(REVOKED_SUBJECT_LIST_LIMIT + 1)],
					read: true,
				})
				.catch(incompleteResult),
		);
		if (rows.length > REVOKED_SUBJECT_LIST_LIMIT) throw new Error("device_revocation_incomplete");
		return rows;
	}

	async recordAuthorizedNonce(
		raw: CoordinatorRecordAuthorizedNonceInput,
	): Promise<CoordinatorAuthorizedNonceResult> {
		const input = captureNonce(raw);
		const parsedKey = parseSshEd25519PublicKeyForRevocation(input.publicKey);
		if (parsedKey.kind === "malformed_ed25519") return "unknown_device";
		const keyId = await hashEd25519KeyId(parsedKey);
		const values = [
			input.groupId,
			input.deviceId,
			input.publicKey,
			input.nonce,
			input.createdAt,
			keyId,
		];
		const results = await this.backend
			.batch([
				{ sql: AUTHORIZED_NONCE_SQL, values },
				{ sql: NONCE_CLASSIFY_SQL, values, read: true },
			])
			.catch(incompleteResult);
		if (results.length !== 2) throw new Error("device_revocation_incomplete");
		const changes = resultChanges(results[0]);
		const rows = resultRows<{ status: CoordinatorAuthorizedNonceResult }>(results[1]);
		if (rows.length !== 1 || changes > 1) throw new Error("device_revocation_incomplete");
		if (changes === 1) return "recorded";
		const status = rows[0]?.status;
		if (
			!status ||
			![
				"nonce_replay",
				"device_revoked",
				"unknown_device",
				"device_disabled",
				"group_not_found",
				"group_archived",
			].includes(status)
		)
			throw new Error("device_revocation_incomplete");
		return status;
	}
}
