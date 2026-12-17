import { Plugin } from "@opencode/plugin";
import { registerHttpRecall } from "../.opencode/lib/v2-http-recall.js";
import { transformV2Context } from "../.opencode/lib/opencode-v2-adapter.js";
import { __testUtils as runtime } from "../.opencode/lib/runtime.js";

// The fixture deliberately returns a copy even when the host rebuilds its input.
function discardReturnedParts(input, surface, previous) {
	const users = input.messages.filter((message) => message.role === "user");
	const groups = [input.system, ...users.map((message) => message.content)];
	if (users.length > 1) {
		const codememPart = { v: 1, synthetic: true, id: `codemem-context-${users[0].id}` };
		users[0].content.push(
			{ type: "text", text: "Ordinary retained note.", metadata: { codememPart } },
			{ type: "text", text: "Expired retained note.", metadata: { codememPart, singleUse: true } },
		);
	}
	if (previous) {
		const target = surface === "system" ? input.system : users[0].content;
		target.push(structuredClone(previous));
	}
	let removed = 0;
	for (const group of groups) {
		for (let i = group.length - 1; i >= 0; i--) {
			const metadata = group[i]?.metadata;
			if (!metadata?.codememPart?.synthetic || metadata.singleUse !== true) continue;
			group.splice(i, 1);
			removed++;
		}
	}
	return removed;
}

export default Plugin.define({
	id: "learning-rollback",
	async setup(ctx) {
		const surface = process.env.CODEMEM_TEST_ADAPTER;
		const lifetime = new AbortController();
		let pending;
		const http = await registerHttpRecall(ctx, {
			endpoint: new URL("/chat/completions", process.env.CODEMEM_SHADOW_FIXTURE).href,
			take(sessionID) {
				if (pending?.sessionID !== sessionID) return;
				const turn = pending;
				pending = undefined;
				return turn;
			},
		}, lifetime.signal);
		let previous;
		const hook = await ctx.session.hook("context", async (input) => {
			let mark = false;
			const removed = discardReturnedParts(input, surface, previous);
			await transformV2Context({
				async transformMessages(request, output, options) {
					const exchange = async (headers) => {
						const response = await fetch(process.env.CODEMEM_SHADOW_FIXTURE, {
							method: "POST", body: input.sessionID, signal: AbortSignal.timeout(5000),
							headers: { "x-fixture-directory": ctx.location.directory, ...headers },
						});
						if (!response.ok) throw new Error("Missing rollback fixture");
						return response.json();
					};
					let ticket;
					let releaseAt;
					let finalized;
					const applied = await runtime.applyInjectedContextToMessages({
						...options, input: request, output, surface, injectEnabled: true,
						messageInjectionCache: new Map(), emptyRecallCache: new Map(),
						compactionInjectionSkips: new Map(), injectionToastShown: new Set(),
						resolveInjectQuery: () => "fixture",
						async buildInjectedContext() {
							({ ticket, releaseAt } = await exchange({ "x-fixture-removed": String(removed) }));
							return { attemptId: ticket, refilter: () => finalized };
						},
						async beginFinalization() {
							if (releaseAt === "http.request") {
								const marker = `pending-context-${crypto.randomUUID()}`;
								mark = true;
								finalized = { text: runtime.wrapInjectedContext(marker) };
								pending = {
									sessionID: input.sessionID, enabled: true, surface, marker,
									async release() {
										const result = await exchange({ "x-fixture-ticket": ticket });
										return runtime.wrapInjectedContext(result.text);
									},
								};
								return;
							}
							const result = await exchange({ "x-fixture-ticket": ticket });
							mark = result.singleUse;
							finalized = { text: runtime.wrapInjectedContext(result.text) };
						},
					});
					return { applied, surface };
				},
			}, input);
			const parts = surface === "system" ? input.system : input.messages.at(-1).content;
			const part = parts.find((item) => item.metadata?.codememPart);
			if (mark && part) {
				part.metadata.singleUse = true;
				previous = structuredClone(part);
			}
		});
		return async () => {
			lifetime.abort();
			await http.dispose();
			await hook.dispose();
		};
	},
});
