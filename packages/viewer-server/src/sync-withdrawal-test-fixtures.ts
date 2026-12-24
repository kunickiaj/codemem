import type { MemoryStore } from "@codemem/core";
import { vi } from "vitest";
import * as peerHttp from "../../core/src/peer-http-client.js";
import * as peerHttpServer from "../../core/src/peer-http-server.js";

export type ScopedPage = "/v1/ops" | "/v1/snapshot";

export function isPageRequest(
	request: { method: string; url: string },
	page: { path: ScopedPage; scopeId: string },
): boolean {
	const { pathname, searchParams } = new URL(request.url);
	return (
		request.method === "GET" &&
		pathname === page.path &&
		searchParams.get("scope_id") === page.scopeId
	);
}

/** Every decoded reply to the page request, seen before the receiver checks its own access. */
export function observePageReplies(page: { path: ScopedPage; scopeId: string }): unknown[] {
	const replies: unknown[] = [];
	const original = peerHttp.createPeerHttpExecutor;
	vi.spyOn(peerHttp, "createPeerHttpExecutor").mockImplementation((options) => {
		const execute = original(options);
		return async (method, url, request) => {
			const response = await execute(method, url, request);
			if (isPageRequest({ method, url }, page)) replies.push(response);
			return response;
		};
	});
	return replies;
}

/**
 * Withdraws the peer's access on the sending device after its own listener or relay client has
 * built the page, and before the channel writes it. Returns the bodies it had prepared.
 */
export function withdrawBeforeWrite(
	store: MemoryStore,
	peerDeviceId: string,
	page: { path: ScopedPage; scopeId: string },
): string[] {
	const prepared: string[] = [];
	const serve = peerHttpServer.servePeerHttpConnection;
	vi.spyOn(peerHttpServer, "servePeerHttpConnection").mockImplementation((connection, options) =>
		serve(connection, {
			...options,
			async dispatch(request) {
				const response = await options.dispatch(request);
				if (!isPageRequest(request, page)) return response;
				prepared.push(Buffer.from(response.bodyBytes).toString());
				store.db
					.prepare(
						"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
					)
					.run(page.scopeId, peerDeviceId);
				return response;
			},
		}),
	);
	return prepared;
}
