/* "Remove from this device" for one pre-Spaces copy. The first request returns the current copy
 * to confirm, and the second removes exactly that copy. Neither ever uses the Forget endpoint. */

import type { LocalCopyRemovalResponse } from "@codemem/core/feed-contract";
import { payloadError, readJsonPayload } from "./internal";

type ReadyResponse = Extract<LocalCopyRemovalResponse, { status: "ready" }>;
export type PreparedLocalCopyRemoval = Omit<ReadyResponse, "status">;

const isHash = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

const REASONS = new Map([
	["not_found", "This memory is no longer available. Refresh the page to update the Feed."],
	[
		"changed",
		"This memory changed after the Feed loaded. Nothing was removed. Refresh the page and review it before you try again.",
	],
	["not_eligible", "This memory can no longer be removed from this device only."],
	[
		"local_viewer_required",
		"Memories can be removed only in a Viewer that other computers can't reach. Nothing was removed.",
	],
	["busy", "Codemem is saving other changes. Nothing was removed. Try again."],
]);

const PREPARE_FAILED = "Could not check this memory. Nothing was removed. Try again.";
// The answer may have been lost after the removal, so this doesn't claim the memory is still there.
const REMOVE_FAILED =
	"Could not confirm that the memory was removed. Refresh the page to check, then try again if it's still there.";

async function send(body: Record<string, unknown>, failure: string) {
	let response: Response;
	let payload: Partial<LocalCopyRemovalResponse>;
	try {
		response = await fetch("/api/memories/remove-local-copy", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			signal: AbortSignal.timeout(30_000),
			body: JSON.stringify(body),
		});
		({ payload } = await readJsonPayload<Partial<LocalCopyRemovalResponse>>(response));
	} catch {
		throw new Error(failure);
	}
	if (!response.ok) throw new Error(REASONS.get(payloadError(payload) ?? "") ?? failure);
	return payload;
}

/** The current copy and its confirmation, or null when it was already removed. */
export async function prepareLocalCopyRemoval(
	memoryId: number,
	revision: string,
): Promise<PreparedLocalCopyRemoval | null> {
	const answer = await send({ memory_id: memoryId, revision }, PREPARE_FAILED);
	if (answer?.status === "already_removed") return null;
	if (
		answer?.status !== "ready" ||
		!isHash(answer.confirmation) ||
		!isHash(answer.revision) ||
		typeof answer.memory?.title !== "string"
	)
		throw new Error(PREPARE_FAILED);
	return { confirmation: answer.confirmation, revision: answer.revision, memory: answer.memory };
}

export async function removeLocalCopy(memoryId: number, confirmation: string): Promise<void> {
	const answer = await send({ memory_id: memoryId, confirmation }, REMOVE_FAILED);
	if (answer?.status !== "removed" && answer?.status !== "already_removed")
		throw new Error(REMOVE_FAILED);
}
