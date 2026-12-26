import type {
	CoordinatorRequestVerifier,
	CoordinatorVerifyRequestInput,
} from "./coordinator-api.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

/** The signed request that was refused, and the stored key of the device that it names. */
export interface RefusedRequest {
	groupId: string;
	publicKey: string;
	proof: Omit<CoordinatorVerifyRequestInput, "publicKey">;
	/**
	 * What is already known. `unchecked`: nothing. `signed`: the signature matches the key.
	 * `confirmed`: a read after the signature check found the same refusal.
	 */
	state: "unchecked" | "signed" | "confirmed";
}

/** Added to a refusal, so that the device can tell which request and key it answers. */
export interface RefusalBinding {
	request_nonce: string;
	group_id: string;
	device_id: string;
	key_id: string;
}

/** Whether one device's signed refusals on one route may cause more of the added work. */
export type RefusalBudget = (key: string) => boolean;

export function refusalBudget(limiter: InMemoryRequestRateLimiter, limit: number): RefusalBudget {
	return (key) => limiter.check(`GET:bind-refusal:${key}`, limit).allowed;
}

const BOUND_ERRORS = new Set(["device_disabled", "device_removed", "device_revoked"]);

/** A block is never undone, so a blocked device only has to keep the key that was checked. */
async function enrollmentStillRefused(
	store: CoordinatorStore,
	{ groupId, publicKey, proof }: RefusedRequest,
	error: string,
): Promise<boolean> {
	const current = await store.getEnrollment(groupId, proof.deviceId, true);
	if (current?.public_key !== publicKey) return false;
	return error === "device_revoked" || current.enabled !== 1;
}

/**
 * Binds a refusal to the request that caused it. Returns null when the signature doesn't match,
 * the refusal no longer holds or a check fails. The caller then sends the refusal without it.
 * `mayCheck` limits the key ID and the second read for each refused device. It counts only
 * signed requests, because anyone could use up a limit that counts others. The signature of an
 * enabled device is also verified before any limit. A HEAD answer has no body that could carry
 * the binding.
 */
export async function bindRefusal(
	store: CoordinatorStore,
	verify: CoordinatorRequestVerifier,
	{ error, refused }: { error: string; refused?: RefusedRequest },
	mayCheck: RefusalBudget,
): Promise<RefusalBinding | null> {
	if (!refused || !BOUND_ERRORS.has(error)) return null;
	const { groupId, publicKey, proof, state } = refused;
	if (proof.method !== "GET") return null;
	try {
		if (state === "unchecked" && (await verify({ ...proof, publicKey })) !== true) return null;
		if (!mayCheck(JSON.stringify([groupId, proof.deviceId]))) return null;
		const keyId = await ed25519KeyId(publicKey);
		if (!keyId) return null;
		if (state !== "confirmed" && !(await enrollmentStillRefused(store, refused, error)))
			return null;
		return {
			request_nonce: proof.nonce,
			group_id: groupId,
			device_id: proof.deviceId,
			key_id: keyId,
		};
	} catch {
		return null;
	}
}
