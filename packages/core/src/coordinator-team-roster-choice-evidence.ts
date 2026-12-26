import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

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
