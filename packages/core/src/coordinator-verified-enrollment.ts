import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { hash, identifier } from "./coordinator-device-ownership-evidence-classify.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	ENROLLMENT_FIELDS,
	requireScopeAuthorizationRecord,
} from "./coordinator-scope-authorization.js";
import type { CoordinatorEnrollment, CoordinatorScope } from "./coordinator-store-contract.js";
import type { ManagedTransferDevicePin } from "./managed-transfer-permission-contract.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

export type EvidenceRecord = Record<string, unknown>;
type EnrollmentRow = Pick<CoordinatorEnrollment, (typeof ENROLLMENT_FIELDS)[number]> &
	EvidenceRecord;

/** The coordinator and group that an enrollment and its ownership binding must both name. */
export type EnrollmentAuthority = Pick<CoordinatorScope, "coordinator_id" | "group_id">;
export type EnrollmentDenial = "enrollment_disabled" | "device_revoked" | "device_removed";

const PEER_SQL = `SELECT ${ENROLLMENT_FIELDS.map((field) => `e.${field}`).join(", ")},
 e.key_id AS enrollment_key_id, b.device_id AS bound_device_id, b.key_id AS bound_key_id,
 b.coordinator_id AS bound_coordinator_id, b.identity_id AS bound_identity_id,
 b.binding_id, b.provenance, b.source_ref, b.bound_at,
 EXISTS (SELECT 1 FROM main.coordinator_device_revocations r
  WHERE (r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
     OR (r.subject_kind = 'ed25519_key' AND r.subject_value = b.key_id)) AS revoked,
 EXISTS (SELECT 1 FROM main.coordinator_device_removals t
  WHERE t.group_id = e.group_id AND t.lifted_at IS NULL
    AND (t.device_id = e.device_id OR t.key_id = b.key_id)) AS removed
 FROM main.enrolled_devices e
 LEFT JOIN main.coordinator_device_ownership_bindings b ON b.device_id = e.device_id
 WHERE e.group_id = ? AND e.device_id IN (?, ?)`;

/** Reads both devices' rows for `verifyEnrollment` in one statement. */
export function enrollmentPairStatement(
	groupId: string,
	deviceIds: readonly [string, string],
): AuthLinkStatement {
	return { sql: PEER_SQL, values: [groupId, ...deviceIds] };
}

/** Callers catch this and report that the evidence is unavailable. */
export function requireEvidence(condition: unknown): asserts condition {
	if (!condition) throw new Error("coordinator_evidence_unavailable");
}

function validateEnrollment(
	row: EvidenceRecord | undefined,
	deviceId: string,
	authority: EnrollmentAuthority,
) {
	requireScopeAuthorizationRecord(row, ENROLLMENT_FIELDS);
	const e = row as EnrollmentRow;
	requireEvidence(
		e.device_id === deviceId &&
			e.group_id === authority.group_id &&
			e.bound_device_id === deviceId &&
			e.bound_coordinator_id === authority.coordinator_id &&
			identifier(e.identity_id) &&
			e.bound_identity_id === e.identity_id &&
			identifier(e.binding_id) &&
			identifier(e.source_ref) &&
			identifier(e.bound_at) &&
			(e.provenance === "owner_enrollment" || e.provenance === "reviewed_legacy_migration") &&
			hash(e.fingerprint) &&
			hash(e.bound_key_id) &&
			e.enrollment_key_id === e.bound_key_id &&
			e.public_key.length <= 4096 &&
			(e.enabled === 0 || e.enabled === 1) &&
			(e.revoked === 0 || e.revoked === 1) &&
			(e.removed === 0 || e.removed === 1),
	);
	return {
		pin: {
			deviceId: e.device_id,
			identityId: e.identity_id,
			bindingId: e.binding_id,
			keyId: e.bound_key_id,
			fingerprint: e.fingerprint,
		},
		publicKey: e.public_key,
		enabled: e.enabled === 1,
		revoked: e.revoked === 1,
		removed: e.removed === 1,
	};
}

/**
 * Checks one device's enrollment against its ownership binding and recomputes its key ID.
 * Throws on missing or inconsistent evidence. A denial means that the evidence is complete
 * but the device is revoked, removed, or disabled.
 */
export async function verifyEnrollment(
	rows: readonly EvidenceRecord[],
	deviceId: string,
	authority: EnrollmentAuthority,
): Promise<{ pin: ManagedTransferDevicePin; denial: EnrollmentDenial | null }> {
	const e = validateEnrollment(
		rows.find((row) => row.device_id === deviceId),
		deviceId,
		authority,
	);
	const { pin } = e;
	const keyId = await ed25519KeyId(e.publicKey);
	requireEvidence(keyId === pin.keyId && fingerprintPublicKey(e.publicKey) === pin.fingerprint);
	if (e.revoked) return { pin, denial: "device_revoked" };
	if (e.removed) return { pin, denial: "device_removed" };
	if (!e.enabled) return { pin, denial: "enrollment_disabled" };
	return { pin, denial: null };
}
