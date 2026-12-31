import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";

export const REQUESTS_PER_MINUTE = 120;
/** Answers to one peer that are built and not yet written. */
export const UNSENT_ANSWER_LIMIT = 4;
/** The channel gives up on a request after this long, so its answer holds no slot any more. */
export const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Limits how much one paired peer can ask of this device. The result gives a slot for an answer, or
 * null when the peer has to come back later. Release the slot once the answer is written or its
 * connection ends.
 */
export function createPeerLimits(now: () => number) {
	const rate = createInMemoryRequestRateLimiter();
	const unsent = new Map<string, Set<{ until: number }>>();
	return (peerDeviceId: string): (() => void) | null => {
		const slots = unsent.get(peerDeviceId) ?? new Set<{ until: number }>();
		unsent.set(peerDeviceId, slots);
		const time = now();
		for (const slot of slots) if (slot.until <= time) slots.delete(slot);
		if (slots.size >= UNSENT_ANSWER_LIMIT) return null;
		if (!rate.check(peerDeviceId, REQUESTS_PER_MINUTE).allowed) return null;
		const slot = { until: time + REQUEST_TIMEOUT_MS };
		slots.add(slot);
		return () => {
			slots.delete(slot);
		};
	};
}
