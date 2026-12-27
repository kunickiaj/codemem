import {
	activeEnrollmentRemoval,
	enrollmentKeyIdColumn,
	enrollmentKeyIdSql,
	type RemovalColumnSql,
	rethrowDeviceRemovedAbort,
} from "./coordinator-device-removal.js";
import { DEVICE_REVOCATION_SUBJECT_EXISTS_SQL } from "./coordinator-device-revocation.js";
import { disabledEnrollment } from "./coordinator-disabled-enrollment.js";
import { invitationRemovalFence } from "./coordinator-invitation-removal.js";
import { CoordinatorMembershipError } from "./coordinator-membership-effects.js";
import type { projectInviteGuardEvidence } from "./coordinator-project-invite-guards.js";
import type {
	CoordinatorConsumeProjectInviteInput,
	CoordinatorEnrollDeviceInput,
} from "./coordinator-store-contract.js";

export function captureLegacyProjectInviteInput(
	input: CoordinatorConsumeProjectInviteInput,
): CoordinatorConsumeProjectInviteInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_input");
	const captured: Record<string, unknown> = {};
	for (const field of [
		"token",
		"operationId",
		"deviceId",
		"publicKey",
		"fingerprint",
		"recipientActorId",
		"recipientDisplayName",
		"deviceDisplayName",
		"now",
	]) {
		const descriptor = legacyEnrollmentDescriptor(input, field);
		if (descriptor && !("value" in descriptor)) throw new Error("invalid_input");
		const value = descriptor?.value;
		if (typeof value !== "string") throw new Error("invalid_input");
		captured[field] = value;
	}
	const proof = legacyEnrollmentDescriptor(input, "joinProofVerified");
	if (proof && (!("value" in proof) || typeof proof.value !== "boolean"))
		throw new Error("invalid_input");
	captured.joinProofVerified = proof?.value === true;
	return captured as unknown as CoordinatorConsumeProjectInviteInput;
}

/** Global ownership metadata, not proof. Bind actual device ID and canonical key ID (or null). */
export const DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL = `EXISTS (
SELECT 1 FROM coordinator_device_ownership_bindings WHERE device_id = ? OR key_id = ?)`;

/** Project actor labels never prove ownership; only the target enrollment is mutated. */
export function legacyProjectInviteOwnershipEvidence(
	evidence: ReturnType<typeof projectInviteGuardEvidence>,
	subject: { groupId: string; deviceId: string; publicKey: string; storeKeyId: boolean },
	keyIds: { incoming: string | null; current: string | null },
) {
	const { deviceId } = subject;
	const disabled = disabledEnrollment({ ...subject, keyId: keyIds.incoming });
	const ownershipSql = `${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL} OR ${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL}`;
	const ownershipValues = [deviceId, keyIds.incoming, deviceId, keyIds.current];
	const guardSql = `NOT (${ownershipSql}) AND NOT ${disabled.sql}`;
	const guardValues = [...ownershipValues, ...disabled.values];
	return {
		...evidence,
		disabled,
		ownershipSql,
		ownershipValues,
		eligibilitySql: `${evidence.eligibilitySql} AND ${guardSql}`,
		eligibilityValues: [...evidence.eligibilityValues, ...guardValues],
		boundEligibilitySql: `${evidence.boundEligibilitySql} AND ${guardSql}`,
		boundEligibilityValues: [...evidence.boundEligibilityValues, ...guardValues],
	};
}

/** Bind captured public key (null for absence), group/device, then group/device/public key. */
export const LEGACY_ENROLLMENT_SOURCE_MATCH_SQL = `((? IS NULL AND NOT EXISTS (
SELECT 1 FROM enrolled_devices WHERE group_id = ? AND device_id = ?)) OR EXISTS (
SELECT 1 FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND public_key = ?))`;

/** Incoming revocation, incoming ownership, captured current ownership, then source tuple. */
const LEGACY_ENROLLMENT_GUARD_SQL = `NOT ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
AND NOT ${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL}
AND NOT ${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL}
AND ${LEGACY_ENROLLMENT_SOURCE_MATCH_SQL}`;

/** No captured enrollment: the source match holds only while no row exists. */
const legacyEnrollmentInsertSql = (
	keyId: RemovalColumnSql,
	guard: string,
) => `INSERT INTO enrolled_devices(
group_id, device_id, public_key, fingerprint, identity_id, display_name, enabled, created_at${keyId.column}
) SELECT ?, ?, ?, ?, ?, ?, 1, ?${keyId.value}
WHERE ${guard}`;

/** The captured row, an Identity that does not conflict, then the shared guard. */
const legacyEnrollmentRowGuardSql = (guard: string) => `public_key = ?
AND (? IS NULL OR identity_id IS NULL OR identity_id = ?)
AND ${guard}`;

/**
 * What an invitation acceptance may do to an enrollment that already exists: refresh a
 * row that already has the joining key. It never replaces a key, because the
 * invitations that reach this write can be used many times. Only an admin enrollment
 * or an approved join request does.
 */
function invitationRowGuardSql(input: LegacyEnrollmentWrite): string {
	const replacesKey = input.publicKey !== input.currentPublicKey;
	return input.inviteId !== undefined && replacesKey ? "0 AND " : "";
}

/** A captured enrollment: the source match holds only while the row keeps the captured key. */
const legacyEnrollmentUpdateSql = (
	keyId: RemovalColumnSql,
	rowGuard: string,
) => `UPDATE enrolled_devices SET public_key = ?, fingerprint = ?,
identity_id = COALESCE(identity_id, ?), display_name = ?, enabled = 1${keyId.assignment}
WHERE group_id = ? AND device_id = ? AND ${rowGuard}`;

/** First statement of a key text change that keeps the stored key ID value. */
const legacyKeyIdResetSql = (rowGuard: string) => `UPDATE enrolled_devices SET key_id = ''
WHERE group_id = ? AND device_id = ? AND ${rowGuard}`;

/**
 * Second statement of that change. It writes only when the reset before it changed
 * the row, and it carries every guard again. A guard that fails here raises, so the
 * transaction or batch rolls the reset back and no row keeps the empty key ID.
 */
const legacyKeyTextUpdateSql = (
	rowGuard: string,
) => `UPDATE enrolled_devices SET public_key = ?, fingerprint = ?,
identity_id = COALESCE(identity_id, ?), display_name = ?, enabled = 1, key_id = ?
WHERE group_id = ? AND device_id = ?
AND CASE WHEN changes() <> 1 THEN 0 WHEN ${rowGuard} THEN 1
ELSE json('enrollment_key_text_incomplete') END`;

/**
 * Third statement of that change, a read in the same transaction or batch. A row
 * that still passes every guard still has the captured key text, so the rewrite
 * did not change it: a trigger suppressed the reset or the rewrite without an
 * error. The read then raises, which rolls the reset back before anything commits.
 * A count read after a D1 batch would come too late for that.
 */
const legacyKeyTextCompleteSql = (
	rowGuard: string,
) => `SELECT CASE WHEN EXISTS (SELECT 1 FROM enrolled_devices
WHERE group_id = ? AND device_id = ? AND ${rowGuard})
THEN json('enrollment_key_text_incomplete') ELSE 1 END AS complete`;

/**
 * True when a write replaces the stored key text and the stored `key_id` value
 * stays the same: another text form of one canonical key, or one opaque key in
 * place of another. The stale-key trigger refuses a key text change whose key ID
 * it cannot see change, so such a write first resets the key ID to the empty
 * string and then writes the new text with the recomputed ID.
 */
export function changesKeyTextOnly(key: {
	publicKey: string;
	keyId: string | null;
	currentPublicKey: string | null;
	currentKeyId: string | null;
}): boolean {
	if (key.currentPublicKey === null || key.publicKey === key.currentPublicKey) return false;
	return enrollmentKeyIdColumn(key.keyId) === enrollmentKeyIdColumn(key.currentKeyId);
}

export interface LegacyEnrollmentWrite {
	groupId: string;
	deviceId: string;
	publicKey: string;
	fingerprint: string;
	identityId: string | null;
	displayName: string | null;
	createdAt: string;
	/** Canonical key ID of the incoming key, or null for a key that is not SSH Ed25519. */
	keyId: string | null;
	/** Public key of the enrollment read before this write, or null when none existed. */
	currentPublicKey: string | null;
	currentKeyId: string | null;
	/** False on a schema without the `key_id` column, where the key ID is not stored. */
	storeKeyId: boolean;
	/** Direct enrollment only. Invitation writers keep their current checks until their own slices. */
	checkRemoval: boolean;
	inviteId?: string;
}

export interface LegacyEnrollmentStatement {
	sql: string;
	values: (string | null)[];
	/** A read that raises on an incomplete write. It changes no row and has no count. */
	assertion?: true;
}

function legacyEnrollmentOwnershipValues(input: LegacyEnrollmentWrite) {
	const { deviceId, keyId, currentKeyId } = input;
	return [deviceId, keyId, deviceId, currentKeyId];
}

function legacyEnrollmentSourceValues(input: LegacyEnrollmentWrite) {
	const { groupId, deviceId, currentPublicKey } = input;
	return [currentPublicKey, groupId, deviceId, groupId, deviceId, currentPublicKey];
}

function legacyEnrollmentRemoval(input: LegacyEnrollmentWrite) {
	if (!input.storeKeyId || !input.checkRemoval) return null;
	const { deviceId, keyId, publicKey } = input;
	const active = activeEnrollmentRemoval({ deviceId, keyId, publicKey });
	return { sql: `NOT ${active.sql}`, values: active.values };
}

function legacyEnrollmentInvite(input: LegacyEnrollmentWrite) {
	if (input.inviteId === undefined) return null;
	return invitationRemovalFence(input.storeKeyId, { ...input, inviteId: input.inviteId });
}

export function legacyEnrollmentDenialStatement(
	input: LegacyEnrollmentWrite,
): LegacyEnrollmentStatement {
	const removal = legacyEnrollmentRemoval(input);
	const invite = legacyEnrollmentInvite(input);
	const disabled = disabledEnrollment(input);
	return {
		sql: `SELECT CASE
WHEN ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL} THEN 'device_revoked'
WHEN ${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL} OR ${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL}
THEN 'device_ownership_requires_verified_identity'
 ${invite ? `WHEN NOT (${invite.eligible.sql}) THEN COALESCE((${invite.denial.sql}), 'invite_invalid')` : ""}
 ${removal ? `WHEN NOT (${removal.sql}) THEN 'device_removed'` : ""}
WHEN ${disabled.sql} THEN 'device_disabled'
WHEN NOT ${LEGACY_ENROLLMENT_SOURCE_MATCH_SQL} THEN 'device_ownership_authorization_unavailable'
ELSE 'invite_identity_conflict' END AS denial`,
		values: [
			input.deviceId,
			input.keyId,
			...legacyEnrollmentOwnershipValues(input),
			...(invite ? [...invite.eligible.values, ...invite.denial.values] : []),
			...(removal?.values ?? []),
			...disabled.values,
			...legacyEnrollmentSourceValues(input),
		],
	};
}

/**
 * The enrollment write: an INSERT when no enrollment was captured, an UPDATE
 * when one was, and two UPDATEs followed by a completion assertion for a key
 * text change that keeps the key ID value (see changesKeyTextOnly). The
 * enrollment triggers abort an insert over an existing row, so this table takes
 * no ON CONFLICT clause. Every statement pins the captured source, and a source
 * that moved leaves it without effect. The caller runs the statements in order
 * in one transaction or atomic batch and reads the outcome of the writes with
 * legacyEnrollmentWritten.
 */
export function legacyEnrollmentWriteStatements(
	input: LegacyEnrollmentWrite,
): LegacyEnrollmentStatement[] {
	const { groupId, deviceId, currentPublicKey } = input;
	const removal = legacyEnrollmentInvite(input)?.eligible ?? legacyEnrollmentRemoval(input);
	const disabled = disabledEnrollment(input);
	const guard = `${LEGACY_ENROLLMENT_GUARD_SQL} AND NOT ${disabled.sql}${removal ? ` AND (${removal.sql})` : ""}`;
	const guards = [
		deviceId,
		input.keyId,
		...legacyEnrollmentOwnershipValues(input),
		...legacyEnrollmentSourceValues(input),
		...disabled.values,
		...(removal?.values ?? []),
	];
	const keyIdSql = enrollmentKeyIdSql(input.storeKeyId);
	const keyIdValues = input.storeKeyId ? [enrollmentKeyIdColumn(input.keyId)] : [];
	if (currentPublicKey === null) {
		return [
			{
				sql: legacyEnrollmentInsertSql(keyIdSql, guard),
				values: [
					groupId,
					deviceId,
					input.publicKey,
					input.fingerprint,
					input.identityId,
					input.displayName,
					input.createdAt,
					...keyIdValues,
					...guards,
				],
			},
		];
	}
	const row = [groupId, deviceId, currentPublicKey, input.identityId, input.identityId, ...guards];
	const rowGuard = `${invitationRowGuardSql(input)}${legacyEnrollmentRowGuardSql(guard)}`;
	const assignments = [input.publicKey, input.fingerprint, input.identityId, input.displayName];
	if (input.storeKeyId && changesKeyTextOnly(input)) {
		return [
			{ sql: legacyKeyIdResetSql(rowGuard), values: row },
			{ sql: legacyKeyTextUpdateSql(rowGuard), values: [...assignments, ...keyIdValues, ...row] },
			{ sql: legacyKeyTextCompleteSql(rowGuard), values: row, assertion: true },
		];
	}
	return [
		{
			sql: legacyEnrollmentUpdateSql(keyIdSql, rowGuard),
			values: [...assignments, ...keyIdValues, ...row],
		},
	];
}

type LegacyEnableInput = {
	groupId: string;
	deviceId: string;
	publicKey: string | null;
	keyId: string | null;
	storeKeyId: boolean;
};

/**
 * True when an ownership record of the device ID or key describes something else than this
 * enrollment: another device, another key, or another person than the one the enrollment
 * names. Turning a device on writes none of those, so a record that agrees doesn't stop it.
 */
function conflictingOwnership({ groupId, deviceId, keyId }: LegacyEnableInput) {
	return {
		sql: `EXISTS (SELECT 1 FROM coordinator_device_ownership_bindings b
WHERE (b.device_id = ? OR b.key_id = ?) AND NOT EXISTS (
SELECT 1 FROM enrolled_devices e WHERE e.group_id = ? AND e.device_id = ?
AND b.device_id = e.device_id AND b.key_id = ?
AND (e.identity_id IS NULL OR e.identity_id = b.identity_id)))`,
		values: [deviceId, keyId, groupId, deviceId, keyId],
	};
}

/** The one enrollment that may be turned on: this group, device and key, with nothing against it. */
function enableableEnrollment(input: LegacyEnableInput): LegacyEnrollmentStatement {
	const { groupId, deviceId, publicKey, keyId, storeKeyId } = input;
	const removal = storeKeyId ? activeEnrollmentRemoval(input) : null;
	const ownership = conflictingOwnership(input);
	return {
		sql: `group_id = ? AND device_id = ? AND public_key = ?
AND NOT ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
AND NOT ${ownership.sql}${removal ? ` AND NOT ${removal.sql}` : ""}`,
		values: [
			groupId,
			deviceId,
			publicKey,
			deviceId,
			keyId,
			...ownership.values,
			...(removal?.values ?? []),
		],
	};
}

export function legacyEnableWriteStatement(input: LegacyEnableInput): LegacyEnrollmentStatement {
	const storedKey = enrollmentKeyIdSql(input.storeKeyId);
	const target = enableableEnrollment(input);
	return {
		sql: `UPDATE enrolled_devices SET enabled = 1${storedKey.assignment}
WHERE ${target.sql}`,
		values: [...(input.storeKeyId ? [enrollmentKeyIdColumn(input.keyId)] : []), ...target.values],
	};
}

/** The highest membership epoch that clients accept. They reject a Space's member list above it. */
export const MAX_SCOPE_EPOCH = Number.MAX_SAFE_INTEGER;

/**
 * Advances the epoch of the device's active memberships in the group's Spaces by one. Goes
 * before the write that turns the device on, and writes nothing unless that write turns on a
 * device that is off.
 *
 * A client that refreshed while the device was off saved its membership as revoked at the
 * current epoch. It accepts the device again only at a later epoch, and until then it rejects
 * the whole member list of every Space the device is in.
 *
 * A membership behind its Space's epoch gives no access, so it keeps its epoch.
 */
export function enableMembershipEpochStatement(
	input: LegacyEnableInput,
	now: string,
): LegacyEnrollmentStatement {
	const target = enableableEnrollment(input);
	return {
		sql: `UPDATE coordinator_scope_memberships AS m
SET membership_epoch = m.membership_epoch + 1, updated_at = ?
WHERE m.device_id = ? AND m.status = 'active' AND m.membership_epoch < ${MAX_SCOPE_EPOCH}
AND EXISTS (SELECT 1 FROM coordinator_scopes s WHERE s.scope_id = m.scope_id
  AND s.group_id = ? AND m.membership_epoch >= s.membership_epoch)
AND EXISTS (SELECT 1 FROM enrolled_devices WHERE enabled <> 1 AND ${target.sql})`,
		values: [now, input.deviceId, input.groupId, ...target.values],
	};
}

export function legacyEnableDenialStatement(input: LegacyEnableInput): LegacyEnrollmentStatement {
	const { deviceId, keyId, publicKey, storeKeyId } = input;
	const removal = storeKeyId ? activeEnrollmentRemoval(input) : null;
	const ownership = publicKey === null ? null : conflictingOwnership(input);
	return {
		// Revocation alone has historically returned false. Name it when it outranks removal.
		sql: `SELECT CASE
WHEN removed AND revoked THEN 'device_revoked'
WHEN owned AND NOT revoked THEN 'device_ownership_requires_verified_identity'
WHEN removed THEN 'device_removed'
ELSE 'invite_identity_conflict' END AS denial
FROM (SELECT ${removal?.sql ?? "0"} AS removed,
${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL} AS revoked,
${ownership?.sql ?? "0"} AS owned)`,
		values: [...(removal?.values ?? []), deviceId, keyId, ...(ownership?.values ?? [])],
	};
}

export function legacyEnableDenied(row: unknown): false {
	const denial = legacyDeviceDenial(row);
	if (denial !== "invite_identity_conflict") throw new Error(denial);
	return false;
}

/**
 * True when every write changed its row, false when none did. Anything else is
 * not a result this writer can produce. The completion assertion has already
 * rolled back a reset that its rewrite did not follow.
 */
export function legacyEnrollmentWritten(changes: readonly number[]): boolean {
	if (changes.every((count) => count === 1)) return true;
	if (changes.every((count) => count === 0)) return false;
	throw new Error("device_ownership_authorization_unavailable");
}

export function captureLegacyEnrollmentPublicKey(row: unknown): string | null {
	if (row === null) return null;
	if (!row || typeof row !== "object")
		throw new Error("device_ownership_authorization_unavailable");
	const descriptor = Object.getOwnPropertyDescriptor(row, "public_key");
	if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") {
		throw new Error("device_ownership_authorization_unavailable");
	}
	return descriptor.value;
}

export function captureLegacyEnrollment(
	groupId: string,
	input: CoordinatorEnrollDeviceInput,
): CoordinatorEnrollDeviceInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_input");
	const captured: Record<string, unknown> = {};
	for (const field of ["deviceId", "publicKey", "fingerprint", "identityId", "displayName"]) {
		const descriptor = legacyEnrollmentDescriptor(input, field);
		if (descriptor && !("value" in descriptor)) throw new Error("invalid_input");
		captured[field] = descriptor?.value;
	}
	assertLegacyDeviceScope(groupId, captured.deviceId);
	if (
		typeof captured.publicKey !== "string" ||
		typeof captured.fingerprint !== "string" ||
		(captured.identityId != null && typeof captured.identityId !== "string") ||
		(captured.displayName != null && typeof captured.displayName !== "string")
	)
		throw new Error("invalid_input");
	return captured as unknown as CoordinatorEnrollDeviceInput;
}

function legacyEnrollmentDescriptor(input: object, field: string): PropertyDescriptor | undefined {
	try {
		return Object.getOwnPropertyDescriptor(input, field);
	} catch {
		throw new Error("invalid_input");
	}
}

export function assertLegacyDeviceScope(groupId: unknown, deviceId: unknown): void {
	if (typeof groupId !== "string" || typeof deviceId !== "string") throw new Error("invalid_input");
}

export function legacyDeviceWriteChanges(result: unknown): number {
	if (!result || typeof result !== "object" || ("success" in result && result.success === false)) {
		throw new Error("device_ownership_authorization_unavailable");
	}
	let changes: unknown;
	if (
		"meta" in result &&
		result.meta &&
		typeof result.meta === "object" &&
		"changes" in result.meta
	) {
		changes = result.meta.changes;
	}
	if (typeof changes !== "number" || !Number.isSafeInteger(changes) || changes < 0 || changes > 1) {
		throw new Error("device_ownership_authorization_unavailable");
	}
	return changes;
}

export function legacyDeviceDenial(row: unknown): string {
	if (
		row &&
		typeof row === "object" &&
		!("success" in row && row.success === false) &&
		"denial" in row
	) {
		const denial = row.denial;
		if (
			denial === "device_revoked" ||
			denial === "device_removed" ||
			denial === "device_disabled" ||
			denial === "device_ownership_requires_verified_identity" ||
			denial === "invite_invalid" ||
			denial === "invite_identity_conflict"
		)
			return denial;
	}
	throw new Error("device_ownership_authorization_unavailable");
}

export function legacyDeviceAuthorizationFailure(error: unknown): never {
	rethrowDeviceRemovedAbort(error);
	if (error instanceof CoordinatorMembershipError) throw error;
	if (
		error instanceof Error &&
		[
			"device_revoked",
			"device_disabled",
			"device_ownership_requires_verified_identity",
			"invite_invalid",
			"invite_identity_conflict",
		].includes(error.message)
	)
		throw error;
	throw new Error("device_ownership_authorization_unavailable");
}
