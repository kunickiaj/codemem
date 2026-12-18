import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";

export default Plugin.define({
	id: "learning-websocket",
	async setup(ctx) {
		const base = new URL(process.env.CODEMEM_SHADOW_FIXTURE);
		if (base.hostname !== "127.0.0.1" || base.protocol !== "http:") throw new Error("Expected loopback");
		const registrations = [];
		registrations.push(await ctx.session.hook("http.request", ({kind, request}) => {
			if (request.url === `${base.origin}/responses`) request.headers.set("x-fixture-kind", kind);
		}));
		for (const hook of ["handshake", "send", "receive"]) {
			registrations.push(await ctx.session.hook(`experimental.ws.${hook}`, (event) => {
				if (event.kind !== "primary") return;
				const { sessionID } = event;
				const frame = hook === "handshake" ? undefined : JSON.parse(event.frame);
				const type = hook === "handshake" ? event.url : frame.type;
				if (hook === "send" && frame.input.at(-1)?.content?.at(-1)?.text === "Synthetic ordinary passage.") {
					// Only the wire copy of the first synthetic prompt changes.
					event.frame = event.frame.replace('"Synthetic ordinary passage."', '"Synthetic replacement passage."');
				}
				appendFileSync(process.env.CODEMEM_SHADOW_EXECUTION, `${JSON.stringify({ hook, sessionID, type })}\n`);
			}));
		}
		return async () => {
			for (const registration of registrations) await registration.dispose();
		};
	},
});
