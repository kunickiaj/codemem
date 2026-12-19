import { Plugin } from "@opencode/plugin";
import { createOpenCodeV2Adapter } from "../.opencode/lib/opencode-v2-adapter.js";

// Loaded explicitly by a disposable host, never by the installed plugin.
export default Plugin.define({
	id: "codemem-supervised-client",
	async setup(ctx) {
		const url = new URL(process.env.CODEMEM_SHADOW_FIXTURE);
		if (process.env.CODEMEM_TEST_VIEWER !== "1" || url.protocol !== "http:" ||
			url.hostname !== "127.0.0.1" || !url.port || url.href !== url.origin + url.pathname ||
			!/^\/supervised\/[a-f0-9-]{36}$/.test(url.pathname))
			throw new Error("Expected a disposable loopback recorder");
		if (process.env.CODEMEM_TEST_RELEASE_PACK === "1") {
			return createOpenCodeV2Adapter({
				supervisedViewerEndpoint: `${url.origin}/chat/completions`,
			})(ctx);
		}
		const lifetime = new AbortController();
		const directory = ctx.location.directory;
		async function exchange(sessionID, headers = {}) {
			if (ctx.location.directory !== directory) return {};
			const response = await fetch(url, {
				method: "POST", body: sessionID, redirect: "error",
				signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]),
				headers: { "x-recall-directory": directory, ...headers },
			});
			if (!response.ok) return {};
			return response.json();
		}
		let pending;
		let generation = 0;
		async function prepare(sessionID) {
			const attempt = ++generation;
			pending = undefined;
			const { ticket } = await exchange(sessionID);
			if (!ticket) return;
			return (snapshot) => {
				if (attempt !== generation || sessionID !== snapshot.sessionID || lifetime.signal.aborted) return false;
				pending = {
					...snapshot,
					get enabled() {
						return attempt === generation && !lifetime.signal.aborted && ctx.location.directory === directory;
					},
					async release() {
						const { text } = await exchange(sessionID, {
							"x-recall-ticket": ticket,
							"x-recall-ordinary": snapshot.ordinaryDigest,
						});
						if (typeof text === "string" && text.trim()) return `[codemem context]\n${text}`;
					},
				};
				return true;
			};
		}
		const cleanup = await createOpenCodeV2Adapter({
			supervisedHttpRecall: {
				endpoint: `${url.origin}/chat/completions`,
				prepare,
				take(sessionID) {
					if (pending?.sessionID !== sessionID) return;
					const turn = pending;
					pending = undefined;
					return turn;
				},
			},
		})(ctx);
		return async () => {
			lifetime.abort();
			pending = undefined;
			await cleanup();
		};
	},
});
