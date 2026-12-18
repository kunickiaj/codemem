import { Plugin } from "@opencode/plugin";
import { createOpenCodeV2Adapter } from "../.opencode/lib/opencode-v2-adapter.js";
import { __testUtils as runtime } from "../.opencode/lib/runtime.js";

// Keep the adapter's normal Viewer runtime and caches. Only the outgoing
// context copy gets a placeholder for the supervised HTTP hook.
export default Plugin.define({
	id: "learning-recording",
	async setup(ctx) {
		const url = new URL(process.env.CODEMEM_SHADOW_FIXTURE);
		if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || process.env.CODEMEM_TEST_VIEWER !== "1")
			throw new Error("Expected disposable Viewer and recording endpoint");
		async function exchange(sessionID, ticket) {
			const response = await fetch(url, {
				method: "POST",
				body: sessionID,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
				headers: {
					"x-fixture-directory": ctx.location.directory,
					...(ticket && { "x-fixture-ticket": ticket }),
				},
			});
			if (!response.ok) throw new Error("Recording exchange failed");
			return response.json();
		}
		const turns = new Map();
		const cleanup = await createOpenCodeV2Adapter({
			supervisedHttpRecall: {
				endpoint: new URL("/chat/completions", url).href,
				take(sessionID) {
					const turn = turns.get(sessionID);
					turns.delete(sessionID);
					return turn;
				},
			},
		})(ctx);
		const hook = await ctx.session.hook("context", async ({ sessionID, messages }) => {
			turns.delete(sessionID);
			const { ticket } = await exchange(sessionID);
			if (!ticket) return;
			const parts = messages.findLast((message) => message.role === "user")?.content;
			const part = parts?.find((item) => item.metadata?.codememPart?.synthetic);
			if (!part?.text?.startsWith("[codemem context]\n")) throw new Error("Missing ordinary recall");
			const marker = `pending-context-${crypto.randomUUID()}`;
			turns.set(sessionID, {
				sessionID, marker, surface: "message", enabled: true,
				async release() {
					const result = await exchange(sessionID, ticket);
					return runtime.wrapInjectedContext(result.text);
				},
			});
			part.text = runtime.wrapInjectedContext(marker);
		});
		return async () => {
			turns.clear();
			await hook.dispose();
			await cleanup();
		};
	},
});
