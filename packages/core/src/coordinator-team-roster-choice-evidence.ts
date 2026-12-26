import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type ChoicePins = Omit<TeamRosterContents["deviceChoices"][number], "decision">;
type VerifiedChoice = ChoicePins & TeamRosterChoiceEvidence;

interface ChoiceEvidenceTarget extends ChoicePins {
	readonly coordinatorId: string;
	readonly groupId: string;
}

export interface TeamRosterChoiceEvidence {
	readonly identityId: string;
	readonly keyId: string;
	readonly publicKey: string;
}

interface ChoiceEvidenceRead {
	readonly sql: string;
	readonly values: readonly string[];
}

type ReadChoiceEvidence = (
	statement: ChoiceEvidenceRead,
) => TeamRosterChoiceEvidence | null | Promise<TeamRosterChoiceEvidence | null>;

const CURRENT_CHOICE_SOURCE = `FROM main.enrolled_devices e
 JOIN main.groups g ON g.group_id = e.group_id
 JOIN main.coordinator_device_ownership_bindings b ON b.device_id = e.device_id
  AND b.identity_id = e.identity_id AND b.key_id = e.key_id
 WHERE g.archived_at IS NULL AND e.enabled = 1
  AND NOT EXISTS (
    SELECT 1 FROM main.coordinator_device_revocations r
    WHERE (r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
       OR (r.subject_kind = 'ed25519_key' AND r.subject_value = b.key_id)
  )`;

export function currentTeamRosterChoiceEvidenceRead(
	target: ChoiceEvidenceTarget,
): ChoiceEvidenceRead {
	const { coordinatorId, groupId, deviceId, ownershipBindingId, keyFingerprint } = target;
	return {
		sql: `SELECT b.identity_id AS identityId, b.key_id AS keyId, e.public_key AS publicKey
		 ${CURRENT_CHOICE_SOURCE}
		 AND e.group_id = ? AND e.device_id = ? AND e.fingerprint = ?
		 AND b.coordinator_id = ? AND b.binding_id = ?`,
		values: [groupId, deviceId, keyFingerprint, coordinatorId, ownershipBindingId],
	};
}

// Reuse the active-enrollment predicate in the transaction. Bind all choices
// as one value so the number of SQL parameters stays fixed at roster size.
export function currentTeamRosterChoicesPredicate(
	groupId: string,
	coordinatorId: string,
	choices: readonly VerifiedChoice[],
): ChoiceEvidenceRead {
	return {
		sql: `NOT EXISTS (
		 SELECT 1 FROM json_each(?) AS pin
		 WHERE NOT EXISTS (
		  SELECT 1 ${CURRENT_CHOICE_SOURCE}
		  AND e.group_id = ? AND b.coordinator_id = ?
		  AND e.device_id = pin.value ->> '$.deviceId'
		  AND e.fingerprint = pin.value ->> '$.keyFingerprint'
		  AND b.binding_id = pin.value ->> '$.ownershipBindingId'
		  AND b.identity_id = pin.value ->> '$.identityId'
		  AND b.key_id = pin.value ->> '$.keyId'
		  AND e.public_key COLLATE BINARY = pin.value ->> '$.publicKey'
		 )
		)`,
		values: [JSON.stringify(choices), groupId, coordinatorId],
	};
}

/**
 * Reads current evidence for one set of pins. This check authorizes nothing
 * and does not interpret the choice decision or historical exclusions.
 */
export async function readCurrentTeamRosterChoiceEvidence(
	read: ReadChoiceEvidence,
	target: ChoiceEvidenceTarget,
): Promise<TeamRosterChoiceEvidence | null> {
	const statement = currentTeamRosterChoiceEvidenceRead(target);
	const row = await read(statement);
	return verifyTeamRosterChoiceEvidence(row, target.keyFingerprint);
}

export async function verifyTeamRosterChoiceEvidence(
	row: TeamRosterChoiceEvidence | null,
	keyFingerprint: string,
): Promise<TeamRosterChoiceEvidence | null> {
	return row && (await matchesEnrollmentKeyEvidence(row, keyFingerprint)) ? row : null;
}

export async function matchesEnrollmentKeyEvidence(
	{ publicKey, keyId }: { publicKey: unknown; keyId: unknown },
	keyFingerprint: unknown,
): Promise<boolean> {
	// The fingerprint pins exact enrolled text. The ledger and revocations use
	// the canonical key ID. Neither hash can stand in for the other.
	if (typeof publicKey !== "string" || fingerprintPublicKey(publicKey) !== keyFingerprint)
		return false;
	const canonicalId = await ed25519KeyIdForRevocation(publicKey);
	return canonicalId !== null && canonicalId === keyId;
}
