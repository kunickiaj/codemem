import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
	SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import {
	COORDINATOR_SPACE_KINDS_SQL,
	ENROLLMENT_FIELDS,
	MEMBERSHIP_FIELDS,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import type { ManagedTransferScope } from "./managed-transfer-permission-contract.js";

export interface ManagedCurrentScopeInput extends ManagedTransferScope {
	readonly senderDeviceId: string;
	readonly receiverDeviceId: string;
}

const SCOPE_SQL = `SELECT ${SCOPE_FIELDS.map((field) => `s.${field}`).join(", ")},
 s.kind IN ${COORDINATOR_SPACE_KINDS_SQL} AS space_kind, g.group_id AS found_group_id,
 g.archived_at, a.scope_id AS managed_scope_id, a.coordinator_id AS managed_coordinator_id,
 a.group_id AS managed_group_id, a.revision
 FROM main.coordinator_scopes s
 LEFT JOIN main.groups g ON g.group_id = s.group_id
 LEFT JOIN main.coordinator_managed_scopes a ON a.scope_id = s.scope_id
 WHERE s.scope_id = ?`;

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

export const MAX_PAIR_VETOES = 128;
// Join outward from the projection. A broken parent must remain visible, and history on its
// own (or a projection for another Space/device) must never change this pair's result.
const VETO_SQL = `SELECT v.*, h.evidence_digest AS historical_digest, h.original_key_fingerprint,
 t.team_id AS bound_team_id, t.group_id AS team_group_id, t.bound_at AS team_bound_at,
 t.source AS team_source
 FROM main.coordinator_preserved_scope_vetoes v
 LEFT JOIN main.coordinator_team_recovery_denials h
  ON (h.coordinator_id, h.group_id, h.team_id, h.device_id, h.evidence_digest) =
     (v.coordinator_id, v.group_id, v.team_id, v.device_id, v.evidence_digest)
 LEFT JOIN main.coordinator_team_group_bindings t ON t.team_id = v.team_id
 WHERE v.scope_id = ? AND v.device_id IN (?, ?) LIMIT ${MAX_PAIR_VETOES + 1}`;

export function managedCurrentScopeStatements(
	input: ManagedCurrentScopeInput,
	options: { checkTemporaryTriggers?: true },
): AuthLinkStatement[] {
	const { groupId, scopeId, senderDeviceId, receiverDeviceId } = input;
	const pair = [senderDeviceId, receiverDeviceId];
	return [
		{
			sql: options.checkTemporaryTriggers
				? SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL
				: MANAGED_SCOPE_STORAGE_PRESENT_SQL,
			values: [],
		},
		{ sql: SCOPE_SQL, values: [scopeId] },
		{
			sql: `SELECT ${MEMBERSHIP_FIELDS.join(", ")} FROM main.coordinator_scope_memberships
			 WHERE scope_id = ? AND device_id IN (?, ?)`,
			values: [scopeId, ...pair],
		},
		{ sql: PEER_SQL, values: [groupId, ...pair] },
		{ sql: VETO_SQL, values: [scopeId, ...pair] },
	];
}
