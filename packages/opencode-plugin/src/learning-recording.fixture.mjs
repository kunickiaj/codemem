import { Plugin } from "@opencode/plugin";
import { createOpenCodeV2Adapter } from "../.opencode/lib/opencode-v2-adapter.js";
import { __testUtils as runtime } from "../.opencode/lib/runtime.js";

// Keep the adapter's normal Viewer runtime and caches. Only the outgoing
// context copy gets a placeholder for the supervised HTTP hook.
export default Plugin.define({
	id: "learning-recording",
	async setup(ctx) {
		const url = new URL(process.env.CODEMEM_SHADOW_FIXTURE);
		const surface = process.env.CODEMEM_INJECT_SURFACE;
		if (surface !== "message" && surface !== "system") throw new Error("Unexpected recall surface");
		if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || process.env.CODEMEM_TEST_VIEWER !== "1")
			throw new Error("Expected disposable Viewer and recording endpoint");
		async function exchange(sessionID, ticket, probe) {
			const response = await fetch(url, {
				method: "POST",
				body: sessionID,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
				headers: {
					"x-fixture-directory": ctx.location.directory,
					...(ticket && { "x-fixture-ticket": ticket }),
					...(probe && { "x-fixture-probe": JSON.stringify(probe) }),
				},
			});
			if (!response.ok) throw new Error("Recording exchange failed");
			return response.json();
		}
		const turns = new Map();
		const probes = new Map();
		const cleanup = await createOpenCodeV2Adapter({
			supervisedHttpRecall: {
				endpoint: new URL("/chat/completions", url).href,
				take(sessionID) {
					const turn = turns.get(sessionID);
					const probe = probes.get(sessionID);
					if (probe && turn) probe.offers++;
					else turns.delete(sessionID);
					return turn;
				},
			},
		})(ctx);
		const hook = await ctx.session.hook("context", async ({ sessionID, messages, system }) => {
			const { ticket, retryProbe, disableAfterMarker } = await exchange(sessionID);
			// Reoffer the identical object without inserting another marker into
			// the ordinary cached pack. The adapter must reject it before release.
			if (retryProbe && !ticket) return;
			turns.delete(sessionID);
			if (!ticket) return;
			const probe = { offers: 0, checks: 0, releases: 0 };
			if (retryProbe) probes.set(sessionID, probe);
			const parts = surface === "system"
				? system
				: messages.findLast((message) => message.role === "user")?.content;
			const part = parts?.find((item) => item.metadata?.codememPart?.synthetic);
			if (!part?.text?.startsWith("[codemem context]\n")) throw new Error("Missing ordinary recall");
			const marker = `pending-context-${crypto.randomUUID()}`;
			let enabled = true;
			turns.set(sessionID, {
				sessionID, marker, surface,
				ordinaryText: part.text,
				get enabled() {
					probe.checks++;
					return enabled;
				},
				async release() {
					probe.releases++;
					const result = await exchange(sessionID, ticket);
					return runtime.wrapInjectedContext(result.text);
				},
			});
			part.text = runtime.wrapInjectedContext(marker);
			if (disableAfterMarker) enabled = false;
		});
		const observer = await ctx.session.hook("http.request", async ({ sessionID, kind }) => {
			const probe = probes.get(sessionID);
			if (kind === "primary" && probe) await exchange(sessionID, undefined, probe);
		});
		return async () => {
			turns.clear();
			probes.clear();
			await observer.dispose();
			await hook.dispose();
			await cleanup();
		};
	},
});
