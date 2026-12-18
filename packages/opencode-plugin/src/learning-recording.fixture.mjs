import { Plugin } from "@opencode/plugin";
import { createOpenCodeV2Adapter } from "../.opencode/lib/opencode-v2-adapter.js";
import { __testUtils as runtime } from "../.opencode/lib/runtime.js";
import { replaceContext } from "../.opencode/lib/v2-http-recall.js";

// Keep the adapter's normal Viewer runtime and caches. Only the outgoing
// context copy gets a placeholder for the supervised transport hook.
export default Plugin.define({
	id: "learning-recording",
	async setup(ctx) {
		const url = new URL(process.env.CODEMEM_SHADOW_FIXTURE);
		const surface = process.env.CODEMEM_INJECT_SURFACE;
		if (surface !== "message" && surface !== "system") throw new Error("Unexpected recall surface");
		if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || process.env.CODEMEM_TEST_VIEWER !== "1")
			throw new Error("Expected disposable Viewer and recording endpoint");
		async function exchange(sessionID, { ticket, probe, ordinaryDigest } = {}) {
			const response = await fetch(url, {
				method: "POST",
				body: sessionID,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
				headers: {
					"x-fixture-directory": ctx.location.directory,
					...(ticket && { "x-fixture-ticket": ticket }),
					...(ordinaryDigest && { "x-fixture-ordinary": ordinaryDigest }),
					...(probe && { "x-fixture-probe": JSON.stringify(probe) }),
				},
			});
			if (!response.ok) throw new Error("Recording exchange failed");
			return response.json();
		}
		const turns = new Map();
		const probes = new Map();
		async function prepare(sessionID) {
			const { ticket, retryProbe, disableAfterMarker, disableDuringRelease } = await exchange(sessionID);
			// Reoffer the identical object without staging a new marker on retry.
			if (retryProbe && !ticket) return;
			turns.delete(sessionID);
			if (!ticket) return;
			const probe = { offers: 0, checks: 0, releases: 0 };
			if (retryProbe) probes.set(sessionID, probe);
			return (snapshot) => {
				if (surface !== snapshot.surface) throw new Error("Unexpected staged surface");
				turns.set(sessionID, {
					...snapshot,
					disableAfterMarker,
					active: true,
					get enabled() {
						probe.checks++;
						return this.active;
					},
					async release() {
						probe.releases++;
						const result = await exchange(sessionID, { ticket, ordinaryDigest: snapshot.ordinaryDigest });
						if (disableDuringRelease) this.active = false;
						if (result.singleUse) return runtime.wrapInjectedContext(result.text);
					},
				});
				return true;
			};
		}
		const websocket = url.pathname.startsWith("/rollback/websocket/");
		const responses = websocket || url.pathname.startsWith("/rollback/responses/");
		const cleanup = await createOpenCodeV2Adapter({
			supervisedHttpRecall: {
				endpoint: new URL(responses ? "/responses" : "/chat/completions", url).href,
				prepare,
				take(sessionID) {
					const turn = turns.get(sessionID);
					// An HTTP fallback cannot redeem a selection staged for a socket.
					if (turn && (websocket || turn.disableAfterMarker)) turn.active = false;
					const probe = probes.get(sessionID);
					if (probe && turn) probe.offers++;
					else turns.delete(sessionID);
					return turn;
				},
			},
		})(ctx);
		const sockets = [];
		if (websocket) {
			const ready = new Set();
			sockets.push(await ctx.session.hook("experimental.ws.handshake", (event) => {
				if (event.kind !== "primary") return;
				ready.delete(event.sessionID);
				if (event.url === `ws://${url.host}/responses`) ready.add(event.sessionID);
			}));
			sockets.push(await ctx.session.hook("experimental.ws.send", async (event) => {
				if (event.kind !== "primary" || !ready.delete(event.sessionID)) return;
				const turn = turns.get(event.sessionID);
				turns.delete(event.sessionID);
				if (!turn || turn.sessionID !== event.sessionID) return;
				const raw = event.frame;
				const frame = JSON.parse(raw);
				if (frame.type !== "response.create" || "previous_response_id" in frame) return;
				const replace = replaceContext(raw, turn, "/responses");
				if (!replace) return;
				// A 1009 close replays the original marked request over HTTP.
				// Retain only the ordinary fallback, never the ticket or release callback.
				const { sessionID, surface, marker, ordinaryText } = turn;
				turns.set(sessionID, { sessionID, surface, marker, ordinaryText, enabled: false });
				const candidate = turn.enabled && await turn.release().catch(() => undefined);
				if (event.frame === raw) event.frame = replace(turn.enabled && candidate ? candidate : turn.ordinaryText);
			}));
		}
		const observer = await ctx.session.hook("http.request", async ({ sessionID, kind, request }) => {
			if (sockets.length && request.url === `${url.origin}/responses`) request.headers.set("x-fixture-kind", kind);
			const probe = probes.get(sessionID);
			if (kind === "primary" && probe) await exchange(sessionID, { probe });
		});
		return async () => {
			turns.clear();
			probes.clear();
			await observer.dispose();
			for (const hook of sockets) await hook.dispose();
			await cleanup();
		};
	},
});
