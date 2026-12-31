import type { MemoryStore } from "@codemem/core";
import {
	EXCHANGE_PATH_PREFIX,
	type ExchangeReply,
	type ExchangeSearchWork,
	type ExchangeServer,
	updateExchangeSearch,
} from "@codemem/core/internal/relay-runtime";
import type { SyncChannelRequest, SyncChannelResponse } from "./sync-channel-dispatch.js";

/** The kind of exchange request, or null for a request that is none. */
export function exchangeKind({ method, target }: SyncChannelRequest): string | null {
	if (method !== "POST" || !target.startsWith(EXCHANGE_PATH_PREFIX)) return null;
	const kind = target.slice(EXCHANGE_PATH_PREFIX.length);
	return /^[a-z]+$/.test(kind) ? kind : null;
}

const changedMemories = ({ upsertMemoryIds, deletedMemoryIds }: ExchangeSearchWork) =>
	Boolean(upsertMemoryIds?.length || deletedMemoryIds?.length);

function channelReply({ status, body }: ExchangeReply): SyncChannelResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		bodyBytes: new TextEncoder().encode(JSON.stringify(body)),
	};
}

/**
 * Answers one exchange request. The peer is who the channel authenticated, and only the listener
 * that received the request says whether it is direct. Nothing in the request changes either.
 */
export async function answerExchange(
	exchange: ExchangeServer,
	request: SyncChannelRequest,
	{ kind, direct, store }: { kind: string; direct: boolean; store: () => MemoryStore },
): Promise<SyncChannelResponse> {
	const { peerDeviceId: deviceId, peerPin: publicKey } = request;
	if (!deviceId) return channelReply({ status: 401, body: { error: "unauthorized" } });
	let release: (() => void) | undefined;
	try {
		const peer = { deviceId, publicKey, direct };
		const answer = await exchange(peer, kind, new Uint8Array(request.bodyBytes));
		release = answer.release;
		// What was stored isn't reported again, so its search work is noted before the reply goes.
		if (changedMemories(answer)) {
			const failed = await updateExchangeSearch(store().db, answer);
			if (failed) console.warn("[sync] search update after an exchange request failed");
		}
		const { recheck } = answer;
		return {
			...channelReply(answer),
			release,
			recheck:
				recheck &&
				(() => {
					const current = recheck();
					return current && channelReply(current);
				}),
		};
	} catch (error) {
		// No reply carries the release now, so the device couldn't ask again.
		release?.();
		// The message can hold stored content, so only the kind of error is logged.
		const name = error instanceof Error ? error.name : "unknown";
		console.warn(`[sync] exchange request failed: ${name}`);
		return channelReply({ status: 500, body: { error: "internal_error" } });
	}
}
